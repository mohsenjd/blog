---
title: "How Much Garbage Does Common Java Code Make? Bytes per Call, Measured"
date: 2026-12-23T00:04:00Z
draft: false
slug: java-allocation-cost
description: "I measured the exact bytes allocated per call for 27 everyday Java operations on JDK 25. String.format allocated 516 bytes against 68 for concatenation. Pattern.matches allocated 1,392 bytes because it compiles the regex every call, 10 times a precompiled pattern. replaceAll allocated 728 bytes against 48 for replace. A stream sum allocated 208 bytes against none for a loop. Building 5 million strings with format caused 48 young collections; concatenation caused 6."
topics: ["java", "performance"]
tags: ["allocation", "garbage-collection", "string", "streams", "regex"]
related: ["java-object-memory-cost", "java-string-surprises", "choosing-a-garbage-collector", "reading-files-in-java", "compact-object-headers-java-25", "off-heap-memory-java-25", "vector-api-simd-java-25", "java-benchmarks-that-lie"]
tested_with: ["JDK 25"]
results:
  - value: "516 vs 68 bytes"
    label: "String.format vs concatenation for one short string"
  - value: "1,392 vs 136 bytes"
    label: "Pattern.matches vs a precompiled Pattern, per match"
  - value: "48 vs 6"
    label: "young collections for 5 million strings: format vs concatenation"
---

