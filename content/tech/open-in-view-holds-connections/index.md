---
title: "Open-in-View Is On by Default: It Held Every Connection for 200 ms"
date: 2026-12-13T00:07:00Z
draft: false
slug: open-in-view-holds-connections
description: "With Spring Boot's default spring.jpa.open-in-view=true, a request that makes a 200 ms HTTP call keeps its database connection for the whole request, even when its transaction ended long before. With a pool of 10, that capped an endpoint at 46 requests per second, slowed an endpoint that never makes an outside call from under 1 ms to 1 second, and failed requests after 30 seconds when the other service slowed down. Turning it off took the same endpoint to 225 requests per second, and broke the code that relied on it."
topics: ["spring-jpa", "databases"]
tags: ["spring-boot", "hibernate", "jpa", "hikaricp", "connection-pool", "performance"]
related: ["connection-pool-leaks", "db-locks-during-http-calls", "transactional-surprises"]
tested_with: ["JDK 25", "Spring Boot 3.5", "Hibernate 6.6", "HikariCP 6", "PostgreSQL 18"]
results:
  - value: "46 → 225 req/s"
    label: "same endpoint, open-in-view on vs off"
  - value: "< 1 ms → 1 s"
    label: "an endpoint with no outside call, while the slow one was busy"
  - value: "50 failed"
    label: "requests after 30 s waits, when the other service took 2 s"
---

> **TL;DR:** Spring Boot turns on **`spring.jpa.open-in-view`** by default. It keeps the JPA session open for the whole web request, and with it the **database connection**, from the first query until the response is written, even after the transaction has committed. I built an endpoint that loads a book (a 1 ms query) and then calls another service that takes **200 ms**. With the default pool of 10 connections and 50 clients, it handled **46 requests per second**, with a median of 1.1 s. Turning open-in-view off took the same code to **225 requests per second** at 215 ms. While the slow endpoint was busy, an endpoint that **never calls anything outside** went from **under 1 ms to 1 second**, because it was waiting for a connection too. When the other service slowed to 2 s, requests waited **30 seconds** for a connection and **50 failed**. Turning it off **broke** an endpoint that read a lazy collection after the transaction (`LazyInitializationException` on every request), and moving the slow call **inside** a `@Transactional` method held the connection anyway. A bigger pool only moved the limit.

Every Spring Boot app with JPA prints this at startup:

```text
WARN ... JpaBaseConfiguration$JpaWebConfiguration : spring.jpa.open-in-view is enabled by default. Therefore, database queries may be performed during view rendering. Explicitly configure spring.jpa.open-in-view to disable this warning
```

Most people (me included) have seen it many times and moved on. It says queries "may be performed during view rendering", which sounds like a detail of server-side templates. What it doesn't say is what that does to the connection pool in an app that also calls other services. I wanted to measure that.

## The setup

- **JDK 25**, **Spring Boot 3.5** (Tomcat, Spring Data JPA, **Hibernate 6.6**, **HikariCP** with its defaults: **10 connections**, 30 s connection timeout), **PostgreSQL 18**, on an 8-core laptop.
- 10,000 books, each with 5 reviews. `Book.reviews` is a lazy `@OneToMany`.
- A local stub plays "the stock service": it answers every request after a fixed delay, **200 ms** unless noted. It's a plain `Thread.sleep`, so it never runs out of capacity itself.
- A load generator in Java runs a fixed number of clients in a loop, each sending one request, waiting for the answer, and sending the next, for random books. Each run lasts 13 s, and the first 3 s are ignored.
- A thread in the app samples Hikari's pool every 200 ms: connections in use, and threads waiting for one.

The endpoints all return the same JSON (title, review count, average rating, stock), built in different ways:

```java
// A: load the book, call the stock service, then read the lazy reviews
@GetMapping("/a/{id}")
BookView a(@PathVariable long id) {
  Book b = bookService.find(id);          // repository call, its own short transaction
  String stock = bookService.stockFor(id); // 200 ms HTTP call
  return BookView.of(b, stock);            // b.reviews.size(): lazy load
}

// B: the same, all inside one @Transactional service method
@Transactional(readOnly = true)
BookView viewInOneTransaction(long id) {
  Book b = repo.findById(id).orElseThrow();
  String stock = stockFor(id);
  return BookView.of(b, stock);
}

// C: load everything the response needs in a short transaction, then call out
@GetMapping("/c/{id}")
BookView c(@PathVariable long id) {
  BookView v = bookService.load(id);       // @Transactional, join fetch of reviews
  String stock = bookService.stockFor(id);
  return v.withStock(stock);
}

// fast: no outside call, just the short transaction
@GetMapping("/fast/{id}")
BookView fast(@PathVariable long id) { return bookService.load(id); }
```

