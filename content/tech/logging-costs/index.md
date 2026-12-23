---
title: "What a Log Line Costs: Concatenation, Flushing, Async and Stack Traces"
date: 2026-12-23T00:03:00Z
draft: false
slug: logging-costs
description: "I measured logging on JDK 25 with SLF4J and Logback. A disabled debug line that concatenates a 100-element list took 1,046 ns; with a {} placeholder it took 11.5 ns. Flushing every line cost 5 times more than buffering, and %class.%method:%line cost 11 to 14 times more. Logging an exception with its stack trace was 11 times slower and 35 times bigger than logging its message. And a default async appender silently dropped 21% of 250,000 lines."
topics: ["java", "performance", "practices"]
tags: ["logging", "logback", "slf4j", "async", "exceptions"]
related: ["logs-you-never-got", "exception-cost", "finding-hot-spots-with-jfr"]
tested_with: ["JDK 25", "SLF4J 2.0", "Logback 1.5"]
results:
  - value: "1,046 ns → 11.5 ns"
    label: "a disabled debug line with a 100-item list: concatenation vs {}"
  - value: "21% dropped"
    label: "lines lost by a default async appender in a 250,000-line burst"
  - value: "35× bigger"
    label: "a logged stack trace vs the exception message, per line"
---

> **TL;DR:** Experiments with SLF4J 2.0 and Logback 1.5 on JDK 25. (1) With `DEBUG` **off**, `log.debug("items " + list)` on a 100-element list took **1,046 ns** per call, because the string is built before `debug` is called; `log.debug("items {}", list)` took **11.5 ns**. (2) Arguments are evaluated anyway: `log.debug("v {}", costly(i))` called `costly` **5,000,000 times out of 5,000,000**, with the level off. (3) Writing 200,000 lines to a file: buffered **0.43 µs** per line, flush on every line **2.1 µs** (5×), a pattern with `%class.%method:%line` **4.9–6.1 µs** (11–14×). (4) `log.error("failed", e)` with a 50-frame exception took **8–9 µs** and wrote **1,667 bytes**; logging only the message took **0.7 µs** and **48 bytes**. (5) A Logback `AsyncAppender` with default settings **dropped 21%** of a fast burst of 250,000 `INFO` lines (53,335 lines) without a message; with `discardingThreshold` set to 0 it kept all of them and wasn't slower.

Logging is cheap when it's off and when you use it the way the documentation says. But the ways to get it wrong look the same in the code, and a few of them lose data. I wanted numbers.

## The setup

- **JDK 25**, **SLF4J 2.0.17**, **Logback 1.5.34**, one local machine, serial garbage collector.
- Each timing: a warm-up first (2,000,000 calls, or 50,000 lines), then the measured calls. Allocation is the exact bytes allocated by the thread, from the JVM's own counter.
- The file tests wrote to a local file and deleted it afterwards. Log content is made up (`loaded book 12345 with 300 pages`).
- Timings are short loops with a JIT compiler that is good at removing work, so the "0 bytes" results below depend on that. Real code with larger methods may allocate more; the **order** of the results is the useful part.

## 1. The level is off, and the cost is still there

The root level was `INFO`, so `DEBUG` was disabled. 5,000,000 calls each, with a small `Book` record whose `toString` I counted:

| Code | Time per call | Allocated per call | `toString` called |
|---|---|---|---|
| `log.debug("book " + book)` | **27.1 ns** | **208 bytes** | **5,000,000** |
| `log.debug("book {}", book)` | 6.0 ns | 0 | **0** |
| `if (log.isDebugEnabled()) log.debug("book " + book)` | 2.7 ns | 0 | 0 |
| `log.atDebug().log(() -> "book " + book)` | 2.7 ns | 0 | 0 |
| `log.debug("constant message")` | 2.3 ns | 0 | 0 |

Concatenation builds the string before `debug` can check the level, so the work is done and thrown away: 208 bytes of garbage per call, and a call to `toString` every time. That is small for a small object. For a bigger one it isn't:

| `log.debug(...)` with a 100-element list, level off | Time per call |
|---|---|
| `"items " + items` | **1,046 ns** |
| `"items {}", items` | **11.5 ns** |
| `if (isDebugEnabled()) ...` | 13.4 ns |

That's **90 times** the cost for a line that never prints. A hot path with a debug line that dumps a collection or a request object is a performance problem that doesn't show in the logs at all.

The `{}` form passes the object and only calls `toString` if the line is written. The guard and the lambda form (`atDebug().log(() -> ...)`) are for when the *message* needs real work to build.

## 2. The arguments are evaluated either way

```java
log.debug("v {}", costly(i));
```

| Calls | `costly(i)` ran |
|---|---|
| 5,000,000 | **5,000,000** times |

The placeholder only delays building the **message**. Java evaluates the argument expressions before the call, so a method call, a database lookup or a JSON serialization inside the argument happens whether the line prints or not. Only a plain variable or field is free. Use the guard, or the lambda form, when the argument is computed.

## 3. What an enabled line costs

200,000 `INFO` lines to a file, after a warm-up, one thread, two runs:

