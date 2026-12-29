---
title: "Off-Heap Memory in Java 25: MemorySegment vs Direct ByteBuffer vs byte[]"
date: 2026-12-29T00:01:00Z
draft: false
slug: off-heap-memory-java-25
description: "I compared a byte[], a direct ByteBuffer and the new MemorySegment on JDK 25. Reads, writes and copies were within 10 to 20% of each other. What differed was lifetime: pushing 3.8 GB through 64 MB buffers took 19 collections and 317 MB of process memory with direct buffers, and no collections and 130 MB with an Arena. The direct-memory limit did not apply to Arena segments at all."
topics: ["java", "performance"]
tags: ["jdk25", "memorysegment", "bytebuffer", "off-heap", "arena"]
related: ["oomkilled-but-the-heap-was-fine", "java-allocation-cost", "reading-files-in-java"]
tested_with: ["JDK 25"]
results:
  - value: "317 MB vs 130 MB"
    label: "peak process memory pushing 3.8 GB through 64 MB buffers: allocateDirect vs Arena with close()"
  - value: "19 vs 0"
    label: "garbage collections needed to free that native memory"
  - value: "4 of 20 vs 20 of 20"
    label: "64 MB buffers allocated under a 256 MB direct-memory limit: ByteBuffer vs Arena"
---

> **TL;DR:** Java 25 has three ways to hold bytes: a `byte[]` on the heap, a direct `ByteBuffer` outside it, and the newer **`MemorySegment`** from the foreign memory API, whose memory belongs to an **`Arena`** you close. I compared them on JDK 25. (1) **Speed is a tie**: summing 64 MB of ints took **0.50 ns per element** for `int[]`, 0.50 to 0.54 for a direct `IntBuffer` and 0.55 for a segment; random reads **2.6 to 2.7 ns** vs about **3.1 to 3.3 ns** for the segment; copying 64 MB ran at **28 GB/s** for `System.arraycopy` and **33 to 40 GB/s** for the others. Off-heap is not a speed trick. (2) **Lifetime is the difference**: pushing **3.8 GB** through 64 MB buffers with a 256 MB direct-memory limit took **19 garbage collections** and a **317 MB** process with `allocateDirect`, and **no collections** and **130 MB** with an `Arena` and `close()`. (3) The **`MaxDirectMemorySize` limit does not apply to `Arena`**: 4 of 20 buffers of 64 MB fit under a 256 MB limit as `ByteBuffer`s, and all 20 as segments. (4) Mistakes become exceptions: out-of-bounds, use after close and use from the wrong thread each threw instead of crashing.

People reach for off-heap memory to go faster, or to keep large data out of the garbage collector's way. The first reason didn't hold up in these tests. The second one is about **when the memory is freed**, and that is where the three differ.

## The setup

- **JDK 25**, on an 8-core machine, one Java file. Each speed test ran in **3 fresh JVMs**, with the median of 5 or 7 passes inside each.
- `int[]` and `byte[]` live on the heap. A direct `ByteBuffer` is memory outside the heap that the garbage collector frees later. A `MemorySegment` from `Arena.allocate(...)` is memory outside the heap that is freed **when you close the arena**. `Arena.ofAuto()` is the variant that leaves it to the garbage collector, like a direct buffer.
- Process memory (RSS) is what the operating system reports for the process, which is what a container limit sees. I read it with `ps` every 25 ms during the run.
- No data of any meaning: buffers are filled with a counter or random bytes.

## 1. Reading and writing: about the same

64 MB of ints (16 million elements), the time per element, 3 JVMs:

| | Sequential sum | Random reads |
|---|---|---|
| `int[]` on the heap | 0.50 to 0.51 ns | 2.65 to 2.72 ns |
| direct `IntBuffer` | 0.50 to 0.54 ns | 2.58 to 2.61 ns (one JVM: 4.53) |
| `MemorySegment` (`getAtIndex`) | 0.55 ns | 3.13 to 3.29 ns |

The segment was about **10% slower** for sequential access and about **15 to 20% slower** for random reads in these runs. All three are tiny numbers. Random reads are slow because the data doesn't fit in the CPU caches, not because of how the memory is held. If you expected "native memory is faster", this is the answer: it isn't.

## 2. Copying: slightly faster off-heap

Copying 64 MB (median of 7 copies, 3 JVMs):

