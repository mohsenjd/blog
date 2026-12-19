---
title: "The Page Took 0.6 ms, the Total Count Took 350 ms: COUNT(*) on a Big PostgreSQL Table, Measured"
date: 2026-12-19T00:01:00Z
draft: false
slug: count-star-is-slow
description: "On a 5-million-row PostgreSQL 18 table, fetching a page of 20 rows took 0.6 ms, and counting the matching rows for the \"3,500,000 results\" label took 350 ms. VACUUM made the count about 11 times faster by allowing an index-only scan, and updating 0.5% of the rows made it about twice as slow again. The planner's estimate came back in under 1 ms but was wrong by up to 73,000 rows when two columns were related. Counting only up to 1,001 took 0.6 ms, except when nothing matched, where it was slower than the full count."
topics: ["databases", "performance"]
tags: ["postgresql", "count", "pagination", "vacuum", "statistics"]
related: ["offset-pagination-deep-pages", "postgres-ignores-your-index", "long-transactions-block-vacuum", "jsonb-indexes-and-updates", "deleting-old-rows", "prepared-statement-generic-plans"]
tested_with: ["PostgreSQL 18"]
results:
  - value: "0.6 ms vs 350 ms"
    label: "a page of 20 rows vs the count of all matching rows"
  - value: "~11×"
    label: "faster count after VACUUM (index-only scan)"
  - value: "0.6 ms"
    label: "a count capped at 1,001 for a \"1,000+ results\" label"
---

> **TL;DR:** On a **5-million-row** table in PostgreSQL 18, fetching one page of 20 books took **0.6 ms**. Counting the matching rows, for the "3,500,000 results" label above it, took **350 ms**. That's around **600 times** the cost of the page itself, and a `Page<T>` in Spring Data runs that count on every request. **VACUUM** brought the count down to **33 ms** by allowing an index-only scan. Then I updated **0.5% of the rows**, and the count went back up to **63 ms**. The planner's **estimate** took under **1 ms** and was within 0.3% for one column. For two related columns, it guessed **73,053** rows when the real answer was **0**. **Counting only up to 1,001** took **0.6 ms** when there were plenty of matches, but when **nothing matched** it was **slower than the full count**.

A list page usually makes two queries: one for the rows on the page, and one for the total. The page query has a `LIMIT 20` and an index, so it stops after 20 rows. The count query has no limit. It has to look at every matching row, and in PostgreSQL that usually means visiting the table too, not just the index. On a small table nobody notices. On a big one, the number at the top of the page can cost more than everything else on it.

## The setup

- **PostgreSQL 18**, local, with default settings except `shared_buffers = 256MB`. Nothing else was running.
- A `books` table with **5,000,000 rows** (977 MB): `id`, `title`, `status`, `category`, `added_at` and a 120-character `notes` column.
- `status` is `available` for 70% of the rows, `sold_out` for 20% and `archived` for 10%. There's a B-tree index on `status` (34 MB).
- `category` is `id % 50`. Because `status` also comes from the id, the two columns are **related**: category 7 is always `sold_out`, never `available`. I set it up that way on purpose, to test the estimates later.
- Autovacuum was turned off for the table, so I could choose when VACUUM ran.
- I ran each query 5 times in a row with `\timing` in psql and report the **median**. All the data was already in memory, so these are best-case numbers. A table that doesn't fit in memory, or a busy server, would make every count slower.

The two queries behind a typical list page:

```sql
-- the page
select id, title from books where status = 'available' order by id limit 20;

-- the total, for "3,500,000 results"
select count(*) from books where status = 'available';
```

## 1. The page vs the count

Right after loading the data, before any VACUUM:

| Query | Median |
|---|---|
| Page of 20 `available` books | **0.6 ms** |
| `count(*)` of all books | 90 ms |
| `count(*)` where `status = 'archived'` (500,000 rows) | 257 ms |
| `count(*)` where `status = 'available'` (3,500,000 rows) | **350 ms** |

