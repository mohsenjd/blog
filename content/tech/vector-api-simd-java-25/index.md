---
title: "Java's Vector API on JDK 25: Up to 40× Faster, Except Where the JIT Already Did It"
date: 2026-12-30T00:01:00Z
draft: false
slug: vector-api-simd-java-25
description: "I ran the incubating Vector API against plain loops on JDK 25. Counting a byte in 64 MB went from 0.78 to 0.018 ns per byte (43×). A float sum was 17× faster than the obvious loop but only 5× faster than a hand-unrolled one, y += k * x gained nothing because the JIT already vectorizes it, and the first call took 21 ms before the code was even compiled."
topics: ["java", "performance"]
tags: ["jdk25", "vector-api", "simd", "incubator", "jit"]
related: ["java-allocation-cost", "load-testing-pitfalls", "jdk25-aot-cache-startup", "java-benchmarks-that-lie"]
tested_with: ["JDK 25 (jdk.incubator.vector)"]
results:
  - value: "43×"
    label: "counting one byte value in 64 MB: 0.78 ns down to 0.018 ns per byte"
  - value: "17× → 5×"
    label: "float sum on 4 KB: vs the obvious loop, then vs a hand-unrolled loop"
  - value: "1.0×"
    label: "y += k * x: the JIT already turns the plain loop into vector code"
---

> **TL;DR:** The Vector API (`jdk.incubator.vector`, still incubating in JDK 25) lets Java code use the CPU's SIMD instructions directly. I compared it with plain loops for sums, a dot product, `y += k * x`, and counting a byte, at 4 KB, 1 MB and 64 MB of data, three JVMs each. (1) **Biggest win: scanning bytes.** Counting one byte value in 64 MB took **0.78 ns per byte** as a loop and **0.018 ns** with vectors: **43×**. (2) **The baseline matters.** A float sum was **17× faster** than the obvious loop, but only **5×** faster than the same loop written with 4 accumulators, because the obvious loop is limited by the order of the additions. (3) **Where the JIT already does it, there is no gain**: `y += k * x` was **1.0×**. (4) **Bigger data, smaller gain**: the float sum win dropped from 5× at 4 KB to **2.4 to 2.9×** at 64 MB, where memory is the limit. (5) **Warm-up is brutal**: the first call took **21 ms** (the scalar one took 11 µs), and for the next ~1,600 to 2,000 calls the vector code was about **20 to 40× slower than scalar** until it was compiled. (6) Float results differ in the last digits.

SIMD ("single instruction, multiple data") means one instruction adds 4, 8 or 16 numbers at once. The JIT compiler already uses it on simple loops. The Vector API is for the cases where it doesn't, and for code where you want to be sure. It comes with caveats, so I wanted to see what you really get.

## The setup

- **JDK 25**, on an 8-core machine whose preferred vector size is **128 bits**: 4 floats, 4 ints or 16 bytes per instruction. On a machine with wider vectors (256 or 512 bits) the gains would be larger. I only tested this one.
- The API is in an **incubator module**: it needs `--add-modules jdk.incubator.vector` at compile time and at run time, and the JVM prints a warning at startup. Its classes can still change between releases.
- Three sizes of float arrays: 1,024 elements (**4 KB**, fits in the closest CPU cache), 262,144 (**1 MB**) and 16,777,216 (**64 MB**, far bigger than the caches).
- Each test is the **median of 7 passes after warm-up**, in 3 fresh JVMs, so I show ranges. I print ns per element.
- Random data, no files, no I/O. Every result was also computed by both versions, and used, so the JIT couldn't throw the work away.

## 1. Sums and dot products: the baseline decides the answer

Float addition is not associative, so the JIT must add the numbers **in order**, and a plain `for` loop that sums floats waits for each addition to finish before starting the next. The Vector API lets you say "order doesn't matter", and it can add 4 numbers at once with several accumulators.

Speed-up of the vector version over each scalar version (ranges over 3 JVMs):

