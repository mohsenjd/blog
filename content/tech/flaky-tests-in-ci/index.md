---
title: "Passes on My Machine, Fails in CI: 5 Causes of Flaky Java Tests, Measured"
date: 2026-12-18T00:01:00Z
draft: false
slug: flaky-tests-in-ci
description: "I wrote small Java tests with five common causes of flakiness and ran each many times in fresh JVMs. A test that depended on another test's leftover state failed in 8 of 20 random Maven orders. Two test classes sharing a static list failed 48 of 50 times in parallel. A test of Set.of's order passed 2 times in 50. Locale broke 2 of 2 tests in Turkish. A Thread.sleep test never failed on an idle laptop and failed 12 of 50 times on slow, shared CPUs; polling instead never failed."
topics: ["practices", "java"]
tags: ["testing", "ci", "junit", "maven", "flaky-tests"]
related: ["java-bugs-code-review", "date-time-bugs", "parallel-stream-common-pool"]
tested_with: ["JDK 25", "JUnit 5.12", "Maven Surefire 3.5"]
results:
  - value: "8 of 20"
    label: "random test orders that broke the build"
  - value: "48 of 50"
    label: "parallel runs failed, with a shared static list"
  - value: "0 → 12 of 50"
    label: "Thread.sleep test failures, idle vs slow shared CPU"
---

> **TL;DR:** A flaky test passes and fails without any code change, and CI is where it shows up: different machine, different order, fewer and busier CPUs, different settings. I wrote a few small tests, each with one common cause of flakiness, and ran them many times in **fresh JVMs** (JDK 25, JUnit 5.12, Maven Surefire 3.5). A test that relied on **another test's leftover static state** passed or failed depending only on the order: Maven's random order broke the build in **8 of 20** runs. Two test classes sharing a **static list** failed **48 of 50** times when run in parallel, and **0 of 50** one after the other. A test that expected **`Set.of`'s iteration order** passed **2 times in 50**, because that order changes with every JVM start. The **default locale** broke **1 of 2** tests in German and **2 of 2** in Turkish. A test that **`Thread.sleep(50)`'d** for 30 ms of background work **never failed** on an idle laptop, and failed **12 of 50** times on slower, shared CPUs, while the same test **polling** for the result never failed anywhere.

The usual response to a flaky test is to rerun the build. That works, which is the problem: it hides a test that tells you nothing when it passes, and slowly teaches everyone to ignore red builds. Most flaky tests come from a short list of causes, and each one can be made to fail on purpose.

## The setup

- **JDK 25**, **JUnit 5.12**, **Maven Surefire 3.5** (the version Spring Boot 3.5 brings), on a laptop with 8 cores.
- A tiny fictional bookstore class with a few static fields, and one or two tests per cause.
- Each scenario ran 20 or 50 times, each time in a **new JVM**, the way a CI build does. A test that only fails sometimes needs many runs to show it.

## 1. Test order: leftover static state

```java
class AEuroPriceTest {
    @Test void euroLabel() {
        Shop.currency = "EUR";                       // changes a static setting, never resets it
        assertTrue(Shop.label(350).startsWith("EUR"));
    }
}

class BPriceLabelTest {
    @Test void defaultLabel() {
        assertEquals("USD", Shop.label(350).substring(0, 3));   // assumes the default
    }
}
```

Each test passes on its own. Together, the result depends only on which class runs first:

| Order | Builds failed |
|---|---:|
| B, then A | 0 of 20 |
| A, then B | **20 of 20** |
| Surefire default | failed |
| Surefire `runOrder=reversealphabetical` | passed |
| Surefire `runOrder=random`, 20 different seeds | **8 of 20** |

Surefire's default order is `filesystem`: whatever order the file system lists the test classes in. On my laptop, that was alphabetical. On another machine or file system it isn't guaranteed to be the same, which is one way a suite passes locally for months and fails in CI the day a new test class is added.

`-Dsurefire.runOrder=random` finds these: run it a few times, and when a build fails, Surefire prints the seed, so `-Dsurefire.runOrder.random.seed=...` reproduces the exact order. (One thing I noticed: small seeds like 1, 2, 3 and 4 all gave the same order for two classes. Spread-out seeds varied properly.)

The fix is in the test: reset what it changes (`@AfterEach`), or better, don't keep settings in static fields that tests can change.

## 2. Parallel tests and shared state

Running test classes in parallel is the easy way to make a slow CI build faster. Two cart test classes, each clearing a shared static list, adding two books and checking there are two:

```java
@BeforeEach void clear() { Shop.CART.clear(); }
@Test void addTwo() { Shop.CART.add("Dune"); Shop.CART.add("Emma"); assertEquals(2, Shop.CART.size()); }
// (in the real test, a few ms of work between the steps, like a real test doing more than this)
```

| How | Failed |
|---|---:|
| One class after the other | 0 of 50 |
| Classes in parallel (`junit.jupiter.execution.parallel.enabled=true`) | **48 of 50** |

Each test is correct alone. In parallel, one clears the list while the other is halfway through, or both add their books to the same list, and the count comes out wrong. The same happens with anything shared: a static cache, a singleton, a database table both tests write to, a fixed port. Turning parallel tests on in CI is a good way to find these. JUnit's `@ResourceLock` and `@Isolated` mark the tests that can't run alongside others.

