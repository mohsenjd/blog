---
title: "Serial, Parallel, G1 or ZGC: Same Median, and a Slowest Request From 695 ms to 86 ms"
date: 2026-12-18T00:02:00Z
draft: false
slug: choosing-a-garbage-collector
description: "I ran the same Java workload, a 600 MB cache and 2,000 requests per second, for 60 seconds with each of JDK 25's main garbage collectors, three times each. The median request took 0.9 ms with all of them. The slowest took up to 695 ms with Serial, 213 ms with Parallel, 153 ms with G1 and 86 ms with ZGC, whose own pauses never passed 0.2 ms. With 1 CPU, the JVM picked Serial by itself."
topics: ["java", "performance"]
tags: ["jvm", "garbage-collection", "g1", "zgc", "latency"]
related: ["oomkilled-but-the-heap-was-fine", "finding-hot-spots-with-jfr", "jdk25-aot-cache-startup", "java-object-memory-cost", "java-allocation-cost", "compact-object-headers-java-25"]
tested_with: ["JDK 25"]
results:
  - value: "0.9 ms"
    label: "median request with every collector"
  - value: "695 → 86 ms"
    label: "worst request, Serial vs ZGC (2 GB heap)"
  - value: "0.2 ms"
    label: "longest ZGC pause in 6 runs"
---

> **TL;DR:** I ran one Java workload, a **600 MB in-memory cache** with requests at a fixed **2,000 per second**, for **60 seconds** with each of JDK 25's main garbage collectors, **three times each**, on a 2 GB heap. The **median** request took **0.9 ms** with **every** collector. The differences were all in the slow tail: the **slowest request** took up to **695 ms** with **Serial**, **213 ms** with **Parallel**, **153 ms** with **G1** (the default) and **86 ms** with **ZGC**. ZGC's own pauses never went above **0.2 ms**, so the rest of its slow requests came from somewhere else. Serial used the **least CPU** for the same work. With a **4 GB** heap, ZGC's best run had a slowest request of **15 ms**, but its worst was still 87. And with **1 CPU**, the JVM silently chose **Serial** on its own.

Most Java services run on whatever garbage collector the JVM picks, and that's usually fine. Changing it is a one-flag decision with a reputation for being either magic or pointless. I wanted to see what actually changes, for a service-like workload, on the same machine.

## The setup

- **JDK 25** on a laptop with 8 cores, `-Xmx2g` (and `-Xmx4g` for a second round).
- A fake service in one Java process:
  - A **cache** of 600,000 entries of 1 KB each (about 600 MB of long-lived data).
  - **Requests** at a fixed rate of **2,000 per second**, on 8 threads. Each one reads 20 cache entries, builds about 250 KB of short-lived objects (strings and a 64 KB buffer), and **replaces 50 cache entries**, so old data keeps turning into garbage too (about 100 MB per second).
- Latency is measured from when each request was **scheduled** to start, not when it actually started. A request that waits behind a GC pause counts the wait.
- 5 seconds of warm-up, then **60 seconds** measured, **3 runs** per collector. GC pauses came from the JVM's safepoint log (`-Xlog:safepoint`), which measures every collector the same way.

## The results

Ranges are the lowest and highest of the 3 runs:

| Collector, 2 GB heap | Median | 99th percentile | 99.9th percentile | **Slowest request** | **Longest GC pause** | CPU used |
|---|---:|---:|---:|---:|---:|---:|
| **Serial** | 0.9 ms | 219–392 ms | 336–640 ms | **372–695 ms** | 371–694 ms | **21–22 s** |
| **Parallel** | 0.9 ms | 33–45 ms | 96–152 ms | **124–213 ms** | 123–207 ms | 29–31 s |
| **G1** (default) | 0.9 ms | 19–22 ms | 46–86 ms | **84–153 ms** | 66–101 ms | 27–29 s |
| **ZGC** | 0.9 ms | **2.1–6.1 ms** | 17–30 ms | **51–86 ms** | **0.1 ms** | 25–26 s |

{{< bars title="Slowest request, worst of 3 runs, 2 GB heap" unit=" ms" >}}
Serial | 695
Parallel | 213
G1 | 153
ZGC | 86
{{< /bars >}}

## 1. The median didn't change at all

**0.9 ms** with every collector, in every run. Most requests never meet a GC pause, so dashboards that show averages or medians show no difference between collectors. Everything below is about the slowest 1% of requests, which is also where users notice.

## 2. Serial and Parallel stop everything, and the pause grows with the heap

**Serial** cleans the whole heap with one thread while the application waits. Its slowest requests were **the length of a full collection**: the longest pause and the slowest request match almost exactly (694 ms and 695 ms in the worst run). In two exploratory runs of the same workload before the measured ones, single pauses reached **1.0** and **1.5 seconds**.

