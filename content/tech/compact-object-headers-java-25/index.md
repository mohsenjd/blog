---
title: "Compact Object Headers on Java 25: What 4 Bytes per Object Buys a Real Heap"
date: 2026-12-28T00:01:00Z
draft: false
slug: compact-object-headers-java-25
description: "I ran the same programs on JDK 25 with and without -XX:+UseCompactObjectHeaders. A 1M-entry HashMap used 15% less heap, 2M records in a list 8.6% less, and 5M boxed Integers 0%. An allocation-heavy loop did about 10% fewer collections and ran about 4% faster, and random map lookups were no faster. The identity hash cost nothing extra."
topics: ["java", "performance"]
tags: ["jvm", "memory", "jdk25", "object-headers", "garbage-collection"]
related: ["java-object-memory-cost", "choosing-a-garbage-collector", "java-allocation-cost"]
tested_with: ["JDK 25"]
results:
  - value: "15% less"
    label: "live heap of a 1M-entry HashMap (106.7 MB down to 90.5 MB)"
  - value: "0% less"
    label: "live heap of 5M boxed Integers in an ArrayList (105.2 MB both ways)"
  - value: "about 4% faster"
    label: "allocation-heavy loop, with about 10% fewer collections (random lookups: no gain)"
---

> **TL;DR:** JDK 25 can shrink every object header from 12 bytes to 8 with one flag, `-XX:+UseCompactObjectHeaders`. [An earlier post](/tech/java-object-memory-cost/) showed the per-object sizes. Here I ran whole programs both ways, five runs each. (1) **Live heap:** a 1,000,000-entry `HashMap<Integer, String>` went from **106.7 MB to 90.5 MB (15% less)**, 2 million small records in a list from 167 MB to 152.6 MB (**8.6% less**), 300,000 small lists from 48.1 to 43.0 MB (about 10% less), and 5 million boxed `Integer`s in a list **did not change at all** (105.2 MB). (2) **Allocation-heavy loop:** about **10% fewer collections** (90 to 81) and a median round about **4% faster** (68 to 72 ms down to 64 to 69 ms), with no gain in total GC time. (3) **Random lookups** in a 2-million-entry map and a full list scan were **no faster** (43 to 46 ns vs 44 to 50 ns per `get`). (4) An **identity hash code** did not make objects bigger. It is a memory flag, not a speed flag, and the saving depends on what your objects look like.

Every Java object starts with a header. On a 64-bit JVM with compressed references that has been 12 bytes, and object sizes round up to a multiple of 8. JDK 25 makes an 8-byte header a supported option. It is off by default, so you have to ask for it. The question for a real service is "how much does my heap shrink, and does anything get slower?".

## The setup

- **JDK 25**, on an 8-core machine, plain Java files. Each program ran in a fresh JVM, **five runs** per setting (three for the memory tables, which agreed to within a few tenths of a MB).
- The only difference between the two settings is the flag. No code changes.
- Heap numbers are **live heap after forced garbage collections** (the used heap, minus what was there before building the data), not what the OS reports for the process.
- Data is made up: small book records, lists of strings, maps keyed by number.
- Throughput runs used a 256 MB heap, memory runs a 2 to 3 GB heap, both with the default collector (G1).

## 1. When does it save anything? Only when the padding allows it