| Copy | Time | Rate |
|---|---|---|
| `byte[]` to `byte[]` (`System.arraycopy`) | 2.2 ms | 27.8 to 28.0 GB/s |
| direct `ByteBuffer` to direct `ByteBuffer` | 1.5 to 1.7 ms | 35.9 to 40.4 GB/s |
| `MemorySegment` to `MemorySegment` | 1.7 to 1.8 ms | 34.5 to 37.8 GB/s |
| `byte[]` into a `MemorySegment` | 1.6 to 1.9 ms | 33.2 to 38.1 GB/s |
| `MemorySegment` into a `byte[]` | 1.6 to 1.7 ms | 35.9 to 38.0 GB/s |

Bulk copies involving native memory were about 20 to 45% faster than the heap-to-heap copy, and `MemorySegment.copy` was as fast as the buffer version. That is a real difference, but it is for one large copy on one machine (and a copy this size sits mostly in memory bandwidth). It is not a reason on its own to move data off the heap.

## 3. Allocating: how the memory gets freed matters

I allocated a buffer, wrote one byte, and dropped it, many times (the median of 5 runs; the collection counts are for all 5 runs of that row, 3 JVMs):

| Size | `byte[]` | `allocateDirect` | `Arena` + `close()` each time | `Arena.ofAuto()` |
|---|---|---|---|---|
| 4 KB | 255 to 312 ns | 303 to 328 ns | 72 to 90 ns | 219 to 313 ns |
| 64 KB | 1,049 to 1,129 ns | 1,898 to 2,094 ns | 741 to 756 ns | 1,909 to 2,238 ns |
| 1 MB | 13,363 to 14,532 ns | 19,321 to 20,250 ns | 13,391 to 14,932 ns | 28,994 to 30,936 ns |
| collections at 1 MB (5 runs) | 68 to 85 | 7 | **0** | 8 |

{{< bars title="Time to allocate and drop a 1 MB buffer (typical JVM)" unit=" µs" >}}
byte[] | 14.5
allocateDirect | 19.5
Arena + close() | 13.9
Arena.ofAuto() | 30.2
{{< /bars >}}

Two things stand out:

- **`Arena` with `close()` was as fast as `byte[]` at 1 MB and the fastest at the other sizes, and it needed no garbage collections.** The two variants that leave the freeing to the garbage collector (`allocateDirect` and `ofAuto`) were slower, and caused collections even though the Java heap was nearly empty. Native memory freed by the collector has to wait for a collection to notice that the object is gone.
- The `byte[]` variant ran many collections (68 to 85 at 1 MB), but they were cheap (young-generation, about 20 ms for all of them), because the garbage dies young.

The 4 KB row is the least reliable: all four variants are well under a microsecond, and my `byte[]` and `ByteBuffer` versions keep a reference in a field so the JIT can't remove them, while the arena version closes its segment, so the JIT may treat it differently. I would not make a decision from that row.

## 4. Pushing 3.8 GB through a 256 MB limit

I allocated 60 buffers of 64 MB, touched each page, and dropped each one, with `-Xmx256m -XX:MaxDirectMemorySize=256m` (3 runs each):

| How | Time | Collections | Peak process memory (start: 54 MB) |
|---|---|---|---|
| `allocateDirect`, dropped | 119 to 130 ms | **19** (34 to 39 ms) | **317 MB** |
| `Arena` + `close()` | 122 to 130 ms | **0** | **127 to 132 MB** |

{{< bars title="Peak process memory while allocating 3.8 GB in 64 MB buffers" unit=" MB" >}}
allocateDirect, dropped | 317
Arena + close() | 130
{{< /bars >}}

The time is the same, but the direct buffers needed 19 collections. As I understand it, when the limit is reached the JDK triggers a garbage collection and waits for the cleaner to free memory, which fits what I saw. The arena version freed each buffer on the spot, so the process never held more than one at a time (about 70 MB above the starting size). The direct-buffer version sat at the limit the whole time. In a container with a memory limit, that is the difference between needing 130 MB and needing 320 MB.

## 5. The limit that doesn't apply

I kept allocating 64 MB buffers without freeing them, under `-XX:MaxDirectMemorySize=256m`:

