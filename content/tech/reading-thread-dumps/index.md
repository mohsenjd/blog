---
title: "The App Is Frozen: What a Thread Dump Tells You in 30 Seconds"
date: 2026-12-07T00:01:00Z
draft: false
slug: reading-thread-dumps
description: "I froze a Spring Boot app four ways: a deadlock, an empty connection pool, a supplier that never answers, and a regex eating every CPU. Each one leaves a clear signature in a thread dump. Here's what each looked like, how to tell them apart quickly, and why virtual threads don't show up in the usual dump at all."
topics: ["java", "performance"]
tags: ["thread-dump", "jfr", "debugging", "spring", "concurrency"]
related: ["virtual-threads-surprises", "bigger-connection-pool-slower", "regex-catastrophic-backtracking", "running-out-of-ports", "finding-hot-spots-with-jfr"]
tested_with: ["Java 25", "Spring Boot 3.5", "PostgreSQL"]
---

> **TL;DR:** When a Java app stops answering, a thread dump shows what every thread is doing **right now**, and it takes one command: `jcmd <pid> Thread.print`. I froze a Spring Boot bookstore four ways, and each left a clear signature. A **deadlock**: threads `BLOCKED` on a monitor, and the JVM says `Found one Java-level deadlock`. An **empty connection pool**: threads parked in `HikariPool.getConnection`. A **downstream service that never answers**: every request thread waiting in the HTTP client. A **CPU-heavy loop**: threads `RUNNABLE` in the same code, with their `cpu=` time going up as fast as the clock. Look at the request threads, group them by what they're doing, and the cause is usually the biggest group. With **virtual threads**, the usual dump shows none of them: use `Thread.dump_to_file`.

The app is up. The process is running, the logs are quiet, but requests hang. Restarting would fix it for now, and it would also destroy the only evidence of **why**.

Before restarting, take a thread dump. It's a snapshot of every thread in the JVM: its name, its state, and the exact line of code it's on. It's free, it doesn't stop the app, and it usually tells you the cause in less time than the restart takes.

## How to take one

```shell
jcmd                       # lists Java processes and their pids
jcmd <pid> Thread.print    # prints a thread dump
```

`jstack <pid>` gives the same output, and `kill -3 <pid>` prints a dump into the app's standard output, which is handy when the JDK tools aren't installed in the container. Spring Boot also has a `threaddump` Actuator endpoint, but only expose it where nobody outside can reach it.

**Take two or three, a few seconds apart.** One dump is a photo; several show what's **stuck** and what's just passing through.

## The setup

A **Spring Boot 3.5** bookstore on Java 25, with PostgreSQL, a pool of **5** database connections, and **20** Tomcat request threads (smaller than the defaults, so each problem shows up fast). Four endpoints, each with a different bug. For each one, I froze the app, took dumps, and grouped the **request threads** (`http-nio-…-exec-N`) by state and the first line of my own code on their stack.

Here's a healthy app for comparison:

```
10 request threads
   10  WAITING   top: jdk.internal.misc.Unsafe.park      app code: -
```

All idle, parked, waiting for work. When something is wrong, this picture changes completely.

## 1. A deadlock

Moving stock between two warehouses locks both:

```java
void move(String from, String to, int qty) {
    Warehouse a = warehouses.get(from), b = warehouses.get(to);
    synchronized (a) {
        validate();                 // takes about 50 ms
        synchronized (b) {
            a.stock -= qty; b.stock += qty;
        }
    }
}
```

One request moves north → south while another moves south → north. The first locks `north` and waits for `south`; the second has locked `south` and waits for `north`. Neither will ever let go.

The JVM detects this kind of deadlock itself. At the end of the dump:

```text
Found one Java-level deadlock:
=============================
"http-nio-18111-exec-3":
  waiting to lock monitor 0x000000784eb79420 (object 0x000000700164ad80, a demo.Warehouse),
  which is held by "http-nio-18111-exec-4"

"http-nio-18111-exec-4":
  waiting to lock monitor 0x000000784e046f40 (object 0x000000700164ad38, a demo.Warehouse),
  which is held by "http-nio-18111-exec-3"

Java stack information for the threads listed above:
===================================================
"http-nio-18111-exec-3":
	at demo.StockMover.move(App.java:33)
	- waiting to lock <0x000000700164ad80> (a demo.Warehouse)
	- locked <0x000000700164ad38> (a demo.Warehouse)
	at demo.Shop.move(App.java:58)
```

Two threads, two locks, the exact lines. That's the whole diagnosis.

What surprised me was what happened next. Right after the deadlock, other pages still worked: only two threads were stuck. But every later stock move, even in the "right" direction, needed one of those two locks, and waited **forever**:

```
"http-nio-18111-exec-5"
   java.lang.Thread.State: BLOCKED (on object monitor)
	at demo.StockMover.move(App.java:31)
	- waiting to lock <0x000000700164ad80> (a demo.Warehouse)
```

The clients gave up after a timeout; the server threads didn't. After 20 more stock moves:

