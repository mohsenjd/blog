---
title: "A Thread-Safe Map Doesn't Make Your Code Thread-Safe: Lost Counts, Repeated Loads and a Shared Date Formatter"
date: 2026-12-20T00:01:00Z
draft: false
slug: thread-safe-collections-arent-thread-safe-code
description: "I counted 8,000,000 events from 8 threads. A HashMap lost 4% of them, which is expected. A synchronizedMap lost 4% too, and so did a ConcurrentHashMap, when I used get and then put. merge() lost none. A get-then-put cache loaded each of 200 values about 8 times instead of once. A shared SimpleDateFormat returned a wrong result for 72% of 800,000 calls, and threw exceptions on top of that."
topics: ["java", "practices"]
tags: ["concurrency", "concurrenthashmap", "threads", "simpledateformat", "java"]
related: ["double-click-two-orders", "cache-stampede", "date-time-bugs", "java-collections-surprises", "counters-under-contention"]
tested_with: ["JDK 25"]
results:
  - value: "4–5%"
    label: "counts lost with get+put, even on ConcurrentHashMap"
  - value: "0"
    label: "counts lost with merge() or a LongAdder"
  - value: "72%"
    label: "wrong results from one shared SimpleDateFormat"
---

> **TL;DR:** I counted **8,000,000** events from **8 threads** into a map of 100 keys. A plain `HashMap` lost **3.8–4.5%** of them. I expected that. But a `Collections.synchronizedMap` lost **3.7–3.9%**, and a **`ConcurrentHashMap`** lost **4.8–5.1%**, when the code was `map.put(k, map.get(k) + 1)`. Every single call was thread-safe, and the pair of calls wasn't. `map.merge(k, 1, Integer::sum)` lost **0**, and so did a `LongAdder` per key (and it was the fastest). A cache written as "get, and if it's missing, load and put" ran the loader **1,570–1,590 times for 200 keys** (ideal: 200), while `computeIfAbsent` ran it **exactly 200 times**. But `computeIfAbsent` has its own catch: a slow loader **blocked a different key** in the same bucket for **~500 ms**. And one shared `SimpleDateFormat` gave a wrong result for **72–75%** of 800,000 calls and threw exceptions in each run. `DateTimeFormatter` gave **0** wrong results.

"We use `ConcurrentHashMap`, so it's thread-safe" is a sentence that's true and still leaves the bug in. The map's own operations are safe. Your *logic*, two calls one after another, isn't, and no collection can make it so. The same applies to a few classes in the JDK that were never meant to be shared.

## The setup

- **JDK 25**, one local machine, a single Java file with no libraries.
- **8 platform threads** and a loop in each. Every test ran **3 times**. The numbers below are ranges across the 3 runs, so you can see how much they move.
- Nothing here uses real data: the keys are numbers, the dates are made up, and the values are `"v1"`, `"v2"`.

## 1. Counting: the right call, the wrong pattern

Each of the 8 threads incremented random keys out of 100, **1,000,000** times, so the correct total is **8,000,000**:

```java
map.put(k, map.get(k) + 1);          // read, add, write: three steps
map.merge(k, 1, Integer::sum);       // one atomic step per key
counters.computeIfAbsent(k, x -> new LongAdder()).increment();
```

| Approach | Counts lost (3 runs) | Time |
|---|---|---|
| `HashMap`, get + put | **3.8–4.5%** | 135–210 ms |
| `synchronizedMap`, get + put | **3.7–3.9%** | ~410 ms |
| `ConcurrentHashMap`, get + put | **4.8–5.1%** | 150–170 ms |
| `ConcurrentHashMap`, `merge` | **0** | 150–175 ms |
| `ConcurrentHashMap` + `LongAdder` | **0** | **60–110 ms** |

{{< bars title="Counts lost out of 8,000,000, one run" unit=" thousand" >}}
HashMap get+put | 361
synchronizedMap get+put | 293
ConcurrentHashMap get+put | 411
ConcurrentHashMap merge | 0
ConcurrentHashMap + LongAdder | 0
{{< /bars >}}

The first row isn't a surprise. The second and third are the interesting ones. Two threads both read `41`, both write `42`, and one increment is gone. The `synchronizedMap` locks around `get` and around `put`, but not around the two together. `ConcurrentHashMap` is the same: every call is atomic, and the sequence isn't.

Nothing failed. No exception, no log line, and the numbers looked plausible: about 4% less than they should be. This is how a dashboard ends up slightly low, and nobody notices for a year.

`merge` and `compute` run the whole read-modify-write **atomically for that key**. A `LongAdder` is faster still, because threads that collide spread their updates across several cells instead of fighting over one.

> [!NOTE] Why the HashMap run didn't crash
> A `HashMap` modified from several threads can also loop forever or lose entries during a resize (older JDKs were known for this). In my test the keys were all inserted beforehand, so it never had to resize, and I got only lost updates. Don't read "no exception" as "safe".

## 2. A cache that loads everything several times

A very common first version of a cache:

```java
String v = cache.get(key);
if (v == null) { v = load(key); cache.put(key, v); }
```

8 threads each asked for the same 200 keys in the same order. The loader took 5 ms.

| Version | Loader calls for 200 keys (3 runs) |
|---|---|
| get, then load, then put | **1,570–1,590** |
| `computeIfAbsent` | **200** |