Bytes allocated per object (1,000,000 of each, measured by the thread's allocation counter):

| Object | Default | Compact headers |
|---|---|---|
| `new Object()` | 16 | **8** |
| `Long`, `Double` | 24 | **16** |
| `HashMap` (empty) | 48 | **40** |
| `Object[3]` | 32 | **24** |
| `byte[1]` | 24 | **16** |
| `Integer`, class with one `int` | 16 | 16 |
| class with `int, int, reference` | 24 | 24 |
| record `Book(String, int, int)` | 24 | 24 |
| `ArrayList` (empty) | 24 | 24 |
| `String` of 8 characters (the `String` plus its `byte[8]`) | 48 | 48 |
| `byte[16]`, `int[4]` | 32 | 32 |

The header shrinks by 4 bytes, but object sizes round up to 8, so the saving shows up only where those 4 bytes cross an 8-byte boundary. A `Long` (12 + 8 = 20, rounded to 24) drops to 16. An `Integer` (12 + 4 = 16) can't go below 16. Roughly half the shapes shrink and half stay the same, which is why the next section has such different results.

## 2. What a real heap looks like

Live heap after GC, default vs compact (three runs each; they agreed to within 0.2 MB except for the last row, where compact ranged from 43.0 to 44.3 MB):

| Data | Default | Compact | Change |
|---|---|---|---|
| 2,000,000 `Book` records in an `ArrayList` (each with its own short title) | 167.0 MB (83.5 bytes each) | 152.6 MB (76.3) | **8.6% less** |
| 5,000,000 boxed `Integer`s in an `ArrayList` | 105.2 MB (21.0 bytes each) | 105.2 MB (21.0) | **0%** |
| 1,000,000 entries in a `HashMap<Integer, String>` (each value its own short string) | 106.7 MB | 90.5 MB | **15% less** |
| 300,000 small `ArrayList`s of 4 short strings | 48.1 MB | 43.0 to 44.3 MB | **8 to 11% less** |

{{< bars title="Live heap, default vs compact object headers" unit=" MB" >}}
HashMap, 1M entries (default) | 106.7
HashMap, 1M entries (compact) | 90.5
Records, 2M (default) | 167
Records, 2M (compact) | 152.6
{{< /bars >}}

The `HashMap` gains most because each entry is a small node object (header, hash, key, value, next: 28 bytes, rounded to 32 by default, 24 with compact headers) and that is 8 bytes saved per entry. The small `byte[]` inside each value string saves another 8 (19 bytes rounded to 24 becomes 15 rounded to 16), which together fits the 16 bytes per entry I measured. The records gain mostly the same way, from the `byte[]` inside each title string, since the `Book` object itself stays 24 bytes. The list of boxed `Integer`s gains nothing, because the `Integer` stays 16 bytes and the array holds only references. It shows what to expect for any "list of small boxed numbers": nothing.

## 3. Throughput and GC

An allocation-heavy loop (3 million iterations of: a small `HashMap`, a list of three records, a few strings; 12 rounds, the median of the last 8), 256 MB heap, five runs each:

| | Default | Compact headers |
|---|---|---|
| Median round | 68 to 72 ms | **64 to 69 ms** (about 4% faster) |
| Collections in the whole run | 90 | **81** |
| Total GC time | 21 to 24 ms | 23 to 33 ms |

The program allocates less, so it fills the young generation more slowly and collects about 10% less often. The round time improves by a few percent. **Total GC time did not improve** in these runs (it was slightly higher, within the run-to-run noise at this size), so don't expect shorter pauses from this flag.

## 4. Lookups and scans: no gain

A 2,000,000-entry `HashMap<Integer, Book>`, a million random `get`s per pass, and a loop over all the records in a list, 7 rounds each, five JVMs each:

| | Default | Compact headers |
|---|---|---|
| random `get` | 43.0 to 45.9 ns | 44.3 to 50.0 ns |
| scan of the list | 9.9 to 10.7 ns per record | 9.5 to 10.3 ns per record |

Smaller objects can fit more per cache line, so I looked for a speed-up here, and didn't find one. The lookups were, if anything, a little slower, though only a few nanoseconds over a noisy range. The memory saving is real, and a speed gain on this kind of access is not something I could show.

## 5. The identity hash code

A class that doesn't override `hashCode()` gets an identity hash the first time it's asked. I built 3 million objects of each of three shapes, with and without calling `hashCode()`, and measured the live heap after a full GC:

| Object (bytes per object, including the 4-byte array slot) | Default: no hash / hash taken | Compact: no hash / hash taken |
|---|---|---|
| `new Object()` | 20.2 / 20.2 | 12.4 / 12.2 |
| class with one `int` | 20.2 / 20.2 | 20.2 / 20.2 |
| class with `int, int, reference` | 28.2 / 28.2 | 28.2 / 28.2 |

Taking the hash did not make any of the objects bigger, even after the full collection moved them. I checked because the hash has to be stored somewhere, and an object that grows when someone calls `hashCode()` would be a nasty surprise for a heap full of keys.

## The results

| What I ran | Default | Compact headers |
|---|---|---|
| `new Object()`, `Long`, `Object[3]`, `byte[1]` | 16, 24, 32, 24 bytes | 8, 16, 24, 16 bytes |
| `Integer`, record `Book`, `String` of 8 characters | 16, 24, 48 bytes | unchanged |
| 1M-entry `HashMap` | 106.7 MB | **90.5 MB** |
| 2M records in a list | 167.0 MB | **152.6 MB** |
| 5M boxed `Integer`s in a list | 105.2 MB | 105.2 MB |
| allocation-heavy loop, collections | 90 | **81** |
| allocation-heavy loop, median round | 68 to 72 ms | 64 to 69 ms |
| random `get` in a 2M-entry map | 43 to 46 ns | 44 to 50 ns |
| identity hash code | no growth | no growth |

## What I'd do

- **Try it where memory is the limit**: a service with a large cache or many small objects, or one that is sized by its heap. Expect a few percent to 15% less live heap, and a smaller drop if most of the heap is arrays and boxed numbers.
- **Don't expect faster requests or shorter pauses** from it. I saw a small drop in allocation work and no change in lookups or GC time.
- **Measure your own heap**: compare the used heap after a full GC, with and without the flag, under a realistic load. The per-shape table in section 1 tells you whether your objects are likely to shrink.
- **Roll it out like any JVM flag**: one instance first, with the flag in the same place you keep the rest of your JVM options, and compare heap and GC logs.
- **Re-check any tool that looks inside the JVM**, such as agents, profilers or libraries that use unsafe memory access. I didn't test any.

> [!NOTE] Not measured
> I used only the default collector (G1) and heaps up to 3 GB. I didn't test ZGC, Shenandoah or the parallel collector, heaps of 32 GB or more (references get bigger there), containers with memory limits, agents or profilers, lock-heavy code, or startup time. The throughput numbers come from one loop on one machine, with about 4% between the settings and a few percent of run-to-run noise, so call it "slightly faster", not a figure to plan with. Live-heap figures are from forced collections, which differ from what the OS reports for the process.

## The checklist

- [ ] Is memory (heap or container size) a limit for this service, so that 5 to 15% matters?
- [ ] Is most of the heap small objects (maps, records, small lists) or large arrays and boxed numbers?
- [ ] Have you compared live heap after a full GC with and without the flag under a realistic load?
- [ ] Do you compare GC logs and latency too, not just heap size?
- [ ] Do any agents, profilers or native libraries need to be checked with the flag?
- [ ] Is the flag set in one place with your other JVM options, and rolled out to one instance first?

Related: the per-object sizes behind this are in [What Java objects cost in memory](/tech/java-object-memory-cost/), the collector choice is in [Choosing a garbage collector](/tech/choosing-a-garbage-collector/), and the allocation side is in [What allocation costs in Java](/tech/java-allocation-cost/).
