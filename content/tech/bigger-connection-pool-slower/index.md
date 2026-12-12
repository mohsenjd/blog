---
title: "A Bigger Connection Pool Made It Slower"
date: 2026-12-04T00:02:00Z
draft: false
slug: bigger-connection-pool-slower
description: "I gave the same Spring Boot app connection pools of 5, 10, 20, 50, 100 and 200, against a PostgreSQL with 2 CPUs. Pool 10 won every round. Pool 200 handled 29% fewer requests, its slowest requests got about 5 times slower, and the database used twice the memory. Here's where the time went."
topics: ["databases", "performance"]
tags: ["hikaricp", "postgresql", "connection-pool", "spring"]
related: ["second-instance-surprises", "transactional-surprises", "db-locks-during-http-calls", "postgres-ignores-your-index", "reading-thread-dumps", "averages-hide-the-outage", "cache-stampede", "connection-pool-leaks", "jpa-bulk-inserts"]
tested_with: ["Spring Boot 3.5", "HikariCP", "PostgreSQL 17 (2 CPUs)"]
results:
  - value: "10"
    label: "connections won every round"
  - value: "29%"
    label: "fewer requests with a pool of 200"
  - value: "~5×"
    label: "slower p99 with a pool of 200"
---

> **TL;DR:** When requests wait for a database connection, a bigger pool looks like the obvious fix. I measured it: against a PostgreSQL with **2 CPUs**, a pool of **10** handled the most requests in every round. A pool of **200** handled **29% fewer**, its p99 latency was **about 5× worse**, and PostgreSQL used **more than twice the memory**. The waiting didn't disappear; it moved from the pool, where it's cheap and orderly, into the database, where it costs CPU, memory and locks. Size the pool for the **database's** cores, not for your traffic.

It's a familiar situation. Under load, the app logs show requests waiting for a connection:

```
HikariPool-1 - Connection is not available, request timed out after 30006ms (total=10, active=10, idle=0, waiting=4)
```

The database seems fine, the app has hundreds of threads, and the pool has only 10 connections. So someone raises `maximum-pool-size` to 100. It feels like widening a road.

But the database is the road, and it doesn't get wider when more cars are allowed on it. I wanted to see exactly what happens, with numbers.

## The setup

- **PostgreSQL 17** in Docker, limited to **2 CPUs** and 2 GB of memory. A real database has more cores; two make the effect easy to see, and the reasoning scales.
- A **Spring Boot 3.5** bookstore app with HikariCP, and enough Tomcat threads (400) that the app itself is never the limit.
- **400 users** sending requests as fast as they get answers: 80% look at a customer's **order history** (an index lookup and a small sum over 2 million orders), 20% **buy a book**: a short transaction that takes one copy from one of the 20 bestsellers and inserts an order.
- The app measures, for every request, how long it **waited for a connection** and how long it then spent **in the database**.
- Each pool size ran for 30 seconds after a warm-up, in **three rounds**. Every request succeeded in every run.

The app, the load generator and Docker all ran on one 8-core laptop, so absolute numbers mean little. The comparison between pool sizes is the point.

## The result

Requests per second, in each of the three rounds:

| Pool size | Round 1 | Round 2 | Round 3 | p99 latency |
|---:|---:|---:|---:|---:|
| 5 | 5,630 | 5,041 | 4,878 | 88–124 ms |
| **10** | **7,334** | **6,642** | **6,902** | **85–107 ms** |
| 20 | 5,201 | 6,307 | 6,553 | 100–173 ms |
| 50 | 5,447 | 5,883 | 5,926 | 114–135 ms |
| 100 | 5,320 | 5,596 | 5,511 | 203–228 ms |
| 200 | 4,592 | 5,113 | 5,027 | 406–506 ms |

{{< bars title="Requests per second, average of the three rounds" >}}
5 | 5183
*10 | 6959
20 | 6020
50 | 5752
100 | 5476
200 | 4911
{{< /bars >}}

Pool 10 won all three rounds. From there, every step up made things **worse**: pool 200 averaged **29% fewer requests** than pool 10, and the slowest 1% of requests took about **5 times as long**.

Pool 5 was too small: PostgreSQL's CPU was only at 116–136% of its 200%. Some connections are always busy with the app or the network between queries, so a pool needs a few more connections than the database has cores. But not 20 times more.

## Where the time went

Here's the part that surprised me most. With a bigger pool, requests **did** wait much less for a connection, just as intended:

| Pool size | Waiting for a connection (avg) | In the database (avg) | In the database (p99) |
|---:|---:|---:|---:|
| 10 | 31.8 ms | 1.3 ms | 5.7 ms |
| 50 | 26.9 ms | 7.6 ms | 74.0 ms |
| 100 | 20.6 ms | 15.9 ms | 173.0 ms |
| 200 | 7.3 ms | 33.4 ms | 401.8 ms |

