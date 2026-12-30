---
title: "Which Thread Pool Does @Async Use? It Depends on Beans You Didn't Know Mattered"
date: 2026-12-25T00:01:00Z
draft: false
slug: async-default-executor-lookup
description: "I ran @Async with different executor beans in the context. With no bean, 2,000 calls created 2,000 threads. With one bean named anything, that bean became the default. With two, Spring quietly went back to a new thread per call. In a Boot-style setup, adding one executor bean removed the 8-thread pool."
topics: ["java", "spring-jpa", "practices"]
tags: ["spring", "async", "executor", "thread-pool", "configuration"]
related: ["async-unbounded-queue", "spring-bean-scope-surprises", "virtual-threads-surprises", "spring-events-transactional-listener", "scopedvalue-vs-threadlocal", "spring-proxy-self-invocation"]
tested_with: ["JDK 25", "Spring Framework 6.2", "Spring Boot 3.5 (task auto-configuration only)"]
results:
  - value: "2,000 threads"
    label: "created for 2,000 @Async calls when no executor bean exists"
  - value: "2,080 ms vs 136 ms"
    label: "40 tasks of 100 ms: one lone 2-thread bean vs no bean at all"
  - value: "1 extra bean"
    label: "turned the Boot-style 8-thread default into a new thread per call"
---

> **TL;DR:** `@Async` has no pool of its own. At the first call, Spring **looks for an executor among your beans**, and the answer changes with what else is in the context. I ran this on Spring Framework 6.2 and JDK 25 with 40 tasks of 100 ms (and 2,000 tasks of 500 ms for the first case). (1) **No executor bean:** every call starts **a new thread**: 2,000 calls made **2,000 threads**. (2) **Exactly one executor bean, whatever its name:** it becomes the default for *all* `@Async` methods. A 2-thread pool made for something else turned 136 ms into **2,080 ms**. (3) **Two or more, none named `taskExecutor`:** Spring logs one INFO line and goes back to a thread per call. (4) A plain JDK `Executor` bean is **ignored** unless it's named `taskExecutor`. (5) With Boot's task auto-configuration, adding any `Executor` bean **removes** the 8-thread default. (6) A typo in `@Async("name")` is found at the **first call**, not at startup, and `private` or `final` `@Async` methods **silently run on the caller's thread**.

[Another post](/tech/async-unbounded-queue/) measured what happens to Boot's default pool when work arrives faster than it can be done. This one is about the step before that: **which executor you get at all**. The answer is not "8 threads". It is "whatever the lookup finds", and the lookup is easy to change by accident.

## The setup

- **Spring Framework 6.2.19** and **JDK 25**, on an 8-core machine, one small Java file.
- A plain `AnnotationConfigApplicationContext` with `@EnableAsync`. For the Boot cases I imported only **Spring Boot 3.5's `TaskExecutionAutoConfiguration`** (the part that creates the default pool). That is not a full Boot application, so treat those rows as "the real auto-configuration class", not "a real app".
- One bean, `Mailer`, with `@Async` methods that sleep for a given time ("sending a welcome email") and return the name of the thread they ran on.
- Each case: a fresh context, 40 calls of 100 ms (2,000 calls of 500 ms in section 1), and I recorded the thread names, how many distinct threads ran, and the total time.

## 1. No executor bean: a new thread for every call

With `@EnableAsync` and nothing else, the threads were named `SimpleAsyncTaskExecutor-1`, `-2`, and so on. That is Spring's fallback, and it **does not pool**: each call starts a new thread.

2,000 calls of 500 ms, three runs:

| Run | Distinct threads | Extra threads alive at the peak | Time to submit all calls | Total |
|---|---|---|---|---|
| 1 | 2,000 | 2,001 | 359 ms | 865 ms |
| 2 | 2,000 | 2,001 | 244 ms | 747 ms |
| 3 | 2,000 | 2,001 | 301 ms | 805 ms |

