---
title: "The JDK HttpClient Has No Timeouts by Default, and the Request Timeout Isn't a Deadline"
date: 2026-12-21T00:02:00Z
draft: false
slug: jdk-httpclient-timeouts
description: "I ran java.net.http.HttpClient against a local server. With defaults, a server that never answers made the caller wait forever (I stopped at 6 s). HttpRequest.timeout(500 ms) worked for slow headers, but a response whose headers came at once and whose body took 3 s ignored a 1 s timeout, whether I used send, sendAsync or a stream. A 500 or 404 was returned as a normal response, and a 302 was not followed. Only an overall deadline on the future stopped the slow body."
topics: ["java", "performance"]
tags: ["httpclient", "timeouts", "http", "java-net-http", "resilience"]
related: ["apache-httpclient-defaults", "completablefuture-timeouts", "retries-make-outages-worse"]
tested_with: ["JDK 25"]
results:
  - value: "∞"
    label: "default wait for a server that never answers (stopped at 6 s)"
  - value: "3.0 s vs 1 s"
    label: "slow body: time taken vs the request timeout I set"
  - value: "500 → no exception"
    label: "an error response comes back as a normal result"
---

> **TL;DR:** The JDK's built-in `java.net.http.HttpClient` is nicer than the old `HttpURLConnection`, and its defaults are still dangerous. I tested it against a small local server. **With no settings, a server that never answers made `send()` wait indefinitely** (my test stopped waiting after **6 s**, in both runs). `HttpRequest.timeout(500 ms)` fixed *slow headers*: it threw `HttpTimeoutException` after **501–505 ms**. But with a response whose **headers arrive immediately and whose body takes 3 s**, a **1,000 ms** request timeout **did nothing**: `send` took **3,015–3,031 ms** and returned all 6 lines, with `ofString`, `ofInputStream` and `sendAsync` alike. `connectTimeout` doesn't cover slow responses either (a 500 ms connect timeout, a 3 s response: **status 200 after 3,005 ms**). A **500** and a **404** came back as ordinary results with no exception, and a **302** wasn't followed. What stopped the slow body was an overall deadline on the future: **`sendAsync(...).orTimeout(1 s)`** failed after **1,006–1,007 ms**.

A timeout that's set in the right place for the wrong thing feels like safety. These are the places where I'd have expected the client to protect me, and it didn't.

## The setup

- **JDK 25**, one local machine, no libraries. A tiny test server from the JDK itself (`com.sun.net.httpserver`) on `127.0.0.1`, with a handful of endpoints that answer quickly, slowly, or never. **No request left the machine.**
- Two full runs of everything. Timings were within a few milliseconds of each other.
- Endpoints: `/ok`, `/boom` (status 500), `/missing` (404), `/old` (302 to `/ok`), `/slow-headers` (waits 3 s, then answers), `/slow-body` (headers at once, then one line every 500 ms for 3 s), and `/never` (never answers).

## 1. The default: wait forever

```java
HttpClient client = HttpClient.newHttpClient();
client.send(HttpRequest.newBuilder(uri).build(), BodyHandlers.ofString());
```

Against `/never`, I let the call run in another thread and gave up waiting after 6 seconds: **still waiting**, in both runs. Neither the client nor the request has a timeout unless you set one. Nothing in the call tells you.

One slow dependency and a thread pool that has no timeout is a thread pool that eventually has no free threads. See [CompletableFuture timeouts](/tech/completablefuture-timeouts/) for what that looks like at the pool level.

## 2. Two timeouts, two different jobs

| Setting | Where | What it limits |
|---|---|---|
| `connectTimeout(Duration)` | `HttpClient.newBuilder()` | establishing the connection |
| `timeout(Duration)` | `HttpRequest.newBuilder()` | the wait for the **response** |

What each did against the server:

| Test | Result |
|---|---|
| `connectTimeout(500 ms)`, server answers after 3 s | status **200 after 3,005–3,006 ms** (connected at once, so the connect timeout never mattered) |
| `timeout(500 ms)`, server answers after 3 s | **`HttpTimeoutException` after 501–505 ms** |

