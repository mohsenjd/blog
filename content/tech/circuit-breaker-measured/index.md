---
title: "Circuit Breakers, Measured: What They Save and Three Ways to Configure Them Wrong"
date: 2026-12-24T00:01:00Z
draft: false
slug: circuit-breaker-measured
description: "I put a small circuit breaker in front of a fake dependency and measured a 10-second outage at 100 requests per second. Without it, requests that never touched the dependency waited a median of 2.8 seconds. With it, they waited 5 ms and 766 calls failed in about 2 ms. Then I got it wrong three ways: a breaker that counts 'not found' as failure rejected 754 of 798 healthy calls, a breaker that only counts errors never opened on a slow dependency, and a breaker with a 20-call minimum took 5 seconds to open at low traffic."
topics: ["java", "performance", "practices"]
tags: ["circuit-breaker", "resilience", "timeouts", "thread-pool", "fault-tolerance"]
related: ["retries-make-outages-worse", "overload-queue-or-reject", "health-checks-that-take-you-down"]
tested_with: ["JDK 25"]
results:
  - value: "2,815 ms → 5 ms"
    label: "median wait of requests that never call the broken dependency"
  - value: "754 of 798"
    label: "healthy calls rejected by a breaker that counted 'not found' as a failure"
  - value: "0 trips"
    label: "for a breaker that only counts errors, with a dependency taking 900 ms"
---

> **TL;DR:** I wrote a small circuit breaker (about 40 lines, with the same states and settings that libraries use) and a fake dependency, then ran 100 requests per second through a 20-thread pool for 28 seconds, with the dependency broken from second 8 to second 18. (1) **No breaker**, dependency hanging until a 500 ms timeout: even requests that **never call it** waited a median of **2,815 ms** (p99 4,863 ms), because the 20 threads were all stuck waiting. (2) **With a breaker**: those requests waited **5 ms** (p99 75 ms); **766** dependency calls were rejected in about **2 ms** each, and only **32** actually waited for the timeout. (3) A breaker that counts **"not found"** as a failure, in front of a **healthy** service where 55% of lookups return "not found", rejected **754 of 798** calls, including the ones that would have succeeded. (4) A dependency answering in **900 ms** with **no errors** left an errors-only breaker closed (**0 trips**) and the latency at a median **4.0 s**; a breaker that also watches **slow calls** opened within about **1 s**. (5) At **2 requests per second** with a minimum of 20 calls, the breaker took **5 s** and about **10 failed calls** to open.

A circuit breaker stops calling a dependency that is failing, so the caller fails fast and the dependency gets time to recover. It's easy to add and easy to misconfigure, and a wrong setting looks exactly like a working one until the day it matters. I wanted to see the effect, and the ways it goes wrong, with numbers.

## The setup

- **JDK 25**, one local machine, a single Java file with no libraries. The "service" is a 20-thread pool with an unbounded queue, like a typical web server. The dependency is a fake that sleeps.
- **I wrote the breaker for this test.** It has three states (closed, open, half-open), a sliding window of the last 20 calls, a failure-rate threshold, an optional slow-call threshold, a minimum number of calls, an open duration, and a number of probe calls in half-open. These are the settings the common libraries have under similar names. I didn't test any library, so treat the numbers as showing the **pattern**, not a particular product.
- **Traffic:** 100 requests per second for 28 seconds. 80% of requests call the dependency; 20% are "unrelated" and only do 2 ms of local work. Time is measured from the moment a request arrives, so **waiting in the queue counts**.
- **The outage:** from second 8 to second 18. Healthy responses take 10 ms. Everything is made up.

## 1. Without a breaker: a stuck dependency stops everything

The dependency hangs until the caller's 500 ms timeout. At 80 dependency calls per second, 20 threads would need **40 threads** to keep up, so they fall behind and the queue grows.

