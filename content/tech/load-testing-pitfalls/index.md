---
title: "Load Testing: 4 Ways Your Results Can Fool You"
date: 2026-11-29T00:01:00Z
draft: false
slug: load-testing-pitfalls
description: "A tiny bookstore API, a stdlib-only Python load tester, and four lessons: throughput plateaus, load testers that break themselves, averages that describe nobody, and the common test setup that hides a server frozen 20% of the time."
topics: ["performance"]
tags: ["load-testing", "latency", "python"]
related: ["apache-httpclient-defaults", "db-locks-during-http-calls", "virtual-threads-surprises", "second-instance-surprises", "health-checks-that-take-you-down", "averages-hide-the-outage", "jdk25-aot-cache-startup", "rate-limiting-algorithms", "overload-queue-or-reject", "vector-api-simd-java-25", "java-benchmarks-that-lie", "restclient-vs-resttemplate"]
tested_with: ["Python standard library"]
results:
  - value: "20%"
    label: "of the time frozen, hidden by a common test setup"
---

> **TL;DR:** Throughput hits a ceiling, and after that more load only adds waiting. Opening a new connection per request can break your *load tester* before it breaks your server. Averages lie. And the most common kind of load test, "N clients sending requests back to back", can completely hide a server that freezes 20% of the time. Use a fixed request rate, and measure from when each request *should* have started.

"How much traffic can this take?" sounds like a simple question. You point a tool at the endpoint, turn up the load, and read the numbers. But I've learned that load tests are surprisingly easy to misread, and some of the most common setups quietly hide exactly the problems you're looking for.

To really understand why, I built the smallest setup I could think of:

- **A tiny bookstore API** in Python: `GET /books/search?q=dune` returns matching books as JSON, with a bit of extra hashing work per request so it actually costs something. It can also **freeze for a moment every few seconds**, like a garbage-collection pause.
- **A load tester** using only the Python standard library, with two modes that I'll explain below.

Both ran on an 8-core Apple M3 laptop. The absolute numbers don't matter (a real service is a very different beast), but the **patterns** are exactly the ones you'll meet in real systems. Every number below is copied from those runs.

## 1. Throughput has a ceiling, and after it you only buy waiting

The first experiment was the classic ramp: 1 client, then 2, 4, 8 and so on, each sending requests back to back for 12 seconds.

```
 clients    req/s    avg     p50    p95    p99    (ms)
       1    3,120    0.3     0.3    0.3    0.4
       2    6,668    0.3     0.3    0.3    0.4
       4   11,648    0.3     0.3    0.4    0.6
       8   11,706    0.7     0.6    1.1    1.4
      16   11,966    1.3     1.2    2.6    3.5
      32   11,963    2.7     2.4    5.5    7.7
      64   12,056    5.3     4.6   11.7   16.2
```

There are two clear phases:

- **Up to 4 clients**, adding clients adds throughput. The server has spare capacity.
- **From 4 clients on**, throughput is flat at about **12,000 requests per second**. More clients don't make anything faster. They just make every request **wait longer**: latency roughly doubles each time the clients double.

That plateau is your real capacity. Everything past it is queueing.

### Little's law checks your numbers

One simple formula ties these numbers together, called Little's law:

> **requests in flight = throughput × time per request**

At 64 clients there are always 64 requests in flight, and throughput is 12,056 per second. So each request should take 64 ÷ 12,056 = **5.3 ms**. The measured average? **5.3 ms**.

When your results fit Little's law like this, you can trust that the test measured the server. When they don't, something else is getting in the way, and very often that something is the load tester itself.

## 2. Your load tester can break before your server does

Next I compared two ways of sending requests:

- **Keep-alive:** each client opens one connection and reuses it.
- **New connection per request:** connect, send, close, repeat.

The new-connection runs looked alarming:

```
new connection per request,  8 clients:   7,963 req/s   errors  4.6%
new connection per request, 32 clients:  11,570 req/s   errors 46.7%
keep-alive,                 32 clients:  11,963 req/s   errors  0.0%
```

Almost half the requests failing! The obvious conclusion is "the server falls over at 32 clients". **But the server was fine.** Looking at the actual error types told a different story, and there were *two* separate problems hiding in that one number.

### Problem one: a tiny connection queue

Run on its own, the failures were almost all `ConnectionResetError`:

```
HTTP 200: 49,345    ConnectionResetError: 43,362
```

Python's built-in HTTP server accepts new connections through a queue (the "listen backlog") that defaults to just **5** slots. When thousands of new connections arrive per second, the queue overflows and the extra connections get reset.

Raising the backlog to 1,024 made those errors disappear: a burst of **61,755** new connections, **zero** errors. Production servers usually have a much bigger backlog, but it's a setting worth knowing about, and a good reminder that errors in a load test need an explanation before they lead to a conclusion.

### Problem two: running out of ports

The second problem was on the **client** side, and it's sneakier. Every closed TCP connection stays in a `TIME_WAIT` state for a while (30 seconds on macOS), so that stray late packets can't confuse a new connection. Each one keeps a local port busy, and macOS only has **16,384** of these ephemeral ports (49152 to 65535).

With the bigger backlog, I ran three identical 8-second bursts of new connections, one right after another:

