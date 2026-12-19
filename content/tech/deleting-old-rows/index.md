---
title: "I Deleted Half the Table and Got 0 MB Back: Removing Old Rows in PostgreSQL, Measured"
date: 2026-12-19T00:06:00Z
draft: false
slug: deleting-old-rows
description: "I removed six months of data, 5.2 million of 10 million rows, from a PostgreSQL 18 table in three ways. One DELETE took 5.8 s and wrote 740 MB of WAL. Right after it, a query that took 0.7 ms took 1.4 seconds once, then about 19 ms until VACUUM. After VACUUM the table was still the same size on disk. Deleting in batches avoided one long transaction. Dropping monthly partitions took 19 ms, wrote 184 kB of WAL and freed the disk space right away, but it had to wait for every open transaction on the table, and queries waited behind it."
topics: ["databases", "performance"]
tags: ["postgresql", "delete", "vacuum", "partitioning", "locks"]
related: ["long-transactions-block-vacuum", "migrations-that-lock-production", "count-star-is-slow"]
tested_with: ["PostgreSQL 18"]
results:
  - value: "0 MB"
    label: "disk space returned after DELETE + VACUUM of half the table"
  - value: "0.7 ms → 1.4 s"
    label: "min(viewed_at), right after the DELETE"
  - value: "19 ms"
    label: "dropping six monthly partitions (184 kB of WAL)"
---

> **TL;DR:** I removed six months of data (**5.2 million** of 10 million rows) from a PostgreSQL 18 table in three ways. **One `DELETE`** took **5.8 s** and wrote **740 MB** of WAL. Straight afterwards, `select min(viewed_at)`, which had taken **0.7 ms**, took **1.4 seconds** on its first run and about **19 ms** after that, until VACUUM ran. **VACUUM** made it fast again, but the table was **exactly the same size on disk**: 52% of it was now empty space that only new rows can use. **Deleting in batches** of 10,000 took 8.6 s in total, with no transaction longer than **27 ms**. **Dropping six monthly partitions** took **19 ms**, wrote **184 kB** of WAL and gave **792 MB** back to the disk at once. The catch: dropping a partition has to wait for every open transaction that touched the table, and while it waits, **new queries on the table wait behind it**.

Most tables that grow forever eventually get a cleanup job: delete page views older than six months, logs older than 90 days, expired sessions. The first version is usually one `DELETE ... WHERE created_at < ...`. It works, and the job reports success. What it does to the table, the disk and the queries that run right after it is less obvious.

## The setup

- **PostgreSQL 18**, local, `shared_buffers = 512MB`, `max_wal_size = 8GB`. Nothing else was running.
- A `page_views` table: `id`, `book_id`, `viewed_at` and a 32-character `session`. **10,000,000 rows**, one every 3 seconds from January 1 to mid-December 2026.
- Indexes: primary key, `viewed_at` and `book_id`. **1,396 MB** in total, of which the table itself was 888 MB.
- The cleanup: remove everything before **July 1**, which is **5,212,799 rows** (52%).
- Autovacuum was off for the table, so I could see each step separately. A checkpoint ran before each delete, so the WAL numbers include the full-page images a real system would write after a checkpoint.
- Query timings are the median of 5 runs unless noted.

## 1. One big DELETE

```sql
delete from page_views where viewed_at < '2026-07-01';
```

| | Result |
|---|---|
| Time | **5.8 s** |
| WAL written | **740 MB** |
| Table + indexes afterwards | 1,396 MB (unchanged) |
| Dead rows | 5,212,799 |

In PostgreSQL, `DELETE` doesn't remove rows. It marks them as deleted by this transaction, because other transactions may still need to see them. The rows, and their entries in every index, stay where they are until VACUUM cleans them up. The 740 MB of WAL is what goes to replicas and backups for that marking.

It's also **one transaction**. For those 5.8 seconds it held a lock on 5.2 million rows. On a real table, that's much longer, and a long transaction stops VACUUM from cleaning up anything newer than it, on every table (see [long transactions block VACUUM](/tech/long-transactions-block-vacuum/)).

### The query that got slower

A dashboard asks "since when do we have data?":

```sql
select min(viewed_at) from page_views;
```

