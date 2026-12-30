---
title: "Can't Assign Requested Address: How a Java App Runs Out of Ports"
date: 2026-12-09T00:02:00Z
draft: false
slug: running-out-of-ports
description: "The backend was healthy, yet every call failed in microseconds. I measured nine ways of making HTTP calls from Java: three of them used up all 16,000 local ports within seconds, RestTemplate did it under load with its defaults, and a new HttpClient per call left 4,000 threads behind. Here's why, and the fix."
topics: ["java", "performance"]
tags: ["http", "tcp", "httpclient", "resttemplate", "connection-pool"]
related: ["retries-make-outages-worse", "apache-httpclient-defaults", "reading-thread-dumps", "restclient-vs-resttemplate"]
results:
  - value: "2–10 s"
    label: "to run out of ports, three common mistakes"
  - value: "4,000"
    label: "threads left by a new HttpClient per call"
---

> **TL;DR:** Every new TCP connection uses a local **port**, and after it's closed, that port stays blocked for a while in **`TIME_WAIT`**. Open and close connections fast enough to one backend and you run out: calls fail **instantly** with `BindException: Can't assign requested address`, while the backend is perfectly healthy. I measured nine ways to make HTTP calls from Java at full speed. Calling **`disconnect()`**, **not reading the response body**, and creating **a new Apache client per call** each ran out of ports within **2 to 10 seconds**. **`RestTemplate`** with its defaults did it within 20 seconds with 50 threads. **A new JDK `HttpClient` per call** didn't run out of ports; it left **4,000 threads** behind and stalled. Clients that **reused connections** did 50,000–100,000 calls per second with almost no sockets left behind. Create **one** client, **read and close** every response, and size its **pool** for your concurrency.

During the [retries experiment](/tech/retries-make-outages-worse/), my test suddenly went wrong in a strange way: calls started failing in microseconds, while the backend was idle and fine. The cause was on the **calling** side: 16,236 sockets in `TIME_WAIT`, and no ports left to open a new connection.

It's a problem that looks like a network outage and isn't. I wanted to see which ordinary Java code causes it, and how quickly.

## Why ports run out

A TCP connection is identified by four things: the client's address and **port**, and the server's address and port. When your app calls `stock-service:8080`, three of those are fixed. Only the client's port changes, and it comes from a limited range of **ephemeral ports**. On my macOS laptop, that's ports 49152 to 65535: **16,384** of them. Linux typically uses 32768 to 60999, about 28,000.

When a connection is closed, the side that closes it first keeps the connection in **`TIME_WAIT`** for a while (30 seconds on this Mac, 60 on Linux), so that late packets from the old connection can't be mistaken for a new one. During that time, the port can't be used for a new connection **to the same server**.

So there's a speed limit: about 16,000 ports / 30 seconds ≈ **550 new connections per second** to one backend here, and about 470 on a typical Linux box. Reuse connections and you never come close. Open a new connection for each call, and a busy app passes that limit easily.

## The setup

- A tiny, fast HTTP service on the same machine, returning a small JSON document.
- A Java client calling it as fast as possible from **8 threads** for 20 seconds, in nine different styles.
- Every 2 seconds: successful calls per second, errors per second, sockets in `TIME_WAIT` on each side, open client connections, and the client's thread count.

I waited for `TIME_WAIT` to clear between runs so that each started clean.

## The results

```
                                      calls/s          errors   TIME_WAIT     notes
HttpURLConnection, disconnect()       8,411 → 0         yes     16,358        out of ports after 2 s
HttpURLConnection, body not read     30,000 → 0         yes     13,915        out of ports within 10 s
HttpURLConnection, body read+closed  ~100,000            0        ~150
JDK HttpClient, new one per call      1,171 → 0          0          405       stalled, 4,068 threads
JDK HttpClient, shared               ~48,000             0            0
Apache client, new one per call       8,169 → 0         yes     16,346        out of ports after 2 s
Apache client, shared                ~75,000             0         0–7
RestTemplate (defaults)              ~95,000             0       ~2,500       (8 threads)
RestClient.create()                  ~80,000             0         0–62
```

Three of the nine styles stopped working within **ten seconds**, two of them within two. Here's what each mistake looks like in code.

## Mistake 1: `disconnect()`

```java
HttpURLConnection c = (HttpURLConnection) url.openConnection();
c.getInputStream().readAllBytes();
c.disconnect();
```

It looks tidy: you're done, so you disconnect. But `HttpURLConnection` keeps connections alive and reuses them **by itself**, and `disconnect()` tells it to close the socket instead. Every call became a new connection:

```
   t   ok/s   errors/s   TIME_WAIT(client)
   2   8,411     2,559          16,358
   4       0     4,132          16,358
  20       0     3,085          16,359

first error: BindException: Can't assign requested address
```

In 2 seconds, every port was in `TIME_WAIT`, and from then on **every** call failed before it even left the machine. The backend saw nothing.

The fix is to **close the stream**, not the connection:

```java
try (InputStream in = c.getInputStream()) {
    in.readAllBytes();
}
```

That version did around **100,000 calls per second** with no errors, more than ten times faster than the version that "cleaned up", because it skipped the TCP handshake on almost every call.

## Mistake 2: not reading the response

```java
HttpURLConnection c = (HttpURLConnection) url.openConnection();
if (c.getResponseCode() != 200) throw ...;
// the body is never read
```

Only checking the status code is common in health checks and "fire and forget" calls. A connection can only be reused once the response has been read completely; otherwise the next response would start in the middle of the old one. So the unread connections couldn't go back to the pool:

```
   t   ok/s   errors/s   TIME_WAIT(client)   TIME_WAIT(server)
   2  31,751         0               3,001              10,484
   4  29,169         0               9,526              10,731
  10       0     1,490              13,315               6,515
