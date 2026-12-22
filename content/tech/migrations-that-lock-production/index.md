---
title: "Database Migrations That Lock Production: 5 PostgreSQL Traps"
date: 2026-12-03T00:02:00Z
draft: false
slug: migrations-that-lock-production
description: "An ADD COLUMN that takes a millisecond and still freezes the table for 13 seconds, defaults and type changes that rewrite every row, indexes and constraints that block writes, and a rename that breaks the version still running. Five PostgreSQL migration traps, measured under live traffic."
topics: ["databases", "performance"]
tags: ["postgresql", "migrations", "locking", "zero-downtime"]
related: ["db-locks-during-http-calls", "foreign-keys-might-not-exist", "transactional-surprises", "postgres-ignores-your-index", "long-transactions-block-vacuum", "deleting-old-rows", "enum-persistence-surprises"]
tested_with: ["PostgreSQL 18"]
results:
  - value: "1 ms"
    label: "for the ADD COLUMN itself"
  - value: "13 s"
    label: "the table was frozen anyway"
---

> **TL;DR:** Almost every `ALTER TABLE` takes a lock that blocks other queries. Even an instant one has to **wait** for running queries first, and while it waits, every new query on that table waits behind it. Always set a **`lock_timeout`**. Avoid changes that **rewrite the table** (volatile defaults, most type changes). Build indexes **`CONCURRENTLY`**. Add constraints as **`NOT VALID`**, then `VALIDATE` them. And never rename or drop a column that the running version of the app still uses.

A migration looks like the safest code in a release. It's a few lines of SQL, it's reviewed, it ran fine on staging. Then it runs in production, and for a few seconds, every request that touches that table just hangs.

The reason is **locks**. Most schema changes need a lock on the table, and some of those locks block not only writes but reads too. On a quiet staging database, nobody notices. On a busy production table, a few seconds of blocking means a few seconds of timeouts.

To see exactly what happens, I used **PostgreSQL 18** with an `orders` table of **5 million rows** (510 MB). While each migration ran, `pgbench` played the app: **50 reads and 20 inserts per second**, on 8 connections. Normally, each query took about 3 ms. Every number below is from those runs. My laptop keeps the whole table in memory, so on a real production table, everything that scans or rewrites the table takes longer.

## 1. A one-millisecond `ADD COLUMN` that freezes the table

Adding a nullable column without a default is about the cheapest change there is. PostgreSQL only updates its catalog; no rows are touched:

```sql
alter table orders add column note text;
```

But it needs an `ACCESS EXCLUSIVE` lock, the strongest lock there is, for that one millisecond. And it can only get it when **no other query is using the table**.

So I started a slow report first, a 15-second query on `orders`, like a dashboard or an export would run. Two seconds later, the migration:

```
ALTER TABLE
Time: 12983.666 ms (00:12.984)
```

The migration itself was instant, but it **waited 13 seconds** for the report to finish. That alone would be fine. The problem is what happened to everyone else:

```
reads:  1247 queries, max 12.97 s, 593 took over 1 s
writes:  482 queries, max 12.97 s, 255 took over 1 s
```

Per second, the reads went from about 50 to **zero**, for 13 seconds. PostgreSQL's locks form a **queue**. The migration was waiting for its lock, and every query that arrived after it had to wait **behind the migration**, even simple reads that wouldn't conflict with the report at all. Here's `pg_stat_activity` during the freeze:

```
 pid  |  wait   | state  |                          query
------+---------+--------+---------------------------------------------------------
 8994 | Timeout | active | select count(*), pg_sleep(15) from orders where id = 1
 8998 | Lock    | active | alter table orders add column note text
 8980 | Lock    | active | select qty from orders where id = 1280973;
 8985 | Lock    | active | insert into orders(book_id, customer_email, qty) values
 8982 | Lock    | active | select qty from orders where id = 3197311;
 8984 | Lock    | active | select qty from orders where id = 3514466;

 9 sessions waiting for a lock
```

The report at the top, the migration waiting for it, and **every connection of the app** waiting for the migration. In a real app, that's the whole connection pool, stuck. Requests pile up behind it and time out.

**The fix:** tell the migration not to wait long for its lock:

```sql
set lock_timeout = '2s';
alter table orders add column note text;
```

```
SET
ERROR:  canceling statement due to lock timeout
Time: 2004.874 ms (00:02.005)
```

```
reads:  1276 queries, max 2.00 s, 50 took over 1 s
writes:  491 queries, max 1.96 s, 18 took over 1 s
```