**Parallel** does the same work with all cores, so its pauses were about **3× shorter**, at the cost of more CPU. Both stop the application for the whole collection, so their pauses grow with the amount of live data.

But Serial used the **least CPU** of all four, **21 s** for the same minute of work, against 25–31 s for the others. When nobody waits for individual requests (a batch job, a report), stopping everything and cleaning up efficiently is a good deal.

## 3. G1: short pauses most of the time

G1, the default, splits the heap into regions and cleans part of it at a time, and does most of the marking while the application runs. Its 99th percentile was **more than 10× better** than Serial's, and its longest pauses were 66–101 ms. That's the trade-off it's designed for: pauses short enough for most services, without using much more CPU.

## 4. ZGC: tiny pauses, but not tiny slowest requests

ZGC does almost all of its work while the application runs. Its **longest pause in 6 runs was 0.2 ms**, and its 99th percentile was the best by far: **2–6 ms**.

But its slowest requests still took **51–86 ms**. Not because of GC pauses, which were a thousand times shorter. ZGC's background threads need CPU while the application is running, and on 8 cores with 8 busy request threads, they compete for it. Some of the remaining delay is likely the laptop itself: other processes, and the operating system's scheduling. I couldn't separate those parts.

One more thing showed up in an exploratory run: ZGC logged **26 allocation stalls**, where application threads had to wait because ZGC couldn't free memory as fast as they used it, and that run's slowest request was **244 ms**. ZGC needs **headroom**, both spare heap and spare CPU, to keep up.

## 5. More heap: helps ZGC, not much G1

The same workload with **4 GB**:

| Collector, 4 GB heap | 99th percentile | 99.9th percentile | Slowest request | Longest GC pause |
|---|---:|---:|---:|---:|
| G1 | 16–25 ms | 35–64 ms | 52–99 ms | 51–98 ms |
| ZGC | 1.5–12 ms | 4.5–44 ms | **15–87 ms** | 0.2 ms |

ZGC's best run had a slowest request of **15 ms**, and a 99.9th percentile of 4.5 ms. Its worst run looked like the 2 GB runs. G1 improved a little. Run-to-run variation on a laptop was as big as some of the differences, which is a good reason to measure on the real hardware, several times, before deciding.

## 6. The collector you get without choosing

The JVM picks a collector based on the machine it starts on:

| CPUs | Memory | Chosen |
|---:|---|---|
| 8 | 16 GB | G1 |
| 2 | 1 GB | G1 |
| 2 | 4 GB | G1 |
| **1** | 4 GB | **Serial** |
| **1** | 16 GB | **Serial** |

(Checked with `-XX:ActiveProcessorCount` and `-XX:MaxRAM`, and `-XX:+PrintFlagsFinal`.)

On this JDK 25, **one CPU** was enough to get **Serial**, with 4 GB or 16 GB of memory. A container limited to one CPU, a common size for small services, runs a collector whose slowest pauses were the worst here, and nothing in the logs says so. Checking takes one line at startup: `java -XX:+PrintFlagsFinal -version | grep 'Use.*GC '`, or the GC names in a JVM metrics dashboard.

## So which one?

- **G1** (the default) is a good choice for most services. It got the slowest requests down to around 100 ms without extra CPU.
- **ZGC** if the slow tail matters (strict latency targets), and the service has spare CPU and memory to give it. Its own pauses were negligible; what's left depends on headroom.
- **Parallel** or **Serial** for batch work, where total CPU matters more than any one pause. Serial especially for small heaps.
- In **1-CPU containers**, be aware that the JVM chooses Serial, and set the collector explicitly if that's not what you want.

> [!NOTE] Not measured
> One synthetic workload on one laptop, not a real service. I didn't test Shenandoah, heaps larger than 4 GB, tuning options (pause time goals, region sizes, young generation size), containers with real CPU limits (only the JVM's view of the CPU count), or memory use beyond the heap. All four filled the heap and used 2.1–2.2 GB of memory in total with `-Xmx2g`.

## The checklist

- [ ] The collector in production is known, not assumed (`-XX:+PrintFlagsFinal` or JVM metrics)
- [ ] Containers with 1 CPU set the collector explicitly if Serial isn't wanted
- [ ] Latency is measured at the 99th and 99.9th percentiles and the maximum, not just the median
- [ ] Load tests measure from the scheduled start of each request, so waiting behind a pause counts
- [ ] A switch to ZGC comes with spare CPU and heap, and a check of the GC log for allocation stalls
- [ ] Batch jobs consider Parallel or Serial, for less CPU per unit of work
- [ ] Collector comparisons are run several times, on the real hardware
