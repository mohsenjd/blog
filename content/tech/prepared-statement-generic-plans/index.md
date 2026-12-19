---
title: "Fast in psql, 50× Slower From the App: PostgreSQL Generic Plans and JDBC Prepared Statements, Measured"
date: 2026-12-19T00:08:00Z
draft: false
slug: prepared-statement-generic-plans
description: "A JDBC query that should take 1 ms took 110 ms from its 10th run on the same connection. pgjdbc server-prepares a statement on its 5th execution, PostgreSQL plans the next 5 with the real values, and then it may switch to one generic plan for all values. After five broad runs, the generic plan was a sequential scan, and every narrow run after that paid for it. prepareThreshold=0 or plan_cache_mode=force_custom_plan brought it back to 1 ms. Mixed traffic never triggered the switch in my tests, which is what makes it hard to find."
topics: ["databases", "performance"]
tags: ["postgresql", "jdbc", "prepared-statements", "query-plans", "pgjdbc"]
related: ["postgres-ignores-your-index", "database-query-timeouts", "count-star-is-slow"]
tested_with: ["JDK 25", "PostgreSQL 18", "pgjdbc 42.7"]
results:
  - value: "1 → 110 ms"
    label: "the same narrow query, before and after the switch"
  - value: "10th"
    label: "execution on a connection where the generic plan took over"
  - value: "0"
    label: "generic plans with plan_cache_mode = force_custom_plan"
---

> **TL;DR:** On PostgreSQL 18 with pgjdbc 42.7, the same `PreparedStatement` for "orders with priority ≥ ?" took **about 1 ms** for a narrow value. Then, on one connection, it took **106–120 ms** for the same value from its **10th execution** on, and stayed that slow. pgjdbc switches a statement to a **server-side prepared statement** on its **5th** execution. PostgreSQL plans the first **5** server-side executions with the real values, then compares those costs with a **generic plan** that works for any value, and may keep the generic one. Here, the first runs had all used a broad value, so the generic plan was a **sequential scan**. From then on, every narrow query did a full scan too. **`prepareThreshold=0`** or **`plan_cache_mode = force_custom_plan`** brought it back to **1–4 ms**. With mixed values, or narrow values only, the switch **never happened**. Whether a connection gets the slow plan depends on what it ran first.

"The query is slow, but when I run it in psql it's fast" has a few possible causes. This is one of the more confusing ones, because the query really is fast in psql, and it's fast in the app too, for a while. Then, on some connections, it isn't, without any change to the data or the code.

## The setup

- **PostgreSQL 18**, local, and a plain JDBC program with **pgjdbc 42.7.11** on **JDK 25**.
- An `orders` table with **5,000,000 rows** and a `priority` column from 0 to 999, spread randomly through the table, with a B-tree index on it.
- The query:

```sql
select count(*), max(note) from orders where priority >= ?
```

- With **999**, it matches **5,000 rows** (0.1%): the index is the right plan. With **0**, it matches every row: a sequential scan is right.

## 1. Custom plans and generic plans

When PostgreSQL runs a prepared statement, it can plan it in two ways:

- A **custom plan**, made for the actual parameter values. For `priority >= 999` that's a bitmap index scan, and for `priority >= 0` a sequential scan.
- A **generic plan**, made once without knowing the values, and reused. To plan `priority >= $1`, the planner has to guess how many rows match, and for a range on an unknown value it assumes a third of the table.

By default (`plan_cache_mode = auto`), the first **5 executions** of a prepared statement get custom plans. From the 6th, PostgreSQL compares the generic plan's estimated cost with the **average** cost of those custom plans. If the generic plan isn't more expensive, it uses the generic plan from then on, and stops making custom plans.

In psql, after five runs with `priority >= 0`:

```sql
prepare s(int) as select count(*), max(note) from orders where priority >= $1;
execute s(0);   -- 5 times: 146–165 ms each, sequential scans
execute s(999); -- from the 6th run on:
```

```text
Parallel Seq Scan on orders (actual rows=1666.67 loops=3)
  Filter: (priority >= $1)
  Rows Removed by Filter: 1665000
```

`$1` in the plan means it's the generic plan. `pg_prepared_statements` showed **5 custom plans and 6 generic plans**. The narrow query read all 5 million rows to return 5,000:

{{< bars title="priority >= 999 (5,000 rows), the same prepared statement" unit=" ms" >}}
custom plan (bitmap index scan) | 2
generic plan (sequential scan) | 110
{{< /bars >}}

The five broad runs had cost about as much as a sequential scan, and so did the generic plan, so PostgreSQL saw no reason to keep making custom plans. It never looked at what the plan would do for 999.

When I ran the narrow value first instead, the statement **stayed on custom plans** (12 custom, 0 generic). The cheap narrow runs pulled the average custom cost down, and the generic sequential scan looked too expensive.

## 2. Through JDBC: the 10th execution

pgjdbc adds a step of its own. A `PreparedStatement` is sent as an unnamed, one-time statement for its first **4** executions. On the **5th** (`prepareThreshold`, default 5), the driver creates a named prepared statement on the server and reuses it. That works even when the code creates a new `PreparedStatement` each time, because the driver caches statements per connection by their SQL text.

