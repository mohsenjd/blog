---
title: "The Timeout Fired, the Work Kept Going: CompletableFuture Timeouts in Java, Measured"
date: 2026-12-19T00:04:00Z
draft: false
slug: completablefuture-timeouts
description: "I gave a 5-second job a 1-second timeout in six different ways on JDK 25. orTimeout, completeOnTimeout and cancel(true) on a CompletableFuture all returned control after 1 s, and the job ran for the full 5 s every time. A plain Future's cancel(true) interrupted it at 1 s. During a 3-second slowdown, abandoned jobs made 86 requests time out instead of 50. With HttpClient, orTimeout left the request running and the whole 4 MB response was still sent."
topics: ["java", "performance"]
tags: ["java", "concurrency", "completablefuture", "timeouts", "httpclient"]
related: ["async-unbounded-queue", "database-query-timeouts", "apache-httpclient-defaults", "jdk-httpclient-timeouts", "swallowed-interrupted-exception"]
tested_with: ["JDK 25"]
results:
  - value: "1 s vs 5 s"
    label: "orTimeout: when the caller gave up vs when the job stopped"
  - value: "86 vs 50"
    label: "timeouts in a 3 s slowdown: orTimeout vs Future.cancel(true)"
  - value: "4 MB"
    label: "response still sent after HttpClient + orTimeout"
---

> **TL;DR:** On JDK 25, I gave a **5-second** job a **1-second** timeout in six different ways. With **`CompletableFuture`**, `orTimeout`, `completeOnTimeout` and `cancel(true)` all handed control back after 1 s, and the job **kept running for the full 5 s** every time. `cancel(true)` returned `true` and didn't interrupt anything. A plain **`Future` from an `ExecutorService`** was different: `cancel(true)` **interrupted** the job at 1 s. That only works if the job reacts to interrupts; a CPU loop that never checks kept going. Under load it adds up. During a 3-second slowdown on a 10-thread pool, abandoned jobs kept the threads busy and **86** requests timed out, compared with **50** when they were cancelled. With **`HttpClient`**, `orTimeout` left the request open, and the server still sent the **whole 4 MB** response. `cancel(true)` and `HttpRequest.timeout()` did close the connection.

"Give it a timeout" usually means the caller stops waiting. Whether the work stops too is a separate question, and with `CompletableFuture` the answer is usually no. That's fine when the work is cheap. It isn't when the work holds a thread, a connection or a database query, because the next request needs those too.

## The setup

- **JDK 25**, plain Java, no frameworks.
- A job that takes **5 seconds** (`Thread.sleep(5000)`, which reacts to interrupts) and prints whether it **finished** or was **interrupted**, and when.
- A fixed thread pool, and a timeout of **1 second** in every case.
- For HttpClient: a local `com.sun.net.httpserver` server on a random port whose handler waits 5 s and then writes a 4 MB response.

## 1. Six ways to time out a 5-second job

| How the timeout is set | Caller got control | The job |
|---|---|---|
| `supplyAsync(...).orTimeout(1, SECONDS)` | 1.01 s, `TimeoutException` | **finished at 5.01 s** |
| `supplyAsync(...)`, `get(1, SECONDS)`, then `cancel(true)` | 1.01 s, `cancel` returned `true` | **finished at 5.01 s** |
| `supplyAsync(...).completeOnTimeout("fallback", 1, SECONDS)` | 1.00 s, `"fallback"` | **finished at 5.01 s** |
| `executor.submit(...)`, `get(1, SECONDS)`, then `cancel(true)` | 1.01 s | **interrupted at 1.01 s** |
| same, but the job is a CPU loop | 1.00 s | **finished at 3.00 s** (its full length), interrupt flag set |
| `supplyAsync(...).thenApply(...).orTimeout(1, SECONDS)` | 1.01 s | **finished at 5.01 s**; `thenApply` never ran |

The first three are all **`CompletableFuture`**. A `CompletableFuture` doesn't know which thread is computing its value. It's just a result that someone will fill in later. `orTimeout` and `completeOnTimeout` fill it in first, with an exception or a fallback. `cancel(true)` fills it in with a `CancellationException`, and the JDK documentation says the `mayInterruptIfRunning` argument "has no effect" for this class. `isCancelled()` returned `true`, while the job carried on sleeping in its thread.

**`Future` from `ExecutorService.submit`** is tied to the task running in the pool, so `cancel(true)` interrupts that thread. `Thread.sleep` threw `InterruptedException` immediately, at 1.01 s. Blocking calls that respond to interrupts behave the same way.

The **CPU loop** shows the limit of that. Interrupting a thread only sets a flag. The loop never checked it, so it ran its full 3 seconds and finished with `isInterrupted() = true`. Cancellation only works if the code checks for it, or calls something that does.

The last row matters for chains. When the timeout is at the end, `thenApply` never ran, but the stage before it still did its full 5 seconds. If that stage writes to a database or calls another service, the write still happens, and the caller has already been told it failed.

## 2. What abandoned jobs do to a busy pool

One job running too long wastes one thread. A short slowdown in a dependency makes every request do it at the same time.

The test:

- A pool of **10 threads**, **20 requests per second** for 15 s (300 requests), and a **1-second** timeout on each.
- Normally a job takes **100 ms**. Any job **started between t = 2 s and t = 5 s takes 5 s**, as if a dependency was slow for 3 seconds and then recovered.
- Two versions: `supplyAsync(...).orTimeout(...)`, and `submit(...)` + `get(1, SECONDS)` + `cancel(true)` on timeout.