```
20 request threads
   20  BLOCKED   top: demo.StockMover.move    app code: demo.StockMover.move

GET /books/1          -> no answer within 5 s
GET /actuator/health  -> no answer within 5 s
```

A deadlock between two threads grew, one request at a time, into an app that didn't answer anything, not even its health check.

**Signature:** `BLOCKED` threads, `waiting to lock`, and the words `Found one Java-level deadlock`. **Fix:** always take locks in the same order (for example, sorted by name), hold them as briefly as possible, or use `ReentrantLock.tryLock()` with a timeout. The JVM detects deadlocks on `synchronized` and on `java.util.concurrent` locks; it can't see one that goes through the database or another service.

## 2. An empty connection pool

A sales report runs a slow query: two minutes. Five people open it, and the pool has five connections. Then a normal page:

```
GET /books/1   -> 500 after 30.0 s   (8 out of 8 requests)
GET /actuator/health   -> no answer within 10 s
```

```
14 request threads
    8  TIMED_WAITING  top: jdk.internal.misc.Unsafe.park   app code: demo.Shop.book
    5  RUNNABLE       top: sun.nio.ch.Net.poll             app code: demo.Shop.report
```

Two groups, and they tell the whole story. The 8 page requests are **waiting for a connection**:

```
"http-nio-18111-exec-1"
   java.lang.Thread.State: TIMED_WAITING (parking)
	- parking to wait for  <0x0000007010772a38> (a java.util.concurrent.SynchronousQueue$Transferer)
	...
	at java.util.concurrent.SynchronousQueue.poll(SynchronousQueue.java:338)
	at com.zaxxer.hikari.util.ConcurrentBag.borrow(ConcurrentBag.java:162)
	at com.zaxxer.hikari.pool.HikariPool.getConnection(HikariPool.java:160)
	...
	at org.springframework.jdbc.core.JdbcTemplate.queryForObject(JdbcTemplate.java:889)
```

And the 5 reports **hold** all the connections, waiting for PostgreSQL to answer:

```
"http-nio-18111-exec-3"
   java.lang.Thread.State: RUNNABLE
	at sun.nio.ch.Net.poll(Native Method)
	at sun.nio.ch.NioSocketImpl.park(NioSocketImpl.java:190)
	...
	at org.postgresql.core.VisibleBufferedInputStream.readMore(VisibleBufferedInputStream.java:192)
	...
	at org.postgresql.jdbc.PgStatement.executeInternal(PgStatement.java:534)
```

Note the state: **`RUNNABLE`**, while the thread does nothing but wait for the network. Java reports threads in native socket calls as runnable. Don't read `RUNNABLE` as "busy"; read the top of the stack.

After 30 seconds, HikariCP gave up and the log said what the dump had already shown:

```
HikariPool-1 - Connection is not available, request timed out after 30005ms (total=5, active=5, idle=0, waiting=5)
```

The health check hung too: Spring Boot's health endpoint checks the database, and needed a connection like everyone else (more on that in [health checks that take your app down](/tech/health-checks-that-take-you-down/)).

**Signature:** many threads in `HikariPool.getConnection`, a few in the JDBC driver reading from a socket. The holders tell you **which** code is the problem: here, `demo.Shop.report`. **Fix:** a statement timeout for slow queries, a separate pool (or a read replica) for reports, and short transactions. A bigger pool would just have let more reports in; see [a bigger connection pool made it slower](/tech/bigger-connection-pool-slower/).

## 3. A downstream service that never answers

The book page asks a supplier for a delivery date, over HTTP, with no timeout configured. The supplier has a bad day and stops answering. 25 requests later:

```
20 request threads
   20  WAITING   top: jdk.internal.misc.Unsafe.park   app code: demo.Shop.delivery

GET /books/1   -> no answer within 10 s
```

Every request thread was in the same place:

```
"http-nio-18111-exec-1"
   java.lang.Thread.State: WAITING (parking)
	- parking to wait for  <0x000000700396b260> (a java.util.concurrent.CompletableFuture$Signaller)
	at java.util.concurrent.CompletableFuture.get(CompletableFuture.java:2093)
	at org.springframework.http.client.JdkClientHttpRequest.executeInternal(JdkClientHttpRequest.java:113)
	...
	at demo.Shop.delivery(App.java:66)
```

One slow dependency, used by one page, took every thread, so **every** page stopped, including ones that never talk to the supplier.