The migration failed, and that's the point: the app had two slow seconds instead of a 13-second outage. Then **retry** the migration a bit later, when the long query is gone. Most migration tools let you set `lock_timeout` for every migration; set it once and keep it short, because the queue behind the migration waits as long as the timeout.

It's also worth looking for long-running queries before you migrate (`select pid, now() - query_start, query from pg_stat_activity where state <> 'idle' order by 2 desc`).

## 2. Defaults and type changes that rewrite the table

Since PostgreSQL 11, adding a column with a **constant** default is instant too. PostgreSQL stores the default once, instead of writing it into every row:

```sql
alter table orders add column status text not null default 'NEW';
```

```
Time: 1.284 ms
```

But a default that's computed **per row** can't be stored once. Every order needs its own tracking id:

```sql
alter table orders add column tracking_id uuid default gen_random_uuid();
```

```
ALTER TABLE
Time: 13118.485 ms (00:13.118)
```

```
reads:  1981 queries, max 13.10 s, 628 took over 1 s
writes:  751 queries, max 13.10 s, 217 took over 1 s
```

PostgreSQL **rewrote the whole table**, all 5 million rows, holding `ACCESS EXCLUSIVE` the entire time. Thirteen seconds without reads or writes, and the table grew from 510 MB to 666 MB while it was at it.

Changing a column's type does the same. Running out of `int` is a classic reason to migrate:

```sql
alter table orders alter column qty type bigint;
```

```
Time: 13368.850 ms (00:13.369)
reads:  1561 queries, max 13.29 s, 637 took over 1 s
```

