---
title: "Why Your Java Benchmark Lies: Eight Traps Measured on JDK 25 (One Didn't)"
date: 2026-12-30T00:02:00Z
draft: false
slug: java-benchmarks-that-lie
description: "I wrote eight small Java benchmarks and measured how far each can be wrong on JDK 25. A loop whose result was unused took 0.000 ns per iteration instead of 0.6. A literal argument got 16 times faster. The same code was 12 times slower in its first round, 3 to 4 times slower with four implementations than with one, and timing each call individually made a 0.55 ns read look like 10 ns. One famous trap did not show up at all."
topics: ["java", "performance", "practices"]
tags: ["benchmark", "jit", "warm-up", "jdk25", "measurement"]
related: ["load-testing-pitfalls", "vector-api-simd-java-25", "java-allocation-cost", "scopedvalue-vs-threadlocal"]
tested_with: ["JDK 25"]
results:
  - value: "0.000 ns"
    label: "per iteration for a loop whose result was thrown away (0.6 ns when it was used)"
  - value: "12× slower"
    label: "the first round of a benchmark vs the same code once the JIT had finished"
  - value: "3 to 4×"
    label: "slower with 4 implementations behind an interface than with 1 (the usual benchmark has 1)"
---

> **TL;DR:** A benchmark can be fast, stable, and wrong. I wrote eight small ones on JDK 25 and compared each trap with its fix, three JVMs each. (1) **Dead code:** a loop whose result nobody read ran in **0.000 ns per iteration**, against **0.6 ns** when the result was used. (2) **Constant folding:** `Integer.bitCount` of a literal took **0.03 ns**, of a varying number **0.5 to 0.56 ns**: 16×. (3) **Warm-up:** the first round of the same call ran at **140 ns**, the steady state at **12 ns**: **12×**. (4) **A timer around each call:** `System.nanoTime()` cost **9.4 to 9.8 ns**, so timing single array reads said **10 ns** each, while the whole loop said **0.55 ns**. (5) **One implementation behind an interface:** 0.74 to 0.78 ns per call, against **2.4 to 2.9 ns** with four implementations, and **1.6 to 1.9 ns** (once 3.3) with one again after the JIT had seen four. (6) **Sorted data:** 0.40 ns per element instead of 0.77. (7) **An object that never escapes:** 0.50 ns, against 1.8 ns once it was stored in a field. (8) **On-stack replacement**, which is supposed to ruin benchmarks written in `main`, **did not** here: the loop in `main` was 5 to 15% *faster*.

Most of this blog shows numbers, and a number is only worth anything if it measures what you think it does. JIT-compiled languages make that hard: the JVM rewrites your code while it runs, and it is allowed to throw away work that has no visible effect. So here is a list of ways to be wrong, each with the wrong number, the right number, and the cause.

## The setup

- **JDK 25**, on an 8-core machine, plain Java files. I did **not** run JMH (the standard benchmark harness), which exists to handle most of this. The point here is what a quick hand-made loop that anyone can paste does.
- A small helper runs each loop 3 times as warm-up and takes the **median of 7** timed runs, converted to nanoseconds per operation. Each experiment was repeated in **3 fresh JVMs**, and I show the range.
- All data is generated numbers and made-up shapes.

## 1. Dead code: the JIT skips work nobody uses

```java
for (int i = 0; i < N; i++) { Math.sqrt(i); }          // result ignored
for (int i = 0; i < N; i++) { sum += Math.sqrt(i); }   // result used
```

| Loop of 50 million | Time per iteration (3 JVMs) |
|---|---|
| result thrown away | **0.000 ns** |
| result added to a sum that is used | 0.61 to 0.63 ns |

The first loop did nothing: the compiler saw that `Math.sqrt` has no side effects and nobody reads the result, so it deleted the call, and then the loop. "0.000 ns" is not a result, it's a sign that the benchmark measured an empty loop. Fix: use the result in a way the compiler can't remove (add it to a total, and store the total somewhere that is read, for example a `volatile` field).

## 2. Constant folding: a literal is computed once, at compile time

```java
s += Integer.bitCount(0x5a5a5a5a);   // literal argument
s += Integer.bitCount(i);            // argument changes
```

| Argument | Time per iteration (3 JVMs) |
|---|---|
| a literal constant | **0.031 to 0.035 ns** |
| the loop counter | 0.51 to 0.56 ns |