{{< bars title="Average time **inside the database** per request (round 3)" unit=" ms" >}}
*10 | 1.3
50 | 7.6
100 | 15.9
200 | 33.4
{{< /bars >}}

(Round 3; the other rounds look the same.)

Waiting for a connection dropped from 32 ms to 7 ms. But the time **inside the database** went up **25 times**, from 1.3 ms to 33.4 ms, and its p99 from 6 ms to 400 ms.

The database had exactly the same 2 CPUs in every run, and they were full in every run from pool 10 up (around 200% in `docker stats`). Two CPUs can only run two queries at a time. With 10 connections, the rest of the requests queued **in the pool**: a simple, fair, first-come-first-served line, where waiting costs nothing. With 200 connections, they queued **inside PostgreSQL**: 200 processes, all started, all competing for the same two CPUs, each one getting a slice of time and then waiting again.

The queue didn't get shorter. It moved to a more expensive place.

## The locks make it worse

The purchases update one of 20 bestsellers. Two purchases of the same book can't update its row at the same time: the second waits for the first to commit. I sampled `pg_stat_activity` halfway through each run:

```
pool 10:    0 waiting for a row lock
pool 50:   12 waiting for a row lock
pool 100:  51 waiting for a row lock
pool 200: 122 waiting for a row lock
```

With a small pool, few purchases are in the database at once, so they rarely collide. With 200 connections, over a hundred transactions sit inside PostgreSQL holding a connection while waiting for **another transaction** to finish, and that one is waiting for its turn on the CPU. A slow transaction holds its locks longer, which makes more transactions wait, which makes them slower.

To see how much of the damage came from the locks, I ran the same test with **only reads**, no purchases:

| Pool size | Requests/s (reads only) | p99 latency | In the database (avg) |
|---:|---:|---:|---:|
| 10 | 7,494 | 92 ms | 1.2 ms |
| 50 | 6,173 | 111 ms | 7.1 ms |
| 200 | 5,820 | 121 ms | 24.2 ms |

Without locks, pool 200 still lost **22%** of the throughput: that's the cost of 200 processes sharing 2 CPUs. But its p99 stayed close to pool 10's. The **tail latency** explosion, 400–500 ms instead of about 100 ms, came from the locks. Real applications almost always have some hot rows: a stock counter, a popular product, a per-customer total, a row that tracks the next order number.

One honest detail: the **median** latency did get a little better with bigger pools (32 ms at pool 10, 18 ms at pool 200, in round 3). Requests that happen to hit a quiet moment get through faster. It's the throughput and the slow requests that pay for it.

## And it costs memory

Every PostgreSQL connection is a separate process with its own memory. Here's the database container's memory during each run:

```
pool  10:  385 MiB
pool  50:  479 MiB
pool 100:  597 MiB
pool 200:  833 MiB
```

More than **twice the memory**, to do **less** work. And these were small queries. A query that sorts or hashes can use up to `work_mem` (4 MB by default) per operation, per connection, so with big queries and big pools, the memory grows much faster.

## How big should the pool be?

There's a well-known starting point, from the PostgreSQL wiki and HikariCP's own guide on pool sizing:

```
connections = (number of database CPU cores × 2) + number of disks
```

For this database: 2 × 2 + 1 = **5**. My measurements put the best size at **10**, because each request also spends time in the app and on the network while holding its connection. That's the right way to use the formula: as a **starting point** for a test, not as an answer.

What I'd actually do:

- **Start small**: a handful of connections per database core, not per expected user.
- **Count all instances.** The pool size is per instance. Ten instances with a pool of 20 means **200 connections** on one database, which is exactly the slowest row in the table above. (I wrote about [what else changes with a second instance](/tech/second-instance-surprises/).)
- **Measure both waits.** HikariCP reports how long requests wait for a connection (`hikaricp.connections.acquire` in Micrometer). Compare it with the time spent in queries. If raising the pool size moves time from the first to the second, the pool wasn't the problem.
- **Make transactions short.** A connection held during an HTTP call or a slow computation is a connection nobody else can use. That's usually the real reason the pool runs dry: see [holding database locks during HTTP calls](/tech/db-locks-during-http-calls/) and [`@Transactional` traps](/tech/transactional-surprises/).
- **Let the pool queue.** Waiting for a connection isn't a failure. With a sensible `connection-timeout`, it's the cheapest place for a request to wait, and the only place where you can see the queue and control how long it gets.

## The checklist

- [ ] The pool size is based on the **database's CPU cores**, not on the number of users or threads
- [ ] **Total** connections (pool size × instances) fit what the database can actually run at once
- [ ] Connection **wait time** and **query time** are both monitored, and compared when the pool size changes
- [ ] Pool size changes are tested **under load**, with throughput and p99, not just "fewer timeouts"
- [ ] Transactions are **short**, and nothing slow happens while a connection is held
- [ ] Hot rows (counters, bestsellers, totals) are known, because they turn big pools into lock queues
