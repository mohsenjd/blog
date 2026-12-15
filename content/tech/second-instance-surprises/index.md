---
title: "5 Things That Break When You Run a Second Instance"
date: 2026-12-01T00:01:00Z
draft: false
slug: second-instance-surprises
description: "Scaling out sounds like a config change: run three copies behind a load balancer. Then the newsletter goes out three times, 10 books sell 30 copies, prices disagree between requests, carts empty themselves, and the database stops accepting connections. Five surprises, each reproduced with Spring Boot and PostgreSQL, with the fix."
topics: ["performance", "databases"]
tags: ["scalability", "spring", "postgresql", "caching", "concurrency"]
related: ["db-locks-during-http-calls", "load-testing-pitfalls", "virtual-threads-surprises", "optimistic-locking-lost-updates", "health-checks-that-take-you-down", "oomkilled-but-the-heap-was-fine", "bigger-connection-pool-slower", "double-click-two-orders", "scheduled-jobs-run-late", "graceful-shutdown-dropped-requests", "rate-limiting-algorithms"]
tested_with: ["Spring Boot 3.5", "PostgreSQL 18"]
results:
  - value: "3×"
    label: "the same newsletter sent"
  - value: "30"
    label: "copies sold of a book with 10 in stock"
---

> **TL;DR:** When an app goes from one instance to several, everything that lived *inside* the JVM stops being shared. Scheduled jobs run once per instance. `synchronized` only protects one instance, so stock gets oversold. Local caches go stale on the other instances. Sessions live on only one instance, so carts disappear. And every instance brings its own connection pool, so the database can run out of connections without a single warning in your logs. The fix is almost always the same idea: **move the shared state to a shared place**, usually the database.

"Just add more instances" is the classic answer to load. And for the stateless parts of an app, it really is that simple: the load balancer spreads requests, and three instances handle about three times the traffic.

The trouble is the parts that *aren't* stateless, and most apps have more of those than they think. With one instance, the JVM's memory is quietly the single source of truth for a lot of things. With three instances there are three JVMs, and three separate copies of that "truth".

To see exactly what breaks, I ran **three copies of the same Spring Boot 3.5.0 app** on ports 18081, 18082 and 18083, all against one **PostgreSQL 18** database. That's exactly what three instances behind a load balancer look like. A small bookstore again: books with a price and a stock count, a cart, and a daily newsletter. Every output below is copied from real runs.

## 1. The scheduled job runs on every instance

The daily newsletter is a normal scheduled method:

```java
@Scheduled(cron = "0 0 8 * * *")
void sendDailyNewsletter() {
    // load customers, send emails...
}
```

With one instance, it runs once a day. With three, here's the log (I ran the schedule every 10 seconds to see it quickly):

```
app-1: sending newsletter to all customers
app-2: sending newsletter to all customers
app-3: sending newsletter to all customers
```

And the table that records each send:

```
 sent_at  | instance
----------+----------
 22:35:30 | app-3
 22:35:30 | app-1
 22:35:30 | app-2
 22:35:40 | app-1
 22:35:40 | app-2
 22:35:40 | app-3
```

**Every customer gets the newsletter three times.** `@Scheduled` has no idea other instances exist. Each JVM has its own scheduler, and each one fires on time. For a newsletter, that's embarrassing. For a job that sends reminders, cleans up data or calls another system, it's a real bug.

**The fix:** before doing the work, *claim* the run in the database. A table with a unique key on (job, day) works well, because the database guarantees only one insert can succeed:

```sql
create table job_runs(
  job      text,
  run_date date,
  instance text,
  primary key (job, run_date)
);
```

```java
int claimed = jdbc.update(
    "insert into job_runs(job, run_date, instance) values ('newsletter', ?, ?) on conflict do nothing",
    LocalDate.now(), instance);
if (claimed == 0) {
    log.info("newsletter already sent today, skipping");
    return;
}
// ...send the newsletter
```

Same three instances, same schedule:

```
app-2: sending newsletter to all customers
app-1: newsletter already sent today, skipping
app-3: newsletter already sent today, skipping
```

```
 sent_at  | instance
----------+----------
 22:37:20 | app-2
```

One send, no matter how many instances. As a bonus, the `job_runs` table tells you which instance did the work, and when.