Nothing limits it. It is fast when there are 2,000 tasks, and the same code would ask for 20,000 threads if 20,000 calls arrived while the first were still running. I stopped at 2,000 on purpose: my machine has a per-process thread limit, and I didn't want to hit it.

## 2. One executor bean, any name: it becomes the default for everything

I added a single `ThreadPoolTaskExecutor` with **2 threads**, named `reportsPool`, "for the report job". Nobody told `@Async` about it.

| Case | Threads that ran the work | Total for 40 × 100 ms |
|---|---|---|
| no executor bean | 40 (`SimpleAsyncTaskExecutor-n`) | **136 ms** |
| one bean, `reportsPool`, 2 threads | **2** (`reports-n`) | **2,080 ms** |

If there is exactly **one** bean of type `TaskExecutor`, Spring uses it for every `@Async` method that doesn't name a pool. The welcome emails now queue behind a 2-thread pool that was meant for something else, and the code that "added a pool" got slower. Nothing was logged.

## 3. Two executor beans: Spring gives up and goes back to threads per call

I added a second one, `mailPool` with 8 threads, so there were two beans and none called `taskExecutor`.

| Case | Threads that ran the work | Total |
|---|---|---|
| two pools, none named `taskExecutor` | **40** (`SimpleAsyncTaskExecutor-n`) | 183 ms |
| two pools, one marked `@Primary` | 8 (`mail-n`) | 533 ms |
| two pools, one named `taskExecutor` | 8 (`default-n`) | 536 ms |
| two pools, method says `@Async("mailPool")` | 8 (`mail-n`) | 525 ms |

With two candidates and no way to choose, Spring doesn't fail. It uses the unpooled fallback and writes **one INFO line, at the first call**:

```text
More than one TaskExecutor bean found within the context, and none is named 'taskExecutor'.
Mark one of them as primary or name it 'taskExecutor' (possibly as an alias) in order to use it for async processing
```

Both pools you built are then idle, and the work runs on new threads. Section 2 shows the other direction: add one pool and the default flips to it, add a second and it flips back to the fallback. It's the same code in both, and only the number of beans changed.

## 4. A plain JDK `Executor` is ignored unless it has the right name

Many people build a pool with `Executors.newFixedThreadPool(8)` and expose it as a bean. I did, as `ioExec`, with 8 threads:

| Case | Threads that ran the work | Total |
|---|---|---|
| JDK `Executor` bean named `ioExec` | **40** (`SimpleAsyncTaskExecutor-n`) | 147 ms |
| JDK `Executor` bean named `taskExecutor` | 8 (`jdk-named-n`) | 549 ms |

Spring looks for a bean of type `TaskExecutor` first. A bare `java.util.concurrent.Executor` is only used if its bean name is exactly `taskExecutor`. Otherwise the pool is built, held in memory, and never used by `@Async`.

## 5. With Boot's auto-configuration, adding one bean removes the default pool

Boot's `TaskExecutionAutoConfiguration` creates an 8-thread pool (`task-n`). It does that only **if there is no other `Executor` bean**. I imported it and then added my own beans:

| Case | Threads that ran the work | Total |
|---|---|---|
| Boot auto-configuration only | 8 (`task-n`) | 518 ms |
| plus my JDK `Executor` named `ioExec` | **40** (`SimpleAsyncTaskExecutor-n`) | 166 ms |
| plus my 2-thread `reportsPool` | **2** (`reports-n`) | 2,061 ms |

