---
title: "Your Query Timeout Fired, the Query Kept Running: Database Timeouts From Java, Measured"
date: 2026-12-17T00:03:00Z
draft: false
slug: database-query-timeouts
description: "I gave an 8-second PostgreSQL query five different 2-second timeouts from Java. The driver's socketTimeout returned after 2 s, but the query ran on the server for the full 8 s and the connection was broken. setQueryTimeout and statement_timeout stopped it at 2 s and kept the connection usable. Spring's transaction timeout cancelled a slow query, but let a transaction that spent 3 s in Java after its last query commit without any error."
topics: ["databases", "practices"]
tags: ["postgresql", "jdbc", "timeouts", "spring", "transactions"]
related: ["db-locks-during-http-calls", "apache-httpclient-defaults", "long-transactions-block-vacuum", "completablefuture-timeouts", "database-restart-connection-pool", "prepared-statement-generic-plans"]
tested_with: ["JDK 25", "Spring Boot 3.5", "PostgreSQL 18", "pgjdbc 42.7"]
results:
  - value: "2 s vs 8 s"
    label: "socketTimeout: when the app gave up vs when the query stopped"
  - value: "2 of 5"
    label: "timeouts that stopped the query and kept the connection"
  - value: "Committed"
    label: "a 3 s transaction with a 2 s Spring timeout"
---

> **TL;DR:** I ran a query that takes **8 seconds** on PostgreSQL 18 and gave it a **2-second** timeout, five different ways. All the timeouts gave control back to the app after 2 s, but they did very different things. The driver's **`socketTimeout`** left the query **running on the server for the full 8 s**, and the connection was **broken** afterwards. Adding the server setting **`client_connection_check_interval`** stopped the query about a second after the app gave up. **`Statement.setQueryTimeout(2)`** and the server's **`statement_timeout`** both **stopped the query at 2 s** and left the connection **usable**. For a row lock held by another transaction, `setQueryTimeout`, `lock_timeout` and `statement_timeout` all stopped waiting at 2 s. **Spring's `@Transactional(timeout = 2)`** cancelled a slow query, and failed a transaction at its next query once 2 s had passed, but a transaction that did **3 s of Java work after its last query committed without any error**.

"Add a timeout" is the standard advice for database calls, and it's right. But there are at least five settings called some kind of timeout between a Java app and PostgreSQL, and they don't stop the same thing. The difference matters when the database is the thing that's struggling: a timeout that only stops the app from waiting leaves the database doing all the work anyway.

## The setup

- **JDK 25**, **Spring Boot 3.5**, **PostgreSQL 18**, **pgjdbc 42.7**, all local.
- The slow query: `select pg_sleep(8)`, which takes 8 s and can be cancelled like a real query.
- While it ran, a second connection checked `pg_stat_activity` every 100 ms, to see when the query **stopped on the server**, not just when the app stopped waiting.
- After each timeout, I ran `select 1` on the same connection to see if it was still usable.

The five timeouts, each set to 2 seconds:

| Timeout | Where it's set | What it means |
|---|---|---|
| `socketTimeout` | JDBC URL (`?socketTimeout=2`) | The driver gives up if no data arrives from the server for 2 s |
| `client_connection_check_interval` | Server setting (PostgreSQL 14+) | The server checks every so often if the client is still connected, while running a query |
| `Statement.setQueryTimeout(2)` | JDBC code, per statement | The driver asks the server to cancel the query after 2 s |
| `statement_timeout` | Server setting, per session or role | The server cancels any query that runs longer than 2 s |
| `lock_timeout` | Server setting | The server stops waiting for a lock after 2 s |

## 1. An 8-second query, five timeouts

| Timeout | App waited | **Query ran on the server until** | Connection usable after | Error |
|---|---:|---:|---|---|
| None | 8.0 s | 8.0 s | yes | none |
| **`socketTimeout=2`** | 2.0 s | **8.1 s** | **no** | `An I/O error occurred while sending to the backend.` |
| `socketTimeout=2` + `client_connection_check_interval=1s` | 2.0 s | **3.1 s** | no | same |
| **`setQueryTimeout(2)`** | 2.0 s | **2.0 s** | **yes** | `canceling statement due to user request` |
| **`statement_timeout = 2s`** | 2.0 s | **2.0 s** | **yes** | `canceling statement due to statement timeout` |

{{< bars title="When the 8-second query actually stopped on the server" unit=" s" >}}
no timeout | 8.0
socketTimeout | 8.1
socketTimeout + connection check | 3.1
setQueryTimeout | 2.0
statement_timeout | 2.0
{{< /bars >}}

### `socketTimeout`: the app stops waiting, the database doesn't

`socketTimeout` is a network timeout. After 2 s without data, the driver closes the connection and throws. It never tells the server anything, and the server doesn't notice the client is gone until it tries to send the result: the query **ran for its full 8 seconds**.

So in the situation where a timeout matters most, a database overloaded by slow queries, the app gives up and retries, and **the original query keeps running**, alongside the retry. The connection is also gone (`select 1` failed), so a connection pool has to throw it away and open a new one.

`socketTimeout` is still worth having as a last resort, for a network or server that stops answering completely. It just has to be **longer** than the real query timeouts, so it only fires when they couldn't.

