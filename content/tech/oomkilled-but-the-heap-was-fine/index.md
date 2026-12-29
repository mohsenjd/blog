---
title: "OOMKilled, but the Heap Was Fine: Where Java's Memory Really Goes"
date: 2026-12-04T00:01:00Z
draft: false
slug: oomkilled-but-the-heap-was-fine
description: "A JVM with -Xmx set to the container limit, a thousand threads, direct buffers, generated classes and memory the JVM doesn't even track: five ways a Java app gets killed by its container while the heap looks healthy, each reproduced in Docker with Java 25 and Spring Boot."
topics: ["java", "performance"]
tags: ["jvm", "memory", "docker", "kubernetes", "spring"]
related: ["virtual-threads-surprises", "health-checks-that-take-you-down", "second-instance-surprises", "metrics-tags-crash-the-app", "jdk25-aot-cache-startup", "tiny-requests-big-damage", "reading-big-tables-out-of-memory", "cacheable-surprises", "choosing-a-garbage-collector", "threadlocal-leaks-in-thread-pools", "java-object-memory-cost", "off-heap-memory-java-25"]
tested_with: ["Java 25", "Spring Boot 3.5", "Docker"]
---

> **TL;DR:** `-Xmx` limits the **heap**, but the container limit applies to the **whole process**: heap, thread stacks, direct buffers, metaspace, JIT code, and memory the JVM doesn't even track. When the total crosses the limit, the kernel kills the process with no Java error, no stack trace and no heap dump. Never set the heap to the container limit, cap the other areas so they fail with a readable `OutOfMemoryError` instead, and measure the real usage with **Native Memory Tracking** under load.

`OOMKilled` is one of the most confusing ways for a Java service to die. The dashboard shows the heap at 40%. There's no `OutOfMemoryError` in the logs, no stack trace, and the heap dump you configured was never written. The pod just restarted, with `Exit Code: 137`.

That's because it wasn't Java that ran out of memory. The **container** did, and the Linux kernel killed the process. The JVM never got a chance to say anything.

To see where the memory actually goes, I ran Java 25 (the `eclipse-temurin:25-jre` image) in Docker, with a memory limit on each container. A small test program printed two numbers as it used memory: **heap used**, which is what Java dashboards usually show, and **RSS**, the memory the process really holds, which is what the container limit counts. Then I ran a small **Spring Boot 3.5** bookstore API under load. Every number below is from those runs.

## 1. `-Xmx` set to the container limit

The container has 1 GB, so give Java 1 GB. It sounds logical. The program allocates objects quickly, keeping about 300 MB of them alive at any time, like a busy service:

```shell
docker run --memory=1g eclipse-temurin:25-jre java -Xmx1g ...
```

```
container limit 1024 MB, max heap 989 MB
start                        heap used    1 MB | process memory (RSS) 62 MB
allocating, live set 300 MB  heap used    2 MB | process memory (RSS) 62 MB
exit code 137, OOMKilled=true
```

Killed in under a second. No exception, no stack trace, nothing. `137` means the process was killed with signal 9 (`128 + 9`), and Docker confirms who did it: `OOMKilled=true`.

The process already used **62 MB before allocating anything**: the JVM itself, the JIT compiler, loaded classes, thread stacks. So a 1 GB heap plus that overhead can never fit in 1 GB. A busy program makes the JVM grow the heap towards its maximum, and long before the heap was full, the process as a whole crossed the limit.

With `-Xmx768m` instead, the same program ran for its full 20 seconds:

```
container limit 1024 MB, max heap 742 MB
allocating, live set 300 MB  heap used  305 MB | process memory (RSS) 826 MB
allocating, live set 300 MB  heap used  509 MB | process memory (RSS) 828 MB
done                         heap used  509 MB | process memory (RSS) 828 MB
exit code 0, OOMKilled=false
```

Look at the gap: the heap held 305 MB of objects, but the process used **828 MB**. The JVM grew the heap to its maximum and **kept** that memory, even right after a garbage collection. A "heap used" graph tells you how full the heap is, not how much memory the process holds.

By the way, if you don't set `-Xmx` at all, Java picks **25% of the container limit**:

```
512m: MaxHeapSize = 128 MB
1g:   MaxHeapSize = 256 MB
2g:   MaxHeapSize = 512 MB
```

That's very safe, and usually too small, which is why people raise it, often all the way to the limit. `-XX:MaxRAMPercentage` is the better knob: it scales with the container. But as the next sections show, picking the percentage is the hard part.

## 2. A thousand threads, and almost no heap

