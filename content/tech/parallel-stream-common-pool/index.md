---
title: "parallelStream() Made One Request 7× Faster and 20 Requests Slower: The Common Pool, Measured"
date: 2026-12-17T00:01:00Z
draft: false
slug: parallel-stream-common-pool
description: "I made 20 blocking 50 ms calls per request with parallelStream() and CompletableFuture.supplyAsync(). Alone, a request went from 1,073 ms to 161 ms. With 20 requests at once, parallelStream's slowest request took 4.8 s, worse than plain sequential code, supplyAsync took 2.2 s at the median, and an unrelated 1 ms task waited 2 seconds. All of them share one pool of 7 threads on 8 cores, and 1 thread on 2. Virtual threads: 53 ms."
topics: ["java", "performance"]
tags: ["concurrency", "forkjoinpool", "completablefuture", "streams", "virtual-threads"]
related: ["virtual-threads-surprises", "async-unbounded-queue", "request-id-lost-in-logs", "flaky-tests-in-ci"]
tested_with: ["JDK 25"]
results:
  - value: "1,073 → 161 ms"
    label: "one request, parallelStream() over 20 blocking calls"
  - value: "4.8 s"
    label: "slowest of 20 concurrent requests, worse than sequential"
  - value: "2 s"
    label: "wait for an unrelated 1 ms task on the busy common pool"
---

> **TL;DR:** A request that makes **20 blocking calls of 50 ms** each (prices from another service, say) takes about a second when done one by one. I tried making them concurrent with `parallelStream()` and with `CompletableFuture.supplyAsync()`, on JDK 25 with 8 cores. **Alone**, a request went from **1,073 ms** to **161 ms**: it looks like a clear win. With **20 requests at the same time**, `parallelStream()`'s slowest request took **4.8 s** and the whole batch took **longer than plain sequential code**; `supplyAsync()` took **2.2 s** at the median and **5.2 s** at worst; and an **unrelated 1 ms task** submitted with `supplyAsync()` waited **2 seconds** to run. Both use the JVM's single **common pool**: **7 threads** on 8 cores, **1** on 2. A dedicated executor or **virtual threads** brought it down to **212 ms** and **53 ms**.

`parallelStream()` and `CompletableFuture.supplyAsync(...)` without an executor are the two easiest ways to make something concurrent in Java. Neither asks where the threads come from. Both use the same place: `ForkJoinPool.commonPool()`, one pool per JVM, sized for CPU work, shared by every request and every library that uses it.

## The setup

- **JDK 25**, a laptop with **8 cores**, so the common pool has **7** threads (cores minus one).
- A "request" looks up 20 prices. Each lookup is a blocking call of **50 ms** (a `Thread.sleep`, standing in for an HTTP or database call).
- Five versions of the same request:

```java
ids.stream().mapToInt(this::price).sum();                                    // sequential
ids.parallelStream().mapToInt(this::price).sum();                            // parallelStream()
ids.stream().map(i -> supplyAsync(() -> price(i))).toList()                  // supplyAsync, common pool
   .stream().mapToInt(CompletableFuture::join).sum();
// supplyAsync(() -> price(i), pool)         with a fixed pool of 100 threads
// supplyAsync(() -> price(i), virtualThreads) with newVirtualThreadPerTaskExecutor()
```

## 1. One request: everything looks great

| Version | Time for one request |
|---|---:|
| Sequential | 1,073 ms |
| `parallelStream()` | **161 ms** |
| `supplyAsync()`, common pool | **164 ms** |
| `supplyAsync()`, own pool of 100 threads | 55 ms |
| `supplyAsync()`, virtual threads | 54 ms |

`parallelStream()` is a one-word change that made the request **6.7× faster**. 20 calls on 8 threads (the 7 pool threads plus the calling thread) is 3 rounds of 50 ms: about 150 ms. This is what a test or a quick try on a laptop shows, and why the change gets merged.

## 2. Twenty requests at once: worse than doing nothing

Now 20 request threads, each sending 5 requests one after the other, the way a web server handles 20 users at the same time:

| Version | Median request | Slowest request | Time for all 100 requests |
|---|---:|---:|---:|
| Sequential | 1,067 ms | 1,086 ms | 5.4 s |
| **`parallelStream()`** | 1,125 ms | **4,752 ms** | **9.3 s** |
| **`supplyAsync()`, common pool** | **2,229 ms** | **5,225 ms** | **15.4 s** |
| `supplyAsync()`, own pool of 100 | 212 ms | 218 ms | 1.1 s |
| `supplyAsync()`, virtual threads | **53 ms** | **56 ms** | **0.3 s** |