| Configuration | Time per line | Relative |
|---|---|---|
| buffered (`immediateFlush` false) | **0.42–0.43 µs** | 1× |
| flush on every line (the default) | **2.06–2.10 µs** | **5×** |
| buffered, with `%class.%method:%line` in the pattern | **4.90–6.11 µs** | **11–14×** |

{{< bars title="Cost of one log line" unit=" µs" >}}
buffered | 0.43
flush every line | 2.1
class, method and line in the pattern | 5.5
{{< /bars >}}

- **Flushing every line** is Logback's default for safety: a crash loses nothing. Buffering is much faster, and loses up to a buffer's worth of lines if the process is killed. It's a choice, and the cost is 5×.
- **`%class`, `%method` and `%line`** work by capturing a stack trace for every line. That's the most expensive pattern element there is, and it's easy to add and forget. Use the logger name (`%logger`) instead, which is free.

## 4. Logging an exception

A 50-frame exception, 20,000 `log.error` calls, buffered file:

| Call | Time per call | Bytes written per call |
|---|---|---|
| `log.error("failed", e)` (message and stack trace) | **8.0–9.4 µs** | **1,667** |
| `log.error("failed: {}", e.getMessage())` | **0.7 µs** | **48** |

That is **11 to 13 times** the time and **35 times** the bytes. Creating and throwing the exception itself took 3.7 µs here (see [the cost of exceptions](/tech/exception-cost/)). One stack trace per failing request is exactly what you want when it's rare. When a dependency is down and every request fails, a service logging 1,000 stack traces per second writes about **1.6 MB per second** of the same trace, pushes real lines out of the log retention window, and spends a core on formatting. The usual fix is to log the full trace once, then log the message (or a count) while the same error repeats.

## 5. The async appender that dropped lines

`AsyncAppender` moves the file writing to another thread, so the application thread only puts the event in a queue. With a queue of 8,192 events and a burst of 250,000 `INFO` lines as fast as one thread can produce them:

| Configuration | Lines in the file | Producer time per line |
|---|---|---|
| synchronous, buffered | 250,000 | 0.54 µs |
| `AsyncAppender`, default settings | **196,665** (**21% missing**) | 0.79 µs |
| `AsyncAppender`, `discardingThreshold` = 0 | 250,000 | 0.65 µs |

By default Logback's async appender **discards** `TRACE`, `DEBUG` and `INFO` events when the queue is more than 80% full, to protect the application from slow logging, and it doesn't tell you. The missing lines are the ones you'll want during an incident, which is also when the log volume is highest. Setting `discardingThreshold` to `0` stopped the dropping. Then, when the queue is full, the application thread **waits** for room (the default for a full queue), which is a choice too: lose log lines, or slow the request. Decide which one you want, and measure the queue under peak load (see also [logs you never got](/tech/logs-you-never-got/)).

## The results

| What I ran | Result |
|---|---|
| Disabled `debug` with a 100-item list: concatenation / `{}` | **1,046 ns** / **11.5 ns** |
| Expensive argument with the level off | evaluated **5,000,000 of 5,000,000** times |
| Buffered / flush-every-line / caller-info pattern | **0.43** / **2.1** / **4.9–6.1 µs** per line |
| Stack trace vs message only | **8–9 µs** vs **0.7 µs**; **1,667** vs **48** bytes |
| Default `AsyncAppender`, 250,000 lines in a burst | **21%** dropped |

## What I'd do

- **Use `{}` placeholders** and never concatenate in a log call.
- **Guard or use a lambda** when an argument is a method call or builds something big.
- **Don't put `%class`, `%method` or `%line` in a production pattern.** Use `%logger`.
- **Decide on `immediateFlush` on purpose.** The default is the slow, safe choice.
- **Log a stack trace once per kind of failure**, then the message.
- **Set the async appender's `discardingThreshold`, queue size and behaviour when full deliberately**, and test with a burst bigger than your normal peak.
- **Count lines**, not just look at them: compare the number of events you expect with the number written.

> [!NOTE] Not measured
> I didn't test console output or JSON encoders, `log4j2` (its async loggers work differently), MDC cost, `%d` date formatting in detail, logging from many threads at once, disk speed effects (a slow or network disk changes the buffered numbers), log rotation, or other versions of Logback. The numbers come from one machine; the file tests were two runs each. The "0 bytes" figures rely on the JIT compiler removing allocations in a tight loop.

## The checklist

- [ ] Does any log call concatenate strings with `+`?
- [ ] Does any log argument call a method that does real work?
- [ ] Does the production pattern include `%class`, `%method` or `%line`?
- [ ] Is `immediateFlush` set deliberately?
- [ ] Is a full stack trace logged on a path that can fail on every request?
- [ ] If there's an async appender: what happens to lines when its queue is full?

Related: logging that never reaches you is in [logs you never got](/tech/logs-you-never-got/), the cost of the exception itself is in [exception cost](/tech/exception-cost/), and a way to find the lines that really are hot is in [finding hot spots with JFR](/tech/finding-hot-spots-with-jfr/).