If you have many scheduled jobs, the library [ShedLock](https://github.com/lukas-krecan/ShedLock) does the same thing with an annotation (`@SchedulerLock`), using a lock table in your database. Either way, the important part is that the lock lives **outside** the JVM.

## 2. `synchronized` doesn't protect stock any more

The "buy a book" method reads the stock, does a little work, and writes the new stock. Someone noticed that two requests at the same time could oversell, so they made it `synchronized`:

```java
@PostMapping("/books/{id}/buy")
synchronized String buy(@PathVariable long id) {
    int stock = jdbc.queryForObject("select stock from books where id = ?", Integer.class, id);
    if (stock <= 0) return "sold out";
    Thread.sleep(20); // a stock check, logging, anything that takes a moment
    jdbc.update("update books set stock = ? where id = ?", stock - 1, id);
    jdbc.update("insert into orders(book_id, instance) values (?, ?)", id, instance);
    return "ok";
}
```

I set the stock to 10 and sent 60 concurrent "buy" requests. First to one instance, then spread over all three:

```
== one instance
stock left: 0
orders: 10  (app-1=10)

== three instances
stock left: 0
orders: 30  (app-1=10, app-2=10, app-3=10)
```

With one instance, `synchronized` works: exactly 10 orders. With three instances, **10 books in stock, 30 sold**. I ran it three times and got 30 every time.

`synchronized` is a lock inside one JVM. Each instance happily serialises *its own* requests, but the three instances read and write the same row at the same time. They all read `stock = 10`, all write `9`, and so on. Each instance thinks it sold 10 books.

The same goes for `ReentrantLock`, `AtomicInteger`, `ConcurrentHashMap` or any other in-memory tool: they coordinate threads, not servers.

**The fix:** let the database do the check and the update in **one atomic statement**:

```java
int updated = jdbc.update(
    "update books set stock = stock - 1 where id = ? and stock > 0", id);
if (updated == 0) return "sold out";
```

```
== atomic update, three instances
stock left: 0
orders: 10  (app-1=4, app-2=3, app-3=3)
```

Exactly 10, however the requests are spread. The database locks the row for the update, and `stock > 0` is checked against the *current* value, not a value someone read 20 milliseconds ago. And no `synchronized` is needed at all, even on one instance.

When the logic doesn't fit in one `UPDATE`, the same principle works with `select ... for update` (lock the row, then decide) or with optimistic locking (a `version` column, and a retry when someone else changed the row first). What matters is that the lock lives in the database, which all instances share.

## 3. The cache is stale on some instances

Book prices are cached, and the cache is cleared when the price changes. Textbook Spring:

```java
@Cacheable("prices")
public BigDecimal price(long id) { ... }

@CacheEvict(value = "prices", key = "#id")
public void update(long id, BigDecimal value) { ... }
```

Now let's change the price of *Dune* from 19.99 to 14.99, and ask all three instances:

```
GET  app-1  -> 19.99
GET  app-2  -> 19.99
PUT  app-1  -> price updated to 14.99
GET  app-1  -> 14.99
GET  app-2  -> 19.99
GET  app-3  -> 14.99
```

Three instances, two different prices. `@CacheEvict` cleared the cache **on app-1 only**, the instance that handled the update. app-2 had already cached the old price and keeps serving it. app-3 shows the right price, but only because it hadn't cached anything yet.

So a customer who refreshes the page sees the price jump between 14.99 and 19.99, depending on which instance the load balancer picks. And with Spring's default in-memory cache, entries never expire: more than a minute later, app-2 still said 19.99. It would have said that until the next restart.

**The fixes**, from simplest to most work:

- **Give cached entries a short lifetime.** With [Caffeine](https://github.com/ben-manes/caffeine) on the classpath, Spring Boot uses it automatically, and one property sets the expiry:

  ```properties
  spring.cache.caffeine.spec=expireAfterWrite=5s
  ```

  ```
  GET  app-2  -> 19.99
  PUT  app-1  -> price updated to 14.99
  GET  app-2  -> 19.99
  (6 seconds later)
  GET  app-2  -> 14.99
  ```

  Data can still be stale, but only for a bounded time that you chose. For many things (a product description, a list of categories) that's fine.

- **Use a shared cache**, like Redis, so there's only one copy to evict.
- **Don't cache it.** If a stale value is a real problem (prices at checkout, stock, permissions), reading it from the database is often fast enough. An indexed lookup by primary key typically takes well under a millisecond.

## 4. The cart empties itself

The shopping cart lives in the HTTP session:

```java
@PostMapping("/cart")
String addToCart(@RequestParam String book, HttpSession session) {
    List<String> cart = (List<String>) session.getAttribute("cart");
    if (cart == null) { cart = new ArrayList<>(); session.setAttribute("cart", cart); }
    cart.add(book);
    return instance + ": cart = " + cart;
}
```

A customer adds two books on app-1. The next request happens to go to app-2, with the same session cookie:

```
POST app-1  -> app-1: cart = [Dune]
POST app-1  -> app-1: cart = [Dune, Emma]
GET  app-1  -> app-1: cart = [Dune, Emma]
GET  app-2  -> app-2: cart = []
```

The session cookie is just an ID. The session *data* lives in app-1's memory, and app-2 has never heard of that ID. Behind a round-robin load balancer, the cart seems to randomly empty and refill as requests bounce between instances. The same happens to anything else in the session: a logged-in user, a multi-step form, a "flash" message.

**The fixes:**

- **Store the session in a shared place.** [Spring Session](https://spring.io/projects/spring-session) replaces the servlet session with one stored in your database (`spring-session-jdbc`) or in Redis, without changing the code that uses `HttpSession`.
- **Don't keep it in the session at all.** A cart is business data: put it in a `carts` table, linked to the user or to an ID in a cookie. It then also survives restarts and deployments, and works across devices.
- **Sticky sessions**, where the load balancer always sends one user to the same instance, make the symptom go away. But a restart or a deployment still loses every session on that instance, and load spreads less evenly. It's a workaround, not a fix.

## 5. The database runs out of connections, silently

This one appeared before I even looked for it.

Every instance has its own connection pool. Spring Boot's default pool, HikariCP, keeps up to **10** connections and, by default, fills itself up to that maximum. So the number of database connections isn't a setting anymore. It's a multiplication:

> instances × pool size = connections

For the demo, I gave PostgreSQL `max_connections = 30`. PostgreSQL keeps 3 of those for superusers by default (`superuser_reserved_connections`), which leaves **27** for the app. Three instances want 3 × 10 = **30**. The pools quietly filled what they could:

```
app connections: 27
```

And then I tried to connect with `psql`, as the app's user, the way you might when something's wrong:

```
psql: error: connection to server at "127.0.0.1", port 55434 failed: FATAL:  remaining connection slots are reserved for roles with the SUPERUSER attribute
```

The database was full. Meanwhile, here's everything the three apps logged about their connection pools, at Spring Boot's default `INFO` level:

```
HikariPool-1 - Starting...
HikariPool-1 - Added connection org.postgresql.jdbc.PgConnection@22367d1d
HikariPool-1 - Start completed.
```

"Start completed". No warning that the pools were short of connections. The apps worked fine, so nobody would notice, until the *next* thing needs a connection: a fourth instance, a migration tool, a reporting job, or you, trying to debug a production problem.

The demo numbers are small, but the real defaults have the same shape. PostgreSQL's default `max_connections` is **100**, and Hikari's default pool is **10**. So **10 instances** of a default Spring Boot app can use every connection the database has. And it's easy to get to 10 without noticing:

- **Rolling deployments** start new instances before stopping old ones. Six instances can briefly be twelve.
- **Autoscaling** adds instances exactly when load is high, which is exactly when the database is busiest.
- **Other apps** often share the same database server.

**The fix:** treat database connections as a budget, and size the pool from it:

> max instances (including during a deploy) × pool size + headroom ≤ max_connections

```properties
spring.datasource.hikari.maximum-pool-size=5
```

With 5 per instance, the same three instances used 15 connections in total, and `psql` connected fine again.

A smaller pool sounds like it would slow the app down, but usually it doesn't. The database can only do so much work in parallel anyway (roughly, as much as it has CPU cores and disks), so 100 connections all doing work at the same time mostly just wait for each other. Requests waiting a few milliseconds for a pooled connection is normal and healthy. If you really need more instances than the database has connections for, a connection pooler like PgBouncer can sit in between and share a small number of real connections among many app instances.

## The pattern behind all five

Look at the fixes together:

| Problem | Lived in the JVM | Moved to |
|---|---|---|
| Scheduled job runs 3× | the scheduler | a row in `job_runs` |
| Overselling | `synchronized` | an atomic `UPDATE` |
| Stale prices | the local cache | an expiry time, or a shared cache |
| Empty cart | the HTTP session | Spring Session, or a `carts` table |
| Too many connections | each instance's pool | a connection budget for all instances |

Each problem is something that was **shared by accident** with one instance, because one JVM was the only one there. Scaling out doesn't create these bugs, it reveals them. The good news is that you don't need a cluster to find them: run **two** copies of your app locally, on two ports, and click around. Most of these surprises show up within minutes.

## The checklist

- [ ] Every `@Scheduled` job is either safe to run on all instances, or **claims** its run in the database (or uses ShedLock)
- [ ] No `synchronized` or other in-memory lock protects **shared data**; the database does (atomic `UPDATE`, `select ... for update`, or a `version` column)
- [ ] Every local cache has an **expiry time**, or the cache is shared, or the data isn't cached
- [ ] Nothing important lives only in the **HTTP session**
- [ ] **Instances × pool size** fits in `max_connections`, including during deployments and autoscaling
- [ ] The app has been run as **two instances** at least once before production does it for you