That's **16×** from nothing but the argument. The JIT worked out the answer once and added it each time. Real code rarely calls a function with the same literal a hundred million times. Fix: take the inputs from an array or a generator that the compiler can't predict.

It doesn't happen for every call. In a quick single run, `Math.sqrt(2.0)` against a varying argument was 0.72 vs 0.65 ns, and `Math.pow(2.5, 3.5)` was 30.4 vs 31.0 ns, so no difference at all. Whether a call gets folded depends on the call, which is exactly why you can't tell by looking.

## 3. Warm-up: the first seconds are a different program

`Integer.parseInt` on a 7-character string, in rounds of 20,000 calls, in one JVM (3 JVMs, the first two rounds varied most):

| Round | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 to 12 |
|---|---|---|---|---|---|---|---|---|
| ns per call | 140 to 143 | 151 to 239 | 40 to 42 | 33 to 35 | 24 to 25 | 24 to 25 | 12.6 to 13.5 | **11.9 to 12.3** |

{{< bars title="Same call, in successive rounds of 20,000 calls (first JVM)" unit=" ns" >}}
round 1 | 143
round 2 | 239
round 3 | 41
round 4 | 35
round 5 | 24.5
round 7 | 13.5
round 8 | 12
round 12 | 12
{{< /bars >}}

The first round was **12 times** slower than the steady state, and it took about 140,000 calls to get there: the JVM starts by interpreting, then compiles with a quick compiler, then with the optimizing one. A benchmark that runs 10,000 iterations and prints the average reports a program that doesn't exist: mostly interpreter. Fix: warm up until the numbers stop changing, and then measure. And if production restarts often, the slow first seconds are part of the answer too (see [the AOT cache post](/tech/jdk25-aot-cache-startup/)).

## 4. The timer costs more than the thing you time

```java
long s = System.nanoTime(); work(); total += System.nanoTime() - s;   // around each call
```

| What | Result (3 JVMs) |
|---|---|
| cost of one `System.nanoTime()` call | **9.4 to 9.8 ns** |
| timing each of 5 million array reads one at a time | 9.5 to 10.3 ns per read |
| timing the whole loop once and dividing | **0.55 to 0.56 ns** per read |

Timing every call measured the timer: it was about **18 times too slow**. Anything shorter than a few hundred nanoseconds has to be timed in a loop, with the clock called once around the whole loop.

## 5. One implementation behind an interface

An interface with an `area()` method, called 100 times over each of 10,000 shapes. The JIT remembers which classes it has seen at each call site. With one class it calls the method directly and inlines it. With more, it has to look the method up.

| Shapes in the array | Time per call (3 JVMs) |
|---|---|
| 1 kind (what a benchmark usually has) | **0.74 to 0.78 ns** |
| 2 kinds | 0.71 to 0.74 ns |
| 4 kinds (like a real program) | **2.40 to 2.91 ns** |
| 1 kind again, after the same JVM had run the 4-kind version | 1.60 to 1.86 ns |
| 4 kinds first, then 1 kind, in a fresh JVM | 1.64, 1.69 and **3.31** ns |

{{< bars title="Time per area() call, by how many implementations the JIT has seen" unit=" ns" >}}
1 kind | 0.77
2 kinds | 0.72
4 kinds | 2.7
1 kind, after seeing 4 | 1.7
{{< /bars >}}