```
burst 1:  HTTP 200 = 61,755                       TIME_WAIT sockets: 17,506
burst 2:  HTTP 200 = 40,129   errno 49 =  7,163   TIME_WAIT sockets: 18,220
burst 3:  HTTP 200 =      89   errno 49 = 20,864   TIME_WAIT sockets: 18,221
```

By the third burst, the laptop had run out of local ports. Nearly every request failed with **errno 49, "Can't assign requested address"**, before it ever reached the server. The API was perfectly healthy the whole time.

**The lessons:**

- **Reuse connections** in your load tester, and in your real clients. It's faster and it avoids all of this.
- **Look at the error types**, not just the error rate. A reset, a refused connection, a timeout and "can't assign address" mean very different things.
- **Watch the load generator too**: its CPU, its ports, its errors. If it's struggling, you're measuring the tester, not the server.

## 3. Averages lie

Here's one result from the next experiment:

```
avg 86.1   p50 0.8   p95 717.0   p99 953.5   max 1008.0   (ms)
```

The **average is 86.1 ms**, but **no request actually took anything like 86 ms**. Half of them took under 1 ms, and a big group took close to a full second. The average is a number that describes nobody.

That's why load test results are reported as **percentiles**:

- **p50** (the median): half of the requests were faster than this.
- **p95 / p99**: 95% / 99% of requests were faster than this. This is what your unluckiest users feel.
- **max**: the single worst request.

If you only look at one number, make it **p99**, not the average.

## 4. The load test that hides a frozen server

This is the most important lesson, and it's surprisingly easy to miss.

So far, every test used what's called a **closed loop**: each client sends a request, *waits for the answer*, then sends the next one. That's how most simple load test scripts work.

Then I made the server **freeze for 1 second every 5 seconds**, so it's stuck 20% of the time. Here's what the closed-loop tester reported, next to the same test without any freezing:

```
closed loop, 16 clients     p50     p95     p99      max   (ms)
  no freezing               1.2     2.6     3.5     10.2
  1s freeze every 5s        1.2     2.5     3.4   1011.2
```

**The p99 didn't get worse. It even went down a tiny bit.** Apart from the max, this test says nothing happened, even though the server was frozen for a fifth of the time. How?

When the server freezes, all 16 clients get stuck waiting, and **stop sending requests**. So during the whole freeze, the tester records just 16 slow requests. As soon as the server recovers, the clients go back to firing thousands of fast requests per second. The 16 slow ones are drowned out, and the percentiles barely move.

Real users don't behave like that. They don't politely stop arriving because your server is busy. This blind spot has a name: **coordinated omission**. The tester unintentionally coordinates with the server and omits exactly the measurements you care about.

### The fix: a fixed request rate

An **open-loop** tester sends requests **on a schedule**, say 1,000 per second, whether or not earlier ones have finished. And crucially, it measures each request's latency from the time it **should have been sent**, not from when it actually went out.

The core idea fits in a few lines:

```python
start = time.perf_counter()
for i in range(rate * seconds):
    intended = start + i / rate            # when this request *should* go out
    delay = intended - time.perf_counter()
    if delay > 0:
        time.sleep(delay)
    pool.submit(send_request, intended)    # latency = finished - intended
```

The same freezing server, measured at a steady 1,000 requests per second:

```
open loop, 1000 req/s       avg     p50     p95     p99      max   (ms)
  no freezing               0.8     0.9     1.0     1.1      7.9
  1s freeze every 5s       86.1     0.8   717.0   953.5   1008.0
```

Now the truth shows up: **p99 is 953.5 ms instead of 3.4 ms**, about 280 times worse. During each freeze, roughly a thousand requests are waiting, and every one of them gets counted.

Same server, same freezes. The only difference is the kind of load tester.

**Use a fixed-rate (open-loop) test when you want to know what users experience.** Closed-loop tests are still handy for finding maximum throughput (lesson 1), but don't trust their latency numbers on their own. Tools like wrk2, k6 (with a constant-arrival-rate scenario), Gatling and Vegeta support fixed-rate testing out of the box.

## Bonus: test your tester

If there's one thing these experiments taught me, it's that **a load test is a piece of software too, and it can be wrong**. A few cheap checks catch most problems:

- **Inject a fault on purpose.** Add an artificial pause or slow down one dependency, and check that your results actually show it. If they don't, your test is blind to it in production too. That's how lesson 4 was found.
- **Check Little's law.** If in-flight requests ≠ throughput × latency, something other than the server is limiting you.
- **Break down every error by type** before drawing any conclusion.
- **Keep an eye on the machine running the test**, not just the system under test.

## The checklist

- [ ] Ramp the load in steps and find the **plateau**. That's your capacity.
- [ ] Sanity-check with **Little's law**: in-flight = throughput × latency.
- [ ] **Reuse connections** in the load tester.
- [ ] Read the **error types**, not just the error rate.
- [ ] Watch the **load generator's** health (CPU, ports), not only the server's.
- [ ] Report **percentiles** (p50, p95, p99, max), never just the average.
- [ ] Use a **fixed request rate** and measure from the intended send time, to avoid coordinated omission.
- [ ] **Inject a fault** at least once, to prove your test can see one.

Test the tester first, and it'll tell you much more about the system you actually care about.
