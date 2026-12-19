---
title: "The Database Was Back, the App Wasn't: HikariCP During Restarts and Outages, Measured"
date: 2026-12-19T00:05:00Z
draft: false
slug: database-restart-connection-pool
description: "I restarted and stopped PostgreSQL 18 under steady load and watched HikariCP 6.3. A 0.2-second restart cost 6 requests. During a 10-second outage with the default connectionTimeout, nothing failed, but requests hung for up to 15 seconds. With a 2-second timeout they failed fast instead. Either way, in 8 of 10 runs the app only recovered 4 to 5 seconds after the database did, because of Hikari's retry backoff."
topics: ["databases", "practices"]
tags: ["postgresql", "hikaricp", "connection-pool", "outages", "jdbc"]
related: ["connection-pool-leaks", "health-checks-that-take-you-down", "database-query-timeouts"]
tested_with: ["JDK 25", "HikariCP 6.3", "PostgreSQL 18", "pgjdbc 42.7"]
results:
  - value: "6"
    label: "failed requests from a 0.2 s database restart"
  - value: "15 s"
    label: "longest wait in a 10 s outage, default connectionTimeout"
  - value: "4–5 s"
    label: "extra time before the pool recovered (8 of 10 runs)"
---

> **TL;DR:** I ran steady load (about **420 queries per second** from 10 threads) through **HikariCP 6.3** to **PostgreSQL 18**, and restarted or stopped the database. A **fast restart** took 0.2 s and cost **6 requests**: the ones running at that moment. Hikari threw away the other broken connections before anyone used them. A **10-second outage** depended on `connectionTimeout`. With the **default of 30 s**, almost nothing failed, but every request **hung for up to 15 seconds** and the app looked frozen. With **2 s**, requests failed quickly with a clear error. Either way, in **8 of 10 runs** the app recovered **4 to 5 seconds after the database was back**. Hikari waits longer and longer between attempts to reconnect, up to **5 seconds**. And when the server closed **idle connections** every 5 seconds, nothing failed: Hikari found **50** dead connections in 31 seconds and quietly replaced them.

A database restart is routine: a minor version upgrade, a configuration change, a failover to a replica. From the app's side, every connection in the pool breaks at once, and new ones can't be opened for a while. What users see depends on a few pool settings most apps never change.

## The setup

- **PostgreSQL 18**, local, and a Java program using **HikariCP 6.3.3** with **pgjdbc 42.7.11** on **JDK 25**. Pool size 10, all other Hikari settings at their defaults unless noted.
- **10 worker threads**, each in a loop: borrow a connection, run a small query (`select count(*) from generate_series(1,1000)`), return it, pause 20 ms. That's about **420 queries per second**.
- The program counted successes and failures per second, recorded the slowest request, and grouped errors by type. Five seconds in, it ran a command against the database: a restart, or a stop followed by a start 10 seconds later.

## 1. A fast restart: only the requests in flight fail

`pg_ctl restart -m fast` disconnects every session, shuts down, and starts again. Here it took **0.2 seconds** (from 5.2 s to 5.4 s).

| | Result |
|---|---|
| Failed requests | **6**, all at 5.2 s |
| Error | `FATAL: terminating connection due to administrator command` (SQLSTATE `57P01`) |
| Slowest request that second | 175 ms |
| Failures after the restart | 0 |

The 6 failures were queries **running** when the server shut down. There's nothing a pool can do about those; the query was lost with the connection. Hikari saw the `57P01` state, logged `marked as broken`, and closed those 6 connections.

The other connections were idle in the pool, and also dead. Before handing out a connection that has been idle for more than half a second, Hikari checks it with `Connection.isValid()`. That check failed for **4 connections** (`Failed to validate connection ... This connection has been closed`). Hikari dropped them and opened new ones, and the requests waiting for them never saw an error.

In the outage runs below, the same moment cost **6 to 10** requests each time.

## 2. A 10-second outage: hang or fail

Then a real outage: stop the database, wait 10 seconds, start it again. It was back at **15.4–15.5 s**.

What happens to a request now depends on **`connectionTimeout`**: how long `getConnection()` waits for a connection before throwing. Hikari's default is **30 seconds**.

**Default, 30 s.** Apart from the requests in flight at the start, **nothing failed**, and nothing succeeded either:

```text
t= 4s ok= 419 fail=  0 maxLatency=    1ms
t= 5s ok=  94 fail=  7 maxLatency=15183ms
t= 6s ok=   0 fail=  0 maxLatency=    0ms
...                                          (the same until t=19s)
t=19s ok=   0 fail=  0 maxLatency=    0ms
t=20s ok= 246 fail=  0 maxLatency=    2ms
```

All 10 threads sat in `getConnection()` for the whole outage. The slowest request waited **15.2 seconds** and then succeeded. In a web app, that means every request thread is stuck. Health checks time out, users get spinning pages instead of an error, and new requests pile up behind the stuck ones. The error rate stays at zero.

**`connectionTimeout = 2000`.** Now every request gave up after 2 seconds:

```text
t= 5s ok=  86 fail= 18 maxLatency= 2011ms
t= 6s ok=   0 fail=  0 maxLatency=    0ms
t= 7s ok=   0 fail= 10 maxLatency= 2005ms
t= 8s ok=   0 fail=  0 maxLatency=    0ms
t= 9s ok=   0 fail= 10 maxLatency= 2005ms
...
t=19s ok=  10 fail=  0 maxLatency=  965ms
t=20s ok= 253 fail=  0 maxLatency=    1ms
```

Ten failures every two seconds (one per thread), about **70** in total, each one:

```text
SQLTransientConnectionException: HikariPool-1 - Connection is not available, request timed out after ...ms (total=0, active=0, ...)
```