{{< bars title="Slowest of 100 requests, 20 at a time" unit=" ms" >}}
sequential | 1086
parallelStream() | 4752
supplyAsync, common pool | 5225
supplyAsync, own pool of 100 | 218
supplyAsync, virtual threads | 56
{{< /bars >}}

The same 7 threads now serve 20 requests:

- **`supplyAsync()` on the common pool**: 20 requests × 20 calls = 400 blocking calls at a time, on 7 threads, about **2.9 s** per round of requests. The request threads themselves just wait in `join()`. The whole batch took **15.4 s**, almost **3× longer than the sequential version**.
- **`parallelStream()`**: each request thread also does part of its own stream's work, so you'd expect it to be at least as fast as sequential. It wasn't: the median was no better than sequential, the slowest request took **4.8 s** instead of 1.1 s, and the whole batch took **9.3 s** instead of 5.4. Requests whose work was picked up by the shared threads had to wait for those threads to finish other requests' work first.

The pool of 100 threads gave 400 calls 100 threads: 4 rounds of 50 ms, **212 ms**. Virtual threads gave every call its own thread, so every request took one call's time: **53 ms**.

## 3. The task that had nothing to do with it

The common pool is shared with everything else in the JVM: other parts of the code, and libraries, that use `supplyAsync()`, `parallelStream()` or `CompletableFuture`'s other `...Async` methods without an executor. I submitted a trivial task, `supplyAsync(() -> 1)`, every 100 ms, first with the pool idle, then while the 20 requests were using it:

| Common pool | Time for a 1 ms task |
|---|---|
| Idle | 0, 0, 0, 0, 0 ms |
| **Busy with the 20 requests** | **1,862, 2,046, 2,058, 2,068, 2,029 ms** |

A task that takes no time at all waited **2 seconds** in the queue behind the blocking calls. Whatever else in the application uses the common pool slows down too, even though its own code didn't change.

## 4. The pool is smaller in a container

The common pool's size comes from the number of CPUs the JVM sees, minus one. In containers with CPU limits, that number is small. Same parallel stream of 20 calls, one request, with `-XX:ActiveProcessorCount`:

| CPUs | Common pool threads | `parallelStream()`, 20 × 50 ms |
|---:|---:|---:|
| 8 | 7 | 161 ms |
| 4 | 3 | 273 ms |
| **2** | **1** | **540 ms** |
| 1 | 1 | 537 ms |

With 2 CPUs, a common size for a service, the pool has a **single** thread. The speedup measured on an 8-core laptop is mostly gone before any other request arrives.

## What to use instead

- **Blocking calls (HTTP, database, files)**: don't use the common pool. Pass an executor to `supplyAsync(..., executor)`. Virtual threads (`Executors.newVirtualThreadPerTaskExecutor()`) were the fastest here and don't need a size; a fixed pool works too, sized and bounded on purpose, and its limit is then visible.
- **`parallelStream()`**: keep it for CPU work on large in-memory data, where the cores are the limit anyway, and preferably not inside request handling, where other requests want the same cores.
- **Raising the common pool's size** (`-Djava.util.concurrent.ForkJoinPool.common.parallelism=...`) changes it for every user in the JVM, and only moves the limit.

Virtual threads have their own surprises, which I measured [in a separate post](/tech/virtual-threads-surprises/); the main one here is that they make it easy to send far more calls at once to the other service than it can handle, so a limit (a semaphore, a connection pool) still belongs somewhere.

> [!NOTE] Not measured
> I used `Thread.sleep` to stand in for blocking calls, not real HTTP or database calls, and didn't test CPU-heavy work in parallel streams, the trick of running a parallel stream inside your own `ForkJoinPool`, or `ForkJoinPool.ManagedBlocker`. Frameworks that run their own work on the common pool would be affected the same way.

## The results

| What | Result |
|---|---|
| One request, `parallelStream()` vs sequential | **1,073 → 161 ms** |
| 20 at once, `parallelStream()`, slowest request | **4,752 ms** (sequential: 1,086) |
| 20 at once, `supplyAsync()` on the common pool, all requests | **15.4 s** (sequential: 5.4 s) |
| Unrelated 1 ms task, common pool busy | **~2 s** |
| Common pool threads with 2 CPUs | **1** |
| 20 at once, own pool of 100 / virtual threads, slowest request | **218 / 56 ms** |

## The checklist

- [ ] `supplyAsync()` and other `...Async` methods always get an explicit executor in server code
- [ ] `parallelStream()` isn't used for blocking calls (HTTP, database, files)
- [ ] Concurrency changes are tested with many requests at once, not just one
- [ ] Tests run with the CPU count of production (`-XX:ActiveProcessorCount`), not the laptop's
- [ ] Blocking calls run on virtual threads or a dedicated, bounded pool
- [ ] Calls to another service are still limited, even with virtual threads