Counting the books with a filter was **slower** than counting all of them. For the `archived` count, `EXPLAIN (ANALYZE, BUFFERS)` showed why. PostgreSQL used the index to find the rows, then still read **125,423 pages**, which is basically the whole table. The index found them quickly (13 ms); nearly all the time went into visiting the table.

PostgreSQL has to visit the table because the index doesn't say whether a row is visible to your transaction. A row might have been deleted, or added by a transaction that hasn't committed yet, and that information is only stored with the row in the table. So for each row that matches, PostgreSQL has to check the table to decide if it counts.

## 2. VACUUM makes the count fast, until the next writes

PostgreSQL can skip the table for pages it knows are **all-visible**: pages where every row is visible to every transaction. It records that in the **visibility map**, and VACUUM is what fills it in. Freshly loaded data has none of its pages marked yet, so before VACUUM every count visited the table.

I ran `VACUUM (ANALYZE) books` (4 s), which marked all 124,994 pages as all-visible, and ran the counts again:

{{< bars title="count(*) where status = 'available', 3,500,000 rows" unit=" ms" >}}
before VACUUM | 350
after VACUUM | 33
after updating 0.5% of rows | 63
{{< /bars >}}

| Query | Before VACUUM | After VACUUM |
|---|---|---|
| `count(*)` of all books | 90 ms | 46 ms |
| `count(*)` `archived` | 257 ms | **6.9 ms** |
| `count(*)` `available` | 350 ms | **33 ms** |

The plan changed to a **Parallel Index Only Scan** with **`Heap Fetches: 0`**. PostgreSQL counted the rows from the index alone and never visited the table, which made the `available` count about **11 times faster**.

That speed depends on the visibility map staying up to date, and normal writes clear it. I updated **25,000 rows** (`id % 200 = 0`, 0.5% of the table). Because they were spread out, those updates touched **20% of the pages**: the `pg_visibility` extension showed 99,994 of 125,619 pages still all-visible. The plan was still an index-only scan, but now with hundreds of thousands of heap fetches, and the count went from **33 ms to 63 ms**. It stays that way until VACUUM runs again.

On a real table, autovacuum decides when that happens. A table that gets a steady stream of updates spread across it will always have some pages that aren't all-visible, so its count will sit somewhere between these numbers. A long-running transaction can also stop VACUUM from marking pages at all (see [long transactions block VACUUM](/tech/long-transactions-block-vacuum/)).

> [!NOTE] Why the page was already fast
> The page of 20 took 0.6 ms even before VACUUM. It reads 20 rows, so visiting the table for each one costs very little. The visibility map only makes a big difference when a query touches a lot of rows, and a count of most of a table is exactly that.

## 3. Asking the planner instead of counting

If the number only needs to be roughly right ("about 3.5 million books"), PostgreSQL already keeps an estimate.

For the **whole table**, `pg_class.reltuples` holds the row count from the last VACUUM or ANALYZE:

```sql
select reltuples::bigint from pg_class where relname = 'books';
```

It returned **5,000,168** for the 5,000,000-row table, in **0.5 ms**.

For a **filter**, you can run `EXPLAIN` and read the planner's row estimate from the top line of the plan. Here's how close it got:

| Filter | Planner's estimate | Real count |
|---|---|---|
| `status = 'available'` | 3,489,784 | 3,500,000 |
| `title like 'Book 12%'` | 101,013 | 111,111 |
| `status = 'available' and category = 7` | **73,053** | **0** |
| `status = 'sold_out' and category = 7` | **21,252** | **100,000** |

With one column, it was within 0.3%. With the two related columns it was badly wrong, in both directions. By default the planner assumes columns are **independent**: it multiplies 70% by 2% and expects 1.4% of the table. It has no way of knowing that category 7 is never `available`.

**Extended statistics** fix that particular case. After this and another `ANALYZE`:

```sql
create statistics books_st_cat (dependencies, mcv) on status, category from books;
```

