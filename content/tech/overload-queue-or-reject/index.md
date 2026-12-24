---
title: "Queue Everything, Serve No One: What a Java Server Should Do With Too Many Requests, Measured"
date: 2026-12-19T00:10:00Z
draft: false
slug: overload-queue-or-reject
description: "I sent a Java server 45% more requests than it could handle for 10 seconds, then dropped to 58% of its capacity. With an unbounded queue, only 12–19% of requests succeeded, 81–88% of the server's work went to clients that had already given up, and requests kept failing for 8 to 10 seconds after the spike ended. Rejecting with 503 once 50 requests were waiting answered 75–78% successfully, with no timeouts. Rejecting requests that had waited 300 ms answered 85–86%."
topics: ["performance", "practices"]
tags: ["java", "load-shedding", "queues", "timeouts", "http"]
related: ["load-testing-pitfalls", "retries-make-outages-worse", "async-unbounded-queue", "circuit-breaker-measured"]
tested_with: ["JDK 25"]
results:
  - value: "12–19% vs 75–86%"
    label: "requests answered successfully: unbounded queue vs rejecting early"
  - value: "81–88%"
    label: "of the queued server's work done for clients that had given up"
  - value: "8–10 s"
    label: "of failures after the spike ended, with an unbounded queue"
---

> **TL;DR:** I sent a small Java HTTP server **1,000 requests per second** for 10 seconds, about **45% more** than it could handle, then **400 per second**, well under its capacity. Clients gave up after **1 second**. With an **unbounded queue**, the default in most thread pools, only **12–19%** of all requests succeeded. The server stayed fully busy, but **81–88%** of what it finished was for clients that had **already given up**. And after the spike ended, the queue was so long that requests **kept failing for 8 to 10 more seconds**. Then I added two simple rules. **Rejecting with 503** once 50 requests were waiting answered **75–78%** successfully. Successful requests took about 80 ms during the spike and 10 ms straight after it, with no timeouts. **Rejecting requests that had waited longer than 300 ms** answered **85–86%** successfully. The rule is easy to state: a request the client has stopped waiting for is pure waste, and an early "no" is better than a late "yes" nobody receives.

Every server has a maximum rate it can handle. Below it, extra requests wait a little. Above it, they arrive faster than they leave, and the queue grows every second the overload lasts. The question is what the server does with that queue. The default answer in Java, from `Executors.newFixedThreadPool` to many web server and framework settings, is to keep every request in an unbounded queue until it gets a turn. This post measures what that does compared with saying no early.

## The setup

- **JDK 25**, a `com.sun.net.httpserver` server on a random local port, and an HTTP load generator in the same process using `java.net.http.HttpClient`.
- The server handles each request on a virtual thread, but only **8 at a time** can do the work (a `Semaphore` with 8 permits). The work is a **10 ms** sleep, standing in for a database or downstream call. In practice it handled about **690 requests per second**.
- The load is **open-loop**: requests are sent on a fixed schedule whether or not earlier ones have finished, like real users. **10 s at 1,000/s** (about 145% of capacity), then **10 s at 400/s** (about 58%). 14,000 requests in total.
- Each request has a client timeout of **1 second**. After that, the client counts it as failed.
- The server counts completed requests, and how many finished more than 1 second after they arrived, after their client had stopped waiting.
- Three ways to decide what happens to a request when all 8 workers are busy:

| Strategy | Code |
|---|---|
| **Unbounded queue** | `permits.acquire()`: wait as long as it takes |
| **Bounded queue** | if 50 requests are already waiting, answer **503** right away; otherwise wait |
| **Deadline** | `permits.tryAcquire(300, MILLISECONDS)`: wait up to 300 ms, then answer **503** |

I ran the unbounded queue 4 times and the other two 3 times each. The ranges below cover all of those runs.

## 1. The unbounded queue

Every second of overload, about 300 more requests arrived than the server finished. The queue grew to **3,095** waiting requests by the end of the spike. One run, second by second, by when each request was **sent**:

```text
sent t= 0s  ok=1000  timeout=   0  ok p50= 327 ms
sent t= 1s  ok= 724  timeout= 276  ok p50= 807 ms
sent t= 2s  ok=   0  timeout=1000
...                                   (the same every second)
sent t= 9s  ok=   0  timeout=1000
sent t=10s  ok=   0  timeout= 400   <- load drops to 58% of capacity
...
sent t=19s  ok=   0  timeout= 400
```

From the second second on, **nothing succeeded**. Every request joined the back of a queue more than a second long, so its client had given up before its turn came.

The server wasn't idle. It ran at full speed the whole time, about 690 requests per second, and finished all **14,000** requests in the end. But **12,274** of them finished after their client had given up. Across the 4 runs, that was **81–88%** of all its work.

**The spike ended at 10 s, and it didn't help.** The queue still held about 3,000 requests, and at 400 new ones per second the server could only shrink it by about 290 per second. It took until about **t = 20 s** to empty. All that time, new requests waited behind old ones that nobody was waiting for any more. In the run above, every request sent from 2 s to 19 s failed. In another run, where I also logged the queue every second, requests sent up to 17 s failed and some sent at 18–19 s got through.

| Unbounded queue, 4 runs | Result |
|---|---|
| Requests answered OK | **1,706–2,693** of 14,000 (12–19%) |
| Client timeouts | 11,307–12,294 |
| Work finished after the client gave up | **11,301–12,292** (81–88%) |
| Longest queue | about 3,100 |
| Failures after the spike ended | **8–10 more seconds** |

