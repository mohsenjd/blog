---
title: "Ten Requests to Break a Spring Boot App: Connection Pool Leaks, Measured"
date: 2026-12-12T00:04:00Z
draft: false
slug: connection-pool-leaks
description: "Ten 404s on an endpoint that forgot to close its connection broke the app for good: every request after that waited 30 seconds and failed. Ten concurrent orders with a REQUIRES_NEW audit deadlocked the pool, while nine worked fine. open-in-view held connections through a slow HTTP call without a single @Transactional. I measured each, what Hikari's leak detection shows, and the 2-second minimum that silently turns it off."
topics: ["spring-jpa", "databases"]
tags: ["hikaricp", "connection-pool", "spring-boot", "jpa", "postgresql"]
related: ["bigger-connection-pool-slower", "db-locks-during-http-calls", "transactional-surprises", "open-in-view-holds-connections", "database-restart-connection-pool"]
tested_with: ["Spring Boot 3.5", "HikariCP 6.3", "PostgreSQL 18"]
results:
  - value: "10"
    label: "requests to break the app for good"
  - value: "9 ✓ 10 ✗"
    label: "concurrent orders with REQUIRES_NEW"
  - value: "13 ms → 11 s"
    label: "a simple lookup, with open-in-view"
---

> **TL;DR:** Spring Boot's default connection pool has **10 connections**, and anything that holds one longer than it should eats into those 10. A raw JDBC endpoint that skipped `close()` on its "not found" path took **exactly 10 requests** to break the app **permanently**: every later request waited **30 seconds** and failed, and PostgreSQL showed all 10 connections as perfectly normal `idle` sessions. A `@Transactional` order that wrote an audit row with **`REQUIRES_NEW`** needed two connections per request: **9 concurrent orders worked in 0.2 s; 10 all failed after 30 s**. With **`open-in-view`** (on by default), a controller with **no `@Transactional` at all** held a connection through a 2-second HTTP call, and other requests went from 13 ms to 11 seconds. A Spring Data **`Stream`** that was never closed did **not** leak. Hikari's **leak detection** pointed at the right line for the raw leak, pointed at the repository call (not the slow part) for `open-in-view`, and was **silently disabled** when set below 2 seconds.

A database connection pool is a small, fixed number of connections shared by the whole app. Spring Boot uses HikariCP with **10** by default. Every request that touches the database borrows one and gives it back. As long as everyone gives it back quickly, 10 is plenty.

When something holds connections longer than it should, the effect isn't gradual. The app works fine until the 10th connection is taken, and then every request that needs the database waits. Hikari's default wait is **30 seconds**, then it gives up.

I wanted to see how many requests it takes, and what the different ways of holding connections look like from the outside.

## The setup

- **Spring Boot 3.5** with Spring Data JPA, HikariCP 6.3 (**10 connections**, default 30-second timeout), PostgreSQL 18.
- A bookstore API with 10,000 books, and an endpoint for each way of holding a connection.
- A pool endpoint that reports Hikari's active, idle and waiting counts.

## 1. The forgotten `close()`: 10 requests, permanently broken

Raw JDBC is rarer in Spring apps than it used to be, but it's still around: a performance-sensitive query, a legacy DAO, some reporting code. Here's a typical one, with a bug on the "not found" path:

```java
@GetMapping("/raw/books/{id}")
Map<String, Object> raw(@PathVariable long id) throws SQLException {
    Connection c = ds.getConnection();
    PreparedStatement ps = c.prepareStatement("select title from book where id = ?");
    ps.setLong(1, id);
    ResultSet rs = ps.executeQuery();
    if (!rs.next()) throw new ResponseStatusException(HttpStatus.NOT_FOUND);   // leaves c open
    String title = rs.getString(1);
    rs.close(); ps.close(); c.close();
    return Map.of("title", title);
}
```

Requests for books that exist work forever. I sent requests for a book that doesn't exist, one at a time:

```
404 request 1   -> 404   pool: active 1,  idle 9
404 request 2   -> 404   pool: active 2,  idle 8
...
404 request 10  -> 404   pool: active 10, idle 0
404 request 11  -> 500   (after 30 s)
```

Then a completely unrelated, normal request:

```
GET /books/1  ->  500 after 30.0 s
HikariPool-1 - Connection is not available, request timed out after 30004ms (total=10, active=10, idle=0, waiting=0)
```

