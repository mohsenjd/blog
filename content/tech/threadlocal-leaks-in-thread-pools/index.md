---
title: "The Previous Request's User: ThreadLocal in Thread Pools, Measured"
date: 2026-12-20T00:02:00Z
draft: false
slug: threadlocal-leaks-in-thread-pools
description: "A ThreadLocal in a thread pool outlives the task that set it. With no cleanup, 100% of anonymous tasks saw the previous user. With cleanup after success, 12–15% still did, because failed tasks skipped it. With try/finally, 0 did. An InheritableThreadLocal gave all 1,000 later tasks the value from when the pool's threads started. And 50 forgotten 4 MB values kept 255 MB of heap alive after the work was done."
topics: ["java", "practices"]
tags: ["threadlocal", "thread-pool", "context", "memory", "scopedvalue"]
related: ["request-id-lost-in-logs", "virtual-threads-surprises", "oomkilled-but-the-heap-was-fine", "spring-bean-scope-surprises"]
tested_with: ["JDK 25"]
results:
  - value: "100% → 0%"
    label: "tasks seeing the previous user: no cleanup vs try/finally"
  - value: "12–15%"
    label: "still stale when cleanup was skipped by failed tasks"
  - value: "255 MB"
    label: "heap kept by 50 forgotten 4 MB values"
---

> **TL;DR:** A `ThreadLocal` belongs to a **thread**, and a thread pool reuses its threads for different tasks. I ran 20,000 tasks on a pool of 4 threads. Half of them "log in" by setting a current user. The other half are anonymous and just read it. With **no cleanup**, **100%** of the anonymous tasks saw a user left behind by an earlier task. With `remove()` at the end of the task, but not in a `finally`, **12–15%** still did: **the tasks that failed skipped it**. With `try`/`finally`, **0**. An **`InheritableThreadLocal`** did something stranger: the main thread changed the value from `alice` to `bob`, and **all 1,000** later tasks still saw `alice`, because the pool's threads had copied it when they started. And **50** pool threads that each forgot a **4 MB** value kept **255 MB** of heap alive after the tasks finished; with `remove()` it went back to **4 MB**. JDK 25's `ScopedValue` had 0 stale reads, with no cleanup code at all.

"Who is the current user?" is the kind of thing that gets stored in a `ThreadLocal`, because passing it through every method is tedious. It works, until the thread gets a second job. The failure mode isn't an error. It's a request that quietly runs as someone else.

## The setup

- **JDK 25**, one local machine, a single Java file with no libraries, `TZ=UTC`.
- A fixed pool of **4 threads**. Each test ran **3 times**; the results were the same each time, except where I give a range.
- Everything is made up: `reader-0`, `reader-2`, and so on. There are no real names or data.

## 1. The stale user

20,000 tasks. Even-numbered ones are "logged in": they set `USER` to `reader-<n>`. Odd-numbered ones are anonymous: they do **not** set anything, and just count how many times `USER.get()` returned a non-null value. Every 10th task (1 in 5 of the logged-in ones) throws an exception, like a real request that hits an error halfway.

```java
static final ThreadLocal<String> USER = new ThreadLocal<>();

pool.submit(() -> {
    USER.set("reader-" + n);
    handle();              // may throw
    USER.remove();         // is this enough?
});
```

| Cleanup | Anonymous tasks that saw a previous user (of 10,000) |
|---|---|
| none | **9,996–9,997** (100%) |
| `remove()` after the work, no `finally` | **1,192–1,447** (**12–15%**) |
| `remove()` in `finally` | **0** |
| `ScopedValue` | **0** |

{{< bars title="Anonymous tasks that saw a previous user, of 10,000 (one run)" unit="" >}}
no cleanup | 9997
remove() but no finally | 1192
remove() in finally | 0
ScopedValue | 0
{{< /bars >}}

The first row is the obvious one, and the few that didn't (3 or 4 of 10,000) are the first anonymous tasks, which ran before any user was set.

The second row is the one that gets through code review. The cleanup is there. It works on every request that succeeds. Every request that **throws** skips it and leaves its user on the thread for the next task. In this test, one in five logged-in tasks failed, and **12–15% of anonymous tasks** then ran with someone else's identity. With a real error rate of 0.1%, you'd see it far less often, which is worse: you'd see it rarely enough to dismiss it as a fluke.

If the "user" is a tenant, a permission set or a language, a stale value can mean a wrong answer, or showing data to someone who shouldn't see it.

The fix is `try`/`finally`, so the cleanup runs however the task ends. If you can, put it in **one place**: a servlet filter, a task decorator or the executor wrapper, instead of in each handler.

## 2. `ScopedValue`: nothing to forget

JDK 25 has `ScopedValue`, which binds a value for the duration of a block of code and drops it automatically when the block ends, whether it returns or throws:

```java
static final ScopedValue<String> USER = ScopedValue.newInstance();

ScopedValue.where(USER, "reader-" + n).run(() -> handle());
```