So on one connection: executions 1–4 aren't server-prepared at all, executions 5–9 are PostgreSQL's 5 custom plans, and the **10th** is the first one that can use the generic plan.

The test: one connection, 10 executions with `priority >= 0`, then 15 with `priority >= 999`.

| Driver settings | Runs 1–10 (`>= 0`) | Runs 11–25 (`>= 999`) | Server-side plans |
|---|---|---|---|
| defaults | 145–157 ms | **106–120 ms** (one at 281 ms) | **16 generic**, 5 custom |
| `prepareThreshold=0` | 147–159 ms | **1–4 ms** | none (never server-prepared) |
| `options=-c plan_cache_mode=force_custom_plan` | 146–201 ms | **1–4 ms** | 0 generic, 21 custom |

With the defaults, the narrow query didn't take 1 ms even once. The generic sequential scan had been chosen during the broad runs, and every narrow run after that used it.

## 3. When it doesn't happen

The same JDBC test with other orders of values, defaults everywhere:

| Order of values on the connection | Narrow runs | Server-side plans |
|---|---|---|
| alternating `0`, `999` | **3–4 ms** | 0 generic |
| four `0`, then one `999`, repeated | **3 ms** | 0 generic |
| only `999` | **1–2 ms** after the first run | 0 generic |
| ten `0`, then only `999` | **106–120 ms** | 16 generic |

As soon as one narrow run was among the first five server-side executions, the average custom cost stayed low enough that the generic plan never won. Only a connection whose **first** server-side runs were all broad got stuck.

This is what makes it hard to debug:

- The same query is fast in psql, because a plain query always gets a custom plan.
- It's fast on most connections in the pool. Each connection has its own prepared statements and its own history.
- It's slow on a connection that happened to run several broad queries first, for example an export or a report right after startup. It stays slow until that connection is closed, which with HikariCP's default `maxLifetime` can be 30 minutes.

> [!NOTE] Not always 50 times slower
> Generic plans aren't always bad. I tried two other shapes on the same data. For `status = $1` with very uneven values, the generic plan was an index scan that made the common value somewhat slower (127–145 ms became 139–166 ms). For `created_at > $1`, where the column follows the physical order of the table, the generic plan was still an index scan, and the "last hour" query went from 0.15 ms to about 2.3 ms. The bad case needs a column whose values are spread through the table, and a parameter whose selectivity varies a lot.

## The results

| What I measured | Result |
|---|---|
| Narrow query, custom plan | **1–4 ms** |
| Narrow query, generic plan after 5 broad runs (psql) | **106–115 ms**, sequential scan |
| JDBC defaults: first execution able to use the generic plan | **10th** (4 unprepared + 5 custom) |
| JDBC, ten broad runs then narrow | **106–120 ms** for every narrow run |
| `prepareThreshold=0` | **1–4 ms**, nothing server-prepared |
| `plan_cache_mode = force_custom_plan` | **1–4 ms**, 0 generic plans |
| Mixed or narrow-only traffic | **no switch** |

## What I'd do

- **When a query is slow only from the app, and only sometimes, suspect a generic plan.** In psql, reproduce it with `PREPARE` and `EXECUTE`. The giveaway is `$1` instead of a value in `EXPLAIN EXECUTE`.
- **For queries whose parameters vary a lot in how many rows they match** (ranges, status filters, "everything since..."), set `plan_cache_mode = force_custom_plan`. You can set it per role or database (`ALTER ROLE ... SET plan_cache_mode = force_custom_plan`), per session, or in the JDBC URL with `options=-c plan_cache_mode=force_custom_plan`. The cost is planning every execution, which for simple queries is often well under a millisecond (I didn't measure it here).
- **Or turn off server-side preparing** with `prepareThreshold=0`. It also matters with PgBouncer in transaction mode, where server-side prepared statements need special support. But it affects every statement, so measure it.
- **Don't let exports and reports share a statement with interactive queries** if their parameters are very different. A separate query text gets its own prepared statement and its own plan.
- **Look at `pg_prepared_statements`** on a suspicious connection: `generic_plans` > 0 tells you which plan it's using.

> [!NOTE] Not measured
> I didn't test a full connection pool with many connections, how ANALYZE or schema changes reset cached plans, PgBouncer, Hibernate's own statement handling, partitioned tables (where generic plans affect partition pruning), or `plan_cache_mode = force_generic_plan`. Timings are from one local machine with the data in memory.

## The checklist

- [ ] Do any queries take a parameter that sometimes matches a few rows and sometimes most of the table?
- [ ] Could the same statement run with very different values on the same connection, for example an export and a search?
- [ ] Is `plan_cache_mode` set for the app's role, and is that deliberate?
- [ ] When a query is slow only in production, has anyone checked `EXPLAIN EXECUTE` and not just `EXPLAIN`?
- [ ] Do slow-query logs show which connection ran it?

Related: the other common reasons the planner skips an index are in [why PostgreSQL ignores your index](/tech/postgres-ignores-your-index/), and putting a limit on a query that suddenly gets slow is in [database query timeouts](/tech/database-query-timeouts/).