**Ten 404s** and every database request in the app now takes 30 seconds to fail. I waited another 60 seconds: still 10 active, still failing. Hikari doesn't take a connection back from the code that borrowed it, so a leaked connection is gone until the app restarts.

Two details made this hard to spot:

- **Nothing was logged** until the first request timed out. The 10 leaks themselves were silent.
- **The database looked fine.** PostgreSQL's `pg_stat_activity` showed all 10 connections as `idle`: open, not running anything, no transaction. From the database side, that's a quiet, healthy app.

The fix is `try`-with-resources, so that every exit path closes the connection, or not using raw JDBC at all: `JdbcTemplate` and JPA borrow and return connections for you.

## 2. `REQUIRES_NEW`: nine works, ten deadlocks

This one has no bug in the usual sense. An order service writes the order, and an audit service records it in its **own** transaction, so the audit row is kept even if something later fails:

```java
@Transactional
public long place(long bookId) {
    orders.save(order);
    audit.record("order " + order.id + " placed");
    return order.id;
}

@Transactional(propagation = Propagation.REQUIRES_NEW)
public void record(String what) { audits.save(new Audit(what)); }
```

`REQUIRES_NEW` suspends the outer transaction and starts a new one, and a new transaction needs a **new connection**. So while the audit runs, one request holds **two** connections: the outer one (suspended, waiting) and the inner one. I sent bursts of concurrent orders:

```
 5 concurrent orders:   5 x 200, slowest 0.2 s   |  orders saved: 5
 9 concurrent orders:   9 x 200, slowest 0.2 s   |  orders saved: 9
10 concurrent orders:  10 x 500, slowest 30.3 s  |  orders saved: 0
30 concurrent orders:  25 x 500, 5 x 200, slowest 30.2 s
```

Not a gradual slowdown: a **cliff**, exactly at the pool size. With 10 concurrent orders, each one took a connection for its outer transaction, and then all 10 waited for a second connection for the audit. There were none left, and none would be returned, because every holder was waiting too. After 30 seconds, all 10 failed and rolled back. **Nothing was saved.**

Nine concurrent orders is a load test that passes. Ten is an outage. That's what makes this one dangerous: it only shows up at a concurrency level that test environments rarely reach, and then it fails completely.

With the audit joining the same transaction (`REQUIRED`, the default), the same bursts worked:

```
10 concurrent orders:  10 x 200, slowest 0.2 s
30 concurrent orders:  30 x 200, slowest 0.5 s
```

That changes the behavior, of course: if the order rolls back, so does its audit row. If the audit really must survive a failed order, the options are writing it **after** the commit (`@TransactionalEventListener(phase = AFTER_COMMIT)`), or giving it its own small pool, so it can't take connections from the requests waiting for it. What matters is knowing that every `REQUIRES_NEW` inside a transaction is a request that needs **two** connections at once.

> [!NOTE] Not measured
> I didn't measure those two alternatives here.

## 3. `open-in-view`: holding a connection without a transaction

This endpoint has no `@Transactional` at all. It loads a book, then calls a slow "price service" (2 seconds), then responds:

```java
@GetMapping("/books/{id}/price")
Map<String, Object> price(@PathVariable long id) {
    Book b = books.findById(id).orElseThrow();
    priceService.lookup(b);          // 2 seconds
    return Map.of("title", b.getTitle(), "price", b.getPrice());
}
```

The repository call takes a few milliseconds. But Spring Boot enables **open-in-view** by default: an `EntityManager` stays open for the whole web request, so lazy-loaded fields still work while the response is being built. The connection that `findById` borrowed is held along with it, **until the request ends**. Including the 2-second call.

I checked during three concurrent calls:

```
open-in-view on (default):   pool active 3, idle 7
open-in-view off:            pool active 0, idle 10
```

Then 8 requests per second to the price endpoint for 20 seconds (each one holding a connection for 2 seconds means 16 needed, with 10 available), while probing a normal, fast `GET /books/1` once per second:

```
open-in-view on (default)
  price requests: p50 8,083 ms, max 13,497 ms
  GET /books/1 each second (ms): 93  13  768  1,658  2,293  3,165 ... 9,878  10,642  11,409

spring.jpa.open-in-view=false
  price requests: p50 2,013 ms, max 2,091 ms
  GET /books/1 each second (ms): 88  13  13  2  10  10 ... 13  4  3  11
```

{{< bars title="Median time for the 2-second price request, under the same load" unit=" ms" >}}
open-in-view on (default) | 8083
*open-in-view off | 2013
{{< /bars >}}

