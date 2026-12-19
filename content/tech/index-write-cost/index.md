---
title: "Every Index Has a Price: Inserts, Updates and HOT in PostgreSQL, Measured"
date: 2026-12-19T00:11:00Z
draft: false
slug: index-write-cost
description: "I inserted a million books into PostgreSQL 18 with 1 to 9 indexes. With 9, inserts took 4.3 times as long and wrote 4.1 times as much WAL. Then I updated 100,000 rows at a time. When the changed column wasn't indexed, 81–88% of updates were HOT and touched no index at all. When it was an indexed updated_at column, 0% were, each round took 3.5 times as long, and the indexes grew 46% in three rounds."
topics: ["databases", "performance"]
tags: ["postgresql", "indexes", "hot-updates", "wal", "fillfactor"]
related: ["uuid-primary-keys", "jpa-bulk-inserts", "postgres-ignores-your-index", "postgres-text-search"]
tested_with: ["PostgreSQL 18"]
results:
  - value: "4.3×"
    label: "insert time with 9 indexes instead of 1"
  - value: "0% vs 81–88%"
    label: "HOT updates: indexed column changed vs not"
  - value: "+46%"
    label: "index size after 3 rounds of updating an indexed updated_at"
---

> **TL;DR:** On PostgreSQL 18, I inserted **1,000,000** books into a table with 1 to 9 indexes. With only the primary key, it took **2.3 s** and wrote **200 MB** of WAL. With **9 indexes**, it took **9.7 s** (**4.3×**) and wrote **817 MB** (**4.1×**). Then I updated 100,000 rows at a time, three rounds in a row. Changing a column with **no index** on it (`view_count`) became a **HOT update** for **81–88%** of rows by the third round: PostgreSQL didn't touch any of the 9 indexes. That round took about **0.6 s** and **21–26 MB** of WAL. Changing an **indexed** column (`updated_at`) was HOT for **0%**: every update added an entry to **all 9 indexes**. The third round took **2.1–2.3 s** with **81–84 MB** of WAL, and the indexes grew by **46%** in three rounds. A lower `fillfactor` made HOT updates work from the second round instead of the third.

Indexes are what make reads fast, so the usual reaction to a slow query is to add one. Each index also has to be updated on every write that touches it, and that cost is easy to miss: nothing in the query that's slow tells you about the inserts that got slower. PostgreSQL also has an optimisation, **HOT updates**, that depends on exactly which columns are indexed, and one index in the wrong place can turn it off for every update to a table.

## The setup

- **PostgreSQL 18**, local, `shared_buffers = 512MB`, `max_wal_size = 8GB`. Nothing else was running.
- A `books` table: `id`, `title`, `author_id`, `category`, `isbn`, `published_at`, `stock`, `view_count`, `updated_at`. One million rows, inserted in `id` order, with the other columns in no particular order, as they would be in real data.
- Up to 9 indexes, added in this order: primary key, `title`, `author_id`, unique `isbn`, `(category, published_at)`, `published_at`, `updated_at`, `category`, `stock`.
- Autovacuum was off for the table, and a checkpoint ran before each test, so the WAL numbers include the full-page images a real system writes after a checkpoint.

## 1. Inserts: each index adds its own cost

One `INSERT ... SELECT` of 1,000,000 rows, 3 runs for each number of indexes (median shown):

{{< bars title="Inserting 1,000,000 rows, by number of indexes" unit=" s" >}}
1 (primary key) | 2.26
2 | 2.96
3 | 3.73
5 | 5.82
7 | 8.44
9 | 9.75
{{< /bars >}}

| Indexes | Time (median of 3) | WAL written | Table + indexes |
|---|---|---|---|
| 1 (primary key) | **2.26 s** | 200 MB | 132 MB |
| 2 (+ `title`) | 2.96 s | 322 MB | 214 MB |
| 3 (+ `author_id`) | 3.73 s | 391 MB | 223 MB |
| 5 (+ unique `isbn`, `(category, published_at)`) | 5.82 s | 554 MB | 274 MB |
| 7 (+ `published_at`, `updated_at`) | 8.44 s | 693 MB | 296 MB |
| 9 (+ `category`, `stock`) | **9.75 s** | **817 MB** | 309 MB |

Each index added roughly **0.6–1.3 seconds** and 60–120 MB of WAL per million rows. The `title` index alone added 82 MB on disk, because it stores a copy of every title.

The primary key is cheap because new ids arrive in order: each one goes at the end of the index. The other columns arrive in random order, so each insert lands somewhere in the middle of each index, on a page that has to be found, changed and written to the WAL.

## 2. Updates: HOT, or every index

When PostgreSQL updates a row, it writes a new version of the whole row. Normally every index then needs a new entry pointing at the new version, even indexes on columns that didn't change.

A **HOT update** (heap-only tuple) avoids that. If **none of the indexed columns changed**, and the new version fits on the **same page** as the old one, PostgreSQL links the old version to the new one and leaves every index alone. Two conditions, and the first one depends only on which columns you index.

The test: update 100,000 rows (every 10th one) three times, a different 10% each round, on the table with all 9 indexes. Once changing `view_count`, which has no index, and once changing `updated_at`, which has one:

```sql
update books set view_count = view_count + 1 where id % 10 = 1;               -- not indexed
update books set updated_at = updated_at + interval '1 second' where id % 10 = 1;  -- indexed
```