Every Java thread (a platform thread, not a virtual one) has its own **stack**, outside the heap. It's reserved at 1 MB per thread by default, but only the part the thread actually uses counts as memory.

The program started threads that each made a deep chain of method calls, like a request going through many framework layers, then waited. In a 512 MB container with a 256 MB heap:

```
400 threads                  heap used    2 MB | process memory (RSS) 289 MB
600 threads                  heap used    3 MB | process memory (RSS) 350 MB
800 threads                  heap used    1 MB | process memory (RSS) 412 MB
1000 threads                 heap used    2 MB | process memory (RSS) 472 MB
exit code 137, OOMKilled=true
```

Each thread added about **0.3 MB**, and the container was killed before reaching 1,200 threads. The heap never went above **3 MB**.

You can see this with **Native Memory Tracking** (NMT), the JVM's own accounting of where its memory goes. I ran the same 1,000 threads in a bigger container with `-XX:NativeMemoryTracking=summary` (numbers converted to MB):

```
-                 Java Heap (committed=16MB)
-                    Thread (committed=321MB)
                            (threads #1011)
                            (stack: committed=318MB)
```

321 MB for threads, 16 MB for the heap.

A thousand threads sounds like a lot, but it's easy to get there: a Tomcat with 200 threads, a few unbounded `Executors.newCachedThreadPool()`, an HTTP client with its own pool, Kafka consumers, scheduled jobs. Each thread costs as much stack as its deepest call chain, and frameworks with deep call chains use a lot of it.

**The fixes:**

- **Bound every thread pool**, and count the threads you actually have (`Threads:` in `/proc/<pid>/status`, or a thread dump).
- For lots of waiting work, use **virtual threads**: their stacks live on the heap and shrink when they're not used.
- `-Xss` lowers the maximum stack size per thread, but it's a limit, not a saving: a thread that needs more gets a `StackOverflowError`.

## 3. Direct buffers get a second "heap"

NIO, Netty, gRPC, many HTTP clients and some database drivers use **direct buffers**: memory outside the heap, which they can hand to the operating system without copying.

How much direct memory is Java allowed to use? By default, **as much as the maximum heap**. Which means the JVM is allowed to use the heap size **twice**.

With `-XX:MaxRAMPercentage=75` in a 512 MB container, a common setup, the heap can grow to 371 MB, and so can direct memory. The program kept 250 MB of objects on the heap, then allocated direct buffers:

```
container limit 512 MB, max heap 371 MB
250 MB on the heap           heap used  251 MB | process memory (RSS) 311 MB
50 MB direct buffers         heap used  251 MB | process memory (RSS) 361 MB
100 MB direct buffers        heap used  251 MB | process memory (RSS) 411 MB
150 MB direct buffers        heap used  251 MB | process memory (RSS) 461 MB
200 MB direct buffers        heap used  251 MB | process memory (RSS) 512 MB
exit code 137, OOMKilled=true
```

The heap was at **68%**. Direct memory was at about half its own limit. Both were within what Java allows, and together they were over what the container allows.

**The fix:** cap direct memory explicitly, so the JVM enforces it:

```text
-XX:MaxDirectMemorySize=64m
```

```
50 MB direct buffers         heap used  251 MB | process memory (RSS) 361 MB
Exception in thread "main" java.lang.OutOfMemoryError: Cannot reserve 1048576 bytes of direct buffer memory (allocated: 67108864, limit: 67108864)
	at java.base/java.nio.Bits.reserveMemory(Unknown Source)
```

That's still a failure, but a completely different one: a Java exception, with a stack trace that points at the code that allocated, in the logs, where you can find it. Not a silent restart.

## 4. Generated classes fill metaspace

Every class the JVM loads lives in **metaspace**, outside the heap. And Java applications generate a lot of classes at runtime: Spring and Hibernate proxies, lambdas, serializers, scripting engines, mocking libraries. A bug that keeps generating new ones, or a class loader that's never released, makes metaspace grow forever, and **by default it has no limit**.

The program generated small classes, in a 512 MB container with a 256 MB heap:

```
container limit 512 MB, max heap 247 MB
start                        heap used    1 MB | process memory (RSS) 61 MB
50000 classes                heap used   11 MB | process memory (RSS) 283 MB
100000 classes               heap used   19 MB | process memory (RSS) 493 MB
exit code 137, OOMKilled=true
```

About **4 KB per class**, nearly all of it outside the heap, which was at 19 MB when the container was killed.

**The fix:** give metaspace a limit:

```text
-XX:MaxMetaspaceSize=64m
```

```
Exception in thread "main" java.lang.OutOfMemoryError: Metaspace
	at java.base/java.lang.ClassLoader.defineClass0(Native Method)
```