`total=0` says exactly what's wrong: the pool has no connections at all. The app can return an error page or a fallback right away, the error rate shows the outage, and threads aren't tied up waiting.

{{< bars title="Longest wait for one request during a 10 s outage" unit=" s" >}}
connectionTimeout 30 s (default) | 15.2
connectionTimeout 2 s | 2.0
{{< /bars >}}

## 3. The database was back, the pool wasn't

Look at the timings again. The database was accepting connections at **15.4 s**, but the first successful requests came at **19–20 s**. I ran the outage 10 times:

| `connectionTimeout` | Runs | First successes after the outage |
|---|---|---|
| 30 s (default) | 4 | at **20 s** in all 4 |
| 2 s | 6 | at **19 s** in 4, at **15 s** in 2 |

So in **8 of 10 runs**, the app stayed down **4 to 5 seconds** longer than the database.

The reason is in Hikari's source. When opening a new connection fails, the thread that fills the pool sleeps and tries again, and each time it doubles the wait, up to a limit:

```java
quietlySleep(backoffMs);
backoffMs = Math.min(SECONDS.toMillis(5), backoffMs * 2);
```

The wait starts at 10 ms. After about 10 failed attempts in a row it's at the **5-second** limit, which takes less than 10 seconds of outage. When the database comes back, the pool might be at the start of a 5-second sleep. It notices up to 5 seconds later. The 2 runs that recovered right away were the lucky ones, where the database came back just before the next attempt.

That's a sensible design: a pool hammering a database that's trying to start would slow it down. But it means the app's own recovery time is the outage plus **up to 5 seconds**, and Hikari has no setting for that limit.

> [!NOTE] Why that matters during a deploy
> A failover or restart that takes "a few seconds" turns into a few seconds plus up to 5 more for every instance of the app. If a liveness probe fails during that window and restarts the instance, it starts over with an empty pool, which doesn't make anything faster (see [health checks that take you down](/tech/health-checks-that-take-you-down/)).

## 4. The server closes idle connections

A different problem: something between the app and the database closes connections that have been idle for a while. A proxy or a firewall can do it. PostgreSQL's own `idle_session_timeout` does the same, so I used that, set to **5 seconds**, with very little traffic: 2 threads, each running one query every 6 seconds.

| | Result |
|---|---|
| Requests | 12 |
| Failed | **0** |
| `Failed to validate connection` warnings | **50** in 31 s |
| Slowest request | 19 ms (normally 5–7 ms) |

Every connection idle for more than 5 seconds had been closed by the server. Hikari's check on borrow caught each one, so no request failed. But by default Hikari keeps the pool **full** (`minimumIdle` defaults to `maximumPoolSize`), so it kept opening 10 connections that the server closed again 5 seconds later. A request sometimes went through several dead connections before it found a working one.

The warning itself suggests the fix: *"Possibly consider using a shorter maxLifetime value."* Set **`maxLifetime`** a little shorter than whatever closes the connections, so Hikari replaces them first. **`keepaliveTime`** makes Hikari test idle connections regularly, which also keeps some network devices from treating them as idle. According to Hikari's documentation, its minimum is 30 seconds, so it can't beat a 5-second timeout like this one, but it covers the common case of minutes.

I couldn't test one variant locally: a connection that's dropped **silently**, with no message to the client. There, `isValid()` doesn't fail immediately. It waits up to `validationTimeout` (5 s by default) for an answer.

## The results

| What I measured | Result |
|---|---|
| Fast restart (0.2 s): failed requests | **6**, all running at that moment |
| Idle broken connections handed to the app after the restart | **0** (4 caught by validation) |
| 10 s outage, default `connectionTimeout`: failures / longest wait | **6–10** / **15.2 s** |
| 10 s outage, `connectionTimeout = 2 s`: failures / longest wait | **~70** / **2.0 s** |
| Recovery after the database was back | **4–5 s later** in 8 of 10 runs |
| Hikari's reconnect backoff | 10 ms, doubling, up to **5 s** |
| Server closing idle connections every 5 s | **0** failures, **50** dead connections replaced |

## What I'd do

- **Lower `connectionTimeout`** to something your users would wait for, like 2–5 seconds instead of 30. During an outage, a fast and clear error is better than threads that all hang and an error rate of zero.
- **Expect the requests in flight to fail** during a restart or failover, and make sure retrying them is safe for anything that matters.
- **Expect recovery to take up to 5 seconds longer than the database's.** Plan alerts, health checks and deploy timeouts with that in mind.
- **Set `maxLifetime` shorter** than any idle or connection timeout between the app and the database, and set `keepaliveTime` if connections sit idle for minutes.
- **Watch the pool's own metrics** (Hikari exposes active, idle, pending and timeout counts). `total=0` in an error message means the database is unreachable, not that the pool is too small.

> [!NOTE] Not measured
> I didn't test a real failover to a replica (where DNS or the address changes), PgBouncer or another pooler in between, a network that drops packets silently, pgjdbc's `socketTimeout` and `tcpKeepAlive`, or retry logic in the app. Everything ran on one machine, so opening a new connection was fast. Over a network, with TLS, it takes longer, and the pool refills more slowly.

## The checklist

- [ ] What is `connectionTimeout`, and would a user wait that long?
- [ ] Is `maxLifetime` shorter than every idle timeout between the app and the database?
- [ ] Has anyone restarted the database under load in a test environment and watched what the app did?
- [ ] Do alerts fire on pool timeouts, not only on query errors?
- [ ] Are retries after a lost connection safe?

Related: a pool can also run out of connections without any outage, in [connection pool leaks](/tech/connection-pool-leaks/). For timeouts on the queries themselves, see [database query timeouts](/tech/database-query-timeouts/).
