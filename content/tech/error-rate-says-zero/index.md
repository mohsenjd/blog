---
title: "The Error Rate Said 0% While Users Saw Errors: 7 Failures Your Metrics Don't Count"
date: 2026-12-11T00:01:00Z
draft: false
slug: error-rate-says-zero
description: "86% of requests timed out, and the server's metrics said 100% success. I measured seven kinds of failure that never reach http.server.requests in a Spring Boot app: errors in a 200 body, swallowed exceptions, client timeouts, requests stuck in Tomcat's queue, refused connections, and a hang where the error rate is simply 0 divided by 0."
topics: ["performance", "practices"]
tags: ["observability", "metrics", "micrometer", "spring", "tomcat"]
related: ["averages-hide-the-outage", "metrics-tags-crash-the-app", "health-checks-that-take-you-down", "logs-you-never-got", "spring-mvc-exception-handling"]
tested_with: ["Spring Boot 3.5", "Micrometer + Prometheus"]
results:
  - value: "86%"
    label: "of requests timed out"
  - value: "0%"
    label: "errors on the server's dashboard"
  - value: "1,997"
    label: "refused connections, with no trace"
---

> **TL;DR:** A server can only count the requests it **finishes**, and it only knows the **status it sent**. I measured seven ways a Spring Boot app reported **0% errors** while clients failed. Errors returned **inside a 200** and exceptions caught with a **fallback** counted as success. **Handled exceptions** (`@ExceptionHandler`) kept their 503 status but were tagged `exception="none"`. **Client timeouts** were recorded as 200: the server finished the work after the client had left. Under **overload**, 86% of clients timed out while the server reported 0 errors and a slowest request of 263 ms, then went on to finish **2,578 requests nobody was waiting for**. **Refused connections** (1,997 of 3,000) left no trace at all. And during a **hang**, nothing completed, so there was no error rate to show: the latency graph stayed at 33 ms for 20 seconds. The fixes: measure from the **caller's side**, watch **saturation** (active requests, busy threads), and report errors where the server can see them.

The most common alert I've seen is "error rate above 1%", computed from the server's own request metrics: in Spring Boot, `http.server.requests` with `status=~"5.."` divided by all requests. It feels like the most direct signal there is. If users get errors, the error rate goes up.

Except the server can only count what it sees. A request is counted when the server **finishes** it, with the status it **sent**. Anything that goes wrong before the server finishes, or that the server doesn't think of as an error, isn't in that number.

I wanted to see how big that gap is. So I made a small bookstore service fail in seven ways, and compared what the **client** saw with what the server's **metrics** said.

## The setup

- **Spring Boot 3.5** with Actuator and the Prometheus registry: the standard `http.server.requests` timer, tagged by `uri`, `status`, `outcome` and `exception`.
- A `/checkout` endpoint that sleeps for a given time, plus endpoints for each kind of failure.
- A load generator that sends requests at a **fixed rate** (whether the server keeps up or not), records what each client got, and scrapes `/actuator/prometheus` **every second** during the run.

## 1. Errors inside a 200

```java
@GetMapping("/search")
Map<String, Object> search() {
    // the search index is down; tell the client in the body
    return Map.of("ok", false, "error", "search index unavailable", "results", List.of());
}
```

Ten calls, ten 200s:

```
http_server_requests_seconds_count{exception="none",outcome="SUCCESS",status="200",uri="/search"} 10
```

This one is obvious once you see it, but it's common: APIs that wrap every response in `{"ok": ..., "error": ...}`, GraphQL errors (which also come back as 200), or batch endpoints where some items failed. The metrics only see the status code, so every one of these failures is a success.

## 2. Exceptions caught with a fallback

```java
@GetMapping("/fallback")
Map<String, Object> fallback() {
    try {
        return supplier.search();
    } catch (SupplierDown e) {
        return Map.of("ok", true, "results", List.of());   // show an empty list instead
    }
}
```

Ten calls, ten `SUCCESS`. A fallback is often the right design: an empty "recommended books" box is better than an error page. But if the supplier is down all day, nothing in the request metrics will tell you. The user just sees an empty box, all day.

## 3. Handled exceptions lose their name

Three ways to return a server error, ten calls each:

