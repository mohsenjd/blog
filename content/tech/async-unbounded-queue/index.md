---
title: "@Async Never Said No: 9,000 Queued Emails and a 58-Second Wait"
date: 2026-12-14T00:02:00Z
draft: false
slug: async-unbounded-queue
description: "Spring Boot's default @Async executor has 8 threads and a queue with no limit. Sending 300 emails per second to a method that handles 150 queued 9,000 of them in a minute, with a 58-second wait at the end, a growing heap and no error. Setting max-size did nothing, setting only queue-capacity let the threads grow to 56 instead, and on shutdown, 3,427 queued emails were dropped with one INFO log line."
topics: ["java", "performance"]
tags: ["spring-boot", "async", "executor", "concurrency", "virtual-threads", "backpressure"]
related: ["virtual-threads-surprises", "scheduled-jobs-run-late", "graceful-shutdown-dropped-requests", "cacheable-surprises", "parallel-stream-common-pool", "completablefuture-timeouts", "overload-queue-or-reject", "async-default-executor-lookup"]
tested_with: ["JDK 25", "Spring Boot 3.5"]
results:
  - value: "58 s"
    label: "wait for an @Async email after 60 s of overload"
  - value: "0 errors"
    label: "while 9,000 tasks piled up in the queue"
  - value: "3,427"
    label: "queued emails dropped on shutdown, with one INFO line"
---

> **TL;DR:** I called an `@Async` method that "sends an email" (50 ms of work, with a 10 KB body) **300 times per second**, using Spring Boot 3.5's **default executor**: **8 threads** and a **queue with no limit**. It can handle about 150 per second, so the queue grew by 150 every second. After one minute, **8,967 emails** were waiting, each one waited **29 seconds** on average and up to **58** before it was sent, the heap grew from 15 to 96 MB, and nothing reported an error. Setting **`max-size=50`** did nothing (the pool only grows when the queue is full, and it never is). Setting only **`queue-capacity=100`** made the thread count grow instead: **56 threads** at 1,000 calls per second. Bounding both rejected **49%** of the emails with an exception; the **caller-runs** policy sent all of them, by making the caller do the work itself for 29 of the 30 seconds. On shutdown, Spring waited **30 seconds** for the queue, then dropped the remaining **3,427 emails**, with nothing louder than an INFO log line.

`@Async` is the easiest way to move work off the request thread in Spring:

```java
@Async
public void sendConfirmation(Email email) {
    mailClient.send(email);
}
```

The caller returns immediately, and the email is sent "in the background". The question is what's behind that background when work arrives faster than it can be done. The answer, by default, is a queue that never says no.

## The setup

- **JDK 25**, **Spring Boot 3.5**, `@EnableAsync`, on a laptop. No web server: a loop in the app calls the `@Async` method at a fixed rate.
- The `@Async` method sleeps **50 ms** (a slow mail server, an HTTP call) and records how long it took from the call to the end of the work.
- Each call passes a 10 KB email body, so queued tasks take up memory the way real ones do.
- **300 calls per second** for 60 seconds, unless noted. With 8 threads, the executor can handle about **150 per second** (8 ÷ 0.053 s).
- Every 5 seconds: tasks submitted and done, queue length, pool threads, latency (median and worst) for the tasks that finished in those 5 seconds, and heap in use after a GC.

## 1. The default executor: 8 threads, a queue with no end

Spring Boot creates the executor that `@Async` uses (`applicationTaskExecutor`) with these defaults:

```text
ThreadPoolTaskExecutor core=8 max=2147483647 queueCapacity=2147483647
```

8 core threads, and a queue capacity of `Integer.MAX_VALUE`. Here's what that did:

| Time | Submitted | Done | Queue | Wait (median) | Wait (worst) | Heap |
|---:|---:|---:|---:|---:|---:|---:|
| 5 s | 1,503 | 746 | 750 | 1.3 s | 2.5 s | 15 MB |
| 20 s | 6,026 | 3,003 | 3,015 | 8.8 s | 10.1 s | 37 MB |
| 40 s | 12,052 | 6,012 | 6,032 | 18.9 s | 20.1 s | 66 MB |
| 60 s | 18,000 | 9,026 | **8,967** | **28.9 s** | 30.2 s | **96 MB** |
| *load stops* | | | | | | |
| 90 s | 18,000 | 13,527 | 4,464 | 44.1 s | 45.3 s | 51 MB |
| 115 s | 18,000 | 17,275 | 717 | **56.7 s** | **57.9 s** | 14 MB |

{{< bars title="Emails waiting in the @Async queue" unit="" note="300 calls/s for 60 s, then none. 8 threads handle about 150/s." >}}
after 20 s | 3015 | 3,015
after 40 s | 6032 | 6,032
after 60 s | 8967 | 8,967
30 s after the load stopped | 4464 | 4,464
{{< /bars >}}

