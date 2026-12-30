---
title: "Virtual Threads: 5 Surprises Before You Flip the Switch"
date: 2026-11-30T00:02:00Z
draft: false
slug: virtual-threads-surprises
description: "Virtual threads made 10,000 blocking tasks 39x faster in my tests, then made 81% of database requests fail. Five experiments on JDK 23 and 25: what they speed up, what they don't, the synchronized trap that JDK 24 fixed, ThreadLocal caches, and the connection pool that stops protecting you."
topics: ["java", "performance"]
tags: ["virtual-threads", "concurrency", "hikaricp"]
related: ["db-locks-during-http-calls", "apache-httpclient-defaults", "load-testing-pitfalls", "second-instance-surprises", "oomkilled-but-the-heap-was-fine", "request-id-lost-in-logs", "reading-thread-dumps", "scheduled-jobs-run-late", "async-unbounded-queue", "parallel-stream-common-pool", "threadlocal-leaks-in-thread-pools", "async-default-executor-lookup", "scopedvalue-vs-threadlocal"]
tested_with: ["JDK 25", "JDK 23"]
results:
  - value: "39×"
    label: "faster for 10,000 blocking tasks"
  - value: "81%"
    label: "of database requests failed"
---

> **TL;DR:** Virtual threads make *waiting* cheap, so code that blocks on I/O can run with huge concurrency. They don't make CPU work faster. On JDK 21 to 23, blocking inside `synchronized` can stall them completely (fixed in JDK 24). `ThreadLocal` caches stop caching. And the biggest one: your old thread pool was secretly limiting how hard you hit the database. Remove it, and you need to put a limit back on purpose.

Virtual threads are one of the nicest additions to Java in years. You switch an executor, or set one property in Spring Boot, and suddenly you can run thousands of blocking tasks at once without async callbacks or reactive code.

It really is almost that simple. *Almost.* I wanted to know where the "almost" is, so I ran a set of small experiments. Everything below comes from real runs on an 8-core Apple M3 laptop, on **JDK 25** and, for the before/after comparison, **JDK 23**.

## A one-minute mental model

A normal Java thread (a *platform thread*) is a real operating-system thread. It's expensive: each one reserves memory for its stack, and a few thousand of them is about as far as you can comfortably go. So we've always used **thread pools**: a fixed number of threads taking turns on a queue of tasks.

A **virtual thread** is a lightweight thread managed by the JVM. When it blocks, for example waiting for an HTTP response, a database query or a `sleep`, the JVM **unmounts** it and lets the underlying platform thread (called the *carrier*) run another virtual thread. By default there's one carrier per CPU core, so 8 on my laptop.

So the whole trick is this: **a blocked virtual thread doesn't hold on to a real thread.** Keep that in mind, because every surprise below follows from it.

Using them is a one-line change:

```java
try (var executor = Executors.newVirtualThreadPerTaskExecutor()) {
    for (Order order : orders) {
        executor.submit(() -> sendConfirmation(order));
    }
}
```

In Spring Boot 3.2 and later, `spring.threads.virtual.enabled=true` runs request handling and `@Async` tasks on virtual threads.

## 1. They're amazing at waiting

The first experiment is the one virtual threads were made for: **10,000 tasks that each block for 100 ms**, like a slow HTTP call to fetch a book cover.

```java
static void fetchBookCover() throws InterruptedException {
    Thread.sleep(100);   // stands in for a slow HTTP or database call
}
```

```
10,000 blocking tasks (100 ms each)
  platform pool of 200 : 5207 ms
  virtual threads      : 134 ms
```

With 200 platform threads, the tasks go through in 50 rounds of 200, so it takes about 5 seconds. With virtual threads, all 10,000 wait *at the same time*, so it takes about as long as one task: **39 times faster**, with no async code at all.

## 2. They don't make CPU work faster

Now the same comparison with **CPU-heavy tasks**, hashing a block of data over and over. Three runs each:

```
64 CPU-bound tasks
  platform pool of 8   : 872 ms    868 ms    885 ms
  virtual threads      : 927 ms    917 ms    978 ms
```