**Signature:** most request threads waiting inside an HTTP client (`JdkClientHttpRequest`, Apache's `HttpClient`, or a socket read), all under the same line of your code. **Fix:** a read timeout. With `spring.http.client.read-timeout=2s`, the same test gave:

```
GET /books/1/delivery   -> 500 after 2.0 s
GET /books/1            -> 200 in 0.78 s, during the same flood
```

The threads still waited, but only for two seconds each, so they kept coming free. One thing I'd assumed and checked: you **can't** tell from the dump whether a timeout is set. With the timeout, the threads were still `WAITING` in `CompletableFuture.get`, because the JDK HTTP client handles the timeout internally. Check the configuration, not the thread state. (I wrote more about client defaults in [Apache HttpClient defaults](/tech/apache-httpclient-defaults/).)

## 4. A CPU-heavy loop

The last one doesn't wait at all. A title validation with a [regex that backtracks catastrophically](/tech/regex-catastrophic-backtracking/), and four requests with a 32-character title:

```
10 request threads
    6  WAITING   top: jdk.internal.misc.Unsafe.park                       app code: -
    4  RUNNABLE  top: java.util.regex.Pattern$BmpCharPropertyGreedy.match  app code: demo.TitleCheck.valid
```

`RUNNABLE`, and this time it means it. But a single dump can't tell busy from waiting, as the pool example showed. This is where the **second dump** pays off. Every thread line includes the CPU time the thread has used so far:

```text
"http-nio-18111-exec-3" #44 [40451] daemon prio=5 os_prio=31 cpu=7381.06ms elapsed=8.60s ...
```

Comparing two dumps taken 5 seconds apart:

```
http-nio-18111-exec-3  +5006 ms CPU in 5 s
http-nio-18111-exec-4  +5014 ms CPU in 5 s
http-nio-18111-exec-5  +5020 ms CPU in 5 s
http-nio-18111-exec-6  +5013 ms CPU in 5 s
```

Each one used a **full core** for the whole 5 seconds. The stacks were 92 regex frames deep, ending in:

```
	at java.util.regex.Matcher.matches(Matcher.java:752)
	at demo.TitleCheck.valid(App.java:43)
	at demo.Shop.validate(App.java:69)
```

For CPU problems, a short **Java Flight Recorder** recording is even better, because it samples the stacks hundreds of times instead of twice:

```shell
jcmd <pid> JFR.start duration=10s filename=freeze.jfr
jfr view hot-methods freeze.jfr
```

```
Method                                                                          Samples Percent
------------------------------------------------------------------------------- ------- -------
java.util.regex.Pattern$BmpCharPropertyGreedy.match(Matcher, int, CharSequence)     744  43.41%
java.util.regex.Pattern$GroupHead.match(Matcher, int, CharSequence)                 520  30.34%
java.util.regex.Pattern$Dollar.match(Matcher, int, CharSequence)                    196  11.44%
```

Almost every sample was in the regex engine. JFR is built into the JDK and cheap enough to run in production.

**Signature:** `RUNNABLE` threads in the same code across several dumps, with `cpu=` rising as fast as the clock. **Fix:** whatever the hot code is; here, a [possessive quantifier](/tech/regex-catastrophic-backtracking/).

## Virtual threads: the dump is empty

The same slow-supplier test, with `spring.threads.virtual.enabled=true`, so Tomcat runs each request on a virtual thread:

```
GET /books/1   -> 200 in 0.003 s
```

Good news first: with no limit of 20 threads, the other pages kept working. But when I took the usual dump to find the 25 stuck requests:

```
Thread.print: 68 threads listed, 0 mention Shop.delivery
```

**None** of them. `Thread.print` (and `jstack`) only show platform threads. A virtual thread that's waiting isn't running on any platform thread, so it isn't there. The JDK has a different command for that:

```shell
jcmd <pid> Thread.dump_to_file -format=json threads.json
```

```
json dump: 74 threads
  25 in Shop.delivery, virtual: true
  name: tomcat-handler-6, state: WAITING
     java.base/java.lang.VirtualThread.park(VirtualThread.java:738)
     ...
     demo.Shop.delivery(App.java:66)
```

All 25, with their stacks. If your app uses virtual threads, make `Thread.dump_to_file` the command in your runbook, not `jstack`. More on what changes with them in [virtual threads surprises](/tech/virtual-threads-surprises/).

## Reading a dump in 30 seconds

1. **Look only at the request threads first.** In Spring Boot with Tomcat, `http-nio-<port>-exec-N` (or `tomcat-handler-N` with virtual threads). The rest is the JVM and libraries doing their usual work.
2. **Group them** by state and by the first line of **your** code on the stack. When something is wrong, one group is much bigger than the rest. Ten lines of Python or `grep | sort | uniq -c` is enough.
3. **Read the top of the biggest group's stack**: a lock (`waiting to lock`), a pool (`HikariPool.getConnection`), a network read (`NioSocketImpl`, an HTTP client), or real computation.
4. **Find the holders.** For locks, the dump names the thread holding it. For a pool, look for the threads inside the JDBC driver: they have the connections, and their stacks show which code took them.
5. **Take a second dump.** Same threads in the same place: stuck. `cpu=` rising: busy. Different places: just slow.

## The checklist

- [ ] The runbook says **take two or three thread dumps before restarting**, and how: `jcmd <pid> Thread.print`, or `kill -3` where there's no JDK
- [ ] With virtual threads, the runbook uses **`jcmd <pid> Thread.dump_to_file -format=json`**
- [ ] `RUNNABLE` is read together with the **top frame** and the **`cpu=`** time, not as "busy"
- [ ] Locks are always taken in the **same order**, or with a timeout
- [ ] Every outgoing HTTP call has a **read timeout**, and slow queries have a **statement timeout**
- [ ] Reports and other slow work don't share a small pool with normal requests
- [ ] **JFR** can be started on production instances when CPU is the problem