| Phase | Dependency calls p50 / p99 | Unrelated requests p50 / p99 |
|---|---|---|
| before the outage | 14 ms / 15 ms | 4 ms / 5 ms |
| **during the outage** | **2,841 ms / 5,321 ms** | **2,815 ms / 4,863 ms** |
| after the outage | 14 ms / 385 ms | 4 ms / 425 ms |

The requests that **don't use the dependency at all** waited about **2.8 seconds**, because every thread was busy waiting for it and the work was queued behind them. 400 dependency calls failed with a timeout. Another 398 that arrived during the outage waited in the queue and were then served after the dependency came back, so they show as "ok", but with seconds of delay. A slow part of the system became a slow **whole** system. It also took a moment for the backlog to clear after the outage ended (p99 of 385–425 ms).

## 2. With a breaker

Window of 20 calls, at least 10 calls to judge, open when 50% fail, stay open 5 s, then allow 3 probe calls.

| Phase | Dependency: ok / failed / rejected | Dependency p50 / p99 | Unrelated p50 / p99 |
|---|---|---|---|
| before | 655 / 0 / 0 | 14 ms / 18 ms | 4 ms / 6 ms |
| **during** | **0 / 32 / 766** | **2 ms / 738 ms** | **5 ms / 75 ms** |
| after | 704 / 0 / 99 | 14 ms / 16 ms | 5 ms / 6 ms |

{{< bars title="Median wait of requests that never call the dependency, during the outage" unit=" ms" >}}
no breaker | 2815
breaker | 5
{{< /bars >}}

State changes: **open** at 8.7 s (0.7 s after the outage began, after about 30 calls had waited out the timeout), a half-open probe at 13.7 s that **failed** and re-opened it, another probe at 19.2 s, **closed** at 19.3 s. So:

- **766** calls were rejected in about **2 ms** instead of waiting 500 ms, and unrelated requests were left alone.
- It cost **99 rejected calls after the outage ended**, because the breaker was still open until its next probe, **1.3 s** after the dependency was back. A longer open time means a longer recovery lag.
- With the open time set to **1 s** instead of 5 s, it recovered at 18.9 s (0.9 s after the end) and rejected 73 calls afterwards, but made **15** state changes during the outage and let **47** calls fail on probes, instead of 32. Each failed probe round costs three calls waiting for the timeout. Shorter isn't free.

## 3. Mistake one: counting "not found" as a failure

A healthy dependency where **55% of lookups legitimately return "not found"** (for example, "does this book id exist?"). Same traffic, with the "outage" phase meaning the high not-found phase.

| Setup | During the phase: ok / not found / rejected |
|---|---|
| no breaker | 375 / 423 / 0 |
| breaker that counts "not found" as a failure | **23 / 21 / 754** |
| breaker that ignores "not found" | 375 / 423 / 0, no state changes |

The first breaker opened at 8.2 s and rejected **754 of 798** calls, of which about **45% would have succeeded**. It then re-opened at 13.7 s and rejected 52 more after the phase had ended. Nothing was broken, and the breaker made the service look broken. A breaker should count **infrastructure** failures (timeouts, connection errors, 5xx), and not **business** results (not found, validation errors, "insufficient quota"). Name the exceptions it ignores, and test with a realistic mix of outcomes.

## 4. Mistake two: only counting errors

The dependency now answers in **900 ms** and doesn't fail (timeout 2 s). This is a typical early sign of trouble, and no errors appear anywhere.

| Setup | Dependency p50 | Unrelated p50 / p99 | Trips |
|---|---|---|---|
| no breaker | 4,006 ms | 4,151 ms / 7,206 ms | none |
| breaker on errors only | 3,985 ms | 4,136 ms / 7,198 ms | **none** |
| breaker that also opens on **slow calls** (over 300 ms, 50% of the window) | 2 ms (766 rejected) | **5 ms / 473 ms** | opened at 9.1 s |

