---
title: "Averages That Hide the Outage: 5 Ways a Latency Dashboard Lies"
date: 2026-12-08T00:01:00Z
draft: false
slug: averages-hide-the-outage
description: "Average 35 ms, p99 30 ms, and every single checkout took 3 seconds. I measured five ways latency graphs hide real problems in a Spring Boot app: averages, one p99 for all endpoints, averaged percentiles across instances, server-side timing that misses the queue, and a 30-second incident that vanishes at 5-minute resolution."
topics: ["performance", "practices"]
tags: ["observability", "metrics", "latency", "percentiles", "micrometer"]
related: ["metrics-tags-crash-the-app", "load-testing-pitfalls", "bigger-connection-pool-slower", "retries-make-outages-worse", "cache-stampede", "error-rate-says-zero"]
tested_with: ["Spring Boot 3.5", "Micrometer + Prometheus"]
results:
  - value: "35 ms"
    label: "average latency on the graph"
  - value: "3 s"
    label: "what every checkout actually took"
  - value: "30 s"
    label: "incident that vanished at 5-minute resolution"
---

> **TL;DR:** A latency graph can be green while users wait. I measured five ways it happens in a Spring Boot app. **The average** and even **one p99 for the whole app** said 35 ms and 30 ms while **every checkout took 3 seconds**. **Averaging p99 across instances** said 289 ms while a quarter of all requests took over a second. **The server's own timing** said 30 ms while clients waited 330 ms in a queue it never saw. And a **30-second incident** where every request took 2 seconds disappeared completely from a 5-minute graph. Graph percentiles **per endpoint**, compute them from **merged histograms**, measure **where the client is**, and look at **request rate** next to latency.

"Is the app slow?" The dashboard says no: a calm line around 35 ms. Meanwhile, support has a pile of complaints about checkout.

Both are telling the truth. The dashboard just answers a different question than the one you're asking. I wanted to measure exactly how far apart those answers can be.

## The setup

A **Spring Boot 3.5** bookstore with Micrometer and the Prometheus registry, histograms enabled for `http.server.requests`. Two endpoints:

- `GET /books/{id}`: 20 ms. Most books come from a cache; **one in 500** misses it and takes **3 seconds**.
- `POST /checkout`: calls a slow external service, **3 seconds**, every time. It's **0.2%** of the traffic: most visitors browse, few buy.

A load generator with 50 clients ran for 60 seconds and recorded every request's latency on the **client** side. I compared that with what the app's own metrics reported, the way Prometheus would compute it.

## 1. The average

84,391 requests. What the client measured:

```
all requests   avg 35 ms   p50 24 ms   p90 25 ms   p99 30 ms   p99.9 3,005 ms   over 1 s: 0.4%
```

The average is **35 ms**. It's not wrong: 99.6% of requests took about 25 ms, and 0.4% took 3 seconds, and the mean of that is 35 ms. But no request actually took 35 ms. The average describes a request that doesn't exist, and it barely moved for about 340 requests that took more than 100 times longer than the rest.

Averages are dominated by the common case. If what you care about is the uncommon one, they won't show it.

## 2. One p99 for everything

So use percentiles. The p99 above is **30 ms**: 99% of requests were faster than that. Also green.

Now the same data, **per endpoint**:

```
books      n=84,223   avg    29 ms   p99    29 ms   p99.9 3,004 ms
checkout   n=   168   avg 3,004 ms   p99 3,008 ms   over 1 s: 100%
```

**Every single checkout took 3 seconds.** The one endpoint that makes money, the one users complained about, was 100% slow, and the overall p99 couldn't see it: checkout was 0.2% of the traffic, and a p99 ignores the slowest 1% by definition.

The server-side metrics told the same story, once split by `uri`:

```
server /books/{id}   n=84,223   avg    29 ms   p99    28 ms
server /checkout     n=   168   avg 3,004 ms   p99 3,218 ms
server all           n=84,391   avg    35 ms   p99    28 ms
```

(The 3,218 ms is a histogram estimate: Prometheus interpolates inside a bucket, so percentiles from buckets are approximate. Close enough to see the problem.)

And the rare slow `books` requests matter more than 0.2% suggests. A page that loads 20 things hits at least one 3-second request with probability 1 − 0.996²⁰ ≈ **7.7%**. A user who clicks through 50 requests' worth of pages: **18%**. The slow tail of requests is a much fatter tail of **users**.

## 3. Averaging percentiles across instances

Four instances behind a proxy, each getting a quarter of the traffic. One is sick: everything on it takes an extra second (a noisy neighbor, a bad disk, a GC problem). Each instance reports its own p99:

```
instance 1: p99     28 ms
instance 2: p99     28 ms
instance 3: p99     28 ms
instance 4: p99  1,073 ms

average of the four p99s:        289 ms
p99 from the merged histogram:  1,071 ms
```