Again, a readable error that names the problem. A typical Spring Boot app needs far less than you'd think: the one in the next section used **28 MB** of metaspace. Measure yours and give it generous room, but not infinite room.

## 5. Memory the JVM doesn't even track

The test program is simple. What about a real application? I built a small **Spring Boot 3.5** API that returns a list of 2,000 books from `/books`, after waiting 200 ms, as if it were calling another system. I ran it in a 512 MB container with a **50% heap** (256 MB), and sent it 40,000 requests, 200 at a time, from another container.

Half the memory for the heap, half for everything else: that sounds conservative. It was killed:

```
## 50% heap, run 1
exit code 137, OOMKilled=true
## 50% heap, run 2
exit code 137, OOMKilled=true
## 50% heap, run 3
exit code 137, OOMKilled=true
```

Three runs, three kills. I added an endpoint that returns the NMT summary from inside the app (the same thing `jcmd <pid> VM.native_memory summary` prints, without needing `jcmd` in the image), and called it during the load:

```
VmRSS:	  489512 kB
Total: committed=378MB
-                 Java Heap (committed=254MB)
-                    Thread (committed=26MB)
-                      Code (committed=23MB)
-                 Metaspace (committed=28MB)
-        Shared class space (committed=13MB)
...
```

The JVM accounted for **378 MB**. The process held **478 MB**. About **100 MB** that the JVM's own tracking doesn't see.

A good part of that gap is **glibc's `malloc`**. Native code in the JVM (and in libraries) allocates memory with `malloc`, and glibc gives busy threads their own memory pools, called *arenas*, to avoid lock contention. With many threads on a machine with many CPUs (this container saw 8), it can create dozens of arenas, and memory freed in one arena isn't easily reused by another. All of that counts against the container.

glibc lets you limit the number of arenas with an environment variable:

```shell
docker run -e MALLOC_ARENA_MAX=2 ...
```

Same app, same 50% heap, same load:

```
## 50% heap + MALLOC_ARENA_MAX=2, run 1
peak RSS during load: 419 MB
responses: {200=40000}
exit code 143, OOMKilled=false
## run 2
peak RSS during load: 416 MB
exit code 143, OOMKilled=false
## run 3
peak RSS during load: 421 MB
exit code 143, OOMKilled=false
```

(`143` is the normal stop at the end of the test.) Three runs, all 40,000 requests answered, never above **421 MB**. It even saved about 50 MB right after startup: 200 MB without the setting, 150 MB with it.

Two caveats. This is specific to **glibc**: Alpine-based images use musl, which behaves differently. And fewer arenas can mean more lock contention in very `malloc`-heavy native code, so measure throughput too. Here, every request succeeded either way, but I didn't compare throughput closely.

Also note that `MALLOC_ARENA_MAX=2` didn't rescue a **75% heap** (384 MB): that was killed anyway. Add the roughly 125 MB of non-heap memory that NMT tracked, plus `malloc`'s share, and it simply doesn't fit in 512 MB.

## How to size the container

There's no universal percentage. What worked was measuring:

1. Run the app under **realistic load** (real thread counts, real traffic) with `-XX:NativeMemoryTracking=summary`.
2. Compare NMT's **Total committed** with the process's **RSS**. Heap is one line; everything else is what the container has to fit on top of it.
3. Size the heap as **limit − non-heap − a safety margin**, not as a percentage you copied. In this app, the non-heap part was about 125 MB tracked by NMT, plus whatever `malloc` held on top.
4. **Cap the areas that can grow**, so that hitting a limit gives a Java error instead of a kill: `-XX:MaxDirectMemorySize`, `-XX:MaxMetaspaceSize`, bounded thread pools.
5. Alert on the **container's** memory (RSS), not only on the heap.

When it does happen, `kubectl describe pod` shows `Reason: OOMKilled` and `Exit Code: 137` under the container's last state. That's the only place you'll see it: the app's own logs just stop.

## The checklist

- [ ] The heap is **well below** the container limit, never equal to it
- [ ] Heap size is based on **measured** non-heap memory under load, not a copied percentage
- [ ] `-XX:MaxDirectMemorySize` and `-XX:MaxMetaspaceSize` are **set**, so overruns become readable errors
- [ ] Thread pools are **bounded**, and the real thread count is known
- [ ] With a glibc-based image, **`MALLOC_ARENA_MAX`** has been tested
- [ ] Dashboards show the **process's memory** (RSS) next to the heap
- [ ] Someone has checked a restarted pod's **last state** for `OOMKilled` before blaming the code