## 3. Iteration order that isn't guaranteed

```java
assertEquals("[crime, poetry, history, travel]",
             Set.of("crime", "poetry", "history", "travel").toString());
```

| Runs | Passed |
|---|---:|
| 50 fresh JVMs | **2 of 50** |

The immutable sets and maps from `Set.of` and `Map.of` deliberately change their iteration order **every time the JVM starts**, so code can't come to depend on it. Within one JVM, the order is stable, so a test can pass every time you rerun it in the IDE and fail on the next CI build. `HashSet` and `HashMap` don't shuffle per run, but their order is unspecified too and changes with capacity and with Java versions.

The fix: compare as sets (`assertEquals(Set.of(...), actual)`), sort before comparing, or use a `List` or `LinkedHashSet` where order matters to the code itself.

## 4. The default locale

```java
assertEquals("USD 3.50", String.format("%s %.2f", "USD", 3.50));
assertEquals("THE-HOBBIT", "the hobbit".toUpperCase().replace(' ', '-'));
```

| Default locale | Failed |
|---|---:|
| `en_US` | 0 of 2 |
| `de_DE` | **1 of 2**: `USD 3,50` |
| `tr_TR` | **2 of 2**: the comma, and `THE-HOBBİT` |

`String.format` uses the JVM's default locale for decimal separators, and `toUpperCase()` uses it for case rules: in Turkish, `i` becomes `İ`, with a dot. The default comes from the machine, so a CI runner, a container image or a colleague's laptop can have a different one. (Time zones cause the same kind of failure; I covered them [with other date and time bugs](/tech/date-time-bugs/).)

The fix is in the code more than the tests: pass `Locale.ROOT` for anything that isn't shown to a user (`toUpperCase(Locale.ROOT)`, `String.format(Locale.ROOT, ...)`). Running the test suite once with `-Duser.language=tr` finds these quickly.

## 5. `Thread.sleep` instead of waiting for the result

The confirmation email is sent in the background and takes about **30 ms** of CPU work on an idle laptop. Two ways to test it:

```java
// Sleep: "30 ms of work, so 50 is plenty"
Shop.confirmAsync("order-1");
Thread.sleep(50);
assertTrue(Shop.SENT.contains("order-1"));

// Poll: check every 5 ms, give up after 5 s
Shop.confirmAsync("order-2");
long deadline = System.nanoTime() + 5_000_000_000L;
while (!Shop.SENT.contains("order-2") && System.nanoTime() < deadline) Thread.sleep(5);
assertTrue(Shop.SENT.contains("order-2"));
```

| Machine | 30 ms of work took | `sleep(50)` failed | Polling failed |
|---|---:|---:|---:|
| Idle laptop | 32–33 ms | **0 of 50** | 0 of 50 |
| 6 other busy threads | 38–60 ms | 2 of 50 | n/a |
| 16 busy threads, test at lower priority | 62–140 ms | 1 of 50 | 0 of 50 |
| **macOS background mode** (slower cores, throttled) | **53–2,414 ms** | **12 of 50** | **0 of 50** |

CI runners are usually smaller than a developer laptop, and often shared with other builds, so the same work can take several times longer. The `sleep(50)` test assumed a speed: it passed every single time on the laptop it was written on, and failed **a quarter of the time** on slower CPUs. Making the sleep longer only moves the line, and makes every run slower.

The polling test waits only as long as needed, and up to 5 seconds when the machine is slow. It never failed. Libraries like Awaitility do the same with a nicer syntax.

> [!NOTE] Not measured
> I didn't test flakiness from real external dependencies (databases, network calls, ports in use), tests that depend on the current time, Gradle, or a real CI service. I simulated slower and shared CPUs on a laptop instead. The numbers show how often each cause failed in my runs, not how often it will in yours: the point is that each one can fail, and can be made to.

## The results

| Cause | Normal runs | Changed condition | Failed |
|---|---|---|---:|
| Leftover static state | one order | random order | **8 of 20** |
| Shared static list | sequential: 0 of 50 | parallel classes | **48 of 50** |
| `Set.of` order | stable within a JVM | new JVM each run | **48 of 50** |
| Default locale | `en_US`: 0 of 2 | `tr_TR` | **2 of 2** |
| `Thread.sleep(50)` | idle laptop: 0 of 50 | slow, shared CPU | **12 of 50** |
| Polling instead of sleep | 0 of 50 | slow, shared CPU | **0 of 50** |

## The checklist

- [ ] Tests reset any static or shared state they change, or don't change it
- [ ] The suite is run with `-Dsurefire.runOrder=random` regularly, and failing seeds are kept to reproduce
- [ ] Tests that share a resource are marked (`@ResourceLock`, `@Isolated`) before parallel execution is enabled
- [ ] Assertions don't depend on the order of `Set`, `Map`, `Set.of` or `Map.of`
- [ ] Code uses `Locale.ROOT` for anything not shown to users, and the suite runs once with another default locale
- [ ] Async tests poll for the result with a generous timeout instead of sleeping a fixed time
- [ ] A test that failed once is investigated, not just rerun