```

It lasted a little longer, because some connections were closed by the server, but by 10 seconds it was failing completely. The same rule applies to every HTTP client: **read the body to the end, or close the response**. With Apache's client, `EntityUtils.consume()` or a response handler; with Spring's clients, use `retrieve()` and take the body.

## Mistake 3: a new client per call

This one is everywhere, because it looks like careful resource handling:

```java
try (CloseableHttpClient client = HttpClients.createDefault()) {
    return client.execute(new HttpGet(url), r -> EntityUtils.toString(r.getEntity()));
}
```

Closing the client closes its connection pool, and the connection with it. Every call: a new client, a new pool, a new connection, a new port. Out of ports after **2 seconds**, the same as `disconnect()`.

With the **JDK's** `HttpClient`, the same mistake failed differently:

```java
HttpClient client = HttpClient.newHttpClient();   // for every call, never closed
client.send(request, BodyHandlers.ofString());
```

```
   t   ok/s   errors/s   threads
   2   1,171         0     4,068
   4       0         0     4,068
  20       0         0     4,068
```

No port problem, because the connections were never closed: every abandoned client kept its connection open. Instead, a thread dump after 7 seconds showed:

```
threads in dump: 4,091
  2,707  "HttpClient-N-Worker-N"
  1,350  "HttpClient-N-SelectorManager"
```

**1,350 clients** still alive, each with its own selector thread and worker threads, and **4,306 open file handles**. After the first two seconds, calls stopped completing at all; the only error reported was a timeout. (I didn't dig into exactly which limit my small test server hit first; the point is what the client was accumulating.) Since Java 21, `HttpClient` is `AutoCloseable`, but closing it after every call just turns this into mistake 1. The client is designed to be created **once** and shared:

```java
private static final HttpClient CLIENT = HttpClient.newHttpClient();
```

The shared JDK client did about **48,000 calls per second** with **zero** sockets in `TIME_WAIT`. The shared Apache client: about **75,000**, with at most a handful.

## Mistake 4: a pool smaller than your concurrency

`RestTemplate` with its default constructor uses `HttpURLConnection` underneath, and that keeps at most **5** idle connections per server (the `http.maxConnections` system property). With 8 threads, it worked, but with about 2,500 sockets constantly in `TIME_WAIT`: the threads that didn't fit in the 5 kept opening and closing connections.

That's a warning sign, so I ran it again with **50** threads:

```
   t     ok/s   errors/s   TIME_WAIT(client)
   2   65,594         0               1,087
   4  116,925         0               2,885
  10  144,298         0              10,789
  20      231     2,866              16,353

first error: ResourceAccessException: I/O error on GET request for "http://127.0.0.1:18151/stock": Can't assign requested address
```

Fast for 10 seconds, while the ports quietly ran out, and then nothing. Raising the limit with `-Dhttp.maxConnections=50`, the same test ran 20 seconds with **zero** errors and **zero** sockets in `TIME_WAIT`.

This is the sneaky one: it passes every test with low concurrency and breaks under real load. The fix is a request factory with a real, configurable pool, for example `HttpComponentsClientHttpRequestFactory` with a pool sized for your concurrency, or switching to `RestClient`. `RestClient.create()` picked Apache's client, which was on the classpath, and handled the same 50 threads with no errors and a steady 50 sockets in `TIME_WAIT`. (In a Spring Boot app, `RestTemplateBuilder` and the auto-configured `RestClient.Builder` choose a client for you as well, but check which one and how its pool is sized.)

## "Let the server close the connection"

I expected one way out: if the server closes connections, the `TIME_WAIT` should end up on the server's side, and a server only needs its one listening port. So I made the server send `Connection: close` on every response, with the well-behaved client from mistake 1's fix:

```
   t   ok/s   errors/s   TIME_WAIT(client)   TIME_WAIT(server)
   2  12,220     1,402              16,356               5,817
   4       0     3,300              16,356               5,817
```

Out of ports after 2 seconds anyway. When the client sees `Connection: close`, it closes its socket too, and whichever side closes first gets the `TIME_WAIT`; here, mostly the client. A server that closes connections doesn't protect the client. Connection reuse is the only real fix.

## How to recognize it

- Errors like **`Can't assign requested address`** (macOS), **`Cannot assign requested address`** (Linux), `BindException` or `NoRouteToHostException` on outgoing calls.
- Calls fail **instantly**, and the backend sees **no traffic** from you.
- **`netstat -an | grep TIME_WAIT | wc -l`** (or `ss -s` on Linux) shows thousands, most of them to one address and port.
- It usually appears under load and disappears by itself a minute later, which makes it look like a network blip.

Calling every backend through **one** address, like a sidecar proxy or a single internal gateway, makes it more likely: all calls share one destination, so they share one set of ports.

Operating-system settings can move the limit (a wider ephemeral port range, or Linux's `net.ipv4.tcp_tw_reuse` for outgoing connections), but they treat the symptom. An app that reuses connections doesn't need them.

## The checklist

- [ ] Each HTTP client is created **once** and shared, never per call
- [ ] Every response body is **read completely or closed**, even when only the status matters
- [ ] No `disconnect()` on `HttpURLConnection` after normal calls
- [ ] The connection pool is **at least as big as the number of concurrent calls** to each backend
- [ ] `RestTemplate` doesn't use the plain JDK default under load, or `http.maxConnections` is raised
- [ ] Sockets in **`TIME_WAIT`** are part of what you check when outgoing calls fail
- [ ] Load tests watch **`TIME_WAIT`** and thread counts on the **client**, not just the server's response times