0 stale reads in all 3 runs, and nothing to clean. It's also immutable inside the block, so code deep in the call chain can't change it for its callers. It doesn't automatically follow work into another thread (the same as `ThreadLocal`), so a hand-off to a pool still needs to pass the value along. For new code on current JDKs, it's worth considering. For existing frameworks that expect a `ThreadLocal`, it's a larger change.

## 3. `InheritableThreadLocal`: a value from the day the thread started

An `InheritableThreadLocal` is copied into a thread when the thread is **created**. A pool creates its threads lazily, when the first tasks arrive. So the pool's threads carry whatever the creating thread had **at that moment**.

I set `INH` to `alice` on the main thread and ran 4 tasks, so the pool created its 4 threads. Then I changed the main thread's value to `bob` and ran 1,000 more tasks, each reading `INH`.

| What the 1,000 later tasks saw | Count |
|---|---|
| `alice` | **1,000** |
| `bob` | **0** |

Same result in all 3 runs. The change on the main thread never reached the pool. That's a surprise for anyone who expects "inherited" to mean "follows the caller", and it's a bug that only appears with a pool that creates threads on demand. A task that happens to run on a new thread would get the *current* value, and a task on an old thread gets an old one.

## 4. The memory the pool keeps

A `ThreadLocal` value is held by the **thread**, not by the task. A pool thread lives as long as the pool does, so a value nobody removes lives that long too.

50 pool threads each set a 4 MB `byte[]` in a `ThreadLocal`, and the task finished. I forced garbage collection (3 times) and read the heap in use, with a `-Xmx1g` heap:

| After the tasks finished | Heap in use after full GC |
|---|---|
| Before the test | 4 MB |
| 50 values, no `remove()` | **255 MB** |
| 50 values, `remove()` called | **4 MB** |

The pool was idle in both cases, and the arrays were unreachable from any code. Only the threads' internal maps pointed at them. 50 × 4 MB is 200 MB. The measured growth was about 251 MB; I didn't investigate the extra ~50 MB.

This is why a service that "does nothing" can sit at a high heap. If a framework thread or your own pool keeps big buffers, parsers or request objects in `ThreadLocal`s, the memory stays until the thread dies. It looks like a leak, and in a way it is, but the objects are reachable, so a heap dump will show them under the thread. (See [OOMKilled, but the heap was fine](/tech/oomkilled-but-the-heap-was-fine/) for the opposite problem: memory the heap doesn't show.)

## The results

| What I measured | Result |
|---|---|
| No cleanup, anonymous tasks seeing a previous user | **100%** |
| `remove()` without `finally`, 1 in 5 tasks failing | **12–15%** |
| `remove()` in `finally`, and `ScopedValue` | **0%** |
| `InheritableThreadLocal` after the main thread changes value | **1,000 of 1,000** tasks see the old value |
| 50 forgotten 4 MB values, after full GC | **255 MB** vs **4 MB** with `remove()` |

## What I'd do

- **Always set and remove a `ThreadLocal` in the same place, in `try`/`finally`.** Better still, in one wrapper (a filter, an interceptor, an executor decorator) so that no handler has to remember.
- **Treat "I set it at the start of the request" as half a rule.** The other half is "and it's removed however the request ends".
- **Avoid `InheritableThreadLocal` with pools.** If a task needs a value from its caller, capture it when the task is submitted and set it inside the task (a `TaskDecorator` in Spring does exactly this).
- **Don't keep large objects in a `ThreadLocal`** on long-lived threads. If you do, expect the memory to stay for the life of the pool.
- **Consider `ScopedValue` for new code on JDK 25 or later**, where the value belongs to a block of code and not to a thread.
- **Test it:** run a failing task and then an anonymous one on a pool of size 1, and assert that the second sees nothing.

> [!NOTE] Not measured
> I didn't test Spring's `SecurityContextHolder`, `RequestContextHolder` or MDC (they're `ThreadLocal`s too; see [request IDs lost in logs](/tech/request-id-lost-in-logs/)), virtual threads (where the thread ends with the task, so a value can't be left for the next one; see [virtual thread surprises](/tech/virtual-threads-surprises/)), `ThreadLocal` memory in application servers that reload classes, or the cost of `ScopedValue` compared with `ThreadLocal`. The failure rate in section 1 depends on how often tasks fail and which threads they land on, so treat 12–15% as an example, not a prediction. Everything ran on one local machine.

## The checklist

- [ ] Is every `ThreadLocal.set` paired with a `remove` in a `finally` (or in a single wrapper)?
- [ ] Is there a test where a task fails, and the next one on the same thread sees nothing?
- [ ] Are there any `InheritableThreadLocal`s on threads that come from a pool?
- [ ] Do any `ThreadLocal`s hold large objects on threads that live as long as the application?
- [ ] For new code: could a `ScopedValue` replace the `ThreadLocal`?

Related: the logging version of this problem, where the context is missing instead of stale, is in [request IDs lost in logs](/tech/request-id-lost-in-logs/). What changes when threads stop being reused is in [virtual thread surprises](/tech/virtual-threads-surprises/).
