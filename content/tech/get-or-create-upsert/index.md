---
title: "Get or Create: SELECT-Then-INSERT vs ON CONFLICT in PostgreSQL, Measured"
date: 2026-12-20T00:03:00Z
draft: false
slug: get-or-create-upsert
description: "I ran 'find the tag, or create it' from 8 threads. SELECT-then-INSERT failed with unique violations in every run (3 to 10 per 40,000 calls). INSERT ... ON CONFLICT DO NOTHING never failed, but burned an id for every call: 200,000 calls on 500 rows took the sequence to 200,500. DO UPDATE burned ids too, and left 200,000 dead rows and a table 155 times larger. Counters: read-then-write lost 8.3–8.5% of increments; the upsert lost none."
topics: ["databases", "spring-jpa"]
tags: ["postgresql", "upsert", "on-conflict", "concurrency", "sequences"]
related: ["double-click-two-orders", "write-skew-isolation-levels", "soft-delete-surprises", "postgres-sequence-gaps"]
tested_with: ["JDK 25", "PostgreSQL 18", "pgjdbc 42.7"]
results:
  - value: "3–10"
    label: "unique-violation errors per 40,000 SELECT-then-INSERT calls"
  - value: "200,500"
    label: "id sequence value after 200,000 ON CONFLICT calls on 500 rows"
  - value: "8.3–8.5%"
    label: "increments lost by read-then-write counters"
---

> **TL;DR:** "Find the row, or create it" is in almost every application: tags, categories, authors, counters. I ran it from **8 threads**, 40,000 calls each time, 3 runs on PostgreSQL 18. **SELECT, then INSERT if missing** raised **unique-violation errors in every run: 3–8 with 500 names, 5–10 with 20 names**. Each one is a request that would return a 500 to a user. **`INSERT ... ON CONFLICT DO NOTHING`** never failed, but every call **used up an id from the sequence**, even when nothing was inserted: 200,000 calls on 500 rows took the `serial` sequence to **200,500**. **`ON CONFLICT DO UPDATE`** (the "one statement" version) also burned ids, and wrote a new row version every time: after 200,000 calls, **200,000 dead rows**, a table of **8.7 MB instead of 56 kB**, and an index of **3.3 MB instead of 72 kB**. The best version in my tests was **SELECT first, and only then `INSERT ... ON CONFLICT DO NOTHING`**: no errors, and the sequence moved only 5 to 9 steps beyond the 500 rows (505–509). For counters, **read-then-write lost 8.3–8.5%** of the increments, and `ON CONFLICT DO UPDATE SET views = views + 1` lost **none**.

"Does it exist? If not, create it" looks like one operation. It's two, and two requests that arrive together will both answer "no". PostgreSQL has a tool for exactly this, and it has a few surprises of its own.

## The setup

- **PostgreSQL 18**, local, and a Java program using plain JDBC (**pgjdbc 42.7.11**) on **JDK 25**, autocommit on.
- **8 threads**, each making **5,000** calls: **40,000** per test. 3 runs of everything.
- A `tag` table: `id serial primary key`, `name text not null unique`. Each call picks a random name out of **500** (or out of **20**, to make collisions more likely), and must end up with the tag's id.
- All names are made up (`tag-17`). Nothing here is real data.

## 1. SELECT, then INSERT

```java
Long id = select("select id from tag where name = ?", name);
if (id == null) insert("insert into tag(name) values (?)", name);
```

| Names | Unique-violation errors in 40,000 calls (3 runs) | Rows at the end |
|---|---|---|
| 500 | **3, 5, 8** | 500 |
| 20 | **9, 10, 5** | 20 |

Two threads both ran the `select`, both found nothing, and both ran the `insert`. The unique index stopped the second one, which is what it's for, and the caller got an exception. The data is right: 500 rows, no duplicates. The user's request still failed.