The caller never noticed: every one of the 18,000 calls returned immediately (0.3 seconds in total spent in the calls, over the whole minute). No exception, no warning in the log. The only signs were a queue nobody was watching, and a heap that grew by about 1.4 MB per second, the size of the emails waiting in it.

The executor kept going at its own pace of 150 per second, so after the load stopped it needed **another 60 seconds** to drain the queue. The last emails were sent **58 seconds** after the code that called `sendConfirmation` had returned "success" to its own caller.

With a 10 KB body, a minute of overload cost 90 MB of heap. With bigger payloads, a longer spike, or a slower mail server, the same queue ends with an `OutOfMemoryError`, and every queued email is lost with it.

## 2. `max-size` does nothing with an unbounded queue

The obvious fix is more threads, so I set:

```properties
spring.task.execution.pool.max-size=50
```

| `max-size=50`, queue unbounded | Threads | Queue at 30 s | Worst wait |
|---|---:|---:|---:|
| Result | **8** | 4,486 | 15.1 s |

Still 8 threads. This is how `ThreadPoolExecutor` works, not a Spring bug: it adds threads above the core size **only when the queue is full**. An unbounded queue is never full, so `max-size` is never used. Nothing warns you about the combination.

## 3. `queue-capacity` alone: now the threads have no limit

So I bounded the queue instead, and left `max-size` at its default:

```properties
spring.task.execution.pool.queue-capacity=100
```

| `queue-capacity=100`, `max-size` default | Threads | Wait (median) | Rejected |
|---|---:|---:|---:|
| 300 calls/s | 17 | 53 ms | 0 |
| 1,000 calls/s | **56** | 52 ms | 0 |

Every email was sent within about 50 ms, which looks perfect. But the maximum pool size is still `Integer.MAX_VALUE`, so as soon as the queue holds 100 tasks, the executor starts a new thread for each extra one. At 1,000 calls per second it ran 56 threads; with a mail server that slows down to 5 seconds per email, the same configuration would try to run thousands. The limit moved from the queue to the thread count.

## 4. Bounding both: something has to give

To really limit the work in progress, both need a limit. With 8 threads and a queue of 100, the executor can't keep up with 300 calls per second, and the question becomes what happens to the extra calls. `ThreadPoolTaskExecutor` decides with its rejection policy:

| 8 threads, queue of 100 | Sent | Rejected | Wait (median) | Caller blocked |
|---|---:|---:|---:|---:|
| Default policy (abort) | 4,592 | **4,408** (49%) | 718 ms | 0.3 s of 30 |
| Caller runs | **5,117** | **0** | 696 ms | **29.3 s of 30** |

{{< bars title="What happened to 9,000 calls in 30 s, 8 threads and a queue of 100" unit="" >}}
abort: sent | 4592 | 4,592
abort: rejected | 4408 | 4,408
*caller runs: sent | 5117 | 5,117
{{< /bars >}}

**Abort** (the default) throws a `TaskRejectedException` from the `@Async` call itself, so the caller finds out immediately and can decide what to do: return an error, store the email in a table to send later, or drop it on purpose. Latency stayed bounded at about 0.7 s (100 queued tasks ÷ 150 per second).

**Caller runs** doesn't reject anything: when the queue is full, the thread that called the `@Async` method runs the task itself. That's backpressure: my producer loop spent 29.3 of its 30 seconds sending emails, so it could only make 171 calls per second instead of 300. In a web app, that caller is a request thread, so the request that triggered the email would wait for it, and the requests behind it would slow down too. It doesn't need a property, just a customizer:

```java
@Bean
ThreadPoolTaskExecutorCustomizer callerRuns() {
    return executor -> executor.setRejectedExecutionHandler(new ThreadPoolExecutor.CallerRunsPolicy());
}
```

Neither is free, and that's the point: when work arrives faster than it can be done, **something** has to give. With the default executor, what gives is memory and latency, slowly, where nobody is looking.

## 5. Virtual threads: no queue, no limit

With `spring.threads.virtual.enabled=true`, Spring Boot uses a `SimpleAsyncTaskExecutor` instead, which starts a **new virtual thread for every task**:

| Virtual threads | Threads started | Wait (median) | Achieved rate |
|---|---:|---:|---:|
| No limit (default) | 9,000 (one per task) | 50 ms | 300/s |
| `spring.task.execution.simple.concurrency-limit=8` | one per task, 8 at a time | 54 ms | **148/s** (caller blocked 20.1 of the first 20 s) |

Without a limit, there's no queue and nothing waits: every email started immediately, about 15 at a time on average (300 per second × 50 ms). That's fine for sleeping, and it moves the problem to whatever the task calls. With a real mail server, HTTP client or connection pool behind it, 300 concurrent calls per second turn into a flood on that dependency instead of a queue in the app (I wrote about [what that does to a connection pool](/tech/virtual-threads-surprises/)).