No gain at all. Virtual threads were slightly *slower* every time.

That makes sense with the mental model: a virtual thread only gets out of the way when it **blocks**. A task that's busy calculating never blocks, so it keeps its carrier until it's done, and there are still only 8 carriers for 8 cores. You can't get more than 8 cores of work out of 8 cores.

**The rule:** virtual threads help when tasks spend their time **waiting**. For CPU-bound work, a normal pool sized to your cores is just as good.

## 3. `synchronized` could freeze them (before JDK 24)

This one is the famous trap, and it's a great example of why the JDK version matters.

Here, 1,000 virtual threads each refresh **their own** cache object. There's no contention at all, since every thread has its own lock. Inside the lock, each one waits 100 ms:

```java
static class Cache {
    final ReentrantLock lock = new ReentrantLock();

    synchronized void refreshSync() {
        sleep100ms();
    }

    void refreshLock() {
        lock.lock();
        try { sleep100ms(); } finally { lock.unlock(); }
    }
}
```

On **JDK 23**:

```
java 23, 1000 virtual threads, 100 ms sleep inside a lock
  synchronized  : 12939 ms
  ReentrantLock : 109 ms
```

On **JDK 25**, the exact same code:

```
java 25, 1000 virtual threads, 100 ms sleep inside a lock
  synchronized  : 111 ms
  ReentrantLock : 106 ms
```

**120 times slower on JDK 23**, and only with `synchronized`.

Here's what happened. Up to JDK 23, a virtual thread that blocks **inside a `synchronized` block** can't be unmounted. It's **pinned** to its carrier, so the carrier sits there doing nothing. With 8 carriers, only 8 threads can make progress at a time: 1,000 ÷ 8 × 100 ms = 12.5 seconds, which is almost exactly what I measured. All the benefit of virtual threads, gone, without a single error or warning.

JDK 23 can tell you about it if you ask, with `-Djdk.tracePinnedThreads=short`. Here's its output for a smaller version of the same test:

```
VirtualThread[#20]/runnable@ForkJoinPool-1-worker-1 reason:MONITOR
    PinTrace$Cache.refresh(PinTrace.java:2) <== monitors:1
```

**JDK 24 fixed this** (JEP 491), and that flag no longer exists: on JDK 25 it's silently ignored. But a few rarer cases still pin, like blocking while inside native code. To find those on JDK 24 and later, use Java Flight Recorder's **`jdk.VirtualThreadPinned`** event.

**The rules:**

- If you're on **JDK 21 to 23**, avoid blocking (I/O, `sleep`, waiting on a lock) inside `synchronized`, in your code *and* in the libraries you call. Use `ReentrantLock` instead, or better, upgrade.
- On **JDK 24 and later**, `synchronized` is fine. Check for pinning with JFR if things are mysteriously slow.

## 4. `ThreadLocal` caches stop caching

A classic trick for expensive objects is to keep one per thread in a `ThreadLocal`, so it gets reused for every task that thread runs: a buffer, a formatter, a parser.

```java
static final ThreadLocal<byte[]> BUFFER =
        ThreadLocal.withInitial(() -> new byte[64 * 1024]);

static void renderPage() {
    byte[] buf = BUFFER.get();
    // ... use the buffer
}
```

I ran 10,000 tasks and counted how many buffers got created:

```
10,000 tasks, 64 KB ThreadLocal buffer
  platform pool of 8  : 8 buffers created (512 KB allocated)
  virtual threads     : 10,000 buffers created (640,000 KB allocated)
```

With a pool of 8 threads, 8 buffers are reused 10,000 times. But a virtual thread usually runs **one task and then ends**, so every task gets a fresh thread, a fresh `ThreadLocal`, and a fresh 64 KB buffer: **625 MB allocated** instead of half a megabyte. The cache never gets a single hit. It still *works*, it's just pure overhead now, and lots of extra garbage.

**The rules:**