With open-in-view, a 13 ms lookup took **11 seconds** after 20 seconds of this, and was still climbing toward the 30-second timeout. Every request in the app that needed the database was queuing behind price lookups that weren't using the database at all. With `open-in-view=false`, the connection went back to the pool right after `findById`, and the probe never noticed the load.

Spring Boot does warn about this at startup, once:

```
spring.jpa.open-in-view is enabled by default. Therefore, database queries may be performed during view rendering.
Explicitly configure spring.jpa.open-in-view to disable this warning
```

The warning talks about "view rendering". It doesn't mention that a connection is held for the entire request, including any slow call made after the first query. For a REST API, `spring.jpa.open-in-view=false` is almost always what you want. (Turning it off can surface `LazyInitializationException`s that open-in-view was hiding; those are worth seeing.)

## 4. The `Stream` that wasn't a leak

Spring Data repositories can return a `Stream`, and the documentation says to close it. I didn't:

```java
@Transactional(readOnly = true)
public List<String> firstTitles(String category) {
    return books.streamByCategory(category).limit(5).map(Book::getTitle).toList();   // never closed
}
```

```
after 50 calls: pool active 0, idle 10
```

No leak. The connection belongs to the **transaction**, and it's returned when the transaction ends, whether the stream was closed or not. (Without `@Transactional`, Spring Data refuses to run a streaming query at all.) Closing the stream is still right, since it releases the cursor earlier, but this is not the leak it's often assumed to be. I'm including it because it's a good example of checking before "fixing".

## 5. Leak detection: useful, with two catches

Hikari can log a warning when a connection is held longer than a threshold:

```properties
spring.datasource.hikari.leak-detection-threshold=2000
```

For the forgotten `close()`, it pointed right at the problem:

```
WARN  ProxyLeakTask : Connection leak detection triggered for org.postgresql.jdbc.PgConnection@... on thread http-nio-...
java.lang.Exception: Apparent connection leak detected
	at com.zaxxer.hikari.HikariDataSource.getConnection(HikariDataSource.java:127)
	at demo.App$Api.raw(App.java:75)
```

Line 75 is the `getConnection()` call. That's where the leaked connection was taken; from there, the missing `close()` is easy to find.

For the open-in-view case (with a 3-second price call), it also triggered, and pointed at:

```
	at org.springframework.orm.jpa.JpaTransactionManager.doBegin(...)
	...
	at demo.App$Api.price(App.java:90)      <- books.findById(id)
```

The **repository call**, which took a few milliseconds, not the slow call that actually held the connection. Nothing in the trace mentions open-in-view. After the request finished, Hikari added `Previously reported leaked connection ... was returned to the pool (unleaked)`. Useful as a clue, but you have to know that the stack trace shows where the connection was **borrowed**, not where it was **held**.

The second catch cost me a few minutes. My first attempt used a 1-second threshold, and no warnings appeared at all, even though connections were clearly being held for 2 seconds. The reason was one line at startup:

```
WARN  HikariConfig : HikariPool-1 - leakDetectionThreshold is less than 2000ms or more than maxLifetime, disabling it.
```

Anything under **2 seconds** turns leak detection **off**, with a single warning at startup and silence afterwards.

## What I'd check in a Spring Boot app

```
cause                                   connections per request   breaks at
forgotten close() on one code path      1, never returned          10 bad requests, permanently
REQUIRES_NEW inside @Transactional      2 at once                  10 concurrent requests, all at once
open-in-view + slow call after a query  1 for the whole request    when slow requests outnumber the pool
unclosed Spring Data Stream             released at commit         not a leak
```

## The checklist

- [ ] `spring.jpa.open-in-view=false` in every REST service, set explicitly
- [ ] No slow work (HTTP calls, file uploads, sleeps, retries) while a connection is held: no transaction around it, and no open-in-view
- [ ] Every `REQUIRES_NEW` inside a transaction is known to need two connections; concurrency tests go above the pool size
- [ ] Raw JDBC uses `try`-with-resources on every path, or is replaced by `JdbcTemplate`
- [ ] `leak-detection-threshold` is at least `2000`, and enabled in test environments
- [ ] Hikari's active, idle and pending metrics are graphed, with an alert when pending stays above 0
- [ ] Error handling and alerts recognize `Connection is not available, request timed out` as a pool problem, not a database outage
