---
title: "The Cache That Takes Down Your Database: 500 Queries for One Result"
date: 2026-12-10T00:01:00Z
draft: false
slug: cache-stampede
description: "Every 10 seconds, a cached bestseller list expired, and 200 requests queried the database for the same result at once. Requests waited up to 8.6 seconds. Spring's @Cacheable with Caffeine did the same. One word, sync = true, cut it to 4 queries; refresh removed even the short wait. Measured, with the fixes."
topics: ["performance", "databases"]
tags: ["caching", "caffeine", "spring", "postgresql", "concurrency"]
related: ["retries-make-outages-worse", "bigger-connection-pool-slower", "averages-hide-the-outage", "cacheable-surprises", "thread-safe-collections-arent-thread-safe-code"]
tested_with: ["Spring Boot 3.5", "Caffeine", "PostgreSQL 18"]
results:
  - value: "~190"
    label: "identical queries at every expiry"
  - value: "8.6 s"
    label: "longest wait for a cached list"
  - value: "4"
    label: "queries with sync = true"
---

> **TL;DR:** When a popular cache entry expires, every request that arrives before it's reloaded **misses**, and each one runs the same database query. I measured it with a bestseller list cached for 10 seconds, at 1,000 requests per second. A hand-rolled cache sent about **190 identical queries** at every expiry; they took all **200 Tomcat threads**, and requests waited up to **8.6 seconds**. **Spring's `@Cacheable` with Caffeine** did exactly the same: **518 queries** in 35 seconds. Adding **`sync = true`** cut that to **4**: one per expiry, with a short wait for everyone else. **Caffeine's `refreshAfterWrite`** used 5 queries and **no wait at all**. With many keys, expiring them all at the same time made waves of queries; **random jitter** in the expiry time spread them out.

A cache is supposed to protect the database. Most of the time it does: the home page shows the top 10 bestsellers, the query takes 70 ms, and the result is cached for 10 seconds. One query every 10 seconds instead of a thousand per second.

The trouble is the moment the entry **expires**. The next request misses and starts the query. So does every request that arrives while that query is still running. With enough traffic, that's not one query, it's hundreds, all asking for the same result at the same moment. This is a **cache stampede**, and I wanted to see how big it gets, and which fixes actually work.

## The setup

- **PostgreSQL 18** with 2 million orders. The bestseller query (`group by book_id order by sum(qty) desc limit 10`) takes about **73 ms** on its own.
- A **Spring Boot 3.5** bookstore with **10** database connections and Tomcat's default **200** threads. The bestsellers are cached for **10 seconds**.
- **1,000 requests per second** to the home page for 35 seconds. Users arrive at a steady rate, whether the app is fast or slow.
- The app logs every time it **starts** the bestseller query, and how many are running at once.

## The hand-rolled cache

This is the version that shows up in many codebases:

```java
Entry e = cache.get(KEY);
if (e == null || e.expiresAt() < System.currentTimeMillis()) {
    e = new Entry(db.bestsellers(), System.currentTimeMillis() + 10_000);
    cache.put(KEY, e);
}
return e.value();
```

It's a `ConcurrentHashMap`, so it's "thread-safe". But nothing stops a hundred threads from all seeing an expired entry and all running the query. Here's the first expiry, second by second:

```
  t   reqs   p50    p99     max   queries started   running at once
 18   1000     0      2       5                 0                 0
 19    804     0      1     196               197               197
 20   1029     0    809   1,059                 0                 0
 21   1031     0  1,849   2,161                 0                 0
 22   1030     0  2,803   3,089                 0                 0
 23   1028     0  3,726   4,032                 0                 0
 24   1028     0  4,741   5,020                 0                 0
 25   1026     0  5,703   6,021                 0                 0
 26   1024     0  6,499   6,749                 0                 0
 27   1000     0      2       4                 0                 0
```

At t=19, the entry expired and **197** requests started the same query. Then everything got slow for seven seconds, with no new queries at all. Why?

Look at "running at once": 197, almost exactly Tomcat's 200 threads. Every request thread was inside the bestseller query, most of them waiting for one of the 10 database connections. 197 queries through 10 connections, each slower than usual because the database was busy, took about seven seconds to drain. Meanwhile, new requests couldn't even get a thread, even though the first query had long since put a fresh value in the cache. They queued in front of Tomcat, and their wait grew by a second every second: p99 from 0.8 to 6.5 seconds.

At startup, with an empty cache, it was worse: 184 queries and requests waiting up to **8.6 seconds**. Over the 35 seconds: **397 queries**, when about 4 would have done.

## Spring's `@Cacheable`: the same

Surely a real cache library handles this?

```java
@Cacheable("bestsellers")
public List<Bestseller> bestsellers() { return db.bestsellers(); }
```

With Caffeine as the cache provider and a 10-second `expireAfterWrite`:

```
  t   reqs   p50    p99     max   queries started   running at once
 16    910     0      1       4                15                15
 17    917     0    778   1,038               185               200
 18   1030     0  1,687   1,996                 0                 0
 ...
 22   1031     0  5,566   5,846                 0                 0
 23   1017     0  6,161   6,324                 0                 0
 24    987     0      2       4                 0                 0
```

Exactly the same stampede: 200 queries at each expiry, all 200 threads busy, requests waiting over 6 seconds. **518 queries** in total, even more than the hand-rolled version.

The cache library isn't the problem; the way Spring calls it is. By default, `@Cacheable` does a **get**, and on a miss it calls your method and does a **put**. Between the get and the put, any number of threads can miss. Caffeine never even sees that they're waiting for the same thing.

## `sync = true`: one query per expiry

