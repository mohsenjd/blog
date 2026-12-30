---
title: "Spring Boot Starts 2.7× Faster on JDK 25 With One Flag (If You Don't Break the Cache)"
date: 2026-12-11T00:02:00Z
draft: false
slug: jdk25-aot-cache-startup
description: "JDK 25's AOT cache took a Spring Boot app with JPA, Security and Actuator from 2.3 seconds to 0.85 seconds to healthy. I measured the fat jar vs the extracted jar, AppCDS vs the AOT cache, a cache trained with real traffic, and the things that silently switch the cache off: a rebuilt jar, ZGC, or a heap over 32 GB."
topics: ["performance", "java"]
tags: ["jdk25", "aot", "startup", "spring-boot", "cds"]
related: ["health-checks-that-take-you-down", "load-testing-pitfalls", "oomkilled-but-the-heap-was-fine", "choosing-a-garbage-collector", "vector-api-simd-java-25"]
tested_with: ["JDK 25.0.2", "Spring Boot 3.5"]
results:
  - value: "2.3 s → 0.85 s"
    label: "to healthy, no code changes"
  - value: "2.7×"
    label: "faster startup"
  - value: "0"
    label: "classes from the cache after a jar rebuild"
---

> **TL;DR:** JDK 24 and 25 added an **AOT cache**: one training run records which classes the app loads and links, and later starts load them from a file. On a Spring Boot 3.5 app with JPA, Security, Validation and Actuator, startup went from **2,306 ms to 848 ms** to healthy, **2.7× faster**, with no code changes. Two things decide whether you get that: **extract the fat jar** (a cache built from the fat jar only got to 1,903 ms), and **don't break the cache**. A rebuilt jar, a changed file timestamp, **ZGC**, or a heap above **32 GB** each made the JVM **silently ignore** the cache and start at full cost, with just one warning line. `-XX:AOTMode=on` turns that into a hard failure. A cache trained with **real traffic** didn't make warm-up faster in my tests.

A typical Spring Boot service spends 2 to 10 seconds starting. Most of that isn't your code: it's the JVM loading, verifying and linking **15,000 classes** from 70 jars, and Spring scanning and wiring them. And it does exactly the same work on every start.