| Operation | 4 KB | 1 MB | 64 MB |
|---|---|---|---|
| float sum, vs the **obvious loop** | 17 to 18× | 15 to 16× (one run 27×) | 7 to 12× |
| float sum, vs a loop with **4 hand-written accumulators** | 5.0 to 5.1× | 3.9× | **2.4 to 2.9×** |
| dot product, vs the obvious loop | 12 to 19× | 10 to 11× | 5 to 8× |
| dot product, vs 4 hand-written accumulators | 5.2 to 5.4× | 3.8 to 4.1× | **2.2×** |
| int sum (`int` accumulator) | 3.1 to 3.9× | 2.0 to 2.1× | 2.0 to 2.2× |
| int sum (`long` accumulator) | 4.9 to 6.3× | 3.9 to 4.1× | 3.3 to 4.0× |

The "17×" is real, but half of it is not SIMD: it comes from using several accumulators, which you can do in plain Java without any new API. Against a fair baseline the gain is about **the number of lanes** (4 here), and it shrinks to **2 to 3×** when the data doesn't fit in the cache and memory becomes the bottleneck. The ns per element at 64 MB for the float sum were 0.18 to 0.19 (scalar, 4 accumulators) vs 0.06 to 0.08 (vector).

## 2. `y += k * x`: nothing to gain

| Size | Plain loop | Vector API | Speed-up |
|---|---|---|---|
| 4 KB | 0.056 to 0.058 ns | 0.055 to 0.077 ns | 0.7 to 1.1× |
| 1 MB | 0.088 to 0.091 ns | 0.088 to 0.091 ns | **1.0×** |
| 64 MB | 0.152 to 0.174 ns | 0.157 to 0.162 ns (one run: 0.525) | **1.0 to 1.1×** (one run: 0.3×) |

The JIT appears to turn this simple loop into vector instructions by itself (every element is independent, and the timings match), though I didn't look at the generated code. My hand-written vector version just did the same work with more code. (One run showed the vector version 3× slower at 64 MB, in a single JVM. I didn't find out why.) The rule: if a loop is simple, with no reduction across elements and no condition per element, **measure the plain loop first**.

## 3. Counting a byte: the big win

```java
for (byte b : data) if (b == target) count++;
```

| Size | Plain loop | Branch-free plain loop | Vector API | Speed-up (vs plain) |
|---|---|---|---|---|
| 4 KB | 0.24 to 0.27 ns/byte | 0.24 to 0.26 | 0.019 to 0.020 | **12 to 13×** |
| 1 MB | 0.27 to 0.37 | 0.28 to 0.34 | 0.017 to 0.018 | **16 to 21×** |
| 64 MB | 0.78 to 0.80 | 0.77 to 1.05 | 0.018 to 0.019 | **43×** |

{{< bars title="Speed-up of the Vector API over a fair plain loop, 1 MB of data" unit="×" >}}
float sum (vs 4 accumulators) | 3.9
dot product (vs 4 accumulators) | 4
int sum | 2.1
y += k * x | 1
count a byte | 16
{{< /bars >}}

The JIT did not seem to vectorize either scalar version (the branch-free one was as slow), and 16 bytes fit in one vector. At 64 MB the vector version runs at about **0.018 ns per byte, roughly 55 GB/s**, which looks memory-bound, so there is little left to gain. This is the shape that pays off: scan a lot of bytes and test each one (searching for a delimiter, counting newlines, checking for a value).

## 4. Warm-up: the first calls are slower than plain loops

I called a vector dot product of 1,024 floats in batches of 200 calls, in a fresh JVM, next to the plain loop (2 JVMs):

| Batch (200 calls each) | Vector ns per call | Scalar ns per call |
|---|---|---|
| 1 | 98,000 to 121,000 | about 4,800 |
| 2 | 16,600 to 19,400 | 2,300 to 3,000 |
| 3 to 8 | 11,500 to 28,700 | 720 to 1,400 |
| 9 | 650 to 5,600 | 730 |
| 10 to 12 | **78 to 84** | 730 to 740 |

