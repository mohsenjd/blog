---
title: "ScopedValue vs ThreadLocal on JDK 25: The Read Is Not Faster, the Leak Is Gone"
date: 2026-12-30T00:03:00Z
draft: false
slug: scopedvalue-vs-threadlocal
description: "ScopedValue is final in JDK 25. I measured it against ThreadLocal. A read looked 55 times faster, until I noticed the JIT had hoisted it out of the loop: behind a real method call both cost 2 ns. Binding costs 2.5 times more, 100,000 virtual threads cost about the same memory, and the real difference is that a pool thread no longer carries yesterday's value into the next task."
topics: ["java", "performance"]
tags: ["jdk25", "scoped-values", "threadlocal", "virtual-threads", "context"]
related: ["virtual-threads-surprises", "java-benchmarks-that-lie", "async-default-executor-lookup"]
tested_with: ["JDK 25"]
results:
  - value: "0.017 ns"
    label: "a ScopedValue read the JIT hoisted out of the loop; behind a real call both cost about 2 ns"
  - value: "2.5×"
    label: "binding a ScopedValue (16 to 17 ns) vs set and remove on a ThreadLocal (6 to 7 ns)"
  - value: "stale"
    label: "the next task on a pool thread still saw the previous task's ThreadLocal value"
---

> **TL;DR:** `ScopedValue` (final in JDK 25, no preview flag) passes context such as a user id down the call stack without a method parameter, like `ThreadLocal` but read-only and tied to a block of code. I measured both. (1) **A read:** my first test said **0.017 ns** for the `ScopedValue` and **0.98 ns** for the `ThreadLocal`, 55 times faster. That was the JIT hoisting the read out of my loop, the same trap as in [the benchmarks post](/tech/java-benchmarks-that-lie/). Behind a call it can't inline, the two cost **2.07 to 2.08 ns** (`ThreadLocal`) and **1.94 to 2.02 ns** (`ScopedValue`): the same. (2) **Binding** a `ScopedValue` cost **16.4 to 17.2 ns**, against **6.1 to 7.2 ns** for set, get and remove on a `ThreadLocal`: 2.5 times more, paid once per scope. (3) **100,000 parked virtual threads** with one small value each: the heap grew by about **1.4 to 1.9 KB per thread** for both, with no consistent winner. (4) **The real difference:** after a task set a `ThreadLocal` on a pool thread, the **next task on that thread still saw it**. A `ScopedValue` was unbound again as soon as the block ended.

Both are meant for the same job: a value that many methods need (who is the caller, which tenant, a trace id), where adding a parameter to every method would be noisy. `ThreadLocal` has been there since Java 1.2. Scoped values are the newer design, and the question I wanted answered is whether they are faster, smaller, or just safer.

## The setup

- **JDK 25**, 8-core machine, plain Java, no preview flags. The timings are the **median of 7 passes after warm-up**, in 3 fresh JVMs, so I show ranges.
- Each read is of a short string (`"tenant-42"`). The memory tests park **100,000 virtual threads** on a latch, force a garbage collection twice, and compare the used heap with the heap before they started.
- Everything is made-up data.

## 1. Reading: my first number was wrong

The first test read the value 20 million times in a loop:

| | Time per read (3 JVMs) |
|---|---|
| `ThreadLocal.get()` | 0.97 to 0.99 ns |
| `ScopedValue.get()` | **0.017 to 0.018 ns** |

That would be 55 times faster, and I didn't believe it: 0.017 ns is far below one CPU cycle. My explanation, which I didn't confirm in the compiled code: the scoped value can't change inside the block, so the JIT can read it once and reuse it for every iteration of my loop. A `ThreadLocal` can change at any time, so it has to be read each time. In real code the reads are scattered across methods, not in a tight loop, so I moved each read into a small method that the JIT was told not to inline (`-XX:CompileCommand=dontinline`):

| Read inside a method call | Time per call (3 JVMs) |
|---|---|
| `ThreadLocal` | 2.07 to 2.08 ns |
| `ScopedValue` | **1.94 to 2.02 ns** |

That is a difference of 0.05 to 0.14 ns, about 3 to 7%, and I wouldn't call it a win. The honest summary: **in a loop that reads the same value, the JIT can make a scoped value nearly free, but across ordinary method calls the reads cost the same.** I didn't test deeper stacks of nested bindings with a fair harness, so I make no claim about those.

## 2. Binding costs more

```java
// ThreadLocal                          // ScopedValue
TL.set(value);                          ScopedValue.where(SV, value).call(() -> work());
try { work(); } finally { TL.remove(); }
```

| What | Time (3 JVMs) |
|---|---|
| `ThreadLocal` set, get and remove | 6.06 to 7.16 ns |
| `ScopedValue` where, call and get | **16.36 to 17.18 ns** |

