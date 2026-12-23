---
title: "A Shared Counter Under Contention: synchronized, AtomicLong or LongAdder?"
date: 2026-12-23T00:02:00Z
draft: false
slug: counters-under-contention
description: "I incremented one shared counter from 1 to 16 threads with six different approaches on JDK 25. A volatile long lost 42% to 80% of the updates. At 16 threads, AtomicLong took 1.2 to 2.0 seconds for 80 million increments and LongAdder took 0.03 to 0.09 seconds. Reading the total on every increment erased LongAdder's advantage completely."
topics: ["java", "performance"]
tags: ["concurrency", "atomiclong", "longadder", "synchronized", "contention"]
related: ["thread-safe-collections-arent-thread-safe-code", "rate-limiting-algorithms", "finding-hot-spots-with-jfr"]
tested_with: ["JDK 25"]
results:
  - value: "42–80% lost"
    label: "updates lost by a volatile long on 2 to 16 threads"
  - value: "13–76× faster"
    label: "LongAdder vs AtomicLong at 16 threads, 80M increments"
  - value: "no advantage"
    label: "LongAdder when you read the total after every increment"
---

> **TL;DR:** I incremented one shared counter **5,000,000** times per thread, with 1 to 16 threads on an 8-core machine, using six approaches. (1) A plain or `volatile` `long` **lost 42% to 80%** of the updates from 2 threads up; `volatile` doesn't make `++` atomic. (2) With **one** thread, everything is fast (roughly 2 to 7 ns per increment) and `AtomicLong` is as fast as any. (3) With **16 threads** (80 million increments) the times were `synchronized` **0.96–1.56 s**, `ReentrantLock` **0.62–0.74 s**, `AtomicLong` **1.18–1.99 s**, and `LongAdder` **0.026–0.092 s**: more than **10 times** faster than the rest. (4) `AtomicLong` got **slower** with more threads (from about 15 ms at 1 thread to about a second at 8). (5) `LongAdder` stays slow only when you **read the total often**: reading after every increment made it as slow as `AtomicLong` (312 ms against 322 ms).

If you count requests, cache hits or bytes from many threads, you've picked one of these. The "obvious" one, `AtomicLong`, is not the fast one when many threads hit it at once. I wanted to see by how much, and when that stops being true.

## The setup

- **JDK 25** on a local machine with **8 cores**. One Java file, no libraries.
- Each thread did 5,000,000 increments of the same counter. All threads started together on a barrier, and the clock stopped when the last one finished. The time is the **median of 3** runs, and I ran the whole table **twice**; the numbers below are the range from the two runs. Timings on shared hardware are noisy, so read them as orders of magnitude.
- After each run the final count was compared with the expected one.
- Six counters: a plain `long`, a `volatile long`, `synchronized`, `ReentrantLock`, `AtomicLong`, `LongAdder`.

## 1. Lost updates

`counter++` is three steps: read, add, write. Another thread can write in between, and its update is overwritten.

| Counter | Updates lost, 2 / 4 / 8 / 16 threads |
|---|---|
| plain `long` (with a little work between increments) | 42–47% / 67% / 72–75% / 73–77% |
| `volatile long` | 42–53% / 47–69% / 45–80% / 50–79% |
| `synchronized`, `ReentrantLock`, `AtomicLong`, `LongAdder` | **0%**, every run |

`volatile` guarantees that other threads see a write; it doesn't make the read-add-write a single step. It's the most common wrong answer, because it looks like the fix, and a unit test with one thread never fails. (The plain counter was only measured with work between increments, because on the version without work the JIT compiler turned the loop into one addition and the numbers meant nothing.)

## 2. One thread: everything is cheap

Time for 5,000,000 increments on **one** thread:

| Counter | Time |
|---|---|
| `volatile long` (not safe with more threads) | 9–10 ms |
| `AtomicLong` | 11–20 ms |
| `synchronized` | 21–33 ms |
| `ReentrantLock` | 23–28 ms |
| `LongAdder` | 24–27 ms |

That is 2 to 7 nanoseconds per increment, for all of them. With one thread, or with a counter updated a few thousand times a second, **none of this matters**. Use whichever is clearest.

## 3. Sixteen threads on one counter

Time in milliseconds for the threads to finish their 5,000,000 increments each, hot counter (nothing but increments):

| Threads | `synchronized` | `ReentrantLock` | `AtomicLong` | `LongAdder` |
|---|---|---|---|---|
| 1 | 21–33 | 23–28 | 11–20 | 24–27 |
| 2 | 169–173 | 247–383 | 87–98 | 27–30 |
| 4 | 206–392 | 155–281 | 234–292 | 24–37 |
| 8 | 409–781 | 304 | 985–1,010 | 28–51 |
| 16 | **963–1,559** | **615–740** | **1,184–1,986** | **26–92** |