That's about **8 loads per key**, one per thread. With a 5 ms loader, it's a nuisance. With a loader that calls a database or another service, it's the same pile-up described in [cache stampedes](/tech/cache-stampede/), and it comes from three lines of code that look right.

`computeIfAbsent` runs the loader **once per key**. The other threads wait for the result. The total time was almost the same (about 1.2 s both ways, since each thread was sleeping in the loader).

### The catch: the loader holds a lock

`computeIfAbsent` holds a lock on the part of the map where the key lives while the loader runs. I started a 500 ms loader on one key, and while it ran, I tried three things on a second key:

| Second key | `get` | `computeIfAbsent` (value already there) | `compute` |
|---|---|---|---|
| in another bucket | 0 ms | 0 ms | 0 ms |
| in the **same bucket** | 0 ms | 0 ms | **~500 ms** |

Reads were never blocked. A write to a key that happens to share a bucket **waited for the whole loader**: 501–505 ms in all three runs. (I made the keys collide on purpose, by using two integers that map to the same bucket of a small table. In a real map it's chance, and the odds go down as the map grows.)

So keep the loader **short**. A slow call to a database or a web service inside `computeIfAbsent` can stall unrelated keys. The usual fix is to store a `CompletableFuture` in the map, and only start the slow work after the entry is in (see [CompletableFuture timeouts](/tech/completablefuture-timeouts/) for what to do with a future that never finishes). Also, the loader mustn't touch the same map, which can deadlock or throw.

## 3. A formatter that was never thread-safe

`SimpleDateFormat` keeps its working state in fields, and the class documentation says it isn't synchronized. Sharing one in a `static final` field is very common, and it works until two requests overlap.

8 threads each did 100,000 rounds of "parse a date string, format it back", using made-up dates like `2026-04-17`. The output must equal the input.

| Shared formatter | Wrong results | Exceptions | Time |
|---|---|---|---|
| `SimpleDateFormat` | **576,000–596,000** of 800,000 (**72–75%**) | **2,562–8,884** | 610–760 ms |
| `DateTimeFormatter` | **0** | **0** | 250–580 ms |

{{< bars title="Wrong results out of 800,000, one run" unit=" thousand" >}}
SimpleDateFormat, shared | 596
DateTimeFormatter, shared | 0
{{< /bars >}}

Most of the output was a different date, silently. Some calls threw exceptions instead. The failures aren't about dates being hard. They happen because the object has state in the middle of a call.

`DateTimeFormatter` and the `java.time` classes are immutable, so a shared one is fine, and it was no slower.

## The results

| What I measured | Result |
|---|---|
| 8 threads, 8,000,000 increments, `get` + `put` | **3.7–5.1%** lost, on `HashMap`, `synchronizedMap` and `ConcurrentHashMap` |
| Same, with `merge` or `LongAdder` | **0** lost; `LongAdder` fastest at 60–110 ms |
| Get-then-put cache, 200 keys, 8 threads | **1,570–1,590** loads instead of 200 |
| `computeIfAbsent` | **200** loads; blocked a same-bucket key for **~500 ms** |
| Shared `SimpleDateFormat`, 800,000 calls | **72–75%** wrong, plus exceptions |
| Shared `DateTimeFormatter` | **0** wrong |

## What I'd do

- **Look for "read, then write" on a shared map.** `get` followed by `put`, `containsKey` followed by `put`, `size()` followed by `add`. Replace it with `merge`, `compute`, `computeIfAbsent` or `putIfAbsent`, whichever says what you mean.
- **For counters, use `LongAdder`** (or `AtomicLong` for a single one), and `merge` if you also want the map to hold plain numbers.
- **Keep `computeIfAbsent` loaders short.** For slow loads, store a future in the map, or use a cache library built for it.
- **Don't share mutable helper objects** because they were convenient to declare once. `SimpleDateFormat` is the classic one. Use `DateTimeFormatter`. When you must share something, check its documentation for the word "thread-safe".
- **Write a test with real threads.** A unit test that calls the method twice in a row will pass. A test with 8 threads and a million iterations caught every unsafe version above in all 3 of my runs.
- **Be suspicious of a rule that lives in two calls.** The same pattern at the database level is in [write skew](/tech/write-skew-isolation-levels/), and the duplicate-request version is in [double clicks](/tech/double-click-two-orders/).

> [!NOTE] Not measured
> I didn't test `AtomicInteger` maps, `Map.compute` with expensive work inside, `ConcurrentSkipListMap`, virtual threads, a fully synchronized method around the get and put (which fixes correctness, and costs throughput), or caches from libraries. The bucket collision was forced, so don't take the 500 ms as a typical stall; it's what happens when the loader takes 500 ms and the keys collide. All numbers come from one local machine, and the loss percentages changed from run to run (that's why they're ranges).

## The checklist

- [ ] Is there a `get` followed by `put` (or `containsKey`, or `size`) on a map that threads share?
- [ ] Are counters `LongAdder` or `merge`, not `put(get + 1)`?
- [ ] Is every `computeIfAbsent` loader quick, and does it avoid touching the same map?
- [ ] Is there a shared `SimpleDateFormat`, or another object with mutable state, in a static field?
- [ ] Is there a multi-threaded test for the code that counts, caches or de-duplicates?

Related: the same "check, then act" bug in a database is in [write skew and isolation levels](/tech/write-skew-isolation-levels/). Time-related traps in Java are in [date and time bugs](/tech/date-time-bugs/).