{{< bars title="Requests that timed out, 3-second slowdown, 300 requests" unit="" >}}
CompletableFuture + orTimeout | 86
Future + cancel(true) | 50
{{< /bars >}}

| | `orTimeout` | `Future.cancel(true)` |
|---|---|---|
| Requests timed out | **86** | **50** |
| Jobs started | 229 of 300 | 300 of 300 |
| Jobs interrupted | 0 | 50 |
| Longest queue | **91** | 11 |
| Time threads spent busy | **72–73 s** | 56 s |
| First request after the slowdown began that succeeded | sent at **6.3 s** | sent at **4.5 s** |

The numbers were the same in all 3 runs.

With **`orTimeout`**, every job started during the slowdown held its thread for the full 5 seconds. Within half a second all 10 threads were stuck, and new requests waited in a queue that grew to 91. The dependency recovered at 5 s, but the pool didn't. The threads were still busy with jobs nobody was waiting for, the last of them until almost 10 s. The first request after the slowdown began that succeeded was sent at **6.3 s**, more than a second after the dependency was fine again.

With **`cancel(true)`**, each slow job was interrupted after 1 s and its thread went back to the pool. The queue never got longer than 11. A request sent at 4.5 s already succeeded: it waited in the queue briefly, started after 5 s, and took the normal 100 ms.

> [!NOTE] One thing CompletableFuture does get right
> Only 229 of the 300 jobs started in the `orTimeout` version. A `supplyAsync` task checks whether its future is already completed before it runs, so a request that timed out **while still in the queue** never ran at all. That saved 71 jobs. It doesn't help a job that's already running.

## 3. HttpClient: which timeouts close the connection

The same question for `java.net.http.HttpClient`, where the "job" is a request to a server that takes 5 s to answer. On the server side I recorded whether writing the 4 MB response worked (the client was still reading) or failed (the client had closed the connection).

| Client side | Client got control | Server, at 5 s |
|---|---|---|
| `sendAsync(...).orTimeout(1, SECONDS)` | 1.01 s, `TimeoutException` | **whole 4 MB response written** |
| `sendAsync(...)`, `get(1, SECONDS)`, then `cancel(true)` | 1.00 s | write **failed**: client gone |
| `HttpRequest.newBuilder(uri).timeout(Duration.ofSeconds(1))` | 1.00 s, `HttpTimeoutException` | write **failed**: client gone |

With `orTimeout`, the caller moved on, but the HttpClient kept the request open and accepted all 4 MB of a response nobody would use. `cancel(true)` on the future returned by `sendAsync` did close the connection (the HttpClient's own future handles cancellation, unlike a plain `CompletableFuture`). The request's own `timeout()` did too, with a clearer exception.

In all three cases, the **server** still did its full 5 seconds of work. It only found out the client was gone when it tried to write. A timeout on the client never stops work that already reached the server. That needs a timeout on the server side too, such as a [query timeout on the database](/tech/database-query-timeouts/).

## The results

| What I measured | Result |
|---|---|
| `orTimeout`, `completeOnTimeout`, `CompletableFuture.cancel(true)` | job ran the full **5 s** each time |
| `Future.cancel(true)` from `ExecutorService` | job **interrupted at 1 s** |
| `Future.cancel(true)`, CPU loop with no interrupt check | job ran its full 3 s |
| 3 s slowdown, 10 threads: timed-out requests | **86** (`orTimeout`) vs **50** (`cancel(true)`) |
| Longest queue | **91** vs **11** |
| HttpClient + `orTimeout` | full **4 MB** response still sent |
| HttpClient + `cancel(true)` or `HttpRequest.timeout()` | connection closed at 1 s |

## What I'd do

- **Put the timeout where the work happens**, not only around it: `HttpRequest.timeout()` on HTTP calls, a query timeout on database calls, a timeout on whatever client library does the waiting. Then the work itself stops, and `orTimeout` is just a safety net.
- **Use `orTimeout` and `completeOnTimeout` knowing what they do.** They decide how long the **caller** waits. Nothing else changes.
- **Don't rely on `CompletableFuture.cancel(true)` to stop anything.** If you need to interrupt the work, submit it to an `ExecutorService` and cancel the `Future`, or use the cancellation built into the client.
- **Make long jobs react to interrupts.** Check `Thread.currentThread().isInterrupted()` in loops, and don't catch and ignore `InterruptedException`.
- **Watch for writes after a timeout.** A stage that timed out for the caller can still commit. Make sure retrying it is safe.

> [!NOTE] Not measured
> I didn't test structured concurrency (`StructuredTaskScope`, still a preview API in JDK 25), virtual threads as the pool, Spring's `@Async` with timeouts, Reactor or RxJava timeouts, or HTTP/2. The server in the HttpClient test was local, so it found out the client was gone right away. Across a real network, with a proxy in between, it can take longer.

## The checklist

- [ ] For each timeout in the code: does it stop the work, or only the waiting?
- [ ] Do HTTP and database calls have their own timeouts, not just `orTimeout` around them?
- [ ] Is `CompletableFuture.cancel(true)` used anywhere with the expectation that it interrupts?
- [ ] Do long-running jobs check for interrupts?
- [ ] If a timed-out operation still completes, is that harmless?

Related: an executor with a queue that never fills up has its own problems, in [the async queue that grew without limit](/tech/async-unbounded-queue/). For HTTP clients, the defaults that matter most are in [Apache HttpClient defaults](/tech/apache-httpclient-defaults/).