{{< bars title="select min(viewed_at), before and after deleting the old rows" unit=" ms" >}}
before DELETE | 0.7
first run after DELETE | 1399
later runs, before VACUUM | 19
after VACUUM | 0.6
{{< /bars >}}

Before the delete, PostgreSQL read the first entry of the `viewed_at` index and was done. After it, the first **5.2 million** entries in that index pointed to deleted rows. PostgreSQL had to check each of them, and skip it, before finding the first live one. The first run took **1.4 seconds**.

Later runs were faster (18–28 ms). Most likely the first run marked those index entries as dead as it went (PostgreSQL does this when an index scan finds a row that no one can see any more), so later scans could skip them without checking the table. They still had to walk past them: `EXPLAIN (ANALYZE, BUFFERS)` showed **14,247 index pages** read to return one row. Only VACUUM removed the entries, which brought the query back to **0.6 ms**.

Any query that reads an index from the deleted end has the same problem: `order by viewed_at limit 20`, "oldest unprocessed row", the next batch of a cleanup job. Until VACUUM runs, every one of them steps over the deleted rows first.

## 2. VACUUM: fast again, but not smaller

```sql
vacuum page_views;   -- 0.54 s, 183 MB of WAL
```

| | Before DELETE | After DELETE + VACUUM |
|---|---|---|
| Table + indexes | 1,396 MB | **1,396 MB** |
| Table | 888 MB | **888 MB** |
| Free space in the table (`pgstattuple`) | | **52.4%** |

VACUUM removed the dead rows and their index entries, and the space they used is now free **inside** the files. It isn't returned to the operating system (except for completely empty pages at the very end of the table, and here the deleted rows were spread through the first half). I inserted 100,000 new rows afterwards and the table stayed at 888 MB: new rows reuse the free space.

That's fine if the table keeps growing at the same rate, because the space gets reused. It's not fine if the point of the cleanup was to free disk space. Getting it back needs `VACUUM FULL` or a tool like pg_repack, which rewrite the whole table. `VACUUM FULL` locks the table against reads and writes while it runs.

## 3. Deleting in batches

The usual fix for the long transaction is to delete in small batches, each in its own transaction:

```sql
delete from page_views
where id in (select id from page_views where viewed_at < '2026-07-01' limit 10000);
-- repeat, committing after each one, until 0 rows
```

| | One DELETE | Batches of 10,000 |
|---|---|---|
| Transactions | 1 | **522** |
| Total time | 5.8 s | 8.6 s |
| Longest transaction | 5.8 s | **27 ms** |
| WAL written | 740 MB | 854 MB |

Batching took a bit longer and wrote a bit more WAL, but no transaction held anything for more than 27 ms, so VACUUM and other work could run in between. In this run, batches didn't get slower as the job went on: the first took 23 ms and the last 13 ms.

Batching doesn't change what's left afterwards. The rows are still dead until VACUUM runs, and the table is still the same size once it has run. Reading from the deleted end of the index has the same cost, so the earlier warning applies to the batch query itself too.

## 4. Dropping partitions

The other approach is to plan for deletion when creating the table: **partition by month**, and remove a month by dropping its partition.

```sql
create table pv_part (...) partition by range (viewed_at);
create table pv_2026_01 partition of pv_part
  for values from ('2026-01-01') to ('2026-02-01');
-- ... one per month, same data and indexes as before
```

```sql
drop table pv_2026_01, pv_2026_02, pv_2026_03, pv_2026_04, pv_2026_05, pv_2026_06;
```

| | One DELETE + VACUUM | Drop 6 partitions |
|---|---|---|
| Time | 5.8 s + 0.54 s | **19 ms** |
| WAL written | 740 MB + 183 MB | **184 kB** |
| Disk space afterwards | 1,396 MB (unchanged) | 1,522 MB → **730 MB** |
| Dead rows left behind | 5.2 million, until VACUUM | **none** |

Dropping a partition deletes its files, so there's nothing to vacuum, almost nothing to write to the WAL, and the space goes straight back to the disk. `min(viewed_at)` was **1.2 ms** right afterwards, with no slow first run.

Partitioning has costs of its own. The primary key has to include the partition column (`primary key (id, viewed_at)`), so `id` alone is no longer guaranteed unique across the whole table. Queries that don't filter on `viewed_at` check every partition: `min(viewed_at)` took **1.9 ms** on the 12-partition table, against 0.7 ms on the normal one. And someone has to create next month's partition before data for it arrives.