`C` is how I'd write it if I were thinking about connections: the transaction lasts about 1 ms and doesn't include the HTTP call.

## 1. With open-in-view on, even the "right" code held the connection

50 clients, default settings:

| Endpoint | Requests/s | Median | Connections in use (avg) | Threads waiting (avg) |
|---|---:|---:|---:|---:|
| `fast` (no outside call) | 15,819 | 3 ms | 6.1 | 5.8 |
| A: lazy read after the call | **46** | 1,082 ms | 9.6 of 10 | 36 |
| B: call inside `@Transactional` | **45** | 1,103 ms | 9.6 of 10 | 37 |
| C: short transaction, then the call | **47** | 1,064 ms | 9.7 of 10 | 36 |

The three endpoints that make the HTTP call all hit the same ceiling: 10 connections ÷ about 0.21 s per request ≈ **47 requests per second**. All 10 connections were in use nearly all the time, with 36 threads waiting for one, and each request spent about 0.85 s of its 1.1 s **waiting for a connection** before doing 1 ms of database work.

`C` didn't help. Its transaction ended before the HTTP call, but with open-in-view, Spring opens one `EntityManager` when the request starts and closes it when the response is written. Hibernate takes a connection on the first query and keeps it until that `EntityManager` is closed, so the connection stayed checked out during the 200 ms call, doing nothing.

It only takes the connection when it's first needed, though. A fourth endpoint that called the stock service **first** and queried afterwards handled 232 requests per second with an average of 0.6 connections in use. With open-in-view on, the order of the code inside the request decided how long it held a connection.

## 2. Turning it off: faster, and one endpoint broke

The same runs with `spring.jpa.open-in-view=false`:

| Endpoint | On (default) | Off |
|---|---:|---:|
| A: lazy read after the call | 46 req/s | **every request failed** |
| B: call inside `@Transactional` | 45 req/s | **46 req/s** |
| C: short transaction, then the call | 47 req/s | **225 req/s** |

{{< bars title="50 clients, 200 ms outside call, pool of 10" unit=" req/s" >}}
A, open-in-view on | 46
B, open-in-view on | 45
C, open-in-view on | 47
B, open-in-view off | 46
*C, open-in-view off | 225
{{< /bars >}}

**C** went to **225 requests per second** at a median of 215 ms, the limit of 50 clients each waiting 200 ms, with an average of **0.5 connections** in use. With 100 clients it did 473 requests per second on the same 10 connections, with nobody waiting.

**A** returned a 500 for **all 2,202 requests**:

```text
LazyInitializationException: failed to lazily initialize a collection of role: demo.Book.reviews: could not initialize proxy - no Session
```

It read `book.reviews` after the transaction, which only worked because open-in-view kept the session open. That's why turning it off in an existing app is rarely a one-line change: every place that relied on it fails, and only when that code path runs.

**B** didn't change at all. The HTTP call is inside the `@Transactional` method, so the connection is held for the whole transaction, open-in-view or not. Turning off open-in-view doesn't help code that already holds a connection while it waits for something else, which is the same mistake as [holding a lock during an HTTP call](/tech/db-locks-during-http-calls/), with a connection instead of a row.

## 3. The endpoint that never calls anything slowed down too

This is the part I found most surprising. I ran 50 clients on `C` and, at the same time, 5 clients on `fast`, which only does the 1 ms query:

| `fast`, 5 clients, while C has 50 clients | Requests/s | Median | Slowest |
|---|---:|---:|---:|
| Open-in-view off | 17,526 | < 1 ms | 43 ms |
| Open-in-view on | **4.7** | **1,068 ms** | 1,776 ms |

{{< bars title="Median latency of the fast endpoint, while the slow one is busy" unit=" ms" >}}
open-in-view on | 1068 | 1,068 ms
*open-in-view off | 0.5 | < 1 ms
{{< /bars >}}

`fast` has no outside call and a 1 ms query, but it uses the same pool. With open-in-view on, its requests waited in the same queue as everyone else for a connection that a slow request was holding. In a real app, this is the "everything got slow, including endpoints that have nothing to do with the stock service" incident: one slow dependency, and every endpoint that touches the database waits.

