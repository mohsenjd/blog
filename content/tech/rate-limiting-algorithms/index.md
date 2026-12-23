---
title: "A Limit of 100 per Minute Let 200 Through in 0.1 Seconds: Rate Limiters, Measured"
date: 2026-12-15T00:03:00Z
draft: false
slug: rate-limiting-algorithms
description: "I ran four rate limiting algorithms, and Guava's RateLimiter, against the same traffic. A fixed window let 200 requests through in 0.1 s with a limit of 100 per minute. Every algorithm let 100 through in one second. With a limit of 10 per second, a normal page load of 20 requests lost half of them, except with a token bucket sized for bursts. Three instances with their own counters turned 100 per minute into 300 to 360. Guava allowed a burst of 2 and blocked threads instead of rejecting."
topics: ["performance", "practices"]
tags: ["rate-limiting", "token-bucket", "guava", "api", "scaling"]
related: ["retries-make-outages-worse", "second-instance-surprises", "load-testing-pitfalls", "counters-under-contention"]
tested_with: ["JDK 25", "Guava 33.4"]
results:
  - value: "200 in 0.1 s"
    label: "fixed window, limit 100 per minute"
  - value: "50%"
    label: "of a normal user's page load rejected at 10/s, without burst room"
  - value: "100 → 360/min"
    label: "with 3 instances keeping their own counts"
---

> **TL;DR:** I ran four common rate limiting algorithms (**fixed window**, **sliding log**, **sliding window counter**, **token bucket**) against the same request patterns on a simulated clock, plus **Guava's `RateLimiter`** in real time. With a limit of **100 per minute**, the fixed window accepted **200 requests in 0.1 seconds** around a minute boundary; the others accepted 100. But **every algorithm** let **100 requests through within one second**: "per minute" limits the minute, not the second. With a limit of **10 per second**, a normal page load that fires 20 requests at once lost **50%** of them under every algorithm, except a token bucket with **room for a burst of 30**, which lost **none**. With **3 instances**, each keeping its own count, the limit of 100 per minute became **300 to 360**. Guava's `RateLimiter`, set to "100 per minute", allowed a burst of only **2**, and its `acquire()` **blocked** 50 threads for up to **4.9 seconds** instead of rejecting anything.

A rate limit looks like one number: "100 requests per minute per client". What it actually does depends on how it's counted, and the differences show up exactly where rate limits matter: at bursts, at window edges, and when the app runs on more than one instance.

I wanted to see the differences in numbers, so I implemented the four usual algorithms in a few lines each and sent them the same traffic.

## The setup

- **JDK 25**. Each algorithm is a small class with one method, `allow(now)`, for one client.
- The four algorithms run on a **simulated clock** in milliseconds, so every result is exact and repeatable, with no timing noise.
- **Guava 33.4's `RateLimiter`** runs in real time, since it reads the system clock itself.

The algorithms:

| Algorithm | What it keeps per client | How it decides |
|---|---|---|
| **Fixed window** | A counter and the current window | Reset the counter at each full minute; accept while it's under the limit |
| **Sliding log** | The time of every accepted request in the last minute | Accept if fewer than the limit happened in the last 60 s |
| **Sliding window counter** | This window's and the previous window's counts | Accept if `previous × (part of it still within 60 s) + current` is under the limit |
| **Token bucket** | A number of tokens and when it was last updated | Tokens refill at the limit's rate, up to a capacity; each request takes one |

The token bucket's capacity is the size of the largest burst it allows. Here it starts at the same number as the limit (100), and starts full.

## 1. The window edge: 200 in 0.1 seconds

With a limit of 100 per minute, a client sends 100 requests at 0:59.9, and 100 more at 1:00.0:

| Algorithm | Accepted at 0:59.9 | Accepted at 1:00.0 | Total in 0.1 s |
|---|---:|---:|---:|
| Fixed window | 100 | 100 | **200** |
| Sliding log | 100 | 0 | 100 |
| Sliding window counter | 100 | 0 | 100 |
| Token bucket (capacity 100) | 100 | 0 | 100 |

{{< bars title="Requests accepted in 0.1 s around a minute boundary, limit 100/min" unit="" >}}
fixed window | 200
sliding log | 100
sliding window counter | 100
token bucket | 100
{{< /bars >}}

The fixed window's counter resets at 1:00.0, whatever happened a tenth of a second before. Anyone who knows that can get **twice the limit** in an instant, every minute. The other three all look at the last 60 seconds, not the calendar minute.

## 2. "Per minute" doesn't limit the second

Next, a script that retries every 10 ms for 10 minutes, as fast as the limiter lets it:

| Algorithm | Accepted in 10 min | Most in any 60 s | Most in any 60 s, after minute 2 | **Most in any 1 s** |
|---|---:|---:|---:|---:|
| Fixed window | 1,100 | **200** | 100 | **100** |
| Sliding log | 1,000 | 100 | 100 | **100** |
| Sliding window counter | 1,050 | 150 | 100 | **100** |
| Token bucket (capacity 100) | 1,099 | 199 | 100 | **100** |

All four did their job over the minute, once the start was over (the token bucket starts full and also refills during the first minute, so it allowed 199 at first).

But look at the last column. **Every algorithm** accepted **100 requests within one second**: the whole minute's allowance at once, followed by 59 seconds of rejections. A limit of 100 per minute protects you from 101 requests per minute. It doesn't protect a database from 100 requests in the same second.

If what you need to protect is a rate (requests per second hitting a slow backend), the limit has to be expressed per second, or the token bucket's capacity has to be small. Many APIs use two limits for this reason, such as "10 per second and 300 per minute".