## 2. A bounded queue: answer 503 when 50 are waiting

The only change: if 50 requests are already waiting for a worker, the next one gets **503 Service Unavailable** immediately.

```text
sent t= 0s  ok= 709  503= 291  timeout= 0  ok p50= 79 ms  p99= 91 ms
...                                       (the same every second of the spike)
sent t= 9s  ok= 692  503= 308  timeout= 0  ok p50= 79 ms  p99= 90 ms
sent t=10s  ok= 400  503=   0  timeout= 0  ok p50= 10 ms  p99= 73 ms
sent t=11s  ok= 400  503=   0  timeout= 0  ok p50= 10 ms  p99= 10 ms
```

During the spike, the server accepted what it could handle (about 690 per second) and turned away the rest. The accepted requests waited behind at most 50 others, about **80 ms**. The ones turned away found out **at once**, so the client could retry later, show a message or try somewhere else, instead of waiting a full second for nothing.

When the spike ended, there was no backlog. Requests sent from **t = 11 s** were back to **10 ms**, the time of the work itself.

| Bounded queue (50), 3 runs | Result |
|---|---|
| Requests answered OK | **10,455–10,899** (75–78%) |
| 503 responses, sent at once | 3,101–3,545 |
| Client timeouts | **0** |
| Work finished after the client gave up | **0** |
| Back to normal after the spike | **within 1 second** |

## 3. A deadline: give up on requests that waited too long

The third version doesn't limit the queue's length. It limits how long a request may wait for a worker: **300 ms**, then it gets a 503.

During the spike, accepted requests took about **306 ms** (most waited nearly the full 300 ms), and about 20% got a 503 after 300 ms. After the spike, latency was back to **10 ms** from t = 11 s, as with the bounded queue.

| Deadline (300 ms), 3 runs | Result |
|---|---|
| Requests answered OK | **11,949–12,100** (85–86%) |
| 503 responses, after 300 ms | 1,900–2,051 |
| Client timeouts | **0** |
| Work finished after the client gave up | **0** |

{{< bars title="Requests answered OK, out of 14,000 (best run of each)" unit="" >}}
unbounded queue | 2693
bounded queue, 50 | 10899
deadline, 300 ms | 12100
{{< /bars >}}

The deadline version answered the most requests. In these runs it also finished more requests per second during the spike (about 790, against about 690 for the other two), which I can't fully explain. The trade-off between the two versions is visible anyway: the bounded queue kept accepted requests fast (80 ms) and rejected more of them; the deadline let accepted requests wait longer (306 ms) and rejected fewer. A deadline also adapts on its own: if the work gets slower, fewer requests fit in 300 ms, whereas a fixed queue length of 50 means a longer wait.

> [!NOTE] One batch of runs I left out
> My very first batch of runs, right after writing the program, behaved much worse in all three versions: even the bounded queue had client timeouts, and the unbounded queue finished only 1,565 requests. I couldn't reproduce it in 3 or 4 later runs of each version, with or without extra monitoring, and I don't know what caused it. The numbers above come from those later runs, which agreed with each other.

## The results

| | Unbounded queue | Bounded queue (50) | Deadline (300 ms) |
|---|---|---|---|
| Answered OK | **12–19%** | **75–78%** | **85–86%** |
| Client timeouts | 11,307–12,294 | **0** | **0** |
| Work wasted on clients that gave up | **81–88%** | **0** | **0** |
| Latency of OK requests during the spike | over 1 s after the first 2 s | **~80 ms** | ~306 ms |
| After the spike ended | **8–10 more seconds of failures** | normal at once | normal at once |

## What I'd do

- **Find every unbounded queue in front of real work**: thread pool executors, web server accept queues and request queues, message consumers with unlimited prefetch. Each one is a place where a spike turns into a backlog.
- **Put a limit on waiting, by length or by time,** and answer quickly when it's reached: 503 or 429 for HTTP, a fast error for internal calls. A limit based on time follows the client's own timeout naturally.
- **Set the wait limit below the client's timeout.** Work that finishes after the client gave up has no value, and here it was most of the work.
- **Make rejections cheap and clear for the caller**: a `Retry-After` header, a client that backs off instead of retrying immediately (see [retries that make outages worse](/tech/retries-make-outages-worse/)).
- **Load test above capacity, and keep watching after the load drops.** Recovery time is the number that showed the biggest difference here, and a test that stops at the end of the spike never sees it (see [load testing pitfalls](/tech/load-testing-pitfalls/)).

> [!NOTE] Not measured
> I didn't test Tomcat, Jetty or Netty settings (`acceptCount`, `maxThreads`, and so on), CPU-bound work instead of waiting, clients that retry, several server instances behind a proxy, adaptive concurrency limits, or LIFO queues, which serve the newest request first. The load generator ran in the same JVM as the server, on one machine. The exact rates depend on that machine. The pattern held in every run after the first batch.

## The checklist

- [ ] Which queues in the request path have no limit?
- [ ] Is the longest time a request may wait shorter than the client's timeout?
- [ ] Does the service return a fast 503/429 when it's full, and does the caller handle it?
- [ ] Has anyone run a load test above capacity and measured how long recovery takes once the load drops?
- [ ] Is there a metric for queue length or time spent waiting, not just for request latency?

Related: thread pools that queue without limit inside an app are in [@Async never said no](/tech/async-unbounded-queue/), and how retries can turn an overload into an outage in [retries make outages worse](/tech/retries-make-outages-worse/).