| How | Result |
|---|---|
| direct `ByteBuffer` | stopped after **4** buffers with `OutOfMemoryError: Cannot reserve 67108864 bytes of direct buffer memory (allocated: 268435456, limit: 268435456)` |
| `Arena` segments | **all 20** (1.28 GB) allocated, no error |

`MaxDirectMemorySize` limits direct `ByteBuffer`s. It does not limit memory from an arena, so that flag is no longer the safety net for native memory. The process just keeps growing until the container kills it, which looks like the case in [OOMKilled but the heap was fine](/tech/oomkilled-but-the-heap-was-fine/). If you adopt `Arena` for large allocations, put the limit in your own code (a counter of live bytes, or a pool).

## 6. Mistakes become exceptions

| Mistake | Result |
|---|---|
| read past the end of a segment | `IndexOutOfBoundsException` ("Out of bound access on segment ...") |
| read a segment after its arena was closed | `IllegalStateException: Already closed` |
| use a confined arena's segment from another thread | `WrongThreadException: Attempted access outside owning thread` |
| read past the end of a direct `ByteBuffer` | `IndexOutOfBoundsException` |

These are the failures that used to be JVM crashes with `Unsafe`. Here they are ordinary exceptions with a clear message.

## The results

| What I ran | Result |
|---|---|
| Sum 64 MB of ints | `int[]` 0.50 ns, `IntBuffer` 0.50 to 0.54, `MemorySegment` 0.55 |
| Random reads in 64 MB | `int[]` 2.7 ns, `IntBuffer` 2.6, `MemorySegment` 3.1 to 3.3 |
| Copy 64 MB | `arraycopy` **28 GB/s**, buffers and segments **33 to 40 GB/s** |
| Allocate and drop 1 MB | `byte[]` 14 µs, direct 19 to 20 µs, `Arena` + `close()` 13 to 15 µs, `ofAuto` 29 to 31 µs |
| 3.8 GB through 64 MB buffers | direct: 19 collections, 317 MB. `Arena` + `close()`: 0 collections, 130 MB |
| 64 MB buffers under a 256 MB direct limit | `ByteBuffer`: 4, then `OutOfMemoryError`. `Arena`: 20 of 20 |
| Out of bounds, after close, wrong thread | exceptions, no crash |

## What I'd do

- **Don't move data off the heap to make access faster.** Reads were as fast or slightly slower, and copies were a bit faster.
- **Use `Arena` with try-with-resources for native memory with a clear scope** (one request, one batch, one file). It is freed on the spot, with no collection needed.
- **Pool long-lived I/O buffers** (direct `ByteBuffer`s or segments) instead of allocating one per request.
- **Avoid `Arena.ofAuto()` and `allocateDirect` for large, short-lived buffers**: they were the slowest here, and depend on the garbage collector to free memory.
- **Add your own limit to native allocations.** `MaxDirectMemorySize` doesn't cover `Arena`.
- **Size the container for heap plus native memory**, and look at process memory, not only heap.

> [!NOTE] Not measured
> I didn't call native functions (`Linker`), map files (`FileChannel.map`), use the Vector API, or test `Arena.ofShared()` (closing a shared arena has to coordinate with other threads, and I didn't measure how long that takes). I also didn't test multi-threaded access, other collectors than the default (G1), other operating systems, or the `--enable-native-access` warnings that appear with some native calls. Everything came from one machine and simple loops: the 4 KB allocation row is the least reliable, the memory-bandwidth numbers will be different on other hardware, and the process-memory numbers come from `ps`, sampled every 25 ms.

## The checklist

- [ ] Is anything off the heap only because it was assumed to be faster?
- [ ] Does native memory have a clear owner and a close, for example an `Arena` in try-with-resources?
- [ ] Are large, short-lived direct buffers allocated per request, rather than pooled?
- [ ] Does any code rely on `MaxDirectMemorySize` as a limit for memory that comes from an `Arena`?
- [ ] Does the container limit cover heap, direct buffers and arena memory together?
- [ ] Is process memory (not just heap) part of the dashboards for services that use native memory?
- [ ] Are segments handed between threads only from shared arenas?

Related: native memory that the heap numbers don't show is in [OOMKilled but the heap was fine](/tech/oomkilled-but-the-heap-was-fine/), the heap side of allocation is in [What allocation costs in Java](/tech/java-allocation-cost/), and the file side is in [Reading files in Java](/tech/reading-files-in-java/).
