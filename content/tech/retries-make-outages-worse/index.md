---
title: "The Slowdown Was Over After 10 Seconds. The Retries Kept It Down."
date: 2026-12-09T00:01:00Z
draft: false
slug: retries-make-outages-worse
description: "A backend was slow for 10 seconds. Without retries, it recovered 19 seconds later. With three retries per call, it never recovered: the queue grew to 10,000 requests while the original problem was long gone. Backoff with jitter didn't change that. Here's what did, measured."
topics: ["performance", "practices"]
tags: ["retries", "resilience", "timeouts", "load-shedding", "http"]
related: ["apache-httpclient-defaults", "double-click-two-orders", "averages-hide-the-outage", "running-out-of-ports", "cache-stampede", "graceful-shutdown-dropped-requests", "rate-limiting-algorithms", "overload-queue-or-reject", "jdk-httpclient-timeouts", "circuit-breaker-measured"]
results:
  - value: "19 s"
    label: "to recover without retries"
  - value: "Never"
    label: "recovered with three retries per call"
  - value: "10,000"
    label: "requests in the queue"
---

> **TL;DR:** I slowed a backend down for **10 seconds** under steady traffic. With **no retries**, it was healthy again **19 seconds** after the slowdown ended. With **three retries per call**, it **never recovered**: callers sent **4 times** the traffic, the queue grew to **10,000 requests**, and every user request failed until the end of the test, 40 seconds after the original problem was gone. **Backoff with jitter didn't help**: it spread the retries out but sent just as many. A **retry budget** stopped the spiral. What brought the backend back almost instantly was **dropping work the caller had already given up on**: back to normal 1–2 seconds after the slowdown, even with aggressive retries.

Retries look like the safest code you can write. A call failed? Try again. Most failures are brief, and a second try usually works. Every HTTP client, service mesh and resilience library makes it a one-line setting.

But a retry is also **more traffic**, sent at the exact moment the backend is struggling. I wanted to see what that does to a real overload, step by step.

## The setup

- A small **stock service** that can work on **8 requests at a time**; each takes **80 ms**. That's about **96 requests per second**. Extra requests wait in line.
- **Users** call it at a steady **70 per second**: about 70% of capacity, a comfortable margin. Users don't slow down when the service does; new ones keep arriving.
- Each call has a **500 ms timeout**, like most clients would set.
- At **t=10 s**, the service gets slow for **10 seconds**: each request takes 400 ms instead of 80 (a slow disk, a long GC, a noisy neighbor). Capacity drops to 16 requests per second. At **t=20 s**, it's back to normal.

Every run is 60 seconds, and logs, per second: user requests that succeeded or failed, calls sent (including retries), and what the service did, including work it finished **after** the caller had already timed out.

## Without retries: 19 seconds to recover

```
  t   users ok  failed  calls/s  backend: done/s  useless/s  queue
  9       70       0       70               70          0      0
 11        0      70       70               16         16    100   <- slow
 15        0      70       70               16         16    301   <- slow
 20        0      70       70               92         92    482   <- slow
 21        0      71       71               96         96    457
 25        0      71       70               96         96    354
 30        0      70       70               88         88    226
 38       25      52       71               96         71     21
 39       93       0       70               93          0      0   <- healthy again
```

During the slowdown, the queue grew by about 50 requests per second: 70 arrived, 16 were handled. By t=20, **482 requests** were waiting.

Then the slowdown ended, and users **still** got nothing but failures for another 19 seconds. The service was back at full speed, 96 per second, but it was working through a queue of requests whose callers had given up long ago. Every answer it produced in that time was **useless**: the "useless/s" column counts work that finished after the caller's 500 ms timeout. The column matches "done/s" exactly: the service was 100% busy and 0% useful.

The service doesn't know the caller timed out. The request is in its queue, so it does the work. This alone stretched a 10-second problem into a 29-second outage, without a single retry.

## Three immediate retries: it never recovers

Same test, but each caller retries up to three times right away when a call fails:

```
  t   users ok  failed  calls/s  retries/s  backend: done/s  useless/s  queue
  9       71       0       70          0               71          0      0
 11        0       0      230        159               16         16    286   <- slow
 15        0      70      280        210               16         16  1,334   <- slow
 20        0      71      287        216               92         92  2,570   <- slow
 25        0      70      281        210               96         96  3,502
 30        0      70      280        210               96         96  4,430
 40        0      70      280        210               96         96  6,290
 60        0      69      279        209               96         96 10,001
```

Every failed call turned into four. The service, built for 96 calls per second, got **280**, so it fell further behind every second, slowdown or not. The queue never stopped growing: **10,001** requests at t=60. Every one of the service's answers came too late. **Not a single user request succeeded** after t=10.

This is the dangerous part: **the original problem was gone at t=20**, and nothing would ever bring the system back on its own. Restarting the service would clear the queue, and the retries would fill it again at the next hiccup. The retries had turned a temporary slowdown into a **permanent** outage.

## Backoff with jitter: the same

The standard advice is to wait between retries, with exponential backoff and random jitter so callers don't retry in sync. I used 100, 200 and 400 ms caps with full jitter:

```
  t   users ok  failed  calls/s  retries/s  queue
 20        0      68      274        208    2,526   <- slow
 30        0      72      280        206    4,386
 60        0      77      285        213    9,951
```