{{< bars title="80 million increments on 16 threads (run 1)" unit=" ms" >}}
AtomicLong | 1184
synchronized | 963
ReentrantLock | 740
LongAdder | 92
{{< /bars >}}

Three things stand out:

- **The more threads, the slower the shared counters get**, even though there is more hardware. The total work grows with the threads, but the counter allows one increment at a time, and each core has to take the cache line from another core first.
- **`AtomicLong` is the best at one thread and one of the worst at eight.** Its compare-and-set loop retries when another thread wins, and at 8 to 16 threads many retries fail.
- **`LongAdder` stays flat** at about 25 to 90 ms whatever the thread count. It keeps several counters and gives each thread (roughly) its own, adding them up only when you ask for the total.

At 16 threads `LongAdder` was **13 to 76 times** faster than `AtomicLong`, across the two runs. Adding work between the increments (about 20 loop steps) didn't rescue the shared counters: at 16 threads `synchronized` took 2.4–2.6 s and `AtomicLong` 2.7–2.8 s, against **79 ms** for `LongAdder`.

## 4. When `LongAdder` stops helping

`LongAdder.sum()` has to add all the internal cells. I ran 8 threads with 2,000,000 increments each and read the total every *k* increments:

| Read the total... | `AtomicLong` | `LongAdder` |
|---|---|---|
| never | 284 ms | **7 ms** |
| every 1,000 increments | 288 ms | **6 ms** |
| every 10 increments | 339 ms | 66 ms |
| after **every** increment | 322 ms | **312 ms** |

If the total is read rarely (a metrics scrape every few seconds), `LongAdder` wins by a factor of 40. If every increment is followed by a read, because you need to know the value *now* ("stop when the counter reaches the limit", "give each caller the next id"), it's no better than `AtomicLong`, and it isn't suitable at all: `sum()` is **not an atomic snapshot** while other threads update, so it can't make a decision that needs an exact value. A limit or a sequence needs `AtomicLong`, `synchronized`, or something designed for it.

## The results

| What I ran | Result |
|---|---|
| `volatile long`, 2 to 16 threads | **42–80%** of updates lost |
| One thread, any counter | **2–7 ns** per increment |
| 16 threads, 80M increments: `AtomicLong` / `synchronized` / `ReentrantLock` | **1.2–2.0 s** / **1.0–1.6 s** / **0.6–0.7 s** |
| The same with `LongAdder` | **0.026–0.092 s** |
| 8 threads with a read after every increment: `AtomicLong` / `LongAdder` | **322 ms** / **312 ms** |

## What I'd do

- **For a statistic** (requests served, bytes sent, cache hits) updated from many threads and read now and then, use **`LongAdder`**.
- **For a value you must read exactly while it changes** (an id generator, a limit, "has the count reached N"), use **`AtomicLong`**, or a lock if more than one variable has to change together.
- **Never use `volatile` for a counter**, or `count++` on a field that several threads write.
- **Don't optimise a counter that's incremented a few thousand times a second.** The difference only shows when many threads update it constantly.
- **Check it in a test with many threads**, and compare the final value with the expected one. A single-threaded test can't find any of this.
- **Look at the profile first.** If a counter shows up as a hot spot (see [finding hot spots with JFR](/tech/finding-hot-spots-with-jfr/)), then replace it.

> [!NOTE] Not measured
> I didn't test counters per key (`ConcurrentHashMap.merge` or a map of `LongAdder`s), `AtomicLongArray`, false sharing between neighbouring counters, `@Contended`, virtual threads, other core counts or other JDK versions. The timings come from one 8-core machine, three runs per cell and two runs of the whole table, and the run-to-run spread is wide (for example `synchronized` at 16 threads: 963 to 1,559 ms); the ordering was stable, the exact numbers were not. The plain `long` was left out of the hot-counter timings because the JIT compiler removed the loop.

## The checklist

- [ ] Is any counter or total updated with `++` or `+=` from more than one thread?
- [ ] Is any such field `volatile` and believed to be safe?
- [ ] Does a hot counter shared by many threads show up in a profile?
- [ ] Is a `LongAdder` being read on every update?
- [ ] Is a limit or an id handed out from a counter that is only approximately right?

Related: thread-safe pieces that aren't thread-safe together are in [thread-safe collections aren't thread-safe code](/tech/thread-safe-collections-arent-thread-safe-code/). A counter that decides who is allowed in is in [rate limiting algorithms](/tech/rate-limiting-algorithms/).