```java
@GetMapping("/unhandled")   // exception escapes the controller -> 500
@GetMapping("/handled")     // OutOfStock, mapped to 503 by an @ExceptionHandler
@GetMapping("/entity")      // return ResponseEntity.status(500)
```

```
{exception="SupplierDown",outcome="SERVER_ERROR",status="500",uri="/unhandled"} 10
{exception="none",        outcome="SERVER_ERROR",status="503",uri="/handled"}   10
{exception="none",        outcome="SERVER_ERROR",status="500",uri="/entity"}    10
```

The status is right in all three cases, so an alert on `status=~"5.."` or `outcome="SERVER_ERROR"` catches them. But a dashboard of "errors by exception", or an alert on `exception!="none"`, only sees the **unhandled** one. Once you add a `@RestControllerAdvice`, which most apps have, almost every error is "handled", and the exception tag says `none`.

The fix is one line in the handler, which tells the request's observation what went wrong:

```java
@ExceptionHandler(OutOfStock.class)
ResponseEntity<?> outOfStock(OutOfStock e, HttpServletRequest request) {
    ServerHttpObservationFilter.findObservationContext(request)
        .ifPresent(context -> context.setError(e));
    return ResponseEntity.status(503).body(Map.of("error", e.getMessage()));
}
```

```
{exception="OutOfStock",outcome="SERVER_ERROR",status="503",uri="/handled"} 10
```

For fallbacks (case 2), the status should stay 200, so count them separately:

```java
catch (SupplierDown e) {
    fallbacks.increment();     // Counter "search.fallbacks", tag reason=supplier_down
    return emptyResults();
}
```

```
search_fallbacks_total{reason="supplier_down"} 10.0
```

## 4. The client timed out; the server says 200

Now the more interesting cases, where the server's metrics aren't just missing detail, they're **wrong**.

The client gives up after 1 second; checkout takes 1.5 seconds. 100 requests:

```
client:  100 timeouts
server:  http_server_requests_seconds_count{outcome="SUCCESS",status="200",uri="/checkout"} 100
```

Every single request failed for the user, and the server recorded 100 successes. From the server's point of view, nothing went wrong: it did the work and wrote a response. It just didn't know nobody was reading it anymore.

The only place that saw the failure was the **caller**. When the same calls went through a second service using Spring's `RestClient` (with a 1-second read timeout), its client metrics recorded every one:

```
storefront:  http_client_requests_seconds_count{exception="ResourceAccessException",outcome="UNKNOWN",status="CLIENT_ERROR",uri="/checkout?ms={ms}"} 100
checkout:    http_server_requests_seconds_count{outcome="SUCCESS",status="200",uri="/checkout"} 200
```

(200 on the checkout side: 100 from the direct calls before, 100 from the storefront. All "success".)

Note the tags: `status="CLIENT_ERROR"` and `outcome="UNKNOWN"`. An alert on the caller's `status=~"5.."` would miss these too.

## 5. Overload: 86% timeouts, 0 errors

This is the one I wanted to see. Tomcat with **20 threads**, each checkout taking 200 ms, so a capacity of **100 requests per second**. I sent **300 per second** for 10 seconds, with clients that give up after 3 seconds.

What the server's metrics showed, scraped every second:

```
  t   completed   5xx   active
  1          80     0       20
  5         480     0       20
  9         860     0       20
 13       1,260     0       20
```

A steady 100 requests per second, **zero errors**, and a slowest request (`max`) of **263 ms**. A perfectly healthy service, working at a steady pace.

What the clients saw:

```
  t (sent)   result
  0          300 OK
  1          122 OK, 178 timeouts
  2-9        300 timeouts, every second

client total: 422 OK, 2,578 timeouts (86%)
```

Tomcat accepts connections far beyond its threads (up to 8,192 by default) and **queues** the requests. The queue grows by 200 every second. After about a second and a half, the wait in the queue is longer than the clients' 3-second timeout, and from then on, **every** request times out. But the server's timer only starts when a thread picks the request up. It measures 200 ms of work, and never the 10+ seconds of waiting before it.

And then the server kept going. After the load stopped, I watched the completed count:

```
t+5s    1,440
t+10s   1,920
t+15s   2,420
t+20s   2,918
t+25s   3,000
```