Until the JIT compiles the vector code (about 1,600 to 2,000 calls here), it runs in a form that is about **20 to 40 times slower than the plain loop** (up to 120 µs for the very first calls). After that it's about **9× faster**. And the very first call in a fresh JVM, with nothing yet warmed up, took **21 to 22 ms**, against 11 to 12 µs for the plain version, because the API's classes have to be loaded first. For a long-running service that is nothing. For a command-line tool, a function that runs a few times, or the first requests after a deploy, it can cost more than the speed-up ever gives back.

## 5. The results differ in the last digits

Summing 1 million random floats between 0 and 1:

| Method | Result |
|---|---|
| plain loop | 524,396.0 |
| vector, 1 accumulator | 524,397.4 |
| vector, 4 accumulators | 524,397.7 |
| exact (summed as doubles) | 524,397.3 |

Different orders of addition round differently. Here the plain loop drifted farthest from the exact value, and the vector versions were closer, but the point is that **the answers are not identical**. Tests that compare floats for equality will fail, and a result that depends on the lane count of the machine can differ between machines.

## The results

| What I ran | Result |
|---|---|
| count a byte, 64 MB | **0.78 → 0.018 ns/byte (43×)** |
| count a byte, 4 KB / 1 MB | 12 to 13× / 16 to 21× |
| float sum vs the obvious loop, 4 KB | 17 to 18× |
| float sum vs 4 hand-written accumulators, 4 KB / 64 MB | 5× / **2.4 to 2.9×** |
| dot product vs 4 hand-written accumulators, 4 KB / 64 MB | 5.2 to 5.4× / 2.2× |
| `y += k * x` | **1.0×** (the JIT does it already) |
| first-ever vector call | **21 to 22 ms** vs 11 µs plain |
| calls before the vector code beats the plain loop | about **1,600 to 2,000** |
| float sum of 1M values | different last digits |

## What I'd do

- **Measure the plain loop first.** If the loop is simple, the JIT may already vectorize it.
- **Compare against a fair baseline**, including a hand-unrolled loop with several accumulators. Half the early "speed-up" was the baseline's fault.
- **Use the API for byte and character scanning, reductions on floats, and checks per element** (searching, counting, comparing, masks), on data that is large or processed many times.
- **Don't expect much on arrays much bigger than the CPU cache**: memory speed is the limit.
- **Keep it away from short-lived or cold code**: a 21 ms first call and thousands of slow calls are a poor trade for code that runs a few times.
- **Plan for the incubator status**: the flags, the startup warning, and the chance that the API changes.
- **Keep the plain loop as a fallback and a test oracle**, and compare results with a tolerance.

> [!NOTE] Not measured
> I tested one machine with 128-bit vectors, so the lane count and the speed-ups would be different with wider SIMD (and a different CPU can make the plain loops faster or slower). I didn't test `double`, `long` or `short` vectors, masks and gather/scatter operations, the `Vector` shuffles, other collectors, or multi-threaded use. I didn't investigate the one slow `y += k * x` run, and I didn't test what happens when the CPU has no suitable vector instructions, where the API falls back to slow code.

## The checklist

- [ ] Is the loop one the JIT can't vectorize (float reduction, per-element condition, bytes), or did you measure the plain loop first?
- [ ] Does the plain-loop baseline use several accumulators, so the speed-up isn't just from that?
- [ ] Is the data large enough, and processed often enough, to pay back the warm-up?
- [ ] Is the memory-bound case (data much bigger than the cache) expected to gain little?
- [ ] Do tests compare floating-point results with a tolerance rather than exactly?
- [ ] Is `--add-modules jdk.incubator.vector` in the build, the run configuration and the tests?
- [ ] Is there a plain version to fall back on?

Related: how warm-up and a harness can change the numbers is in [Load testing pitfalls](/tech/load-testing-pitfalls/), the allocation side of Java speed is in [What allocation costs in Java](/tech/java-allocation-cost/), and the startup side is in [JDK 25 AOT cache startup](/tech/jdk25-aot-cache-startup/).