The JVM has had a way to cache part of that for a long time: **CDS** (Class Data Sharing). JDK 24 and 25 extended it into the **AOT cache** ([JEP 483](https://openjdk.org/jeps/483), [514](https://openjdk.org/jeps/514) and [515](https://openjdk.org/jeps/515)): classes are stored already loaded and linked, and since JDK 25, method profiles too. And it's now one flag.

I wanted to see what it does for a real Spring Boot app, not a hello world, and what breaks it.

## The setup

- **JDK 25.0.2**, **Spring Boot 3.5** on an 8-core laptop.
- A bookstore app with **Spring Data JPA** (Hibernate, 3 entities, H2 in memory), **Spring Security**, **Validation**, **Actuator** and Spring MVC. **69 jars**; about **15,400 classes** loaded at startup.
- 2,000 books seeded at startup.
- "Startup" = from launching `java` until `/actuator/health` answers. **10 starts** per setup, median reported.

## Step 1: one training run

On JDK 25, creating the cache is one run with one extra flag:

```bash
java -XX:AOTCacheOutput=app.aot -Dspring.context.exit=onRefresh -jar app/shop-1.jar
```

`-Dspring.context.exit=onRefresh` (Spring Boot 3.2+) starts the application context and exits right after, so the training run loads everything that a real start loads, then stops. It took **6.3 seconds**, and wrote a **118 MB** cache file.

(On JDK 24 the same thing takes two steps: `-XX:AOTMode=record -XX:AOTConfiguration=app.aotconf`, then `-XX:AOTMode=create`. JDK 25 combined them.)

Then every start uses it:

```bash
java -XX:AOTCache=app.aot -jar app/shop-1.jar
```

## The results

```
                                   to healthy    Spring "Started in"
fat jar (java -jar shop-1.jar)       2,306 ms        1,998 ms
fat jar + AOT cache                  1,903 ms        1,596 ms
extracted jar                        1,999 ms        1,764 ms
extracted + AppCDS (classic CDS)     1,079 ms          905 ms
extracted + AOT cache                  848 ms          624 ms
```

{{< bars title="Time from launch until healthy (median of 10 starts)" unit=" ms" >}}
fat jar | 2306
fat jar + AOT cache | 1903
extracted jar | 1999
extracted + AppCDS | 1079
*extracted + AOT cache | 848
{{< /bars >}}

**2,306 ms → 848 ms.** Spring's own "Started in" went from 2.0 s to 0.6 s. Same app, same jar contents, same JVM; just one flag and one extra file.

Classic AppCDS (`-XX:ArchiveClassesAtExit`, available for years) already got most of the way, to 1,079 ms. The AOT cache added another 230 ms on top, because it stores the classes already **linked**, not just parsed.

## Extract the jar first

Look at the second row: the same AOT cache built from the **fat jar** only got to 1,903 ms. To see why, I counted where classes came from with `-Xlog:class+load`:

```
                         classes loaded   from the cache   (of which not JDK classes)
fat jar, no cache            15,513            2,105               8
fat jar + AOT cache          14,174           12,111           9,341
extracted, no cache          15,371            2,097               8
extracted + AOT cache        15,954           15,505          12,707
```

(The ~2,100 "from the cache" without any flag come from the JDK's own default CDS archive, which only covers JDK classes.)

With the fat jar, the cache covered most classes, but about 2,000 were still loaded the slow way, many of them from Spring Boot and Spring Data, and the start was only 17% faster. (I didn't dig into why the gain was so much smaller than the class count suggests; the practical answer is to extract the jar.) With the extracted jar, **97%** of classes came from the cache.

Spring Boot has a built-in command to extract the jar into a layout the cache works with:

```bash
java -Djarmode=tools -jar shop-1.jar extract --destination app
# app/shop-1.jar  (your classes, with a classpath pointing to app/lib/)
# app/lib/        (68 dependency jars)
```

The extracted app is 59 MB, about the same as the 62 MB fat jar. The cache adds 118 MB on top.

## Warm-up: method profiles didn't help (here)

JDK 25 also stores **method profiles** in the cache ([JEP 515](https://openjdk.org/jeps/515)): which methods are hot, so the JIT compiler can optimize them sooner. A training run that only starts the app has no request traffic to profile, so I also made a cache from a run that served **30 seconds of real requests** before being stopped (the cache is written on a normal shutdown, including SIGTERM).

Then: start, wait for healthy, and send requests as fast as 8 threads can for 15 seconds. Four interleaved rounds:

```
                                 requests in the first 5 s        median   15 s total
no cache                         11,395  18,591  25,992  26,497   22,292     129,064
AOT cache, trained on startup    28,173  31,675  33,698  38,597   32,686     155,500
AOT cache, trained on traffic    11,693  12,765  19,768  21,956   16,266     137,137
```

The startup-trained cache gave a clearly faster first few seconds. The **traffic-trained** cache, which should have helped warm-up the most, was **no better than no cache at all**. I checked the JIT's compile counters 5 seconds in and they were similar for all three, so I don't have an explanation. Note how wide the ranges are: this is a laptop running the app and the load generator on the same 8 cores, which is a poor setup for measuring JIT warm-up. My conclusion is only that I couldn't measure a warm-up benefit from profiles here; the startup benefit, on the other hand, was large and repeatable.

(A side note from these runs: a few early requests got 404s. `/actuator/health` reports UP as soon as the web server is running, **before** `CommandLineRunner`s like my seed data have finished. Something to remember if your readiness check gates traffic. More on that in the [health checks post](/tech/health-checks-that-take-you-down/).)

Memory use was about the same with and without the cache: 315–360 MB resident in both cases.

## What silently switches the cache off

This is the part that matters in production. The cache is only valid for the exact classpath and some JVM settings it was created with. I changed one thing at a time (single runs, timed until the Spring context had started, so slightly different from the medians above):

```
change                                         startup   classes from cache
none                                            918 ms        15,505
-Xmx512m (different heap size)                  822 ms        15,505
-XX:+UseParallelGC (different GC)               884 ms        15,505
-XX:+UseZGC                                   2,268 ms             0
-Xmx40g                                       2,265 ms             0
app jar rebuilt (one class changed)              -                 0
app jar just touched (same content)           2,062 ms             0
directory copied with timestamps kept           -            15,466
directory copied without keeping timestamps   2,374 ms             0
```

Every time the cache couldn't be used, **the app still started**, just as slowly as without it. The only sign was one line at the top of the output:

```
[0.017s][warning][aot] This file is not the one used while building the shared archive file:
  'ext/shop-1.jar', timestamp has changed, size has changed
```

```
[0.004s][warning][aot] Unable to use AOT cache.
```

In a container log full of Spring output, that line is easy to miss. You'd just notice, at some point, that startup is back to 2.3 seconds.

**Jar timestamps and sizes** are checked, not contents. A rebuild that changes nothing still breaks the cache if the file's modification time changes. Copying the directory with `cp -Rp` (keeping timestamps) kept the cache working, even at a different path. Copying without keeping them broke it.

**ZGC and heaps over 32 GB** broke it for the same reason. `-Xlog:aot` explains:

```
The AOT cache was created with UseCompressedOops = 1, UseCompressedClassPointers = 1 ...
The saved state of UseCompressedOops and UseCompressedClassPointers is different from runtime, CDS will be disabled.
```

The JVM uses compressed 32-bit object pointers for heaps under 32 GB, and the cache is built for that layout. ZGC doesn't use compressed pointers, and neither does a heap over 32 GB, so the cache doesn't fit. A different heap size **under** 32 GB, or a different GC that keeps compressed pointers, was fine. In a container, the heap size often comes from the memory limit (`-XX:MaxRAMPercentage`), so moving to a bigger machine type could switch the cache off without anyone touching a JVM flag.

### Make it fail loudly

```bash
java -XX:AOTMode=on -XX:AOTCache=app.aot -jar app/shop-1.jar
```

With `-XX:AOTMode=on`, the touched-jar case **exited with an error in 43 ms** instead of quietly starting slowly. Whether you want that in production is a judgment call (a slow start is better than no start), but in CI it's a cheap way to check that the cache you ship actually matches the app you ship.

## Putting it in a build

The rule that falls out of all this: **create the cache in the same place you build the final artifact**, after the jar is in its final location, with the same JVM and the same flags that production uses. In a container build, that means a step like this, after copying the extracted app (I didn't test this in a container; it's the same commands as above):

```dockerfile
RUN java -Djarmode=tools -jar shop-1.jar extract --destination app && \
    java -XX:AOTCacheOutput=app.aot -Dspring.context.exit=onRefresh -jar app/shop-1.jar
ENTRYPOINT ["java", "-XX:AOTCache=app.aot", "-jar", "app/shop-1.jar"]
```

The training run starts the application context, so it has to be able to start in the build environment: if it connects to a database on startup, the build needs one, or the configuration needs to avoid it during training.

## The checklist

- [ ] Running on **JDK 24+** (JDK 25 for the one-step `-XX:AOTCacheOutput`)
- [ ] The fat jar is **extracted** (`-Djarmode=tools ... extract`) before training
- [ ] The training run uses `-Dspring.context.exit=onRefresh`, or real traffic and a clean shutdown
- [ ] The cache is created **after** the jar is in its final place, and nothing changes the jar's **timestamp** afterwards
- [ ] Production uses the **same JVM** and a GC/heap that keep **compressed pointers** (no ZGC, heap under 32 GB), or the cache is built with the same settings
- [ ] CI runs once with `-XX:AOTMode=on`, or startup logs are checked for `Unable to use AOT cache` / `not the one used while building`
- [ ] Startup time is **measured** before and after, so a silently disabled cache gets noticed