```java
@Cacheable(value = "bestsellers", sync = true)
public List<Bestseller> bestsellers() { return db.bestsellers(); }
```

With `sync = true`, Spring asks the cache to **load** the value: "give me this key, and if it's missing, compute it with this function". Caffeine makes sure only **one** thread computes it; the others wait for that result.

```
  t   reqs   p50    p99     max   queries started   running at once
  0    800     0    265     280                 1                 1
 10   1000     0     65      74                 1                 1
 20   1000     0     65      74                 1                 1
 30   1000     0     64      74                 1                 1

total: 4 queries, p99 36 ms, max 280 ms
```

**One query per expiry.** 4 in total, instead of 518. The requests that arrived during the reload waited for it, up to 74 ms, and that's the remaining cost: at every expiry, everyone waits for the slowest part of the system. With a 73 ms query, that's fine. With a 5-second query, every user would wait 5 seconds every time the cache expires, and Tomcat's threads would pile up behind it.

## Refresh: no wait at all

The last step is to never let the popular entry expire in the first place. Caffeine's `refreshAfterWrite` reloads an entry **in the background** once it's older than a given age, while it keeps serving the old value:

```java
LoadingCache<String, List<Bestseller>> bestsellers = Caffeine.newBuilder()
    .refreshAfterWrite(Duration.ofSeconds(8))     // reload in the background after 8 s
    .expireAfterWrite(Duration.ofSeconds(60))     // but never serve anything older than 60 s
    .build(key -> db.bestsellers());
```

```
  t   reqs   p50    p99     max   queries started   running at once
  0    661     1    204     211                 1                 1
  8   1001     0      0       6                 1                 1
 16   1000     0      0       1                 1                 1
 24   1000     0      2       6                 1                 1
 32   1000     0      2       6                 1                 1

total: 5 queries, p99 7 ms, max 211 ms
```

One query every 8 seconds, and **no request waited for any of them**: in the seconds when a reload ran, the slowest request took 6 ms. (A few other seconds had blips of up to 58 ms with no reload running: ordinary noise on a laptop running the database, the app and the load generator at once.) The trade-off is explicit: users may see a list that's up to a few seconds older than it could be. For bestsellers, nobody will notice. For a price or a stock level, think about it.

(Refresh is triggered by the first **read** after 8 seconds, so an entry nobody asks for still expires normally after 60 seconds. That's usually what you want.)

## Many keys expiring at once

One popular key is the classic case. The other is **many** keys that were loaded at the same time, like 50 category pages warmed up at startup, all with the same 10-second expiry. They all expire together:

```
50 category pages, all expiring after exactly 10 s:
  queries per second (t=10, 11, 20, 21, 30, 31):  23, 27, 10, 40, 6, 44
  worst p99 410 ms, worst max 612 ms

the same, with expiry randomly between 8 and 12 s:
  queries spread over 22 of 33 seconds, never more than 16 in one second
  worst p99 38 ms, worst max 113 ms
```

Here I used a Caffeine `LoadingCache`, so each key was loaded only once per expiry: there was no stampede on any single key. The problem was that all 50 expired in the same moment, so 40–44 different queries hit the 10 connections at once, and the waves came back every 10 seconds. Random **jitter** in the expiry time (8–12 seconds instead of exactly 10) made the same number of queries, about 150 in each run, but spread them out, and the worst p99 went from **410 ms to 38 ms**.

With Caffeine, jitter is a custom `Expiry`:

```java
.expireAfter(new Expiry<Integer, List<Bestseller>>() {
    public long expireAfterCreate(Integer key, List<Bestseller> value, long now) {
        return TimeUnit.MILLISECONDS.toNanos(ThreadLocalRandom.current().nextLong(8_000, 12_000));
    }
    public long expireAfterUpdate(Integer key, List<Bestseller> value, long now, long current) {
        return expireAfterCreate(key, value, now);
    }
    public long expireAfterRead(Integer key, List<Bestseller> value, long now, long current) {
        return current;
    }
})
```

## The totals

```
                                    queries in 35 s   slowest request   p99
hand-rolled ConcurrentHashMap                  397          8,624 ms   1,177 ms
@Cacheable (Caffeine)                          518          6,390 ms   2,381 ms
@Cacheable(sync = true)                          4            280 ms      36 ms
Caffeine refreshAfterWrite                       5            211 ms       7 ms
```

{{< bars title="Slowest request in 35 seconds" unit=" ms" >}}
hand-rolled cache | 8624
@Cacheable | 6390
@Cacheable(sync = true) | 280
*refreshAfterWrite | 211
{{< /bars >}}

The same cache, the same data, the same expiry time. The difference between the first two rows and the last two is whether **one** thread loads a missing value, or all of them.

## What about several instances?

Everything above is **per instance**. `sync = true` makes one query per expiry **per app instance**: ten instances, ten queries. That's usually fine. If it isn't, or if the cache is shared (Redis, for example), the same problem moves there: every instance misses the shared entry at once. The same ideas apply, with a lock or a "being refreshed" marker in the shared cache, or by refreshing before expiry. I didn't measure the shared-cache case here.

## The checklist

- [ ] Popular entries are loaded by **one** thread at a time: `@Cacheable(sync = true)`, or a Caffeine `LoadingCache` / `cache.get(key, loader)`
- [ ] No hand-rolled "get, check, load, put" caches for anything with real traffic
- [ ] Entries that are read constantly use **refresh-ahead** (`refreshAfterWrite`), so nobody waits for the reload
- [ ] Keys loaded together don't expire together: **jitter** on expiry times, especially after a cache warm-up
- [ ] The cache's **miss rate and load time** are monitored, not just its hit rate
- [ ] Load tests run long enough to include **several expiries**, including the first one after startup
