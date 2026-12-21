---
title: "NOT IN Has Two Traps: One NULL Empties the Result, and a Plan Cliff Makes It 6,000 Times Slower"
date: 2026-12-21T00:03:00Z
draft: false
slug: not-in-null-trap
description: "I looked for the 100,000 library members with no loans using NOT IN, NOT EXISTS and LEFT JOIN in PostgreSQL 18. NOT EXISTS took 31 ms. NOT IN took 3 minutes 26 seconds on a 275,000-row subquery, and never finished in 100 s on 300,000 rows or more, because with the default work_mem the planner stopped hashing the subquery. Then one NULL in the loans table made NOT IN return 0 rows instead of 10,002, with no error."
topics: ["databases", "performance"]
tags: ["postgresql", "not-in", "not-exists", "null", "work-mem", "anti-join"]
related: ["postgres-ignores-your-index", "where-in-thousands-of-ids", "soft-delete-surprises"]
tested_with: ["PostgreSQL 18"]
results:
  - value: "31 ms vs 206 s"
    label: "NOT EXISTS vs NOT IN on a 275,000-row subquery"
  - value: "10,002 → 0"
    label: "rows returned by NOT IN after one NULL was added"
  - value: "250k → 275k"
    label: "subquery rows where NOT IN stopped using a hash"
---

> **TL;DR:** "Members who have never borrowed a book" is a one-line query, and I wrote it three ways on PostgreSQL 18 with **100,000 members** and **1,000,000 loans**. **`NOT EXISTS`** took **31 ms**. **`LEFT JOIN ... IS NULL`** took **32 ms**. **`NOT IN (select member_id from loans)`** is the one that reads best, and it has two traps. **Trap 1, speed:** with the default `work_mem` (4 MB), PostgreSQL hashed the subquery up to **250,000** rows (about 44 ms), but at **275,000** rows it stopped, and the query took **3 minutes 26 seconds** (206 s) against **35 ms** for `NOT EXISTS`, which is about **5,900 times slower**. At **300,000, 400,000, 600,000 and 1,000,000** rows, I cancelled it at 100 s. **Trap 2, correctness:** I added **one** loan with a `NULL` `member_id`, and `NOT IN` returned **0 rows** instead of **10,002**. No error, no warning. `NOT EXISTS` and `LEFT JOIN` still returned 10,002.

I've seen `NOT IN (subquery)` pass code review, work in tests with 50 rows, and go to production. It isn't wrong while the data is small and has no NULLs. It's a query with two conditions that quietly stop being true.

## The setup

- **PostgreSQL 18**, local, default `work_mem` (4 MB) unless I say otherwise. Autovacuum was left alone, and I ran `VACUUM ANALYZE` after loading, so the planner had fresh statistics.
- `members(id primary key, email)`: **100,000** rows, with made-up addresses at `example.com`.
- `loans(id, member_id, book_id)`: **1,000,000** rows with an index on `member_id`. `member_id` is **nullable** (no `NOT NULL`), which is how many real columns are declared. Loans were assigned to random members from the first 90,000, so **10,002** members had no loans.
- Timings are the median of 3 runs, except where I say otherwise.

## 1. Three ways to say the same thing

```sql
-- A
select count(*) from members
where not exists (select 1 from loans l where l.member_id = members.id);

-- B
select count(*) from members m
left join loans l on l.member_id = m.id
where l.id is null;

-- C
select count(*) from members
where id not in (select member_id from loans);
```

All three returned **10,002** on the data as loaded.

| Query | Time (1,000,000 loans) |
|---|---|
| A: `NOT EXISTS` | **31.0 ms** (30.3–40.1) |
| B: `LEFT JOIN ... IS NULL` | **32.4 ms** (31.9–32.8) |
| C: `NOT IN`, `work_mem = 256MB` | **127.7 ms** (119.7–197.7) |
| C: `NOT IN`, default `work_mem` (4 MB) | **never finished** (cancelled at 100 s) |

The last row is the first trap.

## 2. Trap 1: the plan that falls off a cliff

PostgreSQL can run `NOT IN (subquery)` in two ways. If the whole list of subquery values **fits in `work_mem`**, it builds a hash table once (`hashed SubPlan`) and checks each member against it. If it doesn't fit, it **re-reads the list for every member**.

`EXPLAIN` for the 1,000,000-row case with the default setting showed the second kind, with a note of what it expected:

```text
Parallel Index Only Scan using members_pkey on members  (cost=0.29..558606291.79 ...)
  Filter: (NOT (ANY (id = (SubPlan 1).col1)))
  SubPlan 1
    ->  Materialize  (cost=0.00..24313.00 rows=1000000 width=4)
          ->  Seq Scan on loans
```

The estimated cost, **558 million**, was a hint. With 256 MB of `work_mem`, the same query said `hashed SubPlan 1` and took 128 ms.

To find where the plan changes, I made copies of the loans table with a limited number of rows and ran the same `NOT IN`, at the default 4 MB:

| Rows in the subquery | Plan | Time |
|---|---|---|
| 25,000 | hashed | 10 ms |
| 50,000 | hashed | 13 ms |
| 100,000 | hashed | 19 ms |
| 200,000 | hashed | 28 ms |
| 225,000 | hashed | 51 ms |
| 250,000 | hashed | 44 ms |
| **275,000** | **not hashed** | **206,353 ms (3 min 26 s)** |
| 300,000 / 400,000 / 600,000 / 1,000,000 | not hashed | **cancelled at 100 s** |