It happens only on the **first** use of a name, so it's rare once the table is full. That's what makes it hard to catch: it needs two requests for the same new name in the same few milliseconds, which is exactly what a busy release or a bulk import produces.

Without the unique constraint, you'd get duplicate rows instead of errors. See [double clicks and duplicate orders](/tech/double-click-two-orders/).

## 2. ON CONFLICT DO NOTHING: no errors, but not free

```sql
insert into tag(name) values (?) on conflict (name) do nothing;
select id from tag where name = ?;
```

This never failed in any run. The insert quietly does nothing when the name exists, and the `select` that follows always finds the row. (`do nothing` can't return the id of the row that was already there, so a second statement is needed.)

The cost is in the sequence. PostgreSQL takes the next id **before** it checks for a conflict, and doesn't give it back:

| Version | Calls | Rows | `id` sequence at the end |
|---|---|---|---|
| `DO NOTHING`, then `select` | 40,000 | 500 | **40,000** |
| `SELECT`, then `INSERT` | 40,000 | 500 | 503–508 |
| `SELECT`, then `DO NOTHING` insert | 40,000 | 500 | 505–509 |

The sequence moved by one for **every call**, not for every row. Single-threaded, 200,000 calls over 500 rows took it to **200,500**.

That's harmless until it isn't. A `serial` column is a 32-bit integer, whose limit is about **2.1 billion**. At 40,000 calls a minute (which is not much for a busy service), the sequence passes that in **about 37 days**. At that point, inserts start failing because the sequence has run out, even though the table has 500 rows. A `bigint` id pushes this off for practically ever, but it's still wasteful to burn through ids. Gaps in ids aren't a problem by themselves. Using up the range is.

## 3. ON CONFLICT DO UPDATE: the one-statement version

A common way to get the id back in one statement:

```sql
insert into tag(name) values (?)
on conflict (name) do update set name = excluded.name
returning id;
```

It works: no errors, and it returns the id every time. But "update" isn't a no-op. PostgreSQL writes a **new version of the row** on every call, and the old one becomes a dead row until vacuum cleans it up. I ran 200,000 calls on a 500-row table with autovacuum off, single-threaded:

| After 200,000 calls, 500 rows | `DO NOTHING` | `DO UPDATE` |
|---|---|---|
| Table size | **56 kB** | **8,704 kB** (155 times) |
| Index size | **72 kB** | **3,352 kB** (47 times) |
| Dead rows | 0 | **200,000** |
| `id` sequence | 200,500 | 200,500 |

With autovacuum on, it would clean this up, and the table wouldn't grow without limit. But it's constant work for something that changes nothing, and each of those updates also takes a **row lock** on the tag, so a very popular name makes every request queue behind the others. In the multi-threaded runs, `DO UPDATE` was also the slowest version in 5 of 6 runs:

{{< bars title="40,000 get-or-create calls, 500 names, 8 threads (median of 3 runs)" unit=" ms" >}}
SELECT, then INSERT | 433
SELECT, then ON CONFLICT DO NOTHING | 317
ON CONFLICT DO NOTHING, then SELECT | 659
ON CONFLICT DO UPDATE | 861
{{< /bars >}}

Run-to-run times varied a lot (for example, `DO UPDATE` took **583–1,052 ms**), so the ranking in the middle isn't something to bet on. The consistent patterns were that `DO UPDATE` was usually the slowest, and that "select first" was usually the fastest.

## 4. The version I'd use: SELECT first, then ON CONFLICT

```java
Long id = select("select id from tag where name = ?", name);
if (id == null) {
    insert("insert into tag(name) values (?) on conflict (name) do nothing", name);
    id = select("select id from tag where name = ?", name);   // finds ours, or the other thread's
}
```

Most calls are lookups of names that exist, and those take only the `select`. Only the first use of a name reaches the insert, and `on conflict` makes a race harmless.

| | Errors | Sequence for 500 rows | Time, 500 names (3 runs) |
|---|---|---|---|
| `SELECT`, then `DO NOTHING` insert | **0** | 505–509 | 313–567 ms |

It had no errors in any of the 6 runs, and it was the fastest in 4 of the 6. Don't count on that speed edge; I'd choose it for the other two reasons: it doesn't fail, and it doesn't burn ids.

## 5. The same problem for counters

"Increment the view count for this book, creating the row if needed." 8 threads, 40,000 increments over 50 books:

| Approach | Counted (of 40,000) | Lost | Time |
|---|---|---|---|
| read `views`, then `update ... set views = ?` (value from Java) | 36,598–36,674 | **3,326–3,402 (8.3–8.5%)** | 817–1,027 ms |
| `update ... set views = views + 1` | 40,000 | **0** | 571–685 ms |
| `update`, and `insert` if no row was updated | 39,995–39,998 | **0**, but **2–5** inserts failed | 558–576 ms |
| `insert ... on conflict do update set views = book_views.views + 1` | 40,000 | **0** | 568–640 ms |

The first one is the lost update from [optimistic locking](/tech/optimistic-locking-lost-updates/): two threads read `41` and both write `42`, 8% of the time. Doing the arithmetic **in the SQL** fixes that, and the upsert also handles the missing row. Since the new value is a real change, `DO UPDATE` is the right form here, and the dead rows are a cost you accept for a counter. If a counter is updated very often, it may be better to count in memory or in a separate table, and write it out in batches.

## The results

| What I measured | Result |
|---|---|
| SELECT, then INSERT: unique-violation errors per 40,000 calls | **3–10** in every run |
| `ON CONFLICT DO NOTHING`, 200,000 calls on 500 rows | **0** errors, sequence at **200,500** |
| `ON CONFLICT DO UPDATE`, same test | table **155×**, index **47×** larger, **200,000** dead rows |
| SELECT first, then `DO NOTHING` insert | **0** errors, sequence at 505–509 |
| Counter, read-then-write | **8.3–8.5%** lost |
| Counter, `SET views = views + 1` / upsert | **0** lost |

## What I'd do

- **Never do SELECT-then-INSERT without a unique constraint**, and don't rely on it alone even with one: expect the error, or avoid it.
- **For "get or create", SELECT first, and `INSERT ... ON CONFLICT DO NOTHING` followed by a SELECT only if it was missing.**
- **Use `DO UPDATE` when there's a real update to make** (counters, "last seen", changing a value). For get-or-create, it's a hidden write on every call.
- **Use `bigint` for ids that are inserted a lot**, and know that `ON CONFLICT` spends an id on every call, including the ones that insert nothing.
- **Do arithmetic in SQL** (`views = views + 1`), not in Java.
- **Test it with threads.** A single-threaded test never hits the race.

> [!NOTE] Not measured
> I didn't test other isolation levels (all tests used the default, READ COMMITTED), a longer run with autovacuum on, `MERGE` (added in PostgreSQL 15, with different behaviour on concurrent inserts), JPA's `save` or Spring Data, composite unique keys, partial indexes, or `INSERT ... ON CONFLICT` with a lot of rows at once. The 37-day figure is simple arithmetic from 40,000 calls a minute, not something I ran for that long. The dead-row test was single-threaded with autovacuum off. All times come from one local machine and varied a lot between runs.

## The checklist

- [ ] Is there a unique constraint behind every "find or create" in the code?
- [ ] Does any code do a SELECT, then an INSERT, and treat a unique-violation as a bug?
- [ ] Which tables use `ON CONFLICT` often, and is their id a `bigint`?
- [ ] Is any `ON CONFLICT DO UPDATE` changing nothing?
- [ ] Are counters updated in SQL, not read, incremented and written back?

Related: the duplicate-request version of this bug, with idempotency keys, is in [double clicks and duplicate orders](/tech/double-click-two-orders/). The same "check, then act" problem for rules that a constraint can't express is in [write skew and isolation levels](/tech/write-skew-isolation-levels/).