> **TL;DR:** Garbage collection pauses and CPU follow how fast you allocate, and allocation is invisible in the code. I measured the **exact bytes allocated per call** (the JVM's own per-thread counter) for 27 ordinary operations on JDK 25. (1) **`String.format`: 516 bytes**, 198 ns; concatenation: **68 bytes**, 20 ns. (2) **`Pattern.matches(regex, s)`: 1,392 bytes**, because it compiles the regex every call; a precompiled `Pattern`: **136 bytes**. (3) **`replaceAll`: 728 bytes**; `replace`: **48**. (4) **`split(",")` on 5 fields: 352 bytes**; `indexOf` and `substring` for two fields: 128. (5) A stream `sum()` over 100 numbers: **208 bytes**; a `for` loop: none (24 for the boxed result). (6) **`new Exception("x")`: 728 bytes**. (7) Producing 5 million strings with `format` caused **48 young collections** in a 256 MB heap; concatenation caused **6**.

You can't see allocation by reading code, and a profiler's CPU view often hides it, but it sets how often the garbage collector runs, and how much of your memory bandwidth goes to creating objects you're about to throw away. I wanted a table of what common calls cost.

## The setup

- **JDK 25**, one local machine, a single Java file. Bytes come from the JVM's per-thread allocation counter, which counts every byte allocated by the thread.
- Each operation: 300,000 warm-up calls, then 2,000,000 measured calls. The results were stored in a ring array so that the JIT compiler couldn't remove them. Numbers are **bytes per call** and **nanoseconds per call**.
- Where the operation returns a number, the result is boxed to be stored, and that box (16 or 24 bytes) is included in the figure.
- All data is made up: `Example Book`, a five-field line of text, a 100-number list.
- The JIT compiler can remove some allocations (for example it removed all of the allocation for `Optional` here: 0 bytes). Results for your own code may be lower than these; the **ranking** is the point.

## 1. Building strings

| Operation | Bytes per call | ns per call |
|---|---|---|
| `"book-" + id + "-" + title` | **68** | 20 |
| `new StringBuilder().append(...).toString()` | 83 | 23 |
| `String.valueOf(i)` | 48 | 9 |
| `"x".repeat(100)` | 144 | 9 |
| `String.format("book-%d-%s", id, title)` | **516** | **198** |

`String.format` is 7.6 times the allocation and 10 times the time of the concatenation, because it parses the format string on every call, creates a `Formatter`, and boxes the arguments. It's fine for something that happens a few times per request, and expensive in a loop or a hot path. The compiler turns `+` into an efficient sequence, so there's no need to hand-write a `StringBuilder` for a fixed number of parts (the builder was a little *worse*).

## 2. Parsing text

| Operation | Bytes per call | ns per call |
|---|---|---|
| `split(",")` on a 5-field line of text | **352** | 84 |
| `indexOf` + `substring` for the first 2 fields | 128 | 15 |
| `Integer.parseInt("1042")` (plus the boxed result) | 16 | 4 |
| `Pattern.matches(regex, s)` | **1,392** | 135 |
| `ISBN.matcher(s).matches()`, precompiled `Pattern` | 136 | 51 |
| `"a,b,c".replaceAll(",", ";")` | **728** | 154 |
| `"a,b,c".replace(",", ";")` | **48** | 6 |

{{< bars title="Bytes allocated per call, matching one short string" unit=" B" >}}
Pattern.matches (compiles each time) | 1392
precompiled Pattern + matcher | 136
{{< /bars >}}

Three habits that cost real memory: compiling a regex on every call (put the `Pattern` in a `static final` field, 10 times less garbage), using `replaceAll` when you don't need a regex (15 times more), and `split` when you need only the first fields. Note that the precompiled version still allocates a matcher: 136 bytes for each match.

## 3. A 100-element list of numbers

| Operation | Bytes per call | ns per call |
|---|---|---|
| `for` loop summing a `List<Integer>` | 24 (the boxed result) | 55 |
| `stream().mapToInt(x -> x).sum()` | **208** | 106 |
| `IntStream.range(0, 100).sum()` | 120 | 39 |
| `stream().filter(even).map(x * 2).toList()` | **1,760** | **733** |
| loop: filter and multiply into a new `ArrayList` | 1,744 | **241** |
| `Arrays.stream(int[]).filter(even).map(x * 2).toArray()` | **944** | 221 |

For the sum, the stream pipeline itself costs about **180 bytes** of objects that the loop doesn't create. For filter-and-map, **both** versions build a list of 50 boxed `Integer`s (50 × 16 bytes = 800 bytes, plus the list), so the allocation is nearly the same and the loop is 3 times faster. The big saving is in the last row: keeping the numbers as `int[]` through the pipeline roughly halves the garbage, because nothing is boxed.

## 4. Small things that add up

| Operation | Bytes per call | ns per call |
|---|---|---|
| `map.get(Long)` with a computed key (boxes the key) | **24** | 6 |
| `Optional.ofNullable(x).map(...).orElse(0)` | **0** | 4 |
| `List.of(a, b, c)` / `Arrays.asList(a, b, c)` | 104 / 104 | 8 / 9 |
| lambda capturing a variable | **16** | 3 |
| lambda capturing nothing | **0** | 3 |
| `new Exception("x")` | **728** | **446** |
| `LocalDate.of(...).format(ISO_LOCAL_DATE)` | 176 | 46 |
| `Instant.now()` | 24 | 25 |

A non-capturing lambda is created once and reused, and a capturing one is a new object per evaluation (small). The `Optional` result is the JIT compiler at work: it saw the object never escaped, so it never created it. Don't rely on that in a big method. An exception costs **728 bytes** and 446 ns before anything is thrown, mostly for the stack trace that is captured (see [the cost of exceptions](/tech/exception-cost/)); a `Long` key on a map lookup is a small allocation (24 bytes), at a million lookups per second it is 24 MB per second.

## 5. Allocation shows up as collections

Bytes per call become collections per second. I produced 5 million strings of the form `book-<number>-Example Book`, with a 256 MB heap and a 64 MB young generation, and counted collections (the second pass of each approach, two runs):

| Approach | Time for 5 million | Young collections |
|---|---|---|
| concatenation (`"book-" + i + "-" + title`) | **43–50 ms** | **7** |
| `String.format("book-%d-%s", i, title)` | **398–418 ms** | **50** |

That is **7 times** the collections and **9 times** the time. The time spent in the collector itself was tiny here (a few milliseconds), because nothing but the current batch of strings was alive, and young collections of dead objects are cheap. Pauses grow with the amount of **live** data and with how many young objects survive, not with the number of collections. What a high allocation rate does cost: CPU for creating and zeroing the objects, cache and memory traffic, more frequent collections, and **earlier promotion of objects to the old generation** when something live is waiting at the moment a collection happens. If you see frequent young collections in a GC log, a table like this one tells you where to look.

A small piece of arithmetic to scale it: a request that calls `String.format` 50 times allocates about 26 KB for those calls; at 2,000 requests per second that's **52 MB per second** for something that could have been about 7 MB per second.

## The results

| What I measured | Result |
|---|---|
| `String.format` vs concatenation | **516** vs **68** bytes |
| `Pattern.matches` vs precompiled `Pattern` | **1,392** vs **136** bytes |
| `replaceAll` vs `replace` | **728** vs **48** bytes |
| `split(",")`, 5 fields, vs `indexOf` + `substring`, 2 fields | **352** vs **128** bytes |
| Stream `sum` vs `for` loop, 100 numbers | **208** vs **0** (plus the boxed result) |
| `new Exception("x")` | **728** bytes |
| 5 million strings: format vs concatenation | **50** vs **7** young collections |

## What I'd do

- **Put every `Pattern` in a `static final` field**, and use `replace` and `indexOf` when no regex is needed.
- **Use concatenation or a `StringBuilder`** on hot paths, and keep `String.format` for messages that are built rarely.
- **Don't parse a whole line** with `split` when you need the first fields.
- **Use primitive streams or loops** where the numbers are a million long; the boxed `Stream<Integer>` version costs memory for every element (see [what Java objects cost](/tech/java-object-memory-cost/)).
- **Don't create exceptions for control flow.**
- **Look at the allocation rate** (a JFR recording shows allocation by call site; see [finding hot spots with JFR](/tech/finding-hot-spots-with-jfr/)) before changing anything, and change only the top few lines.

> [!NOTE] Not measured
> I didn't test other garbage collectors (G1 and ZGC allocate differently in thread-local buffers, but the per-call bytes are the same), `StringBuilder` with a preset capacity, `String.formatted`, text blocks, `MessageFormat`, Jackson or any other library, virtual threads, or other JDK versions. The JIT compiler can remove allocations that I kept alive on purpose using a ring array, and in real code it will sometimes remove them for you. The collection counts are from a small heap and a small young generation, to make the effect visible, and don't predict pauses in a production setup.

## The checklist

- [ ] Is any regex compiled inside a method that runs often?
- [ ] Is `replaceAll` or `split` used on a hot path without needing a regex?
- [ ] Is `String.format` called in a loop or on every request?
- [ ] Do streams over `Integer` or `Long` lists run in a hot path?
- [ ] Is anyone watching the allocation rate (or young collections per second)?

Related: what the objects themselves cost is in [what Java objects really cost in memory](/tech/java-object-memory-cost/), the String behaviours are in [Eight Java String surprises](/tech/java-string-surprises/), and how the collector copes with garbage is in [choosing a garbage collector](/tech/choosing-a-garbage-collector/).