{{< bars title="NOT IN vs NOT EXISTS, 275,000-row subquery" unit=" ms" >}}
NOT EXISTS | 35
NOT IN, hashed (250,000 rows) | 44
NOT IN, not hashed | 206353
{{< /bars >}}

(Each time in the table is a single run, except the 35 ms `NOT EXISTS`, which is the median of 3, taken on the same 275,000-row table: 22.6–38.0 ms.)

**25,000 to 250,000 rows: a few milliseconds. 275,000 rows: 206 seconds.** The data grew by 10%, and the query got about **5,900 times** slower than the equivalent `NOT EXISTS`. Nothing about the SQL changed. There was no warning on the way up: the query was fast in staging, still fast at the previous month's data size, and then not.

The exact row count of the cliff depends on `work_mem`, the width of the values and the PostgreSQL version. The shape is the point: a hash that fits is fast, and one that doesn't re-reads the list for each of the 100,000 members.

## 3. Trap 2: one NULL, and the answer is empty

SQL's `x NOT IN (1, 2, NULL)` means `x <> 1 AND x <> 2 AND x <> NULL`. Comparing anything with `NULL` gives "unknown", and `true AND unknown` is unknown, which a `WHERE` treats as false.

```sql
select 3 not in (1, 2, null);   -- NULL  (not true)
select 1 not in (1, 2, null);   -- false
```

| Query | Rows returned |
|---|---|
| `members where id not in (1, 2, 3)` | **99,997** |
| `members where id not in (1, 2, null)` | **0** |

With a subquery it's the same. I inserted **one** loan with `member_id = NULL` (1,000,001 rows in all) and ran the three queries again:

| Query | Rows returned (before: 10,002) |
|---|---|
| `NOT EXISTS` | **10,002** |
| `LEFT JOIN ... IS NULL` | **10,002** |
| `NOT IN` | **0** |

No error, no warning, a perfectly normal-looking empty result. The report that lists inactive members shows none, a cleanup job deletes nothing, and a reminder email goes to no one, and nobody sees a failure.

It tends to start with a change that looks harmless: a new import path that doesn't set the member, a column made nullable, a legacy row, a soft-deleted record. The query worked yesterday.

If you still want `NOT IN`, filter the NULLs inside the subquery. With `where member_id is not null`, it returned the right **10,002** again (at 256 MB of `work_mem`, so that it also ran in reasonable time). That fixes correctness, and not trap 1.

(`IN` doesn't have this problem: `id in (select member_id from loans)` returned 89,998 members, i.e. 100,000 minus 10,002, with the NULL loan present.)

## The results

| What I measured | Result |
|---|---|
| `NOT EXISTS` / `LEFT JOIN`, 1,000,000 loans | **31 ms** / **32 ms** |
| `NOT IN` with `work_mem = 256MB` | **128 ms**, hashed |
| `NOT IN`, default `work_mem`, up to 250,000 rows | hashed, **10–51 ms** |
| `NOT IN`, default `work_mem`, 275,000 rows | **206 s** vs **35 ms** for `NOT EXISTS` |
| `NOT IN`, 300,000 rows and more | **cancelled at 100 s** |
| One NULL in `loans.member_id`: `NOT IN` / `NOT EXISTS` | **0** / **10,002** rows |

## What I'd do

- **Write "rows with no match" as `NOT EXISTS`.** It's null-safe, it was never the slow one in these tests, and the planner can turn it into an anti-join using an index.
- **Don't use `NOT IN (subquery)`** unless the subquery column is `NOT NULL` by definition and the list is small. Even then, I'd choose `NOT EXISTS` to avoid thinking about it.
- **Look at the plan for any `NOT IN`** you already have: `hashed SubPlan` is fine, a plain `SubPlan` with a `Materialize` under it is not.
- **Declare columns `NOT NULL` when they are.** A nullable foreign key that is never null in practice is a trap waiting for the first import.
- **Test with a NULL row** in the data for every "not in" and "not exists" query. A test with 50 rows and no NULLs passes for both.
- **Raising `work_mem`** hides trap 1 for a while, and costs memory for every query on the server that uses it. It's not a fix for the query.

> [!NOTE] Not measured
> I didn't test `NOT IN` with a literal list of thousands of ids (see [IN lists with thousands of ids](/tech/where-in-thousands-of-ids/)), the `<> ALL` form (it behaves like `NOT IN`; my one attempt ran far longer than I was willing to wait), other PostgreSQL versions, composite keys, or the same queries on other databases. The cliff between 250,000 and 275,000 rows is for this table, this `work_mem` and this machine; I didn't bisect it more finely, and rows above 275,000 were cancelled at 100 s without running to the end, so I only know they take longer. Times other than the 206 s are short and vary by a few milliseconds.

## The checklist

- [ ] Is there a `NOT IN (select ...)` in the code, a report or a migration?
- [ ] Can the column in that subquery ever be NULL?
- [ ] Does the plan say `hashed SubPlan`, and what happens when the subquery gets bigger?
- [ ] Is there a test with a NULL row in the data?
- [ ] Could the query be a `NOT EXISTS`?

Related: more ways a query that works in testing turns slow with real data are in [why PostgreSQL ignores your index](/tech/postgres-ignores-your-index/). Long `IN` lists are in [IN lists with thousands of ids](/tech/where-in-thousands-of-ids/).
