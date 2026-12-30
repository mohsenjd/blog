---
title: "RestClient vs RestTemplate: Same Calls, Different HTTP Clients Underneath (No Timeout, a Redirect, Half the Speed)"
date: 2026-12-30T00:05:00Z
draft: false
slug: restclient-vs-resttemplate
description: "RestTemplate and RestClient look like the same API. Against a local server I found they use different HTTP clients by default: neither has any timeout, only one follows redirects, one made 18 to 47 connections for 8 threads and the other 8, a dropped GET is silently sent twice, and the JDK client was half as fast on loopback."
topics: ["spring-jpa", "java", "practices"]
tags: ["spring", "restclient", "resttemplate", "timeouts", "http-client", "jdk25"]
related: ["apache-httpclient-defaults", "running-out-of-ports", "load-testing-pitfalls"]
tested_with: ["Spring Framework 6.2", "JDK 25"]
results:
  - value: "6 s"
    label: "both default clients waited for a slow server with no timeout at all"
  - value: "302 vs 200"
    label: "the same redirect: RestClient's default client returned the 302, RestTemplate's followed it"
  - value: "2×"
    label: "RestTemplate and RestClient on the JDK HttpClient made half as many requests per second as on HttpURLConnection"
---

> **TL;DR:** `RestTemplate` is in maintenance mode and `RestClient` (Spring 6.1+) is its replacement, with the same blocking style and a fluent API. They are not the same underneath. I ran both against a local server on Spring 6.2 and JDK 25. (1) **Different default clients:** `RestTemplate()` uses `SimpleClientHttpRequestFactory` (the JDK's old `HttpURLConnection`); `RestClient.create()` uses `JdkClientHttpRequestFactory` (the newer `java.net.http.HttpClient`). (2) **Neither has a timeout:** a server that answered after 6 s made both wait **6.04 to 6.07 s**. With a 1 s read timeout both failed after about 1.0 s. (3) **A redirect:** the old client followed it and returned **200**; the new one returned **302**. (4) **A trickling response** (one byte every half second for 6 s): with a 1 s read timeout, the old client **still took 6 s** and succeeded, while the JDK client failed after **1.0 s**. (5) **Connections:** 8 threads and 2,000 requests used **18 to 47 connections** on `HttpURLConnection` but exactly **8** on the JDK client. (6) **A GET to a server that drops the connection was sent twice** by both; a POST once. (7) **Speed on loopback:** `HttpURLConnection` managed **44,000 to 66,000 requests/s**, the JDK client **23,000 to 30,000**.

I couldn't test `WebClient`: it needs `spring-webflux` and Reactor, which weren't available offline and which I didn't download. This post is about the two blocking clients.

## The setup

- **Spring Framework 6.2** (`spring-web` and its core jars, no Spring Boot), **JDK 25**, 8-core machine.
- A tiny server built into the JDK (`com.sun.net.httpserver`) on a random local port. It has endpoints that answer instantly, answer after 6 s, send a byte every 0.5 s for 6 s, return a given status, and redirect. Server and clients share one JVM and the same 8 cores.
- Throughput numbers are the **median of 5 rounds of 8,000 requests** on 8 threads, in 3 fresh JVMs, so I show ranges. Behaviour results were identical in every JVM.
- Everything is invented (a book title in a JSON body).

## 1. The default client is not the same one

| Client | Default HTTP backend (Spring 6.2) |
|---|---|
| `new RestTemplate()` | `SimpleClientHttpRequestFactory`, which uses `HttpURLConnection` |
| `RestClient.create()` | `JdkClientHttpRequestFactory`, which uses `java.net.http.HttpClient` |

Switching from one to the other for a "same behaviour, nicer API" migration therefore also switches the HTTP client. Everything below depends on that. (Spring picks other backends if Apache HttpClient or Jetty are on the classpath. I didn't test that, and it is the case in a lot of real applications.)

## 2. No timeout, on either

A server that answers after 6 seconds:

| Client | Result |
|---|---|
| default `RestTemplate` | waited, got the answer after **6.05 to 6.07 s** |
| default `RestClient` | waited, got the answer after **6.04 s** |
| `RestTemplate`, read timeout 1 s | `ResourceAccessException` after **1.006 s** |
| `RestClient` on the JDK client, read timeout 1 s | `ResourceAccessException` after **1.01 s** |

A call without a timeout waits for as long as the server does. If the server never answers, the thread waits forever, and a pool of threads for incoming requests fills up with threads that are waiting on it (more in [the HttpClient defaults post](/tech/apache-httpclient-defaults/)). Set a connect timeout and a read timeout on the request factory, always. The setter names differ by factory, and that is exactly the kind of difference you meet when you switch.

## 3. "Read timeout" is not a deadline, except when it is

The server sends one byte every 0.5 s for 6 s. Each pause is shorter than my 1 s read timeout.

| Client | Result with a 1 s read timeout |
|---|---|
| `HttpURLConnection` | **succeeded after 6.05 s** with all 12 bytes |
| JDK `HttpClient` | **failed after 1.01 to 1.02 s** (`RestClientException`, caused by an `IOException`) |

The old client behaved as if it restarted its timer every time a byte arrived, so a slow trickle never tripped it. The JDK client, as Spring configures it, appeared to apply the timeout to the whole exchange and gave up (I inferred this from the timings, not from the source). Neither is a bug. But "1 second timeout" meant "1 second between bytes" in one and "1 second in total" in the other, and a service that moves from one to the other can start failing on responses that are slow but healthy. If you want a real deadline on the old client you need your own (a future with a timeout, or a circuit breaker; see [the circuit breaker post](/tech/circuit-breaker-measured/)).

## 4. Errors and redirects

| Server answers | `RestTemplate` | `RestClient` `retrieve()` | `RestClient` `exchange()` |
|---|---|---|---|
| 404 | throws `NotFound` | throws `NotFound` | returns 404 |
| 500 | throws `InternalServerError` | throws `InternalServerError` | returns 500 |
| 302 to `/ok` | **200** (followed) | **302 on the JDK client**, 200 on the old one | 302 (JDK client) |

Both throw on 4xx and 5xx by default, and `RestClient.exchange(...)` hands you the response instead, which is the way to look at an error body without catching. The redirect row is the sharp one: **the same `RestClient` code returned 200 or 302 depending on which backend it ran on**. `HttpURLConnection` follows redirects by default for GET. The JDK `HttpClient` that Spring builds here doesn't, and a 3xx isn't treated as an error, so you receive an empty "success" with a status you didn't check.

## 5. Connections

200 requests one after another used **1 connection** on all three setups, so keep-alive works everywhere. With 8 threads sending 2,000 requests:

| Client | Connections used (3 JVMs) |
|---|---|
| `RestTemplate` + `HttpURLConnection` | 20 to 46 |
| `RestClient` + `HttpURLConnection` | 18 to 47 |
| `RestClient` + JDK `HttpClient` | **8** (every JVM) |

The old client opened **2 to 6 times** as many connections as threads, so it kept opening new ones when the idle ones weren't available at that moment. On a real network, with TLS, each extra connection costs a handshake and a port (see [running out of ports](/tech/running-out-of-ports/)). The JDK client kept one connection per thread.

## 6. A silent second request

A raw socket server accepted each connection and closed it without answering:

| Request | Connections the server saw (3 JVMs, identical) |
|---|---|
| GET, `HttpURLConnection` | **2** |
| POST, `HttpURLConnection` | 1 |
| GET, JDK `HttpClient` | **2** |
| POST, JDK `HttpClient` | 1 |

Both clients **retry a GET once on their own**, and neither retries a POST. For an idempotent read it's harmless. If your "GET" starts a job or counts a view, the server sees it twice, and the exception you get back doesn't mention the second attempt.

## 7. Speed: the old client was twice as fast on loopback

8 threads, tiny responses, the server on the same machine:

| Setup | Requests per second (3 JVMs) |
|---|---|
| `RestTemplate` + `HttpURLConnection` | 43,700 to 52,700 |
| `RestClient` + `HttpURLConnection` | 55,300 to 66,400 |
| `RestTemplate` + JDK `HttpClient` | 22,900 to 25,400 |
| `RestClient` + JDK `HttpClient` | 27,800 to 30,300 |

{{< bars title="Requests per second, 8 threads, loopback (first JVM, thousands)" unit="k" >}}
RestTemplate + HttpURLConnection | 50
RestClient + HttpURLConnection | 55
RestTemplate + JDK HttpClient | 25
RestClient + JDK HttpClient | 30
{{< /bars >}}

Two separate findings. **The backend:** the JDK client made about half as many requests per second as `HttpURLConnection`, in every JVM. **The API:** on each backend `RestClient` was 10 to 34% faster than `RestTemplate`, which I can't explain. This is a loopback test with 17-byte bodies, on a machine where the server shares the CPU, so it measures the client's own overhead and nothing about a real network. At 30,000 requests/s on 8 threads, each request takes about 0.27 ms from start to finish, server included, and a call over a real network, at a millisecond or more, makes that difference small. Don't pick a backend for this number alone, and don't expect it to carry over.

## The results

| What I ran | Result |
|---|---|
| default backends | `HttpURLConnection` for `RestTemplate`, JDK `HttpClient` for `RestClient` |
| 6 s server, no timeout | both waited **6.04 to 6.07 s** |
| trickling body, 1 s read timeout | `HttpURLConnection` **6.05 s, ok**; JDK client **1.01 s, failed** |
| redirect | 200 (old client) vs **302** (JDK client) |
| connections, 8 threads | 18 to 47 vs **8** |
| GET to a server that drops the connection | sent **twice**; POST once |
| loopback throughput | 44,000 to 66,000 vs 23,000 to 30,000 requests/s |

## What I'd do

- **Choose the backend on purpose and set it explicitly**, and don't rely on what the default happens to be this year.
- **Set a connect timeout and a read timeout everywhere**, and test what they mean for your backend, including a slow trickle.
- **If you need a real deadline, add one yourself.** A read timeout only bounds the wait for the next byte on some clients.
- **After migrating from `RestTemplate` to `RestClient`, re-test redirects, timeouts and error bodies.** The code looks the same and the HTTP client isn't.
- **Check the status you get back** when you use `exchange()` or when a backend doesn't follow redirects.
- **Make sure GETs are safe to repeat**, since both clients may send one twice.
- **Watch the connection count** under load; it's one `ss` or `netstat` line.

> [!NOTE] Not measured
> I didn't run `WebClient` (the reactive client needs jars I didn't have), Apache HttpClient or Jetty as the backend, HTTPS, HTTP/2, proxies, request bodies over a few bytes, streaming large responses, connection pool limits or time-to-live, or a real network with latency. The timeout and redirect behaviour is for Spring 6.2 and JDK 25 and may differ in other versions. Speed was measured on loopback with a server on the same cores.

## The checklist

- [ ] Do you know which HTTP client sits under each `RestTemplate` and `RestClient` you use?
- [ ] Is a connect timeout set, and a read timeout, and do you know whether yours counts total time or time between bytes?
- [ ] Is there an overall deadline for calls that must not take longer than a given time?
- [ ] After switching clients, were redirects, 4xx/5xx bodies and timeouts tested again?
- [ ] Is every GET that a client might repeat safe to receive twice?
- [ ] Is the number of connections under load what you expected?

Related: the same questions for Apache HttpClient are in [Apache HttpClient defaults](/tech/apache-httpclient-defaults/), what happens when connections run out is in [running out of ports](/tech/running-out-of-ports/), and why a quick local number needs care is in [load testing pitfalls](/tech/load-testing-pitfalls/).
