---
title: "One Metric Tag Can Take Down Your Monitoring: Micrometer and High Cardinality"
date: 2026-12-06T00:03:00Z
draft: false
slug: metrics-tags-crash-the-app
description: "A customer id as a tag on a Micrometer timer: at 50,000 customers, the Prometheus endpoint was 284 MB, and in a 512 MB heap every scrape failed with OutOfMemoryError. A URL built with string concatenation made the HTTP client metrics count 100 of 10,000 calls. Measured in Spring Boot 3.5, with the fixes."
topics: ["java", "performance"]
tags: ["micrometer", "prometheus", "observability", "spring", "metrics"]
related: ["request-id-lost-in-logs", "oomkilled-but-the-heap-was-fine", "health-checks-that-take-you-down", "averages-hide-the-outage", "error-rate-says-zero"]
tested_with: ["Spring Boot 3.5", "Micrometer + Prometheus"]
results:
  - value: "284 MB"
    label: "metrics endpoint at 50,000 customers"
  - value: "100 of 10,000"
    label: "HTTP client calls counted"
---

> **TL;DR:** Every distinct combination of tag values on a Micrometer metric is a **separate time series**, kept in memory forever and sent on every scrape. Tag a metric with something unbounded, like a customer id, a raw URL or an exception message, and the series grow with your data. I measured it in Spring Boot 3.5: a timer with a percentile histogram tagged by customer reached a **284 MB** Prometheus endpoint at 50,000 customers. In a 512 MB heap, **every scrape failed with `OutOfMemoryError`**, so all the app's metrics were gone, not just that one. And a URL built with **string concatenation** made Spring's HTTP client metrics count **100 of 10,000 calls**. Tag with things that have a **small, fixed set of values**, and put ids in logs or traces instead.

After [the post about request ids](/tech/request-id-lost-in-logs/), the natural next thought is: if a customer id is that useful in logs, why not on metrics too? Then a dashboard could show checkout time **per customer**.

```java
Timer.builder("bookstore.checkout")
    .tag("customer", customerId)
    .publishPercentileHistogram()
    .register(registry)
    .record(...);
```

It compiles, it works in testing, and the dashboard looks great with five test customers. I wanted to see what it costs with real numbers of customers.

## Why a tag is not a field

In a log line, a customer id is just text: one line, written once. A metric is different. Micrometer creates a separate meter for **every distinct combination of tag values**, keeps it in memory for the life of the app, and writes it out on **every** scrape, whether it changed or not.

So the cost of a tag isn't per request. It's per **distinct value**, forever. A `book` tag with 20 books means 20 series. A `customer` tag means one series per customer who has ever checked out since the app started.

## The setup

- A **Spring Boot 3.5** bookstore with Actuator and the **Prometheus** registry, running with a **512 MB** heap.
- Endpoints that record a metric each, with different tags. A load generator calls them with growing numbers of **distinct** values.
- After each step: the number of meters, heap used after a full GC, and the size and time of a `/actuator/prometheus` scrape.

## A counter: small, but it never stops growing

First, a counter tagged by book (20 values), and the same counter tagged by customer:

```
                      meters   heap after GC   scrape size
tag: book (20)
  50,000 orders         112        21 MB          0.0 MB
tag: customer
  10,000 customers   10,092        26 MB          0.5 MB
  50,000 customers   50,092        49 MB          2.7 MB
 100,000 customers  100,092        77 MB          5.4 MB
 200,000 customers  200,094       129 MB         10.9 MB
```

With a bounded tag, 50,000 orders cost nothing: the same 20 counters went up. With a customer tag, every new customer added a meter: about **0.5 KB of heap** and **55 bytes** in every scrape. 200,000 customers is 110 MB of heap that never comes back, and it keeps growing for as long as the app runs and new customers arrive.

That's bad, but slow. It gets much worse with a timer.

## A timer with a histogram: 72 series per customer

To get percentiles in Prometheus, you turn on `publishPercentileHistogram()`. That publishes a **bucket** for each of dozens of latency ranges, plus a count, a sum and a max. I counted the lines for one customer: **72 series**.

```
                      meters   heap after GC   scrape size   scrape time
  1,000 customers     1,092        23 MB          5.6 MB        0.04 s
  5,000 customers     5,093        32 MB         28.1 MB        0.12 s
 10,000 customers    10,094        42 MB         56.2 MB        0.19 s
 20,000 customers    20,094        64 MB        113.2 MB        0.32 s
 50,000 customers    50,095       129 MB        scrape failed
```

Every customer added **5.6 KB** to every scrape. At 20,000 customers, Prometheus was downloading **113 MB** from this app every scrape interval, for one metric.

At 50,000 customers, the meters themselves used only 129 MB of the 512 MB heap. But the scrape failed:

```
scrape 1: 500, 120 bytes in 1.07 s
scrape 2: 500, 120 bytes in 0.86 s
scrape 3: 500, 120 bytes in 0.73 s
```

```
java.lang.OutOfMemoryError: Java heap space
	at java.base/java.util.Arrays.copyOf(Arrays.java:3537)
	at java.base/java.io.ByteArrayOutputStream.ensureCapacity(ByteArrayOutputStream.java:100)
	at java.base/java.io.ByteArrayOutputStream.write(ByteArrayOutputStream.java:132)
```