### `client_connection_check_interval`: the server notices sooner

With this server setting at 1 s, PostgreSQL checked during the query whether the client was still there, and stopped the query about **1 second** after the driver closed the connection. It limits the damage from `socketTimeout` and from apps that crash mid-query. It's off (`0`) by default.

### `setQueryTimeout` and `statement_timeout`: the query actually stops

Both stopped the query **on the server, at 2 s**, and left the connection **usable**: the next statement on it worked. The difference is who decides:

- **`setQueryTimeout`** is set in code, per statement. After 2 s, the driver sends PostgreSQL a separate cancel request. The error says `user request`, because to PostgreSQL that's what it is.
- **`statement_timeout`** is enforced by the server itself, so it also covers queries from code that forgot a timeout, migration tools and people running queries by hand. It can be set per session, per user (`alter role app set statement_timeout = '5s'`) or per database.

## 2. Waiting for a lock

Another transaction held a row lock for 8 seconds, and my update needed the same row:

| Timeout | App waited | Error |
|---|---:|---|
| None | 8.0 s | none, updated after the lock was released |
| `setQueryTimeout(2)` | 2.0 s | `canceling statement due to user request` |
| `lock_timeout = 2s` | 2.0 s | `canceling statement due to lock timeout` |
| `statement_timeout = 2s` | 2.0 s | `canceling statement due to statement timeout` |

All three stopped waiting at 2 s. `lock_timeout` is the precise one: it only limits waiting for locks, so it can be short (a few seconds) without cutting off queries that are simply doing a lot of work. It's especially useful for migrations, where waiting for a lock can block everyone else, as I measured [when migrations locked tables](/tech/migrations-that-lock-production/). The error message also says exactly what happened, which helps when reading logs.

## 3. Spring's transaction timeout

`@Transactional(timeout = 2)` (here with `TransactionTemplate` and `JdbcTemplate`) sounds like "this transaction can't take more than 2 seconds". What it actually does:

| Transaction | Took | Result |
|---|---:|---|
| One query of 8 s | 2.1 s | query **cancelled** (`canceling statement due to user request`) |
| 4 queries of 1 s each | 2.0 s | **`TransactionTimedOutException`** at 2 s, when the next query started |
| 3 s of Java work, then a fast query | 3.0 s | **`TransactionTimedOutException`** at the query |
| **A fast update, then 3 s of Java work** | **3.0 s** | **committed**, no error |

Spring turns the transaction timeout into a **query timeout** on each statement (the time remaining until the deadline), and checks the deadline **when a statement starts**. That covers slow queries well. But nothing checks after the last statement: the transaction that updated a row and then spent 3 seconds in Java (an HTTP call, a slow calculation) **committed normally**, holding its row lock for the whole 3 seconds, with a 2-second timeout. The stock really changed from 10 to 9.

So a Spring transaction timeout doesn't limit how long a transaction holds its locks. Work that's slow and doesn't touch the database belongs outside the transaction, as I wrote about [for HTTP calls inside transactions](/tech/db-locks-during-http-calls/).

## What I'd set

- **`statement_timeout`** for the application's database user, as a ceiling for every query: a few seconds for a web app, longer for a separate user that runs reports or batch jobs.
- **`lock_timeout`**, short, especially for migrations.
- **`setQueryTimeout`** (or a JPA query timeout hint) for specific queries that need a tighter limit than the default.
- **`socketTimeout`** only as a backstop, longer than all of the above.
- **`client_connection_check_interval`** on the server, so queries from clients that disappeared don't run to the end.
- `idle_in_transaction_session_timeout` for the case none of these cover: a transaction left open and doing nothing, which I measured [separately](/tech/long-transactions-block-vacuum/).

> [!NOTE] Not measured
> I didn't test HikariCP's `connectionTimeout` (which only limits waiting for a connection from the pool, not queries), JPA's `jakarta.persistence.query.timeout` hint, timeouts through a connection pooler like PgBouncer, or a network that drops packets instead of closing connections. I used `pg_sleep` as the slow query; a real query that spends a long time without checking for cancellation may stop a little later.

## The results

| What | App waited | Query stopped on the server | Connection after |
|---|---:|---:|---|
| `socketTimeout` | 2 s | **8.1 s** | **broken** |
| + `client_connection_check_interval` | 2 s | 3.1 s | broken |
| `setQueryTimeout` | 2 s | **2 s** | usable |
| `statement_timeout` | 2 s | **2 s** | usable |
| Spring `timeout = 2`, slow query | 2.1 s | 2 s | usable |
| Spring `timeout = 2`, Java work after the last query | 3 s | n/a | **committed** |

## The checklist

- [ ] The application's database user has a `statement_timeout`
- [ ] Migrations and admin scripts set a short `lock_timeout`
- [ ] `socketTimeout` is longer than the query timeouts, not used instead of them
- [ ] `client_connection_check_interval` is set on the server
- [ ] Slow work that doesn't use the database happens outside the transaction, not after its last query
- [ ] A Spring transaction timeout isn't relied on to limit how long locks are held
- [ ] Timeout errors are tested: the app handles `canceling statement due to ...` and retries carefully, if at all
