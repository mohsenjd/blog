---
title: "Postgres ID Gaps and Out-of-Order IDs, Run and Measured"
date: 2026-12-22T00:03:00Z
draft: false
slug: postgres-sequence-gaps
description: "I ran the sequence behaviours that surprise people on PostgreSQL 18. A rolled-back insert left a hole in the ids. Three ON CONFLICT DO NOTHING calls used up three ids. 1,000 skipped upserts used up 1,000 more. A crash jumped the sequence from 5 to 34. A poller that reads 'id greater than the last one I saw' never saw the row with id 1. And an int column ran out of ids with an error."
topics: ["databases", "practices"]
tags: ["postgresql", "sequence", "serial", "identity", "polling"]
related: ["get-or-create-upsert", "postgres-job-queue-skip-locked", "uuid-primary-keys"]
tested_with: ["PostgreSQL 18"]
results:
  - value: "1,000 ids"
    label: "used up by 1,000 upserts that inserted nothing"
  - value: "5 → 34"
    label: "sequence jump after a crash"
  - value: "1 row missed"
    label: "by a poller reading 'id > last seen id'"
---

> **TL;DR:** Seven small experiments on PostgreSQL 18, on a throwaway database. (1) A **rolled-back** insert still used an id, so the table had ids 1, 2, 4. (2) `INSERT ... ON CONFLICT DO NOTHING` that inserts nothing **still uses an id**: three of them, then one real insert, gave id 8, and **1,000** skipped inserts in one statement used up **1,000** ids. (3) A failed insert (unique violation) also used one. (4) After a **crash** (`kill -9`), the next value of a sequence at 5 was **34**. (5) A sequence with `CACHE 10` gave one connection 1–2 and another 11–12, so ids were **not in time order**. (6) A poller doing `WHERE id > last_seen` **never saw** the row with id 1, because it committed after id 2. (7) A `serial` (4-byte) column stopped at **2,147,483,647** with an error; and rows loaded with explicit ids don't move the sequence, so the next insert hit a duplicate key.

None of this is a bug. Sequences are built to be fast and safe under concurrency, not gapless and not in commit order. Each of these is documented behaviour that I wanted to see happen.

## The setup

- **PostgreSQL 18** on a throwaway local instance, started just for this and deleted afterwards, with the default settings except that the clock was set to UTC.
- All data is made up: a `book` table with titles like `a` and `b`, and an `ev` table for the polling test.
- Each experiment ran once. The results are deterministic except the crash jump (section 4), which depends on how far ahead the server had logged.

## 1. A rollback leaves a hole

```sql
insert into book(title) values ('a'), ('b');           -- ids 1, 2
begin; insert into book(title) values ('c'); rollback; -- id 3 is taken, then thrown away
insert into book(title) values ('d');                  -- id 4
```

The table ended with ids **1, 2, 4**. `nextval` is not transactional: once a number is handed out, a rollback does not give it back, because another transaction may already have taken the next one. That is the price of letting many transactions insert at the same time without waiting for each other.

## 2. `ON CONFLICT DO NOTHING` burns ids

```sql
insert into book(title) values ('a') on conflict do nothing;   -- inserted 0 rows, three times
insert into book(title) values ('e');
select max(id) from book;                                      -- 8
```

Before this the table had ids up to 4. The three statements inserted nothing, and the next real row got id **8**. Postgres takes the id first, **then** finds the conflict. And it scales with the number of attempts:

```sql
insert into book(title) select 'a' from generate_series(1, 1000) on conflict do nothing;
insert into book(title) values ('f');
-- max(id) = 1009, count(*) = 5
```

Five rows, and ids up to **1,009**. A "get or create" call that runs on every request and almost always finds the row (see [get-or-create with an upsert](/tech/get-or-create-upsert/)) uses a number each time. At a few thousand requests a day for a 4-byte id that is a long time. At millions per day it is something to plan for (section 7).

## 3. A failed insert burns one too

```sql
insert into book(title) values ('a');   -- ERROR: duplicate key value violates unique constraint
insert into book(title) values ('g');   -- id 1011, not 1010
```

Same reason: the id is taken before the unique check. An application that retries on a duplicate key error uses an id per attempt.

## 4. A crash jumps ahead

To avoid writing every `nextval` to disk, Postgres logs that it may hand out **up to 32 more values**, and after a crash it continues from the logged limit. I called `nextval` five times, so the sequence was at **5**, then killed the server with `kill -9` and started it again:

| | Value |
|---|---|
| last value before the crash | **5** |
| first value after the restart | **34** |

A jump of 28 here. It's bounded (the same 32-value look-ahead), but it means a gap can appear without any rollback or error in the application, only an unclean restart.

## 5. IDs are not in time order

```sql
create sequence cs cache 10;
-- connection A:  nextval, nextval  -> 1, 2
-- connection B:  nextval, nextval  -> 11, 12
-- connection A:  nextval           -> 21
```

