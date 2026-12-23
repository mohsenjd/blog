---
title: "The Logs You Never Got: How Logback Silently Drops, Blocks, and Strips Your Logs"
date: 2026-12-12T00:02:00Z
draft: false
slug: logs-you-never-got
description: "With a slow log reader, Logback's default AsyncAppender silently dropped 58% of INFO lines. Synchronous logging kept every line and pushed the median response to 11.7 seconds. A bigger queue lost the last 11 seconds of logs at shutdown. And after 7,246 errors, the JVM started logging NullPointerExceptions with no message and no stack trace. Measured, with the settings that change it."
topics: ["java", "practices"]
tags: ["logging", "logback", "observability", "spring-boot", "jvm"]
related: ["request-id-lost-in-logs", "secrets-in-logs", "error-rate-says-zero", "scheduled-jobs-run-late", "exception-cost", "logging-costs"]
tested_with: ["JDK 25", "Spring Boot 3.5", "Logback 1.5"]
results:
  - value: "58%"
    label: "of INFO lines silently dropped"
  - value: "11.7 s"
    label: "median response with synchronous logging"
  - value: "11 s"
    label: "of logs lost at shutdown"
---

> **TL;DR:** Logs are written to something that can be slow: a pipe, a disk, a log collector. I made the log reader slower than the app's log output and measured what Logback does. **Synchronous** logging kept every line, and every request waited for it: median response **11.7 s**, 3,452 failed requests. Logback's **`AsyncAppender` with default settings** kept responses at 1 ms by **silently dropping 58% of INFO lines** in chunks of a few hundred, with no warning anywhere. With frequent **WARN** lines it **blocked** like synchronous logging again; with **`neverBlock`** it dropped **71% of WARNs** instead. A **50,000-entry queue** dropped nothing during the run, and then **lost the last 11 seconds of logs at shutdown**. And separately: after **7,246** identical errors, the JVM started throwing **`NullPointerException`s with no message and no stack trace**, so 22,754 error lines said nothing but the exception name.

When something goes wrong in production, the first thing anyone does is look at the logs. The assumption underneath is that the logs are complete: if the code called `log.info`, the line is somewhere.