It processed **all 3,000** requests and recorded **3,000 × 200**. 2,578 of them were for clients that had given up long before. For about 25 seconds after the load ended, the service was fully busy doing work nobody would ever see. (If those requests had been retried, it would have done that work twice. That's the spiral from the [retries post](/tech/retries-make-outages-worse/).)

One signal did show the problem the whole time: **saturation**. `http.server.requests.active` (requests in progress) and `tomcat.threads.busy` were pinned at **20 of 20** from the first second. Not an error, not slow, but **full**.

## 6. Refused connections: no trace at all

Same overload, but with Tomcat's connection limits turned down (`max-connections=40`, `accept-count=10`), so excess connections are rejected instead of queued:

```
client:  1,003 OK, 1,997 connection reset or other socket errors
server:  1,003 requests, all 200
server log:  0 lines with "error" or "exception"
```

The server's count matched the client's successes exactly. The two-thirds that failed simply **don't exist** from the server's point of view: the operating system rejected them before Tomcat ever had a request to count. No metric, no log line.

The same is true of anything in front of the app: a proxy that returns 502 because the app is down, a 504 because it's slow, a TLS error, a DNS failure. If your error rate comes only from the app, all of these are invisible.

## 7. The hang: 0 errors out of 0 requests

Last one: everything hangs. Checkout calls a dependency that stops responding, so every request takes 30 seconds. 50 requests per second, after 10 seconds of normal traffic:

```
  t   completed   5xx   active
  0         500     0        1
  1         500     0       50
  2         500     0      101
  4         500     0      200
  ...
 14         500     0      200
```

Nothing completed, so nothing was counted. Request rate: **0**. Errors: **0**. Error rate: **0 ÷ 0**, which most dashboards show as "no data", and most alerts treat as fine. The latency graph was worse: `http_server_requests_seconds_max` stayed at **33 ms**, the healthy value from before, because the hung requests hadn't finished yet:

```
t+5s    completed 500   max  0.033 s
t+15s   completed 500   max  0.033 s
t+20s   completed 700   max 30.009 s
```

Only after about 30 seconds, when the first hung requests finally finished, did a 30-second latency appear, and even then as **200 OK**. Meanwhile every client had timed out after 3 seconds.

Again, the only live signal was **active requests**: from 1 to 200 (Tomcat's thread limit) in 4 seconds, and stuck there.

## What actually catches these

```
                                     server error rate   caught by
error in a 200 body                  0%                  app-level counter / status code that means it
fallback                             0%                  fallback counter
@ExceptionHandler (exception tag)    right status        setError on the observation
client timed out                     0%                  caller's http.client.requests
overload, requests queued            0%                  active requests / busy threads at the limit
connections refused                  0%                  caller / proxy metrics, synthetic checks
hang                                 0 / 0               active requests; "no traffic" alert
```

Three ideas cover most of it:

**Measure from the outside.** The caller's client metrics, the proxy's logs, or a synthetic check that calls the real endpoint every few seconds. They see timeouts, refused connections and hangs, because they're the ones waiting. If a service only has its own server-side metrics, it's grading its own homework.

**Watch saturation, not just errors.** In the overload and hang cases, the only server-side signal was active requests or busy threads stuck at the limit. "All threads busy for 60 seconds" is a perfectly good alert condition: active requests hit the limit within 1 second in the overload run and within 4 seconds in the hang.

**Alert on missing traffic.** An error-rate alert with no requests is silent. Alert separately when the request rate drops far below normal, or when there's no data at all.

## The checklist

- [ ] Errors are returned as **error status codes**, or counted with their own metric when they can't be
- [ ] **Fallbacks** increment a counter, so "working, but degraded" is visible
- [ ] `@ExceptionHandler`s attach the exception to the observation, if dashboards group by `exception`
- [ ] Callers alert on their **client** metrics, including `CLIENT_ERROR` / `UNKNOWN` (timeouts, connection errors), not just 5xx
- [ ] **Active requests** and **busy threads** are graphed, with an alert when they sit at the limit
- [ ] A **synthetic check** or the proxy's metrics measure what users actually get
- [ ] There's an alert for **request rate dropping** or **no data**, not just for errors going up