With a concurrency limit, the executor blocks the caller until a slot is free: the same backpressure as caller-runs, without the queue.

## 6. Shutdown: 30 seconds, then the rest is dropped

What happens to queued tasks when the app stops? I queued tasks, waited half a second, and closed the application context, the same as a SIGTERM:

| Queued at close | Settings | Close took | Never ran |
|---:|---|---:|---:|
| 1,920 | defaults | 12.9 s | **0** |
| 7,920 | defaults | **30.0 s** | **3,427** (and 8 interrupted mid-task) |
| 1,920 | `await-termination=true`, period 5 s | 5.0 s | 1,168 at close |

In current Spring versions, the executor takes part in the application's shutdown: closing the context waits for the queue to drain. With 1,920 queued emails, that took 12.9 seconds and every one was sent. But it waits for at most the **shutdown phase timeout**, 30 seconds by default (`spring.lifecycle.timeout-per-shutdown-phase`). With 7,920 queued, it stopped after 30 seconds, **3,427** emails were never sent, and 8 were interrupted in the middle. The only trace in the log, at INFO level:

```text
INFO o.s.c.support.DefaultLifecycleProcessor : Shutdown phase 1073741823 ends with 1 bean still running after timeout of 30000ms: [applicationTaskExecutor]
```

No count, no warning, no list of what was lost. With `await-termination-period=5s`, `close()` returned after 5 seconds with 1,168 tasks not started, and then 449 of them still ran over the next 3 seconds, after the application context had already closed, when the beans they use may already be shut down.

In Kubernetes, the pod also gets a SIGKILL after `terminationGracePeriodSeconds` (30 s by default), so a long queue at deploy time is lost no matter what Spring is waiting for. Anything in an in-memory queue is gone when the process is. For work that must happen, like a confirmation email for a real order, that's the strongest argument for a table or a message broker instead of `@Async`: write it down in the same transaction as the order, and send it from there.

## 7. Two more ways `@Async` fails quietly

| What I did | What happened |
|---|---|
| A `void` `@Async` method threw an exception | The caller returned normally. Spring logged it at ERROR (`SimpleAsyncUncaughtExceptionHandler`), and that's all. |
| A `CompletableFuture` `@Async` method threw | The exception was stored in the future (`isCompletedExceptionally() == true`). If nobody calls `get()` or `join()` or adds a callback, it's never seen. |
| A method in the same class called its own `@Async` method twice | Both calls ran **synchronously** on the caller's thread: 109 ms for two 50 ms sends. Calls inside the same object skip the proxy, so `@Async` doesn't apply. |

> [!NOTE] Not measured
> I didn't test a real mail server or HTTP client behind the tasks, `@Async` methods that use database connections (where the pool becomes the limit), retries inside tasks, or memory pressure severe enough to cause an `OutOfMemoryError`. The 10 KB payload was an example; the heap grows with whatever the queued tasks hold on to.

## The results

| Configuration (300 calls/s, 150/s capacity) | Outcome |
|---|---|
| Default: 8 threads, unbounded queue | Queue 8,967 after 60 s, worst wait **58 s**, heap +81 MB, **no errors** |
| `max-size=50`, queue unbounded | Still **8 threads**, same growth |
| `queue-capacity=100` only | Threads grew to 17 (56 at 1,000/s), no bound |
| 8 threads, queue 100, abort | **49% rejected** with `TaskRejectedException`, waits ≤ 0.75 s |
| 8 threads, queue 100, caller runs | 0 rejected, caller busy **29.3 of 30 s**, 171 calls/s |
| Virtual threads | One thread per task, no queue, no limit |
| Virtual threads, concurrency limit 8 | Caller blocked, 148 calls/s |
| Shutdown with 7,920 queued | Waited 30 s, **3,427 never ran**, one INFO line |

## The checklist

- [ ] `@Async` uses an executor with a bounded queue **and** a bounded `max-size`; setting only one of them doesn't bound anything
- [ ] The rejection policy is chosen on purpose: abort (and handle `TaskRejectedException`), or caller-runs (and accept that callers slow down)
- [ ] With virtual threads, `spring.task.execution.simple.concurrency-limit` is set, or whatever the tasks call has its own limit
- [ ] Queue length and active threads are monitored (`executor.queued` and `executor.active` with Micrometer), with an alert on queue growth
- [ ] Work that must not be lost (emails, notifications, follow-up updates) is stored in a table or a broker, not only in an in-memory queue
- [ ] `spring.lifecycle.timeout-per-shutdown-phase` and the platform's grace period fit the longest queue you're willing to drain on shutdown
- [ ] `void` `@Async` methods have an `AsyncUncaughtExceptionHandler` that counts failures, not just logs them
- [ ] Every `CompletableFuture` returned by an `@Async` method is either joined or has an error callback
- [ ] `@Async` methods are called from another bean, never from the same class