the estimates became **1** (real: 0) and **102,164** (real: 100,000). But you have to know which columns are related and create statistics for each group, and an estimate is only as fresh as the last ANALYZE. It's fine for "about 3.5 million results", and wrong for anything someone will check, like the number of items in a report.

## 4. Counting only up to a limit

Many list pages don't need the exact total. "1,000+ results" is enough to say there are more pages. You can count up to a limit by putting the limit in a subquery:

```sql
select count(*) from (
  select 1 from books where status = 'available' limit 1001
) t;
```

If it returns 1,001, show "1,000+".

| Filter | Full count | Count up to 1,001 |
|---|---|---|
| `status = 'available'` (3,500,000 rows) | 33 ms | **0.6 ms** |
| `status = 'sold_out' and category = 7` (100,000 rows) | 136 ms | **4.8 ms** |
| `status = 'available' and category = 7` (**0 rows**) | 198 ms | **392 ms** |

When there are plenty of matches, the query stops after 1,001 and costs about as much as the page itself. When **nothing matches**, there's nothing to stop at: it searched the whole table for rows that weren't there, and in my run it was about **twice as slow as the full count**. (I didn't dig into which plan it used.) The two `category = 7` rows were measured after VACUUM, with no index on `category`.

So a capped count protects the common case, where a search returns lots of results. It doesn't protect searches that return few or none. Those need an index that fits the filter, just like any other query.

## The results

| What I measured | Result |
|---|---|
| Page of 20 rows | **0.6 ms** |
| Count of 3.5 M matching rows, never vacuumed | **350 ms** |
| Same count after VACUUM (index-only scan) | **33 ms** |
| Same count after updating 0.5% of rows | **63 ms** |
| Whole-table estimate from `pg_class` | **0.5 ms**, off by 168 rows |
| Planner estimate, two related columns | **73,053** for a real count of **0** |
| Count capped at 1,001, many matches | **0.6 ms** |
| Count capped at 1,001, no matches | **392 ms** (full count: 198 ms) |

## What I'd do

- **Ask whether the page needs a total at all.** "Next page" only needs to know if there's one more row: fetch 21 rows and show 20. In Spring Data, that's what returning a `Slice<T>` instead of a `Page<T>` does. A `Page` runs an extra count query to fill in the total.
- **If it needs "lots", cap the count**: count up to 1,001 and show "1,000+".
- **If "roughly" is fine, use the estimate**: `pg_class.reltuples` for a whole table, or the `EXPLAIN` row estimate for a filter. Create extended statistics for columns you know are related.
- **If it must be exact and fast**, keep it somewhere else: a counter table updated in the same transaction as the rows, or a number calculated every few minutes. Both have costs of their own (a counter row many transactions update at once can turn into a lock everyone waits for), which I didn't measure here.
- **Don't judge a count's speed on a freshly loaded table.** Check `relallvisible` against `relpages` in `pg_class`. If most pages aren't all-visible, the count is doing a lot more work than it will after VACUUM.

> [!NOTE] Not measured
> I didn't test a table that doesn't fit in memory, a count running while other queries compete for the same disk and CPU, counter tables or triggers, or how long autovacuum takes to mark pages all-visible again on a real workload. All timings come from a single local machine with the data cached, so the gaps between them matter more than the exact milliseconds.

## The checklist

- [ ] Does this list page really need an exact total, or would "next page" or "1,000+" do?
- [ ] If it uses Spring Data `Page<T>`, would `Slice<T>` be enough?
- [ ] Is the count timed on data that has been vacuumed, like production?
- [ ] For estimates on several columns, are related columns covered by `CREATE STATISTICS`?
- [ ] Do searches that return **no** results have an index, so they don't scan the whole table?

Related: deep pages have their own cost on top of the count, in [offset pagination on deep pages](/tech/offset-pagination-deep-pages/). And when the planner picks a full scan you didn't expect, [why PostgreSQL ignores your index](/tech/postgres-ignores-your-index/) is the next stop.