Adding an `Executor` for some other purpose (an HTTP client, a scheduler helper, a library's executor) switches the default pool off. `@Async` then ends up in one of the two situations from sections 2 and 4, and the application still starts and runs.

{{< bars title="Total time for 40 calls of 100 ms, by which executor @Async found" unit=" ms" >}}
no executor bean (thread per call) | 136
8-thread pool found | 536
2-thread pool found by accident | 2080
{{< /bars >}}

## 6. Three smaller ones

| What I did | What happened |
|---|---|
| `@Async("mialPool")` (a typo) | The context **started normally**. The first call threw `NoSuchBeanDefinitionException`, and the error is thrown to the caller. |
| `@Async` on a **`private`** method, called from inside the class | Ran on the **caller's thread** (`main`). No error, no log line. |
| `@Async` on a **`final`** method | Ran on the **caller's thread**. No error, no log line. |
| `SimpleAsyncTaskExecutor` with `setConcurrencyLimit(50)`, 200 calls of 200 ms | 51 extra threads at the peak, but **submitting the 200 calls took 669 ms**: the caller is blocked once 50 are running. |

The last row is a real way to bound the fallback, and it's backpressure of a kind: but the thing that waits is the **caller**, usually a request thread. A bounded pool with a queue and a rejection policy is a better place to decide that.

## The results

| What I ran | Result |
|---|---|
| `@Async`, no executor bean, 2,000 calls of 500 ms | **2,000** threads, one per call |
| One executor bean (2 threads, any name) | used for **all** `@Async`: 2,080 ms vs 136 ms |
| Two executor beans, none named `taskExecutor` | back to **thread per call**, one INFO line |
| Two beans, one `@Primary` / named `taskExecutor` / named in `@Async` | the chosen 8-thread pool |
| JDK `Executor` bean not named `taskExecutor` | **ignored** |
| Boot auto-configuration plus my own `Executor` bean | default 8-thread pool **removed** |
| `@Async("typo")` | fails at the **first call**, not at startup |
| `private` or `final` `@Async` method | runs on the **caller's thread**, silently |

## What I'd do

- **Define one executor on purpose and say so**: a bean named `taskExecutor`, or implement `AsyncConfigurer.getAsyncExecutor()`. Then the lookup has nothing to guess.
- **Give any other pool a name and use `@Async("name")`** for its work, so the pool you built for reports doesn't become everyone's default.
- **Set a thread name prefix** on every pool. The prefix is how you can tell in a log or a thread dump which executor ran something.
- **Bound the pool**: threads, queue and a rejection policy. The first post linked under "Related" below measures what an unbounded queue costs.
- **Add a test per `@Async` method** that checks the thread name starts with the expected prefix. It catches every case in this post, including a bean someone adds later.
- **Search the logs for the INFO line** ("No task executor bean found" or "More than one TaskExecutor bean found"). It is logged once, at the first `@Async` call after a deploy.
- **Call `@Async` methods from another bean**, and keep them `public` and non-`final`.

> [!NOTE] Not measured
> I didn't run a full Spring Boot application with a web server, only its task auto-configuration class. I didn't measure the memory cost of thousands of threads, `@Async` with virtual threads, `TaskDecorator`, AspectJ mode, JDK-proxy (interface) beans, or other Spring and Boot versions: the lookup rules are version-specific, so check yours. The numbers are from one machine with sleeping tasks, so read them as the relative differences, not as capacity.

## The checklist

- [ ] Which executor does each `@Async` method really run on? Is that checked by a test?
- [ ] Is there exactly one bean named `taskExecutor` (or an `AsyncConfigurer`) so the default is explicit?
- [ ] Does any other pool, scheduler or library executor bean exist that could change the lookup?
- [ ] Is every `Executor` bean that should be used a `TaskExecutor`, or named `taskExecutor`?
- [ ] Do all pools have a thread name prefix, bounded threads and a bounded queue?
- [ ] Are the `@Async("name")` values covered by tests, so a typo fails before production?
- [ ] Are `@Async` methods `public`, non-`final`, and called from another bean?
- [ ] Has anyone searched the logs for the "No task executor bean found" line?

Related: what the default pool does under overload is in [@Async never said no](/tech/async-unbounded-queue/). Other behaviours that depend on what's in the context are in [Spring bean scope surprises](/tech/spring-bean-scope-surprises/), and the other way to get a thread per task is in [Virtual threads surprises](/tech/virtual-threads-surprises/).