Practically identical: 9,951 requests in the queue, no recovery. Backoff changes **when** retries arrive, and that's useful for a short hiccup. But it doesn't change **how many** arrive. Every user request still became four calls, and four times 70 is still more than 96. Against a real overload, short backoff only delays the same pile-up by a few hundred milliseconds.

## A retry budget: no spiral, but slow

The problem is the **amount** of retries, so limit the amount. A retry budget allows retries only while they're a small share of all traffic; here, at most **10%** of requests in the current second:

```
  t   users ok  failed  calls/s  retries/s  queue
 15        0      72       78          7      346   <- slow
 20        0      69       77          7      558   <- slow
 30        0      70       77          7      375
 40        0      69       77          7      190
 49       38      42       76          5       21
 50       94       0       70          0        0   <- healthy again
```

Calls stayed at 77 per second instead of 280. The queue grew during the slowdown and then **shrank** after it, and the service recovered at t=50. That's the spiral gone.

But notice it recovered **later** than with no retries at all (t=39). Even 10% extra traffic slows down the draining of a queue full of requests nobody is waiting for. A budget makes retries safe enough; it doesn't make them help during an overload.

## The real fix: don't do work nobody is waiting for

In every run so far, the service spent its time on answers that arrived after the caller had given up. So the fix that matters is on the **service** side: if a request has waited in the queue too long to be answered in time, **reject it immediately** with a `503`, instead of doing the work.

```java
long waited = (System.nanoTime() - receivedAt) / 1_000_000;
if (waited > MAX_QUEUE_WAIT_MS) {
    return 503;   // the caller has given up, or will before we're done
}
doTheWork();
```

With requests dropped after 500 ms in the queue and **no retries**:

```
  t   users ok  failed  calls/s  backend: done/s  useless/s  shed/s  queue
 11        0      70       70               16         16      41     53   <- slow
 15        0      70       70               16         16      40     51   <- slow
 20       70      22       71               94         24      20      6   <- slow
 21       78       0       70               78          0       0      0
```

The queue never grew past about 50, because old requests were thrown out. And the moment the slowdown ended, everything worked: **recovered at t=21**, not t=39.

Then the hard test: the same shedding, with **immediate retries**. With the limit at 500 ms, it **failed**: the queue stayed around 140, every request the service finished was still useless, and users never recovered. The reason is in the numbers: a request that waited 499 ms was accepted, then took 80 ms of work, and finished at 579 ms, after the caller's 500 ms timeout. The limit has to leave room for the work itself. With requests dropped after **300 ms**:

```
  t   users ok  failed  calls/s  retries/s  backend: done/s  useless/s  shed/s  queue
 15        0      56      254        183               16         16     212    130   <- slow
 20       80      76      220        150               88          8     223     32   <- slow
 21       96       7       78          7               96          0      14      0
 22       72       0       70          0               72          0       0      0
```

Back to normal at **t=22**, with the same aggressive retries that had kept the service down forever. Rejecting is cheap, so the service could say "no" to 200 calls per second and still do real work for the rest.

## The totals

From t=10 to t=60, about 3,580 user requests in each run:

```
                                 users ok  failed   calls  useless work   recovered
no retries                          1,609   1,975   3,585         1,979   t=39
3 immediate retries                    14   3,433  14,107         4,116   never
3 retries, backoff + jitter            14   3,415  14,067         4,127   never
retry budget (10%)                    850   2,740   3,868         3,026   t=50
shed after 500 ms, no retries       2,903     681   3,583           208   t=21
shed after 500 ms, 3 retries           14   3,435  14,100         4,104   never
shed after 300 ms, 3 retries        2,935     653   5,630           192   t=22
```

Dropping stale work beat every client-side policy, and it was the only thing that made retries harmless.

## What I'd do

- **Count your retries across layers.** Three retries in the HTTP client, three in a resilience library and three in the caller's caller is not three: it's up to 64 calls per user action. Retry in **one** layer. Check what your client does by default; [some retry on their own](/tech/apache-httpclient-defaults/).
- **Use a retry budget**, not just a retry count: retries capped at a small share of traffic (Envoy, gRPC and Finagle all have this idea), or a **circuit breaker** that stops calling a backend that's failing.
- **Keep backoff with jitter**, for short glitches. Just don't count on it during an overload.
- **Drop work the caller has given up on.** Bound the queue, or reject requests that waited too long, with a limit **shorter** than the caller's timeout by at least the time the work takes. Better still, have callers send their deadline (gRPC does this; for HTTP, a header with the remaining time) so the service knows exactly when an answer becomes useless.
- **Only retry what's safe to repeat.** A retried `POST` that times out may have succeeded the first time; see [the double click that creates two orders](/tech/double-click-two-orders/).
- **Test the recovery, not just the failure.** Slow a dependency down under load, then make it fast again, and measure how long it takes to be healthy. Here, the same 10-second problem ended after 1 second, 19 seconds, 30 seconds, or never, depending on the retry policy.

## The checklist

- [ ] Retries happen in **one layer**, and the total number of calls per user action is known
- [ ] Retries are limited by a **budget** or a **circuit breaker**, not only by a count
- [ ] Backoff uses **jitter**
- [ ] Services **reject requests that waited too long** to be answered in time, or have a bounded queue
- [ ] Callers' **deadlines** are passed along, so work for abandoned requests can be skipped
- [ ] Only **idempotent** calls are retried, or calls carry an idempotency key
- [ ] Load tests include a **temporary slowdown and the recovery after it**