- Don't use `ThreadLocal` as a cache for expensive objects with virtual threads. Use a shared, thread-safe object (like `DateTimeFormatter`), a real object pool, or just create the object when you need it, if it's cheap.
- `ThreadLocal` for **per-request context** (like the current user or a trace ID) is still fine. That's data that *should* be per task.

## 5. Your thread pool was protecting your database

This is the surprise I think matters most in real services, and it's the easiest to miss.

I set up a **real HikariCP 6.3 connection pool** with **10 connections** and a 1-second wait limit (`connectionTimeout`). Behind it is a fake database where every query takes 50 ms. Only the database is fake. The pool is the real library, behaving exactly as it would in a service.

Then I sent **1,000 requests**, each doing one query, in three different ways. I ran each twice and both runs were similar. Here's the first:

```
platform pool 50           ok=  957  errors=  43  total= 5,186 ms
virtual threads            ok=  189  errors= 811  total= 1,063 ms
virtual threads + semaphore 10 ok=1,000  errors=   0  total= 5,416 ms
```

And the error behind those failures:

```
java.sql.SQLTransientConnectionException: HikariPool-1 - Connection is not available,
request timed out after 1004ms (total=10, active=10, idle=0, waiting=842)
```

**81% of the requests failed** after switching to virtual threads. Nothing else changed.

Here's why. The database's capacity is fixed: 10 connections × 20 queries per second each = **200 queries per second**, however you call it.

- **Platform pool of 50:** only 50 requests run at a time, and the other 950 wait in the *executor's* queue, which has no timeout. Only 50 threads compete for 10 connections, and most of them get one within a second. Without anyone planning it, the thread pool was **limiting the load on the database**.
- **Virtual threads:** there's no pool any more, so all 1,000 start at once and **all 1,000 queue up for 10 connections**. The pool can only serve 200 in its 1-second wait limit, so the other 800 or so time out. `waiting=842` in the error message says exactly that.
- **Virtual threads + a semaphore of 10:** a `Semaphore` puts the limit back, so only 10 requests try for a connection at a time. Everything succeeds, and the total time is right at the real capacity: 1,000 ÷ 200 per second ≈ 5 seconds.

```java
private final Semaphore dbLimit = new Semaphore(10);

void findBook(String isbn) throws Exception {
    dbLimit.acquire();
    try {
        repository.findByIsbn(isbn);
    } finally {
        dbLimit.release();
    }
}
```

Notice what virtual threads did *not* change: the database still handles 200 queries per second. **They only change where the waiting happens.** The waiting used to be in the thread pool's queue, where it was invisible and harmless. Now it's in the connection pool, where it has a timeout and turns into errors.

**The rules:**

- **Find every limited resource** behind your code: connection pools, rate-limited APIs, a downstream service that can only take so much. Each one needs its own limit now that the thread pool is gone.
- Use a **`Semaphore`** (or a bulkhead from a resilience library) sized to that resource.
- Decide what *should* happen when it's full. `acquire()` waits forever, which hides overload. `tryAcquire(timeout)` lets you **fail fast** with a clear error, which is often better for users than a slow timeout deep inside the pool.
- **Load test before and after the switch.** This problem only shows up under concurrency. With a light load, both versions look exactly the same.

## So, should you use them?

Yes, for the right kind of work, they're genuinely great. A service that mostly waits on HTTP calls and databases can handle far more concurrent requests, with simple blocking code.

Just go in knowing what changes:

- [ ] The work is mostly **waiting on I/O**, not CPU
- [ ] You're on **JDK 24+**, or you've checked for blocking inside `synchronized`
- [ ] Pinning checked with JFR's **`jdk.VirtualThreadPinned`** event under load
- [ ] No `ThreadLocal` **caches** of expensive objects
- [ ] Every limited resource has its **own limit** (semaphore or bulkhead)
- [ ] A decision on what happens **when a limit is full**: wait or fail fast
- [ ] A **load test** before and after the switch

Virtual threads remove the cost of waiting. They don't remove the limits of the things you're waiting *for*, and the old thread pool was quietly enforcing those limits for you.
