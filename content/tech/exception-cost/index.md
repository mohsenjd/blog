---
title: "How Much Does a Java Exception Cost? Stack Depth, Stack Traces and Logging, Measured"
date: 2026-12-19T00:09:00Z
draft: false
slug: exception-cost
description: "I measured the cost of throwing and catching an exception on JDK 25. Returning an error code through 10 method calls took 7 ns. Throwing an exception through the same calls took about 800 ns, an exception without a stack trace still 430 ns, and printing its stack trace 3,000 ns. At 200 frames, printing the trace took 38 microseconds. Parsing a million strings with try/catch was the fastest way when all were valid, and 15 times slower when half were invalid."
topics: ["java", "performance"]
tags: ["java", "exceptions", "performance", "jit", "benchmarks"]
related: ["exceptions-that-hide-the-real-cause", "finding-hot-spots-with-jfr", "logs-you-never-got", "logging-costs"]
tested_with: ["JDK 25"]
results:
  - value: "7 vs 800 ns"
    label: "return an error code vs throw, through 10 calls"
  - value: "38 µs"
    label: "throw and print the stack trace, 200 frames deep"
  - value: "15×"
    label: "slower parsing with try/catch when half the input is invalid"
---

> **TL;DR:** On JDK 25, returning an error code back through **10** method calls took **7 ns**. Throwing an exception through the same calls took about **800 ns**. Turning off the stack trace only halved that, to **430 ns**: most of the remaining cost is unwinding the stack, not recording it. Reading the stack trace pushed it to **2,000 ns**, and printing it, as a logger does, to **3,000 ns**. At **200 frames**, about what a framework adds, throwing cost **9.6 µs** and printing the trace **38 µs**. Caught in the same method, an exception without a stack trace cost only **30 ns**, most likely because the JIT turned it into a jump. In real code: parsing a million strings with `try { parseInt } catch` was the **fastest** way when every string was valid, a tie at 1% invalid, and **15 times slower** when half were invalid.

"Exceptions are slow" is one of those things everybody has heard and few people have measured. It's half true. A thrown exception costs far more than a normal return. But that cost is in microseconds, and it only shows up when the exception is thrown often. The question that matters is **how often**, and what the code does with the exception after catching it.

## The setup

- **JDK 25** with default settings, on a laptop.
- No JMH, so I wrote a small benchmark carefully. Each case ran in a **fresh JVM**, warmed up for 3 seconds, then timed for 5 rounds of 1 second each. I report the **median** time per operation. The 5 rounds were within about 10% of each other in every case, and repeating a case in a new JVM gave nearly the same median.
- One operation: call a method that calls itself **N** times (the stack depth), and fails at the bottom. The failure travels back up and is handled at the top, either as a return value or as a caught exception.
- What happened at the bottom:

| Case | Code |
|---|---|
| `return` | `return -1;` and every level passes it up |
| `throw` | `throw new IllegalArgumentException("bad input: " + x);` |
| no stack trace | an exception created with `super(message, null, false, false)`, which turns off the stack trace |
| shared instance | `throw SHARED;`, one exception object created once and reused |
| `+ getStackTrace()` | `throw`, and the catch block calls `e.getStackTrace()` |
| `+ printStackTrace()` | `throw`, and the catch block prints the trace into a `StringWriter`, as a logger formats it |

## 1. The cost, by stack depth

{{< bars title="One failure, 10 calls deep" unit=" ns" >}}
return an error code | 7
throw, no stack trace | 427
throw | 808
throw + getStackTrace() | 2003
throw + printStackTrace() | 2993
{{< /bars >}}

| Case | 0 frames | 10 frames | 100 frames | 200 frames |
|---|---|---|---|---|
| `return` | 1.9 ns | **6.7 ns** | 265 ns | 544 ns |
| `throw` | 238 ns | **808 ns** | 4,963 ns | 9,633 ns |
| no stack trace | **30 ns** | 427 ns | 3,391 ns | 6,766 ns |
| shared instance | | 418 ns | 3,406 ns | |
| `throw` + `getStackTrace()` | | 2,003 ns | 13,147 ns | |
| `throw` + `printStackTrace()` | 969 ns | 2,993 ns | 19,499 ns | **38,332 ns** |

(The `return` column grows with depth too, because 200 method calls take time whatever they return. The comparison that matters is between the rows in each column.)

Four things stand out.

**Creating the exception isn't the main cost.** The usual advice is that "exceptions are expensive because of the stack trace", and so to turn it off or reuse one instance. Both helped, and by the same amount: at 10 frames, from 808 ns to about 420 ns. At 100 and 200 frames they saved only about 30%. Most of what's left is **unwinding**: the JVM has to leave every frame between the `throw` and the `catch`, and look for a handler in each one. The deeper the throw, the more that costs, with or without a stack trace.

**Using the stack trace costs more than recording it.** When an exception is created, the JVM records the stack in a compact internal form. `getStackTrace()` turns that into `StackTraceElement` objects with class names, method names and line numbers. That more than doubled the cost at 10 frames (808 → 2,003 ns). Printing the trace, which is what `log.warn("...", e)` does, adds formatting on top: **3 µs at 10 frames, 19.5 µs at 100 and 38 µs at 200.** In a Spring application, a stack of 100 to 200 frames is easy to reach.