A dashboard that averages the instances shows **289 ms**: elevated, but nobody gets paged for that. The truth, from the client side: **25.2% of all requests took over a second**, and the real p99 was over 1,000 ms.

A percentile can't be averaged. The average of four p99s isn't the p99 of anything. Here it hid the problem; with other numbers it can just as easily create one that isn't there.

The correct way is to **merge the histograms first**, then compute the percentile. In PromQL, sum the buckets across instances before calling `histogram_quantile`:

```text
histogram_quantile(0.99,
  sum by (le, uri) (rate(http_server_requests_seconds_bucket[1m])))
```

This only works with **histograms** (`percentiles-histogram`), not with percentiles computed inside the app (`management.metrics.distribution.percentiles`). Those are already-finished numbers per instance, and there's no correct way to combine them.

Also worth a graph of its own: latency **per instance**. A sick instance is easy to see when you look at instances separately, and invisible when they're blended together.

## 4. The server doesn't see the queue

Spring's `http.server.requests` timer starts when Tomcat hands the request to Spring. Anything that happens **before** that isn't measured. I ran the same app with only **10** Tomcat threads and 100 clients, so requests had to wait for a free thread:

```
client side:   books   avg 343 ms   p50 329 ms   p99 578 ms
server side:   books   avg  30 ms   p99  28 ms
```

The server reported **30 ms**. The clients waited **330 ms**, eleven times longer. Every request spent about 300 ms waiting in line for a thread, and the app's own metrics never saw it, because by the time the timer started, the waiting was over.

The same happens with queues in a proxy, an ingress or a connection pool in front of the app. Server-side metrics tell you how long the app took to **handle** a request. Only a measurement where the client is (the proxy's or ingress's metrics, a synthetic check, real-user monitoring) tells you how long the **user** waited. Watch the gap between them: when it grows, something is queueing.

## 5. A 30-second incident at 5-minute resolution

Last one. A 5-minute run where, from second 90 to 120, the app became sick: **every request took 2 seconds**. Then it recovered. Here's the same data, as a graph would show it at different resolutions:

```
10 s points:   worst avg 2,049 ms   worst p99 2,029 ms   worst "over 1 s"  100%
 1 min points: worst avg    60 ms   worst p99 2,025 ms   worst "over 1 s"  1.7%
 5 min points: worst avg    33 ms   worst p99    34 ms   worst "over 1 s"  0.4%
```

At 10-second resolution, it's an obvious wall. At 1 minute, the average shows a bump to 60 ms that nobody would look at twice; the p99 still catches it. At 5 minutes, both are **completely flat**. Thirty seconds of a fully broken app are gone.

The 10-second timeline shows why it disappears so thoroughly:

```
t= 80s   n=15,717   avg    36 ms
t= 90s   n=   249   avg 2,025 ms
t=100s   n=   218   avg 2,024 ms
t=110s   n=   236   avg 2,049 ms
t=120s   n=15,712   avg    32 ms
```

Look at **n**. During the incident, the app handled about **240 requests per 10 seconds instead of 15,700**. Users were waiting, so they sent fewer requests. (My 50 clients behaved like real users here: each one waited for an answer before sending its next request.) The incident made itself small in every request-weighted number: 703 slow requests out of 443,439 in five minutes, **0.16%**.

That's the real lesson of this one: **a drop in request rate is often the loudest signal of an outage**, and latency graphs alone can't show it. Dashboards zoomed out to "last 24 hours" automatically use coarse resolution, so always check at fine resolution when someone reports a problem, and keep a request-rate graph right next to latency.

## What to graph instead

- **Percentiles per endpoint**, not one for the whole app. At least the important ones: checkout, login, search. Use p99 or p99.9, and the max.
- **Histograms, merged across instances** with `sum by (le)` before `histogram_quantile`. Never average percentiles.
- **Latency per instance**, to spot the sick one.
- **The share of slow requests**: "requests over 1 s, per endpoint" is easier to reason about than any percentile, and it adds up correctly across instances and time.
- **Request rate next to latency**, at a resolution that matches the incident you're looking for.
- **Client-side latency** from the proxy or a synthetic check, next to the server's own, to see queueing.

## The checklist

- [ ] Latency dashboards show **percentiles per endpoint**, not only an overall average or p99
- [ ] Percentiles across instances are computed from **merged histograms**, never averaged
- [ ] There's a graph of latency **per instance**
- [ ] **Slow-request ratios** (over N ms) are tracked for important endpoints
- [ ] **Request rate** is graphed next to latency, and a sudden drop alerts
- [ ] Incidents are investigated at **fine resolution** (10–15 s), not the dashboard's zoomed-out default
- [ ] **Client-side** latency (proxy, synthetic checks) is compared with server-side metrics