The errors-only breaker did nothing: no failures, so nothing to count, and the median wait was **4 seconds** for everyone, as in section 1. A slow dependency is as damaging as a dead one, because it holds threads, and the same math applies (80 calls per second × 0.9 s = **72 threads** wanted, 20 available). Give the breaker a **slow-call threshold**, set below your timeout, and pair it with a timeout that is actually short (see [timeouts for the JDK HTTP client](/tech/jdk-httpclient-timeouts/)).

## 5. Mistake three: a minimum that suits only busy services

At **2 requests per second**, with a window of 20 and a minimum of 20 calls, the dependency starts hanging at second 8:

| What happened | Value |
|---|---|
| calls that waited out the 500 ms timeout before the breaker opened | about **10** (20 over the whole outage, counting probe calls) |
| time from the start of the outage to **open** | **5.0 s** |
| calls rejected afterwards (of 60 sent during the outage) | 40 |

The busy service in section 2 needed 0.7 s and about 30 failed calls (many were already in flight). The quiet one needed 5 s, because it takes time to see ten failures at that rate, and the window also held 16 older successes that diluted the failure rate. A breaker built for 100 requests per second may be too slow for an endpoint that gets 2. Tune `minimum calls` and the window to the traffic of **each** dependency, or use a time-based window.

## The results

| What I ran | Result |
|---|---|
| Outage, no breaker: unrelated requests | **2,815 ms** median, 4,863 ms p99 |
| Outage, with a breaker: unrelated requests | **5 ms** median, 75 ms p99 |
| Calls rejected instead of waiting for a timeout | **766**, in about 2 ms each |
| Recovery lag after the dependency was back | **1.3 s** with a 5 s open time |
| Breaker counting "not found" on a healthy service | **754 of 798** calls rejected |
| Errors-only breaker, 900 ms responses | **0 trips**, median 4.0 s |
| 2 requests per second, minimum of 20 calls | **5 s**, about 10 failed calls before it opened |

## What I'd do

- **Always set a short timeout first.** A breaker doesn't replace it, it needs it. Every number above started with a timeout.
- **Count only infrastructure failures**, and list the exceptions to ignore (not found, validation, business rejections).
- **Add a slow-call threshold** below the timeout.
- **Choose the window and minimum calls per dependency**, from its real request rate.
- **Pick the open time deliberately:** short means more failed probes and flapping, long means slower recovery.
- **Decide what a rejected call returns** (an error, a cached value, a default) before the outage, and test it.
- **Log state changes and count rejections.** A breaker that opens silently is a mystery for the next person.
- **Test it with a fake that hangs, one that answers slowly, and one that mixes results**, not only one that is up or down.

> [!NOTE] Not measured
> I didn't test a real breaker library (names and defaults differ), time-based windows, bulkheads (a separate thread pool per dependency, which also protects unrelated requests and is a good partner for a breaker), retries inside the breaker (see [retries make outages worse](/tech/retries-make-outages-worse/)), several instances each with its own breaker, fallbacks, virtual threads (which remove the thread limit but not the cost of waiting), or real network failures. The dependency is a fake that sleeps, one run per scenario, with the traffic generated at a steady rate. Timings are accurate to a few milliseconds, and counts will vary by a few from run to run.

## The checklist

- [ ] Does every call to a dependency have a short timeout?
- [ ] Does the breaker ignore business results such as "not found"?
- [ ] Does it open on slow calls, and not only on errors?
- [ ] Are the window and minimum calls suited to the traffic of this dependency?
- [ ] Is it known what a rejected call returns?
- [ ] Are state changes logged and rejected calls counted?
- [ ] Has it been tested against a dependency that hangs, one that is slow, and one that mixes results?

Related: the thread-and-queue math behind section 1 is in [overload: queue or reject](/tech/overload-queue-or-reject/); calling a failing dependency again is in [retries make outages worse](/tech/retries-make-outages-worse/); and a check that takes the service down with the dependency is in [health checks that take you down](/tech/health-checks-that-take-you-down/).