**At 0 frames, the JIT can remove most of it.** When the `throw` and the `catch` ended up in the same compiled method, the exception without a stack trace cost **30 ns**: little more than building the message string. Most likely the JIT turned the throw into a plain jump (I didn't check the compiled code). With the stack trace on, it still had to record it (238 ns). This is why a micro-benchmark that throws and catches in one method can make exceptions look almost free.

**Even the cheapest exception is about 60 times the cost of a return** at 10 frames (427 vs 6.7 ns). That's fine for a real error. It's not fine for something that happens on every call.

## 2. A real case: parsing input with try/catch

A common pattern is to let `Integer.parseInt` decide whether a string is a number:

```java
static Integer viaCatch(String s) {
  try { return Integer.parseInt(s); }
  catch (NumberFormatException e) { return null; }
}

static Integer viaCheck(String s) {
  if (s.isEmpty() || s.length() > 9) return null;
  for (int i = 0; i < s.length(); i++) {
    char c = s.charAt(i);
    if (c < '0' || c > '9') return null;
  }
  return Integer.parseInt(s);
}
```

1,000,000 strings, with a varying share of invalid ones like `"4711x"`. Median of the last 5 of 8 passes:

| Invalid strings | try/catch | check first |
|---|---|---|
| 0% | **6.4 ms** | 8.3 ms |
| 1% | 11.7 ms | 11.6 ms |
| 50% | **184.7 ms** | **12.2 ms** |

{{< bars title="Parsing 1,000,000 strings, half of them invalid" unit=" ms" >}}
try/catch | 185
check first | 12
{{< /bars >}}

With valid input, try/catch was the **fastest**, because it doesn't look at each character twice. At 1% invalid, the two were equal. At 50% invalid, it was **15 times slower**: 500,000 exceptions at about 350 ns each, close to the shallow-stack numbers above. `NumberFormatException` is created deep inside `parseInt`, with a stack trace and a message, and both are thrown away immediately.

That's the real rule. An exception for something **rare** is fine, even cheaper than checking first. An exception for something that happens to **a large share of calls** (invalid rows in an import, "not found" on most lookups, a validation failure for every other request) turns a nanosecond operation into a microsecond one.

> [!NOTE] What 38 µs means for a service
> One logged exception at 200 frames cost 38 µs of CPU here. At 1,000 such errors per second, that's about 4% of one core, plus whatever the logger does to write it to a file or send it somewhere. It rarely shows up for normal error rates. It does show up when something starts failing **every** request, which is the moment the service can least afford it.

## The results

| What I measured | Result |
|---|---|
| Return an error code, 10 frames | **6.7 ns** |
| Throw, 10 frames | **808 ns** |
| Throw without a stack trace, or a shared instance, 10 frames | ~**420 ns** |
| Throw + `printStackTrace()`, 10 / 100 / 200 frames | **3.0 / 19.5 / 38.3 µs** |
| Throw and catch in the same method, no stack trace | **30 ns** (most likely optimized by the JIT) |
| Parse 1 M strings, try/catch vs check, 0% invalid | **6.4** vs 8.3 ms |
| Same, 50% invalid | **184.7** vs **12.2 ms** |

## What I'd do

- **Use exceptions for errors, not for expected outcomes.** If a meaningful share of calls "fail" (not found, invalid input, already exists), return a value that says so: `Optional`, a result type, a boolean.
- **Check before parsing** when invalid input is common, for example in imports and user input. When it's rare, try/catch is fine and simpler.
- **Be careful about logging stack traces for expected failures.** Printing the trace was the most expensive part in every test. Log the message, and keep full traces for errors you actually need to investigate.
- **Don't reach for no-stack-trace exceptions as a performance fix.** They saved up to half the cost at 10 frames and about 30% at 100, and they make real failures much harder to debug (see [exceptions that hide the real cause](/tech/exceptions-that-hide-the-real-cause/)).
- **If exceptions show up in a profile**, look at how often they're thrown, not how expensive each one is. A JFR recording shows both (see [finding hot spots with JFR](/tech/finding-hot-spots-with-jfr/)).

> [!NOTE] Not measured
> I didn't use JMH, so treat the numbers as careful estimates, not exact values. I didn't test several threads throwing at once, exceptions crossing virtual-thread or reflection boundaries, `StackWalker`, the cost of a real logging framework writing to disk, or other JVMs. Each benchmark is a few lines on one machine. The ratios between the cases matter more than the exact nanoseconds.

## The checklist

- [ ] Is any exception thrown for an outcome that happens on a large share of calls?
- [ ] Do imports or parsers use try/catch to detect invalid input that's common?
- [ ] Are expected failures logged with full stack traces?
- [ ] Does any code create exceptions without stack traces "for performance", and is it worth the debugging cost?
- [ ] When an error rate spikes, how much CPU goes into building and logging exceptions?

Related: the exception mistakes that hide what actually went wrong are in [8 ways Java code hides the real error](/tech/exceptions-that-hide-the-real-cause/), and logs that get dropped under load in [the logs you never got](/tech/logs-you-never-got/).