The benchmark with one class was **3 to 4× faster** than the same code with four. And it stays slower afterwards: once the JIT has seen four classes at that call site, a loop that uses only one is still 2 to 2.4× slower than a fresh JVM. A benchmark that runs several scenarios in one JVM, one after another, is measuring the earlier scenarios as well as the current one. Fix: one scenario per JVM (that's what "fork" means in JMH), and a benchmark with the same variety of types as production.

## 6. The data decides: sorted vs shuffled

The sum of the values at least 128, over the same 10,000 numbers:

| Order | Time per element (3 JVMs) |
|---|---|
| shuffled | 0.75 to 0.78 ns |
| sorted | **0.40 to 0.41 ns** |

Same code, same values, **1.9× faster** when sorted, because the CPU can predict the `if` when the answers come in long runs. If your benchmark data is sorted, or all the same, or small enough to be remembered by the CPU's branch predictor, the result won't hold for real input. Fix: use data with the shape and the randomness of production.

## 7. The object that never existed

```java
P p = new P(i, i + 1); s += p.x() + p.y();                       // used only here
P p = new P(i, i + 1); HOLD[i & 1023] = p; s += p.x() + p.y();   // also stored
```

| Version | Time per iteration (3 JVMs) |
|---|---|
| object used only inside the loop body | **0.50 ns** |
| the same object also stored in an array | 1.80 to 1.88 ns |

If the JIT can prove an object doesn't escape, it can skip allocating it. The first loop probably allocated nothing, which I didn't check in the compiled code, but the timing is consistent with it. A benchmark of "how long does `new P` take?" that doesn't let the object escape measures an addition. (More on what allocation really costs in [another post](/tech/java-allocation-cost/).)

## 8. The trap that didn't bite: on-stack replacement

The classic advice says a long loop written directly in `main` runs in a special "on-stack replaced" form that is slower than the same loop in a method that gets called repeatedly. I ran 400 million iterations both ways:

| Where the loop is | Time per iteration (3 JVMs) |
|---|---|
| directly in `main` | **0.87 to 0.91 ns** |
| in a method called 400 times | 0.96 to 1.02 ns |

The loop in `main` was **5 to 15% faster**, the opposite of the advice. Either this JDK handles it well or this loop is too simple to show the effect. The lesson isn't that the advice is wrong: it is that each of these effects depends on the code, and you have to measure rather than trust a list, including this one.

## The results

| Trap | Wrong number | Right number |
|---|---|---|
| result not used | 0.000 ns | 0.61 to 0.63 ns |
| literal argument | 0.03 ns | 0.51 to 0.56 ns |
| first round, no warm-up | 140 ns | 12 ns |
| timer around each call | 9.5 to 10.3 ns | 0.55 to 0.56 ns |
| 1 type behind an interface | 0.74 to 0.78 ns | 2.40 to 2.91 ns with 4 types |
| sorted data | 0.40 ns | 0.75 to 0.78 ns shuffled |
| object that never escapes | 0.50 ns | 1.80 to 1.88 ns when it escapes |
| loop in `main` (OSR) | 0.87 to 0.91 ns | 0.96 to 1.02 ns: **no trap here** |

## What I'd do

- **Be suspicious of any result that is too good or too round**: `0.000 ns`, or 16 times faster than anything similar.
- **Use JMH when the number matters.** It handles warm-up, forks one JVM per scenario, and offers a `Blackhole` for the dead-code trap. I didn't run it for this post.
- **Use every result**, take inputs that vary, and time loops, not single calls.
- **Warm up until the numbers are stable**, and report the warm-up as a separate cost if restarts matter.
- **Run each scenario in its own JVM**, and repeat it in a few fresh JVMs to see the spread.
- **Make the benchmark look like production**: the same types behind the interfaces, the same data shape and size, the same heap and collector.
- **Cross-check with a profiler or a real load test.** If a small benchmark disagrees with production, believe production.

> [!NOTE] Not measured
> I didn't run JMH, and I didn't look at the compiled code (for example with `-XX:+PrintCompilation` or `PrintAssembly`), so the explanations for each trap come from how the timings behave, not from inspecting what the JIT did. I didn't test garbage collector effects, CPU frequency changes, other processors, or other JDK versions. The timings are for tiny loops on one machine, so use them as examples of the size of the error, not as speeds to expect.

## The checklist

- [ ] Is every computed result used, so the loop can't be removed?
- [ ] Do the inputs vary, rather than being the same literal every time?
- [ ] Is there a warm-up phase, and have the numbers stopped changing before you measure?
- [ ] Is the clock read once around a loop, not around each call?
- [ ] Does each scenario run in its own JVM, with the same mix of types as production?
- [ ] Is the data the same shape, size and order as real data?
- [ ] Do the objects in the loop escape the way they do in real code?
- [ ] Has the number been repeated in several fresh JVMs, and does a profiler or load test agree?

Related: the same problem for whole systems is in [Load testing pitfalls](/tech/load-testing-pitfalls/), a measured use of vector instructions with its own warm-up cost is in [Vector API on JDK 25](/tech/vector-api-simd-java-25/), and the allocation side is in [What allocation costs in Java](/tech/java-allocation-cost/).