### Dropping has to wait for everyone else

`DROP TABLE` on a partition needs an exclusive lock, which it can't get while any transaction is still using the partitioned table. I left a transaction open after a normal `select` on `pv_part` and tried to drop a partition:

| Command, with another transaction open | Result |
|---|---|
| `drop table pv_2026_07` with `lock_timeout = '2s'` | **failed** at 2.0 s: `canceling statement due to lock timeout` |
| `alter table pv_part detach partition pv_2026_07 concurrently` with `lock_timeout = '2s'` | **failed** at 2.0 s, and left the partition **"pending detach"** |
| `drop table pv_2026_08`, no lock timeout | waited **8.0 s**, until the other transaction ended |
| A new `select` on `pv_part` while that `DROP` was waiting | **blocked**, cancelled by a 3 s `statement_timeout` |

The last row is the dangerous one. A `DROP` waiting for its lock sits in the lock queue, and new queries that need the table **queue behind it**. A single slow transaction plus a cleanup job without a lock timeout means the whole table stops answering until that transaction ends. It's the same problem as [migrations that lock production](/tech/migrations-that-lock-production/).

`DETACH PARTITION ... CONCURRENTLY` (PostgreSQL 14+) is meant to avoid the strong lock, but it still waits for transactions that are using the table to finish. When it timed out, it left the partition half detached. Any later `DETACH` failed with `partition "pv_2026_07" already pending detach`, until I ran:

```sql
alter table pv_part detach partition pv_2026_07 finalize;   -- 1.3 ms, once the other transaction had ended
```

So: a cleanup job that drops partitions needs a **`lock_timeout`** and a retry, and if it uses `DETACH CONCURRENTLY` it has to deal with a detach left pending.

## The results

| What I measured | Result |
|---|---|
| One `DELETE` of 5.2 M rows | **5.8 s**, **740 MB** WAL |
| `min(viewed_at)` right after it | **1.4 s** once, then ~19 ms (was 0.7 ms) |
| VACUUM | 0.54 s; size on disk **unchanged**, 52% free inside |
| Batches of 10,000 | 522 transactions, 8.6 s, longest **27 ms** |
| Drop 6 monthly partitions | **19 ms**, **184 kB** WAL, **792 MB** freed |
| Drop partition with an open transaction | waited for it, and **new queries waited behind** |
| `DETACH CONCURRENTLY` hitting `lock_timeout` | partition left **pending detach** until `FINALIZE` |

## What I'd do

- **For a table that will always need old data removed** (logs, events, page views, audit rows), partition it by time from the start. Removing a month is then nearly free.
- **Drop partitions with a `lock_timeout`** of a second or two, and retry later if it fails, so a long transaction can't make the table stop answering.
- **Without partitions, delete in batches** with a commit after each one, and run VACUUM (or check that autovacuum keeps up) while the job runs and after it ends.
- **Expect queries that read from the deleted end to be slow** until VACUUM has run. That includes the cleanup job's own query.
- **Don't expect disk space back from `DELETE`.** If you need it, plan a `VACUUM FULL` or pg_repack, and know that `VACUUM FULL` locks the table.

> [!NOTE] Not measured
> I didn't test autovacuum's own timing, deleting by primary key ranges instead of `limit`, `TRUNCATE` on a partition, pg_repack, replicas applying the WAL, or the cost of having hundreds of partitions. Everything ran on one machine with the data in memory and nothing else competing for it, so on a real server every number here gets larger, especially the 1.4 s first query.

## The checklist

- [ ] Does each table that grows forever have a cleanup plan: partitions, or a batched delete?
- [ ] Does the cleanup job set a `lock_timeout`?
- [ ] Is VACUUM keeping up after big deletes (`n_dead_tup` in `pg_stat_user_tables`)?
- [ ] Do any queries read from the oldest end of an index, and are they timed right after a cleanup?
- [ ] If the goal is disk space, is there a plan to actually get it back?

Related: a long transaction that stops VACUUM cleaning up is covered in [long transactions block VACUUM](/tech/long-transactions-block-vacuum/), and counts on a table full of dead rows in [why COUNT(*) is slow](/tech/count-star-is-slow/).