| fillfactor 100 (the default) | Round 1 | Round 2 | Round 3 |
|---|---|---|---|
| `view_count`: HOT updates | 0% | 0% | **81%** |
| `updated_at`: HOT updates | 0% | 0% | **0%** |

| fillfactor 90 | Round 1 | Round 2 | Round 3 |
|---|---|---|---|
| `view_count`: HOT updates | 11% | **97%** | **88%** |
| `updated_at`: HOT updates | 0% | 0% | **0%** |

**The indexed column never got a HOT update**, in any round, at any fillfactor. Each of those 300,000 updates added a new entry to all 9 indexes.

**The non-indexed column did, once there was room.** A freshly loaded table has full pages, so the first updates at the default fillfactor had nowhere to put the new version on the same page, and weren't HOT. Those first updates left dead row versions behind. Later updates that visited the same pages could clean those up and reuse the space (PostgreSQL does this on the page when it needs room, without waiting for VACUUM). By round 3, 81% were HOT. With `fillfactor = 90`, every page started with 10% free space, so HOT updates took over a round earlier.

### What that costs

Round 3 is the fairest comparison: by then both tests had already touched the same pages since the last checkpoint.

{{< bars title="Round 3: updating 100,000 rows, fillfactor 100" unit=" ms" >}}
view_count (not indexed, 81% HOT) | 661
updated_at (indexed, 0% HOT) | 2346
{{< /bars >}}

| Round 3 | Time | WAL | HOT |
|---|---|---|---|
| `view_count`, fillfactor 100 | **661 ms** | 26 MB | 81% |
| `updated_at`, fillfactor 100 | **2,346 ms** | 81 MB | 0% |
| `view_count`, fillfactor 90 | **615 ms** | 21 MB | 88% |
| `updated_at`, fillfactor 90 | **2,109 ms** | 84 MB | 0% |

Updating the indexed column took about **3.5 times as long** and wrote **3 to 4 times as much WAL**.

The indexes grew too. With fillfactor 90, from the freshly loaded table to after three rounds:

| Column updated | Index size before | After 3 rounds |
|---|---|---|
| `view_count` (not indexed) | 142 MB | 147 MB (**+4%**) |
| `updated_at` (indexed) | 142 MB | 207 MB (**+46%**) |

The old index entries stay until VACUUM removes them, and the indexes don't shrink after that either. New entries reuse the space.

> [!NOTE] Why `updated_at` is the classic case
> An indexed `updated_at` is very common: "give me everything changed since..." for syncing, exports and caches. It's also the one column that changes on **every** update, by definition. Indexing it guarantees that no update to the table is ever HOT, even one that only changes a counter. If you need that index, it may be worth it. Just know that it costs on every write to the table, not only when the column matters.

## The results

| What I measured | Result |
|---|---|
| Insert 1 M rows, 1 vs 9 indexes | **2.26 s vs 9.75 s**, 200 MB vs 817 MB WAL |
| Cost of each extra index per million rows | about **0.6–1.3 s** and 60–120 MB WAL |
| HOT updates, non-indexed column, round 3 | **81%** (fillfactor 100), **88%** (90) |
| HOT updates, indexed column, any round | **0%** |
| Round 3, non-indexed vs indexed column | **~0.6 s vs 2.1–2.3 s**, 21–26 MB vs 81–84 MB WAL |
| Index growth after 3 rounds, fillfactor 90 | **+4%** vs **+46%** |
| Lower fillfactor | HOT from round 2 instead of round 3 |

## What I'd do

- **Look for indexes nobody uses.** `pg_stat_user_indexes` has an `idx_scan` count for each index. An index with zero scans since the last statistics reset costs on every write and helps no reads. Check every instance, including replicas, before dropping one.
- **Think twice before indexing a column that changes on every update**, like `updated_at`, a status that moves often, or a counter. It turns off HOT updates for the whole table.
- **Prefer one well-chosen multi-column index** over several single-column ones that each answer part of a query.
- **For tables with frequent updates of non-indexed columns**, a `fillfactor` of 80–90 leaves room for HOT updates from the start. It makes the table that much bigger (here 123 MB instead of 111 MB for the table itself), so use it where updates are frequent, not everywhere.
- **Watch `n_tup_hot_upd` against `n_tup_upd`** in `pg_stat_user_tables`. A low share on a table that's updated a lot is worth a look.
- **For big loads, consider creating secondary indexes after the data**, when the table can be taken offline for it. Building an index once is usually cheaper than updating it a million times (I didn't measure that here).

> [!NOTE] Not measured
> I didn't test concurrent writers, inserts from an application through JDBC (see [bulk inserts with JPA](/tech/jpa-bulk-inserts/)), GIN or other index types, partial indexes, autovacuum's effect on HOT over a longer period, or `CREATE INDEX` after loading. Rounds 1 and 2 of the update tests include a lot of WAL from touching pages for the first time after a checkpoint, which is why I compared round 3. Everything ran on one local machine with the data in memory.

## The checklist

- [ ] Does every index on the busiest tables have a query that needs it, and scans that prove it?
- [ ] Is any frequently updated column indexed, and is that index worth turning off HOT updates?
- [ ] What share of updates are HOT on the tables that get the most updates?
- [ ] Are there several single-column indexes that one multi-column index could replace?
- [ ] For big imports, are secondary indexes created before or after the data?

Related: random UUID keys make the primary key itself behave like the random indexes above, in [UUID primary keys](/tech/uuid-primary-keys/). Indexes that exist but aren't used by a query are in [why PostgreSQL ignores your index](/tech/postgres-ignores-your-index/).