## 3. The legitimate user with a burst

The other side: a real user loading a page that fires **20 requests at once** (the page, its data, a few images through the API), every 5 seconds. That's **4 requests per second** on average, well under a limit of **10 per second**:

| Limiter, 10 per second | Accepted | Rejected |
|---|---:|---:|
| Fixed window | 120 | **120 (50%)** |
| Sliding log | 120 | **120 (50%)** |
| Sliding window counter | 120 | **120 (50%)** |
| Token bucket, capacity 10 | 120 | **120 (50%)** |
| **Token bucket, capacity 30** | **240** | **0** |

Every limiter that allows at most 10 requests at a time rejected **half of every page load**, for a user averaging less than half the limit. The algorithm didn't matter at all. Only the **burst size** did: a token bucket refilling at 10 per second, with room for 30, accepted every request, and still limits the long-term rate to 10 per second.

This is the main reason token buckets are popular. They let you set the long-term rate and the burst size separately, and real traffic is almost always bursty.

## 4. Three instances, three limits

Most of these limiters keep their counts in memory, in each instance of the app. With 3 instances behind a proxy that spreads requests evenly, each instance only sees a third of a client's requests:

| Algorithm, 100 per minute per instance | Accepted per minute, 3 instances |
|---|---:|
| Fixed window | **360** |
| Sliding log | **300** |
| Sliding window counter | **330** |
| Token bucket (capacity 100) | **359** |

The limit of 100 became **300 to 360** per minute: 3× the limit, plus each algorithm's own extra at the start. With autoscaling, the real limit changes every time an instance is added. With a proxy that sends a client to the same instance most of the time, it would be close to 100 again, until that instance restarts and the client moves.

A limit that has to hold across instances needs a shared counter: in the proxy or API gateway in front of the app, or in a shared store like Redis, which adds a network call to every request. A per-instance limit is still useful to protect each instance, as long as nobody mistakes it for a per-client quota. (I wrote about [other things that change with a second instance](/tech/second-instance-surprises/) separately.)

## 5. Guava's `RateLimiter`: a rate, not a quota

Guava's `RateLimiter` is the rate limiter many Java developers reach for first. It's set with a single number of permits per second:

```java
RateLimiter limiter = RateLimiter.create(10.0);   // 10 per second
if (!limiter.tryAcquire()) { /* reject */ }
```

| Test | Result |
|---|---:|
| New limiter, 30 `tryAcquire()` at once | **1** accepted |
| After 3 s idle, 30 at once | **11** accepted |
| Page loads of 20 at once, every 5 s | 56 accepted, **64 rejected (53%)** |
| `RateLimiter.create(100.0 / 60)` ("100 per minute"), after 5 s idle, 30 at once | **2** accepted |
| 50 threads calling `acquire()` at once, 10 per second | all **blocked**, the last for **4.9 s** |

Guava spaces permits evenly, and when idle, it saves up at most **one second's worth** of permits. So:

- `create(10.0)` allows a burst of about 10 after a pause, and almost nothing right after it's created.
- `create(100.0 / 60)` isn't "100 per minute" in the quota sense at all: it's "one every 0.6 s, with a burst of 1 or 2". A user who makes 30 requests at once and then nothing for the rest of the minute is rejected 28 times.
- `acquire()` (without `try`) **waits** until a permit is available, which is what Guava is designed for: slowing down your own outgoing calls. Used on incoming requests, it ties up a request thread for each waiting caller, and with 50 waiting callers at 10 per second, the last one waited 4.9 seconds before it even started.

None of that is a bug; it's just a different tool. For limiting incoming traffic per client, a token bucket with an explicit capacity (or a library built for it) fits better.

> [!NOTE] Not measured
> I didn't test the memory each algorithm needs per client (a sliding log stores every request in the window, which adds up with high limits and many clients), shared limiters in Redis or an API gateway, or limits per IP address behind a proxy (where many users can share one address). The simulated algorithms are minimal versions of each idea; libraries add details like refill intervals and clock handling.

## The results

| What | Result |
|---|---|
| Fixed window, limit 100/min, at a minute boundary | **200** accepted in 0.1 s |
| Any of the four, limit 100/min | up to **100 in 1 s** |
| Page loads of 20, limit 10/s, burst room 10 | **50%** rejected, every algorithm |
| Same, token bucket with capacity 30 | **0%** rejected |
| 3 instances with in-memory limits of 100/min | **300–360/min** |
| Guava, `create(100.0 / 60)` | burst of **2** |
| Guava `acquire()`, 50 callers at 10/s | blocked up to **4.9 s** |

The algorithm mattered at the edges (only the fixed window doubled the limit), but the bigger effects came from two numbers people often don't choose on purpose: the **burst size**, and **where the count is kept**.

## The checklist

- [ ] The limit is stated as both a rate and a burst size, and both are chosen on purpose
- [ ] Limits that protect a backend are per second (or smaller), not only per minute or per hour
- [ ] Fixed windows aren't used where twice the limit at a boundary would be a problem
- [ ] Legitimate bursts (page loads, retries after reconnecting, batch clients) are tested against the limit
- [ ] Per-client limits that must hold across instances use a shared count (gateway, proxy or shared store)
- [ ] Per-instance limits are documented as such, and scale with the number of instances
- [ ] Incoming requests are rejected (with `429` and a `Retry-After` header), not blocked waiting for a permit
- [ ] Guava's `RateLimiter` is used for pacing outgoing calls, not as a per-client quota