So set `connectTimeout` for dead hosts, and `timeout` on every request for slow ones. Both. (I didn't test an unreachable host: I wasn't going to send traffic anywhere else, and my attempt to fake one with a full listen backlog just got an immediate "connection refused", so I can't show `connectTimeout` firing.)

## 3. The request timeout ends when the headers arrive

This is the surprising one. The server sends **status and headers immediately**, then writes one line every 500 ms for 3 seconds. The request has `timeout(1000 ms)`:

| How I read the response | Result |
|---|---|
| `send` with `BodyHandlers.ofString()` | **status 200, 6 lines, 3,031 ms** |
| `send` with `BodyHandlers.ofInputStream()`, read to the end | **status 200, 6 lines, 3,015–3,026 ms** |
| `sendAsync` with `ofString()` | **status 200, 6 lines, 3,021–3,023 ms** |

{{< bars title="Time until the call ended, server taking 3 s" unit=" ms" >}}
timeout(500 ms), slow headers | 505
timeout(1000 ms), slow body | 3031
{{< /bars >}}

No exception in any case. The timeout measured the wait for the response *start*. After that, the body could take as long as the server liked.

A server that sends headers and then stalls, or sends a huge response very slowly, holds a thread and a connection for as long as it wants. A bug in a dependency that makes responses slow after the first byte looks exactly like that.

## 4. What does stop it: a deadline on the whole call

```java
CompletableFuture<HttpResponse<String>> f =
    client.sendAsync(request, BodyHandlers.ofString());

f.orTimeout(1, TimeUnit.SECONDS)       // fails after 1 s, however far the body got
 .get();
```

| Approach | Result |
|---|---|
| `sendAsync(...).orTimeout(1 s)` | `TimeoutException` (wrapped in `ExecutionException`) after **1,006–1,007 ms** |
| `future.get(1 s)`, then `future.cancel(true)` | `TimeoutException` after **1,006–1,010 ms** |

Both gave me the caller back on time. As I read the `sendAsync` documentation, cancelling the future it returns is how you ask for the request to be abandoned. `orTimeout` only completes the future, with an exception; I didn't check whether the connection stayed open underneath in that case. If you want the request cancelled, call `cancel(true)` in the timeout path.

(In my runs, the test server printed that a client had gone away once per run, in the part of the test with both approaches. I can't say which of the two caused it, so I don't claim either closes the connection.)

## 5. Twenty callers, one dead server

With `timeout(2 s)` set, 20 threads each called a server that never answers:

| Result | Count |
|---|---|
| `HttpTimeoutException` | **20 of 20**, all done in **2,006–2,012 ms** |

That's the reason to set a timeout on every request: the callers all came back at the same moment, instead of staying stuck.

## 6. Errors and redirects aren't what you might expect

| Request | What the client did |
|---|---|
| `/boom` (500) | returned **status 500**, with the error body, no exception |
| `/missing` (404) | returned **status 404**, no exception |
| `/old` (302 to `/ok`), default client | returned **status 302**, body "moved"; **not followed** |
| `/old`, with `followRedirects(Redirect.NORMAL)` | **status 200**, body "ok" |

`HttpClient` throws for transport problems (connection failures, timeouts) and returns a response for every HTTP status. That's a reasonable design, and a trap if your code does `parse(response.body())` on a 500 error page. Check `statusCode()` before using the body.

Redirects are off by default (`Redirect.NEVER`).

## The results

| What I measured | Result |
|---|---|
| Server that never answers, no timeouts | still waiting after **6 s** (both runs) |
| `timeout(500 ms)`, slow headers | **501–505 ms**, `HttpTimeoutException` |
| `timeout(1000 ms)`, slow body (3 s) | **no timeout**, **3,015–3,031 ms**, all data returned |
| `connectTimeout(500 ms)`, slow response (3 s) | **200 after 3,005 ms** |
| `sendAsync(...).orTimeout(1 s)` | failed after **1,006–1,007 ms** |
| 20 callers, dead server, `timeout(2 s)` | **20 of 20** timed out in about **2.0 s** |
| 500, 404, 302 | normal responses, no exception, no redirect |

## What I'd do

- **Set `connectTimeout` when building the client, and `timeout` on every request.** Defaults are infinite.
- **Add an overall deadline** around the whole call (`orTimeout`, or `get(timeout)` plus `cancel(true)`), because the request timeout stops measuring when the headers arrive.
- **Limit the size you read**, not only the time. Use a body handler that caps the number of bytes, or stream the body and stop reading when you have enough.
- **Check the status code before using the body.** Wrap it in a method that throws for 4xx and 5xx, so no call site forgets.
- **Decide on redirects**, and set `followRedirects` on purpose.
- **Count timeouts as errors** in your metrics, and don't retry them blindly. See [retries make outages worse](/tech/retries-make-outages-worse/).

> [!NOTE] Not measured
> I didn't test a truly unreachable host (so I never saw `connectTimeout` fire), HTTPS or HTTP/2 (all tests were plain HTTP/1.1 to a local server), connection reuse and pooling, proxies, `HttpClient`'s executor and thread usage, response bodies that are very large, or whether `orTimeout` leaves the connection open. The request timeout's behaviour with the body is what I saw on JDK 25; I didn't check other versions. All timings are from one local machine and the loopback interface, so real networks will be noisier.

## The checklist

- [ ] Does every `HttpClient` set a `connectTimeout`?
- [ ] Does every `HttpRequest` set a `timeout`?
- [ ] Is there an overall deadline on the call, not only on the wait for headers?
- [ ] Is the status code checked before the body is parsed?
- [ ] Is the maximum response size limited?
- [ ] Is following redirects a decision, not an accident?

Related: the same family of defaults in the most popular third-party client are in [Apache HttpClient defaults that will hurt you](/tech/apache-httpclient-defaults/). How to put a deadline on any future is in [CompletableFuture timeouts](/tech/completablefuture-timeouts/).