Another full rewrite, another 13 seconds of nothing. (A few type changes are free, like making a `varchar` longer, or `varchar` to `text`. Most aren't.)

**The fix:** split it into steps that each take a moment:

```sql
-- 1. add the column without a default: instant
alter table orders add column tracking_id uuid;

-- 2. set the default for NEW rows only: also instant
alter table orders alter column tracking_id set default gen_random_uuid();

-- 3. fill in the existing rows in small batches, each in its own transaction
do $$
declare last_id bigint := 0; max_id bigint;
begin
  select max(id) into max_id from orders;
  while last_id < max_id loop
    update orders set tracking_id = gen_random_uuid()
     where id > last_id and id <= last_id + 50000 and tracking_id is null;
    last_id := last_id + 50000;
    commit;
  end loop;
end $$;
```

```
ALTER TABLE
Time: 0.964 ms
ALTER TABLE
Time: 0.624 ms
DO
Time: 13925.958 ms (00:13.926)
```

```
reads:  3467 queries, max 0.12 s, 0 took over 1 s
writes: 1442 queries, max 0.02 s, 0 took over 1 s
```

The backfill took about as long as the rewrite, but the app **didn't notice**: no query over 1 second. Each batch only locks the 50,000 rows it updates, for a moment, and orders inserted during the backfill got their default from step 2. For a type change, the same idea works: add a new `bigint` column, backfill it, then switch the app over (see section 5 for how).

## 3. `CREATE INDEX` blocks every insert

Searching orders by email is slow, so the migration adds an index:

```sql
create index orders_email_idx on orders(customer_email);
```

```
CREATE INDEX
Time: 1383.748 ms (00:01.384)
reads:  1030 queries, max 0.01 s, 0 took over 1 s
writes:  393 queries, max 1.34 s, 8 took over 1 s
```

A plain `CREATE INDEX` takes a `SHARE` lock: reads continue, but **every insert, update and delete waits** until the index is built. Here it's 1.4 seconds, because 5 million rows fit in memory. The build time grows with the table, and so does the time nobody can place an order.

**The fix:** build it `CONCURRENTLY`:

```sql
create index concurrently orders_email_idx on orders(customer_email);
```

```
CREATE INDEX
Time: 2186.528 ms (00:02.187)
reads:  1256 queries, max 0.01 s, 0 took over 1 s
writes:  500 queries, max 0.01 s, 0 took over 1 s
```

Slower to build, but nothing was blocked. It has two catches.

**It can't run inside a transaction**, and migration tools usually wrap each migration in one:

```
ERROR:  CREATE INDEX CONCURRENTLY cannot run inside a transaction block
```

Check how your tool handles that (Liquibase has `runInTransaction="false"`; Flyway notices it on PostgreSQL and runs that migration without a transaction).

**If it fails, it leaves a broken index behind.** I tried to make emails unique, but some customers have several orders:

```sql
create unique index concurrently orders_email_key on orders(customer_email);
```

```
ERROR:  could not create unique index "orders_email_key"
DETAIL:  Key (customer_email)=(customer37844@example.com) is duplicated.
```

```
Indexes:
    "orders_pkey" PRIMARY KEY, btree (id)
    "orders_email_key" UNIQUE, btree (customer_email) INVALID
```

The failed index **stays**, marked `INVALID`. Queries don't use it, but PostgreSQL still keeps it up to date on every write. Running the migration again fails with `relation "orders_email_key" already exists`, and if the migration says `if not exists`, it's worse: it "succeeds" without building anything:

```
NOTICE:  relation "orders_email_key" already exists, skipping
CREATE INDEX
```

After a failed concurrent build, `drop index concurrently` the invalid index and try again. You can find them with `select indexrelid::regclass from pg_index where not indisvalid`.

## 4. Adding a constraint checks every row, under a lock

Adding a foreign key makes PostgreSQL check that every existing order points to a real book:

```sql
alter table orders add constraint orders_book_fk
  foreign key (book_id) references books(id);
```

```
Time: 1330.866 ms (00:01.331)
writes:  397 queries, max 1.33 s, 8 took over 1 s
```

During that check, **writes to `orders` are blocked**, and so are writes to `books`. Making a column `NOT NULL` is worse: it takes `ACCESS EXCLUSIVE` while it scans, so it blocks **reads too**:

```sql
alter table orders alter column tracking_id set not null;
```

```
Time: 347.715 ms
reads:  1040 queries, max 0.34 s, 0 took over 1 s
writes:  401 queries, max 0.33 s, 0 took over 1 s
```

A third of a second here, because the table is in memory. On a big table that has to be read from disk, it's the whole scan.

**The fix:** split it in two. `NOT VALID` adds the constraint instantly and enforces it for new rows only. `VALIDATE CONSTRAINT` then checks the existing rows with a much weaker lock, one that doesn't block reads or writes:

```sql
alter table orders add constraint orders_book_fk
  foreign key (book_id) references books(id) not valid;
alter table orders validate constraint orders_book_fk;
```

```
ALTER TABLE
Time: 1.221 ms
ALTER TABLE
Time: 326.463 ms
writes:  405 queries, max 0.01 s, 0 took over 1 s
```

Since **PostgreSQL 18**, the same works for `NOT NULL`:

```sql
alter table orders add constraint orders_tracking_nn not null tracking_id not valid;
alter table orders validate constraint orders_tracking_nn;
```

```
ALTER TABLE
Time: 0.747 ms
ALTER TABLE
Time: 390.897 ms
reads:  767 queries, max 0.01 s, 0 took over 1 s
writes: 279 queries, max 0.01 s, 0 took over 1 s
```

And afterwards, the column shows up as `not null` like any other. On older versions, the documented workaround is a `CHECK (tracking_id is not null) NOT VALID` constraint, validated the same way: then `SET NOT NULL` can skip its scan, because the check already proves there are no nulls.

## 5. A rename breaks the version that's still running

This one isn't about locks at all. The migration is instant and blocks nothing:

```sql
alter table orders rename column customer_email to email;
```

```
Time: 0.529 ms
```

But during a deployment, the **old version of the app is still running**, and its queries still say `customer_email`:

```
pgbench: error: client 0 script 0 aborted in command 1 query 0: ERROR:  column "customer_email" of relation "orders" does not exist
LINE 1: insert into orders(book_id, customer_email, qty) values (30,...
```

Every insert from the old version failed from that moment on. Whether the migration runs before the new version starts or after it, one of the two versions is running against a schema it doesn't understand. With rolling deployments, both versions run **at the same time** for a while. Dropping a column, or changing its type, breaks the same way.

**The fix:** never make a change that the running version can't handle. Split it across releases, often called **expand and contract**:

1. **Expand:** add the new column `email`. The app writes to **both** columns, and still reads the old one.
2. **Backfill:** copy the old values in batches, like in section 2.
3. **Switch:** the app reads and writes only `email`.
4. **Contract:** once no running version uses `customer_email`, drop it.

It's four releases instead of one. That's the price of never having both versions of the app broken at once.

## The checklist

- [ ] Every migration runs with a short **`lock_timeout`**, and can be retried safely
- [ ] Before migrating a busy table, check for **long-running queries**
- [ ] No **volatile defaults** or **type changes** on big tables: add a column, set the default, backfill in batches
- [ ] Indexes are created **`CONCURRENTLY`**, outside a transaction, and failed builds are checked for **`INVALID`** indexes
- [ ] Foreign keys, checks and `NOT NULL` are added **`NOT VALID`**, then validated
- [ ] Renames and drops follow **expand and contract**, so every running version still works
- [ ] Migrations are tested against a **production-sized** copy of the table, with traffic running, not only against an empty staging database