The scoped value costs about **2.5 times** more to bind, probably partly for the lambda and the scope it creates (I didn't separate them). That is a cost per scope, not per read. A request that binds once and reads 50 times pays about 11 ns more at the start, which no service will notice. If you bind inside a hot inner loop, you will.

## 3. The difference that matters: what is left behind

I ran two tasks, one after another, on a pool with a single thread. The first sets the value `tenant-A`. The second never sets anything and just looks.

| | What the second task sees |
|---|---|
| `ThreadLocal`, set in the first task without `remove()` | **`tenant-A`**, the previous task's value |
| `ScopedValue`, bound with `where(...).run(...)` in the first task | **not bound** (`isBound()` is `false`) |

This is the classic `ThreadLocal` bug: a forgotten `remove()` lets one task's context leak into the next on a pooled thread, which for a user id or a tenant is both a correctness and a privacy problem. The scoped value can't do this, because the binding ends when the block ends. There is also no `set()`: inside the block the value is read-only, so no callee can change it under you. Reading it outside any block throws `NoSuchElementException` (or you can check `isBound()` first).

A plain `new Thread(...)` started inside the block saw **nothing** for either: the `ThreadLocal` was `null` and the scoped value unbound. Passing a scoped value to child threads is done by the structured concurrency API, which is still a preview feature in 25, so I didn't test it. `InheritableThreadLocal` I also didn't test.

## 4. Virtual threads: memory

100,000 virtual threads, each holding one value and parked:

| Version | Heap growth per thread (3 JVMs) |
|---|---|
| no value at all | 1,067 to 1,111 bytes |
| `ThreadLocal` with a small string | 1,367 to 1,852 bytes |
| `ScopedValue` with a small string | 1,466 to 1,862 bytes |
| `ThreadLocal` caching a 1 KB buffer per thread | 2,292 to 2,446 bytes |

{{< bars title="Heap per parked virtual thread (first JVM)" unit=" bytes" >}}
no value | 1096
ThreadLocal, small string | 1852
ScopedValue, small string | 1466
ThreadLocal, 1 KB buffer | 2446
{{< /bars >}}

The two small-value versions overlap: one JVM favoured the scoped value, two the `ThreadLocal`, and each thread also builds its own string, so I can't claim either is smaller. What the numbers do show is a **pattern to avoid**: a `ThreadLocal` that holds a buffer or a formatter per thread was a fine optimization for 200 pooled threads, and with a virtual thread per task it becomes 1 KB (or more) for every concurrent task. With 100,000 of them that was **+218 to 233 MB**. Pool the expensive object instead, or create it per call if it's cheap.

## The results

| What I ran | Result |
|---|---|
| read in a tight loop | 0.97 to 0.99 ns vs **0.017 ns** (hoisted, misleading) |
| read behind a method call | 2.07 to 2.08 ns vs 1.94 to 2.02 ns (same) |
| bind once | 6.1 to 7.2 ns vs **16.4 to 17.2 ns** (2.5×) |
| next task on a reused pool thread | **sees the old value** vs unbound |
| 100,000 virtual threads, small value | 1.4 to 1.9 KB each, no clear difference |
| 100,000 virtual threads, 1 KB per-thread buffer | **+218 to 233 MB** |

## What I'd do

- **Use `ScopedValue` for per-request context** that is set once at the edge and only read below: a caller id, a trace id, a locale. The safety (no leftovers, no setters) is the reason, not speed.
- **Don't expect faster reads.** Behind ordinary calls they were the same, and my 55× was a benchmark mistake.
- **Keep `ThreadLocal` where the value has to change** during the task, or where a library you call still reads it. A scoped value can't be updated, only rebound for a nested block.
- **If you keep a `ThreadLocal` on pooled threads, `remove()` it in a `finally`**, and test that a second task doesn't see the first one's value.
- **Don't cache big objects per thread when threads are virtual.** The cost scales with the number of tasks, not with the pool size.
- **Bind at the edge, not in a loop.** Each binding is about 16 ns plus a lambda.

> [!NOTE] Not measured
> I didn't test how scoped values reach child threads (structured concurrency is a preview feature in 25), `InheritableThreadLocal`, deep stacks of nested bindings with a proper harness, or what the compiled code looks like. I didn't test contention, tens of thousands of platform threads, or other garbage collectors. The memory numbers include a string built per thread, so they are only good for comparing sizes of the same order. One machine, one JDK.

## The checklist

- [ ] Is each context value set once at the edge and only read below it?
- [ ] If a `ThreadLocal` is used on pooled threads, is `remove()` in a `finally`, and is there a test for stale values?
- [ ] Are per-thread caches of big objects avoided when tasks run on virtual threads?
- [ ] Is a "faster read" claim measured behind real calls, not in a loop the JIT can hoist?
- [ ] Do code paths that start their own threads pass the context on explicitly?
- [ ] Is anything that must change during the task still on a `ThreadLocal`, on purpose?

Related: more on virtual-thread behaviour is in [Virtual threads: surprises](/tech/virtual-threads-surprises/), the loop-hoisting trap is in [Why your Java benchmark lies](/tech/java-benchmarks-that-lie/), and another case of context lost across threads is in [the @Async executor lookup](/tech/async-default-executor-lookup/).