## 4. When the other service slows down

I changed the stub's delay to **2 seconds** and ran 200 clients on `C` for 45 seconds:

| `C`, 200 clients, 2 s outside call | Requests/s | Median | Failed |
|---|---:|---:|---:|
| Open-in-view on | **6.1** | **30.3 s** | **50** of 273 |
| Open-in-view off | 97.8 | 2.0 s | 0 of 4,400 |

With open-in-view on, 10 connections held for 2 s each allowed 5 requests per second, so the queue for a connection grew until requests hit Hikari's 30-second timeout:

```text
CannotCreateTransactionException / SQLTransientConnectionException: HikariPool-1 - Connection is not available, request timed out after 30001ms (total=10, active=10, idle=0, waiting=128)
```

The error says the database is the problem. The database was idle: the 10 connections were all waiting for the stock service. With open-in-view off, the same slowdown just made requests take 2 s.

## 5. Two fixes that aren't

**A bigger pool.** With 50 connections and open-in-view on, `C` handled 232 requests per second with 50 clients. With 100 clients it was back to the same problem: 225 requests per second, median 446 ms, 43 threads waiting, and now 50 PostgreSQL connections, each doing about 1 ms of database work for every 215 ms it was checked out. The limit moves with the pool size, and [a bigger pool has its own costs](/tech/bigger-connection-pool-slower/). With open-in-view off, 10 connections were enough for 473 requests per second.

**`hibernate.enable_lazy_load_no_trans=true`.** This Hibernate setting makes `A` work with open-in-view off: when a lazy collection is read outside a session, Hibernate opens a temporary session and connection just for that load. `A` handled 228 requests per second with no errors. But it hides the problem rather than fixing it: each lazy load becomes its own connection checkout and transaction. Across 100 requests, `A` with this setting committed about **215** transactions, against about **130** for `C` (both numbers include a few of my own monitoring queries). On a list endpoint that reads one lazy collection per item, that's one extra connection checkout per item.

> [!NOTE] Not measured
> I didn't test a list endpoint with `enable_lazy_load_no_trans`, server-side templates (where open-in-view was meant to help), virtual threads, or WebFlux. With virtual threads, many more requests can wait at once, so I'd expect the queue for connections to grow even faster, but I didn't measure it.

## What to do instead

1. **Set `spring.jpa.open-in-view=false`** explicitly in new apps. It also removes the warning.
2. **Load what the response needs inside the transaction**: a `join fetch`, an `@EntityGraph`, or a query that returns a DTO directly. That's what `C` does.
3. **Keep HTTP calls, message sends and other slow work outside `@Transactional` methods.** Do the database work, commit, then call out (or the other way round).
4. **In an existing app**, turn it off in a test environment first and run the full test suite and a manual pass. Every `LazyInitializationException` points at code that was relying on open-in-view.
5. **Watch the pool's waiting threads**, not just the connections in use. Hikari publishes both (`hikaricp.connections.pending` with Micrometer). Pending above zero while the database is idle means connections are being held for something else.

## The results

| What | Open-in-view on | Off |
|---|---:|---:|
| C (short transaction, then a 200 ms call), 50 clients | 47 req/s, 1.1 s | **225 req/s, 215 ms** |
| C, 100 clients, pool of 10 | n/a | 473 req/s |
| C, 100 clients, pool of 50 | 225 req/s, 446 ms | n/a |
| B (call inside `@Transactional`) | 45 req/s | 46 req/s |
| A (lazy read after the transaction) | 46 req/s | **500 on every request** |
| `fast`, while C is busy | **1,068 ms** median | < 1 ms |
| C with a 2 s call, 200 clients | 30 s waits, **50 failed** | 2.0 s, 0 failed |

## The checklist

- [ ] `spring.jpa.open-in-view` is set explicitly, to `false`, and the startup warning is gone
- [ ] No HTTP call, message send or other slow I/O runs inside a `@Transactional` method
- [ ] Services return everything the response needs (join fetch, entity graph or DTO); controllers don't read lazy associations
- [ ] `hibernate.enable_lazy_load_no_trans` is not used to get rid of `LazyInitializationException`
- [ ] Dashboards show the pool's pending threads, with an alert when it stays above zero
- [ ] Before raising the pool size, check how long each connection is held and what it's waiting for
- [ ] A load test includes a slow dependency, and checks endpoints that don't call it