With `CACHE 10`, each connection takes a block of 10 for itself. Connection B's values are higher than A's although B asked first, and A's third value (21) came after B's. The default is `CACHE 1`, where this particular effect doesn't happen, but see the next section: even then, **commit order is not id order**.

## 6. A poller that misses rows

A common design: a consumer reads `WHERE id > last_seen_id` and remembers the highest id it saw. I tested it with two sessions:

| Step | What happened |
|---|---|
| 1 | Session A begins and inserts `slow` (it gets **id 1**), but doesn't commit yet |
| 2 | Session B inserts `fast` (**id 2**) and commits |
| 3 | The poller reads `id > 0`: it sees **only id 2**, and remembers 2 |
| 4 | Session A commits |
| 5 | The poller reads `id > 2`: **nothing** |

All rows at the end: `1 slow, 2 fast`. The row with id 1 is **never delivered**. Nothing failed and no query was wrong; id order is the order numbers were handed out, and visibility follows commit order.

The bigger the transactions or the more concurrent writers, the more often this happens. Fixes that work: put a status column on the rows and mark them processed (with `FOR UPDATE SKIP LOCKED`, as in [a job queue with SKIP LOCKED](/tech/postgres-job-queue-skip-locked/)); use an outbox table that is read in a way that tolerates this; or re-read a safety window behind the last seen id and deduplicate. Reading `max(id)` or `id > last` as a watermark is not safe on its own.

## 7. Running out, and sequences that fall behind

```sql
create table small(id serial primary key, v int);
select setval('small_id_seq', 2147483646);
insert into small(v) values (1);   -- ok, id 2147483647
insert into small(v) values (2);
-- ERROR: nextval: reached maximum value of sequence "small_id_seq" (2147483647)
```

`serial` and `integer` identity columns are 4 bytes and stop at **2,147,483,647**. Combine that with section 2 and the table may be full of gaps long before it holds two billion rows. Use `bigint` (`bigserial`, or `generated always as identity` on a `bigint`) from the start; changing the type later rewrites the table and every foreign key that points at it.

And the other way around:

```sql
create table imp(id bigserial primary key, v text);
insert into imp(id, v) select g, 'x' from generate_series(1, 5) g;   -- explicit ids
insert into imp(v) values ('new');
-- ERROR: duplicate key value violates unique constraint "imp_pkey"  Key (id)=(1) already exists.
```

Rows inserted with explicit ids (an import, a restore, a copy from another table) don't touch the sequence, which was still at 1. After a data load, move it: `select setval('imp_id_seq', (select max(id) from imp));`.

## The results

| What I ran | Result |
|---|---|
| Insert, rollback, insert | ids **1, 2, 4** |
| 3 skipped upserts, then a real insert | id **8** (after 4) |
| 1,000 skipped upserts in one statement | **1,000** ids used, 5 rows in the table |
| Failed insert, then a real one | id **1011**, skipping 1010 |
| Crash with the sequence at 5 | next value **34** |
| `CACHE 10`, two connections | 1–2, **11–12**, then **21** |
| Poll `id > last_seen` with a slow transaction | **1 of 2** rows delivered |
| `serial` at the limit | error at **2,147,483,647** |
| Explicit-id load, then default insert | **duplicate key** on id 1 |

## What I'd do

- **Don't expect ids to be gapless.** If a number has to be gapless for a business reason, assign it in a single-writer step, and accept that it makes inserts wait for each other.
- **Don't expect ids to be in time order.** Sort by a timestamp when you mean time, and add a `created_at`.
- **Don't use `max(id)` or `id > last` as a safe watermark** for readers. Use a status column with `SKIP LOCKED`, or an approach that tolerates late commits.
- **Use `bigint` ids from the start.**
- **For get-or-create on a hot path**, do a plain `SELECT` first and use `ON CONFLICT` only when it finds nothing.
- **After loading rows with explicit ids**, run `setval`.

> [!NOTE] Not measured
> I didn't test identity columns against `serial` in detail (they use the same machinery), `CACHE` on a production-like multi-core load, logical replication or standby promotion (which can also jump a sequence), `ALTER SEQUENCE ... CYCLE`, or other PostgreSQL versions. The crash gap I saw (5 to 34) is from a single run, and the exact number depends on where the server's logged look-ahead was; the documented bound is the 32-value look-ahead.

## The checklist

- [ ] Does any report, rule or number shown to users assume ids have no gaps?
- [ ] Does any reader use `max(id)` or `id > last` to find new rows?
- [ ] Is any hot-path upsert almost always a no-op?
- [ ] Is any primary key a 4-byte `serial` on a table that grows?
- [ ] After every import or restore, is each sequence set above the largest id?

Related: the upsert that causes section 2 is in [get-or-create with an upsert](/tech/get-or-create-upsert/); the safe way to hand out rows is in [a Postgres job queue with SKIP LOCKED](/tech/postgres-job-queue-skip-locked/); and the case for ids that don't come from a sequence is in [UUID primary keys](/tech/uuid-primary-keys/).