That assumption depends on the log output keeping up. In a container, logs usually go to stdout, through a pipe, to a collector that ships them somewhere. If that collector falls behind (it's busy, the network is slow, the log backend is throttling), the pipe fills up. What happens next depends on a few Logback settings most people have never looked at.

## The setup

- **Spring Boot 3.5** with **Logback 1.5** (the default), JDK 25.
- An order endpoint that logs one INFO line per order (about 126 bytes), and a WARN on every 100th order.
- The app's stdout goes through a pipe to a reader that's throttled to **50 KB/s**, about **400 lines per second**: a log collector that's falling behind.
- **1,000 orders per second** for 20 seconds. So the app produces about 2.5 times more log output than the reader takes.
- After each run, I compare the lines the app **logged** with the lines that **arrived**.

With a fast reader, all 10,000 INFO and 100 WARN lines of a baseline run arrived, and responses took about 1 ms. Then I slowed the reader down.

## Synchronous logging: every line, at any cost

Spring Boot's default console logging is synchronous: the request thread formats the line and writes it to stdout before it continues. When the pipe is full, `write()` blocks until the reader makes room.

```
synchronous ConsoleAppender

requests: 16,548 OK, 3,452 failed | p50 11,730 ms, p99 24,248 ms
p99 per second: 571  2,623  4,231  5,773  7,240  9,368 ... 27,138
lines logged: 16,548 INFO, 165 WARN    arrived: 16,548 INFO, 165 WARN
```

Every line arrived. And every request thread spent its time waiting to write it. The app could only serve as many orders as the log reader could read lines, about 400 per second, while 1,000 arrived. The queue grew, the median response went to **11.7 seconds**, and 3,452 requests failed outright.

The app wasn't doing more work; it was **waiting for its logs to be read**.

## AsyncAppender with default settings: fast, and 58% of lines gone

The usual advice is to put an `AsyncAppender` in front: request threads put log events in a queue, and a background thread writes them out.

```xml
<appender name="ASYNC" class="ch.qos.logback.classic.AsyncAppender">
  <appender-ref ref="CONSOLE"/>
</appender>
```

```
AsyncAppender, default settings

requests: 20,000 OK, 0 failed | p50 0 ms, p99 1 ms
lines logged: 20,000 INFO, 200 WARN    arrived: 8,475 INFO, 200 WARN
```

The latency problem is gone. And so are **11,525 of the 20,000 INFO lines**.

This is documented behavior, but few people know it. The default queue holds **256** events, and `discardingThreshold` defaults to one fifth of that: once the queue is **80% full**, the appender **drops TRACE, DEBUG and INFO** events and only queues WARN and ERROR. Nothing is printed when that happens; I searched the output for any warning and there was none.

Which lines were lost? I checked the order IDs that made it:

```
kept: 1-1,131, 1,163-1,366, 1,656-1,859, 2,238-2,441, 2,730-2,933, ...
37 runs of consecutive lines, typically 204 long, with gaps of ~300 lines between them
```

The logs **look complete**. Each stretch is a perfect sequence of consecutive orders, a couple of hundred lines long. Nothing marks the gaps. Unless you're counting IDs, you'd read the log, see a normal flow of orders, and never know that 300 orders between two lines were never logged at all. And the moment this happens is exactly when you'd want the logs: when the system is under more load than usual.

## When the WARNs are frequent: blocking again

Drops only apply to INFO and below. What about WARN and ERROR? I changed the endpoint to log a WARN on **every** order, so half of all log events were WARN:

```
AsyncAppender, default settings, WARN on every order

requests: 14,182 OK, 5,818 failed | p50 15,903 ms, p99 28,677 ms
lines logged: 14,522 INFO, 14,522 WARN    arrived: 8,732 INFO, 14,522 WARN
```

Every WARN arrived, and the app was **as slow as synchronous logging**, even worse: median 15.9 seconds, 5,818 failures. When the queue is full, a WARN or ERROR event **blocks** the request thread until there's room. Async logging only stays async while the queue has space; during an error storm, it's synchronous again.

## `neverBlock`: never slow, and WARNs lost too

The option for that is `neverBlock`:

```xml
<appender name="ASYNC" class="ch.qos.logback.classic.AsyncAppender">
  <appender-ref ref="CONSOLE"/>
  <neverBlock>true</neverBlock>
</appender>
```

```
AsyncAppender, neverBlock=true, WARN on every order

requests: 20,000 OK, 0 failed | p50 0 ms, p99 2 ms
lines logged: 20,000 INFO, 20,000 WARN    arrived: 4,106 INFO, 5,856 WARN
```

Responses stayed at 2 ms, and **71% of the WARN lines were dropped** (14,144 of 20,000), along with 79% of INFO. With `neverBlock`, a full queue drops **any** event, whatever its level. Also silently.

That's the real trade-off, and there's no setting that avoids it: when logs are produced faster than they can be written, you either **wait** (and the app slows down) or **drop** (and the logs have holes). Logback's defaults choose dropping for INFO and waiting for WARN and ERROR.

## A bigger queue: no drops, until shutdown

The next idea is a big queue, with discarding turned off:

```xml
<appender name="ASYNC" class="ch.qos.logback.classic.AsyncAppender">
  <appender-ref ref="CONSOLE"/>
  <queueSize>50000</queueSize>
  <discardingThreshold>0</discardingThreshold>
</appender>
```

```
queueSize=50000, discardingThreshold=0

requests: 20,000 OK, 0 failed | p50 0 ms, p99 3 ms
lines logged: 20,000 INFO, 200 WARN    arrived: 8,916 INFO, 89 WARN
```

The run looked perfect: fast responses, no drops. 20,000 orders in 20 seconds fit in a 50,000-entry queue. But the reader could only take 400 lines per second, so at the end of the run, **11,000 lines were still waiting in the queue**. Then the app was stopped (SIGTERM, a normal deploy), and Logback gives the queue **1 second** (`maxFlushTime`) to drain before it gives up:

```
WARN in ch.qos.logback.classic.AsyncAppender[ASYNC] - Max queue flush timeout (1000 ms) exceeded.
Approximately 7874 queued events were possibly discarded.
```

Every order up to ID 8,916 arrived; **everything after it was lost**: the last 11 seconds of logs before the shutdown, 11,195 lines including 111 WARNs. (Logback's own estimate, "approximately 7,874", was low.) If the app was being restarted **because** something was wrong, those would have been the most useful 11 seconds.

A longer flush time fixes the loss:

```
queueSize=50000, discardingThreshold=0, maxFlushTime=60000

lines logged: 20,000 INFO, 200 WARN    arrived: 20,000 INFO, 200 WARN    app took 30 s to stop
```

All lines arrived, and the app took **30 seconds** to shut down while it drained the queue. That's exactly Kubernetes' default grace period before it kills the process, at which point the remaining lines are gone anyway. A big queue doesn't remove the problem; it moves it to shutdown, and turns "a slow log reader" into "a slow deploy".

## The stack traces that disappear

This one has nothing to do with Logback, but it's the most confusing log problem I know of. The checkout endpoint looks up a coupon and logs any failure with its stack trace:

```java
try {
    String percent = coupons.get(coupon).trim();     // unknown coupon -> NullPointerException
    ...
} catch (RuntimeException e) {
    log.error("checkout failed coupon={}", coupon, e);
}
```

I sent 30,000 checkouts with an unknown coupon, 2,000 per second, and checked every logged error:

```
errors logged: 30,000
  with a stack trace and the helpful NPE message:   7,246
  bare "java.lang.NullPointerException" only:      22,754   (from error #7,246 onwards)
```

The first 7,246 errors looked as expected:

```
ERROR shop.orders - checkout failed coupon=SPRING
java.lang.NullPointerException: Cannot invoke "String.trim()" because the return value of "java.util.Map.get(Object)" is null
	at demo.App$Api.checkout(App.java:33)
	... 48 more frames
```

From then on, every error looked like this:

```
ERROR shop.orders - checkout failed coupon=SPRING
java.lang.NullPointerException
```

No message, no stack trace, no line number. This is a HotSpot optimization called **`OmitStackTraceInFastThrow`**: when compiled code throws the same built-in exception (null pointer, array index, arithmetic, class cast) from the same place often enough, the JIT replaces it with a **preallocated exception without a stack trace**, because building stack traces is expensive. It's on by default.

The trap is the timing: the first few thousand errors have full traces, which might have scrolled away or been dropped (see above), and by the time someone looks at the logs during an incident, all they see is the bare exception name thousands of times.

With `-XX:-OmitStackTraceInFastThrow`, all 30,000 errors kept their full trace and message. The cost is real: each trace was **4.8 KB**, so 2,000 errors per second meant almost **10 MB per second** of logs, which brings us back to the start of this post. A common compromise is to turn the optimization off, and make sure repeated errors are rate-limited or summarized in your own code rather than by the JVM.

(In a quick standalone test, I also found a case where it didn't happen: calling a record's accessor on a `null` from a map lookup kept its trace every time, 300,000 times in a row. Whether it kicks in depends on how the JIT compiled that exact spot, which is another reason not to count on either behavior.)

## A smaller one: debug logs that aren't free

While I was at it, I measured what disabled debug logging costs, with the level set to INFO:

```
                                                    time per call   allocated per call
no log call at all                                          2.2 ns              0 B
log.debug("order {}", order)                                2.4 ns              0 B
log.debug("order " + order)                               153   ns          1,695 B
log.debug("order {}", toJson(order))                      342   ns            869 B
if (log.isDebugEnabled()) log.debug(..., toJson(order))     2.4 ns              0 B
log.atDebug().addArgument(() -> toJson(order)).log()        2.5 ns              0 B
```

The `{}` placeholder only delays **formatting the message**. In `log.debug("order {}", toJson(order))`, `toJson` still runs on every call, before `debug()` even gets to check the level. The fix is the lazy form: a supplier in SLF4J 2's fluent API, or an `isDebugEnabled()` check.

To be fair about the size of this: 342 ns is nothing for a line logged once per request. It matters inside loops over thousands of items, or on code paths called millions of times. (The numbers are from a simple timing loop with warm-up, not a proper benchmark tool, so read them as an order of magnitude.)

## What to do with this

```
setup                          slow log reader            WARN storm            at shutdown
synchronous                    app slows to log speed     app slows             nothing lost
AsyncAppender, defaults        INFO dropped silently      app slows             queue small, little lost
AsyncAppender, neverBlock      everything dropped         WARN dropped          queue small, little lost
big queue, no discarding       fine, until it's full      fine, until full      backlog lost after 1 s
big queue + long flush         fine, until it's full      fine, until full      slow shutdown
```

There's no free option, so the useful thing is to **choose**, and to **know** when it's happening:

- **Know your log rate.** Lines per second × bytes per line, compared with what the collector can take. At 1,000 requests per second, one 126-byte INFO line per request is 126 KB/s; ten per request is over 1 MB/s.
- **Log less on the hot path.** One line per request that says what happened is usually enough; ten lines per request mostly guarantee that the log pipeline becomes a bottleneck under load.
- **Decide what may be dropped.** Logback's defaults (drop INFO, block on WARN/ERROR) are reasonable, if you know that's what they do. `neverBlock` is reasonable too, if you're fine with losing errors in exchange for never slowing down.
- **Count what you log, and compare.** Spring Boot's Micrometer metrics include `logback.events` by level, counted when the event is logged, before any appender. Comparing that with what arrives in the log backend is the only way to see the gaps.
- **Give the queue time to drain on shutdown**, within the platform's grace period, or accept that the last seconds may be lost.
- **Run with `-XX:-OmitStackTraceInFastThrow`** if you rely on stack traces in logs, and handle repeated errors yourself.

## The checklist

- [ ] You know whether your logging is synchronous or async, and what happens when the output is slow
- [ ] If you use `AsyncAppender`, you know its `queueSize`, `discardingThreshold`, `neverBlock` and `maxFlushTime`, and chose them
- [ ] The log rate at peak traffic has been compared with what the log pipeline can take
- [ ] Log events are counted by level (`logback.events`), so gaps between logged and received lines can be found
- [ ] The shutdown grace period leaves time for the log queue to drain
- [ ] The JVM runs with `-XX:-OmitStackTraceInFastThrow`, or everyone knows why a bare `NullPointerException` might appear
- [ ] Expensive debug arguments use the lazy form (`addArgument(() -> ...)`) or `isDebugEnabled()`