The endpoint builds the **whole response in memory** before sending it. With a 1 GB heap, the same scrape succeeded, and it was **284 MB**, built from scratch every time Prometheus asked.

## The app was fine. The monitoring was gone.

Here's the part that makes this dangerous. While every scrape failed, orders kept working:

```
order during the failed scrapes:   200 in 0.002 s
order while 4 scrapes ran:         200 in 0.148 s, 0.059 s, 0.064 s, 0.003 s
```

Slower for a moment while the scrapes ran, but working. No alert about the app, no errors for customers. What broke was the scrape, and a failed scrape doesn't lose one metric: it loses **all** of them. JVM memory, request rates, error rates, the connection pool, everything this app reports went blank at once, because of one tag on one timer.

So the app becomes invisible exactly when it's growing fastest, and the first sign might be a dashboard full of gaps, if anyone notices them. And the scrapes still cost memory and CPU: four scrapes at once made orders noticeably slower, and the app sits much closer to a real `OutOfMemoryError` than its normal heap use suggests.

## The same mistake in other shapes

A customer id is the obvious case. These are less obvious:

**Exception messages.** An error counter tagged with `e.getMessage()` looks reasonable until the message contains an id:

```java
registry.counter("bookstore.errors", "reason", e.getMessage()).increment();
// "book 4711 not found", "book 4712 not found", ...
```

50,000 errors for different books made **50,092 meters**, the same growth as the customer counter. And exception messages can contain data that has no business in a metrics system at all (see [secrets in logs](/tech/secrets-in-logs/)). Tag with the exception's **class name** instead: there are only so many of those.

**URLs built with string concatenation.** Spring records every outgoing HTTP call in `http.client.requests`, tagged with the URI **template**. That only works if there is one:

```java
stock.get().uri("/stock/{id}", id)...        // uri="/stock/{id}"
stock.get().uri("/stock/" + id)...           // uri="/stock/0", "/stock/1", ...
```

Spring Boot protects you here: it allows **100** `uri` values per client metric, then stops adding new ones and logs a warning:

```
WARN  OnlyOnceLoggingDenyMeterFilter : Reached the maximum number of 'uri' tags for 'http.client.requests'. Are you using 'uriVariables'?
```

Memory stayed flat. But look at what the metric said after 10,000 calls:

```
uri template:          http.client.requests count = 10000, 1 series
string concatenation:  http.client.requests count = 100,   100 series
```

The guard saved the heap by **dropping everything after the 100th URL**. The metric reported 100 calls out of 10,000: 99% of the traffic simply wasn't there, and nothing on a dashboard would tell you. One warning, logged once, is all you get.

The good news is on the server side: Spring tags `http.server.requests` with the **route pattern**, so 5,000 requests to `/orders/customer-N` made a single `uri="/orders/{customer}"`, and 5,000 requests to random non-existent pages were all `uri="/**"`.

## The fixes

**Tag only with values from a small, fixed set.** Book category, HTTP method, status code, exception class, customer **tier** ("free", "premium"). A good test: could you list every possible value today? If not, it's not a tag.

**Put ids where ids belong.** "Checkout was slow for customer 4711" is a question for **logs and traces**: they store one entry per event and you search them by id. Metrics answer "how slow is checkout, overall and by category", and they're cheap precisely because they don't store each event.

**Use URI templates in every HTTP client call.** `uri("/stock/{id}", id)`, never string concatenation or a pre-built `URI` with the id in it. Then search the logs for that warning: if it's there, a metric is already wrong.

**Add a limit as a safety net.** Micrometer has a meter filter for exactly this:

```java
@Bean
MeterRegistryCustomizer<MeterRegistry> tagLimits() {
    return registry -> registry.config().meterFilter(
        MeterFilter.maximumAllowableTags("bookstore.checkout", "customer", 100, MeterFilter.deny()));
}
```

With that in place, 50,000 customers produced **192 meters** and a **0.6 MB** scrape instead of a crash. But it's a seat belt, not a fix: like Spring's own guard, it silently **drops** the data for every customer after the 100th. If a limit is ever reached, the tag is wrong.

**Be careful with histograms.** `publishPercentileHistogram()` multiplies every tag combination by about 70 series. Turn it on for a few important timers with few tags, not everywhere.

**Watch the scrape itself.** The size and duration of the metrics endpoint, and Prometheus's own count of series per app, tell you when this is starting. Prometheus stores every one of those series too, so a cardinality problem in one app quickly becomes everyone's problem.

## The checklist

- [ ] Every metric tag has a **small, known set of values**: no ids, emails, raw URLs or exception messages
- [ ] Outgoing HTTP calls use **URI templates**, and the logs have no "maximum number of 'uri' tags" warning
- [ ] Error metrics are tagged with the **exception class**, not the message
- [ ] **Percentile histograms** are on only for a few important timers with few tags
- [ ] A **`maximumAllowableTags`** filter guards any tag that could grow, and hitting it is treated as a bug
- [ ] Per-customer and per-order questions are answered with **logs and traces**, not metrics
- [ ] The **scrape size and duration** and the **series count per app** are monitored
