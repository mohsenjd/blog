---
title: "One Idle Transaction Grew a 10,000-Row Table to 166 MB"
date: 2026-12-13T00:09:00Z
draft: false
slug: long-transactions-block-vacuum
description: "An idle transaction that had read from one table stopped VACUUM from cleaning up a different, busy table. In two minutes, 10,000 rows took 166 MB, 3.3 million dead rows piled up, writes halved and full scans got more than 100 times slower. VACUUM fixed nothing until the transaction ended, and the table stayed 166 MB afterwards. Which transactions do this, which don't, and the two settings that end them."
topics: ["databases"]
tags: ["postgresql", "vacuum", "transactions", "performance", "jdbc"]
related: ["reading-big-tables-out-of-memory", "transactional-surprises", "migrations-that-lock-production", "postgres-job-queue-skip-locked", "database-query-timeouts", "count-star-is-slow", "deleting-old-rows"]
tested_with: ["JDK 25", "PostgreSQL 18"]
results:
  - value: "712 kB → 166 MB"
    label: "10,000-row table, 2 minutes with one idle transaction open"
  - value: "3.3 million"
    label: "dead rows VACUUM couldn't remove"
  - value: "0.3 ms → 7 ms"
    label: "full scan, even after the transaction ended"
---

> **TL;DR:** I updated a 10,000-row `stock` table as fast as 8 clients could (about 60,000 updates per second) for 2 minutes. On its own, it stayed around **1 MB**: autovacuum cleaned up the old row versions as fast as they appeared. Then I left **one transaction open, doing nothing**, in another session, after it had read from a **different table**. The `stock` table grew to **166 MB**, with **3.3 million dead rows** that `VACUUM` refused to remove, updates ran at **half the speed**, and a full scan went from 0.3 ms to as much as **196 ms**. A READ COMMITTED transaction that had only read was harmless; one that had **written anything**, a **REPEATABLE READ** one, a **long-running query** and an **open cursor** (including a JDBC read with a fetch size) all did the same damage. A transaction in **another database** didn't. When the transaction ended, `VACUUM` removed the dead rows, but the table **stayed 166 MB** and full scans stayed about **25 times slower** until a `VACUUM FULL`. `idle_in_transaction_session_timeout` and PostgreSQL 17's `transaction_timeout` end these sessions; `statement_timeout` doesn't.

[The last post](/tech/reading-big-tables-out-of-memory/) ended with a note I hadn't measured: reading a big table inside one long transaction holds back `VACUUM`. I'd read that sentence many times without knowing what it looks like in numbers: how fast it hurts, which transactions cause it, and whether everything goes back to normal when the transaction ends. So I measured it.

## Why one transaction can matter to every table

When PostgreSQL updates a row, it doesn't overwrite it. It writes a **new version** of the row and marks the old one as replaced. The old version has to stay as long as any transaction might still need to see the data as it was before the update. Once no transaction could need it anymore, `VACUUM` (usually autovacuum, in the background) marks the space as free so new rows can reuse it.

To decide what "no transaction could need it" means, PostgreSQL looks at the **oldest snapshot** still in use in the database (the "xmin horizon"). It doesn't know which tables a transaction will read next, so one old snapshot protects old row versions in **every table**, including tables that transaction never touched.

## The setup

- **PostgreSQL 18** with its default settings, including autovacuum (it checks every minute), on an 8-core laptop.
- A `stock` table: 10,000 rows (book id, quantity, last update time), 712 kB with its primary key.
- The load: `pgbench` with **8 clients** for **2 minutes**, each updating the quantity of a random book in a loop.
- Every 20 seconds, I recorded the table size (with its index), the dead rows PostgreSQL reports, and the average time of two reads: looking up one book by its primary key, and `sum(qty)` over the whole table. The reads ran while the updates were still going, so individual numbers are noisy; the trend isn't.
- Each scenario starts with a fresh `stock` table. The only difference is what one **other** session is doing at the same time. In most of them, it has read from a separate `book` table and then does nothing.

## 1. With nothing else open: about 1 MB, the whole time

| Time | Size | Dead rows | Lookup | Full scan (`sum`) |
|---:|---:|---:|---:|---:|
| 0 s | 712 kB | 0 | 0.035 ms | 0.30 ms |
| 60 s | 1.1 MB | 9,221 | 0.052 ms | 0.50 ms |
| 120 s | 1.1 MB | 4,625 | 0.077 ms | 0.70 ms |

61,380 updates per second. About 7.4 million updates over 2 minutes, and the table grew by less than half a megabyte. Old row versions were cleaned up (by autovacuum, and by PostgreSQL pruning pages as it goes) and the space was reused. A `VACUUM` at the end removed the remaining 3,913 dead rows.

## 2. With one idle transaction open: 166 MB

In another session, I started a transaction, read from the `book` table, and left it open:

```sql
BEGIN ISOLATION LEVEL REPEATABLE READ;
SELECT count(*) FROM book;
-- ...and nothing else, for the whole test
```

`pg_stat_activity` shows it as `idle in transaction`, with a `backend_xmin`: the snapshot it's holding. Then the same load on `stock`:

| Time | Size | Dead rows | Lookup | Full scan (`sum`) |
|---:|---:|---:|---:|---:|
| 0 s | 712 kB | 0 | 0.032 ms | 0.28 ms |
| 20 s | **42 MB** | 822,296 | 0.105 ms | 9.9 ms |
| 40 s | 81 MB | 1,568,674 | 0.153 ms | 20 ms |
| 60 s | 108 MB | 2,207,056 | 0.287 ms | 33 ms |
| 80 s | 139 MB | 2,704,234 | 0.443 ms | 122 ms |
| 100 s | 159 MB | 3,107,971 | 0.549 ms | **196 ms** |
| 120 s | **166 MB** | **3,278,117** | 0.282 ms | 32 ms |

{{< bars title="Size of the 10,000-row stock table after 2 minutes of updates" unit=" MB" note="VACUUM FULL was run on the table from the long-running query scenario (179 MB before)." >}}
nothing else open | 1.1
idle REPEATABLE READ transaction | 166
*after it ended, and VACUUM | 166
after VACUUM FULL | 0.7
{{< /bars >}}

The table grew by about **1.4 MB per second**, for 10,000 live rows. Every update added a row version that nothing could remove. The primary key index grew too, from 30 pages to 3,506 (27 MB), because every new row version needs an index entry. Updates ran at **27,280 per second**, less than half the 61,380 without the open transaction. Full scans had to read every dead version to find the live ones: from 0.28 ms to between 32 and 196 ms.

A manual `VACUUM` while the transaction was still open did nothing useful:

```text
tuples: 0 removed, 3283475 remain, 3273475 are dead but not yet removable
removable cutoff: 7366268, which was 3273477 XIDs old when operation ended
```

**"Dead but not yet removable"** is the line to look for. `VACUUM` scanned all 17,753 pages and removed **0** rows, because every one of them was newer than the open transaction's snapshot. Autovacuum ran every minute during the test, and its log showed the same thing each time: `0 removed`, with up to 3.3 million rows "dead but not yet removable".

## 3. Which transactions hold it back, and which don't

I repeated the test with a different kind of session in place of the REPEATABLE READ one:

| What the other session was doing | Size after 2 min | Dead rows | Updates/s | Held back `VACUUM`? |
|---|---:|---:|---:|---|
| Nothing (baseline) | 1.1 MB | 4,625 | 61,380 | No |
| `BEGIN`, a `SELECT`, then idle (READ COMMITTED) | 1.0 MB | 3,313 | 54,140 | **No** |
| `BEGIN`, an `UPDATE` of one row, then idle (READ COMMITTED) | **169 MB** | 3,361,254 | 27,877 | **Yes** |
| `BEGIN REPEATABLE READ`, a `SELECT`, then idle | **166 MB** | 3,278,117 | 27,280 | **Yes** |
| One query running for the whole test | **179 MB** | 3,581,225 | 29,819 | **Yes** |
| REPEATABLE READ, idle, in **another database** | 1.1 MB | 4,494 | 70,516 | **No** |

The differences come from what each one holds:

- **READ COMMITTED, only reads:** each statement gets its own snapshot and releases it when the statement ends. Between statements, an idle READ COMMITTED transaction holds no snapshot at all; `pg_stat_activity` showed no `backend_xmin` for it. It still holds its locks, but it didn't hold back `VACUUM`.
- **READ COMMITTED, after a write:** the transaction now has a transaction id (`backend_xid`), and its change might still be rolled back, so the cleanup horizon can't move past it. One `UPDATE` of one row in an unrelated table was enough.
- **REPEATABLE READ (and SERIALIZABLE):** the snapshot lasts for the whole transaction, by design.
- **A long-running query:** it holds its snapshot while it runs, in any isolation level. A report that takes 20 minutes holds back cleanup for 20 minutes.
- **Another database:** each database's cleanup horizon only looks at sessions in that database (shared system catalogs aside), so a transaction in `other` didn't affect `shop`.

The case that matters most for Java code is the one from the last post: a **cursor**. I opened one and left it idle after fetching 10 rows, and separately ran a JDBC read with `setFetchSize(100)` and autocommit off that read one row and then "processed" for 8 seconds:

```text
        state        | backend_xid | backend_xmin | xmin_age |       query
---------------------+-------------+--------------+----------+--------------------
 idle in transaction |             |     32522040 |        0 | select * from book
```

Both showed `idle in transaction` with a `backend_xmin`, even in READ COMMITTED: an open cursor keeps its snapshot until it's closed. A streaming export that runs for an hour holds back cleanup for an hour, even while it's waiting on something else between fetches.

In application code, the usual sources are:

- A `@Transactional` method that does something slow (an HTTP call, a file upload, waiting on a queue) after its first write.
- A batch job or export that streams a big table in one transaction.
- A connection with autocommit off that was returned to a pool, or left open in a tool, in the middle of a transaction.
- Someone's SQL client, with `BEGIN` typed an hour ago.

## 4. Ending the transaction doesn't shrink the table

When the transaction ended, a `VACUUM` finally removed everything:

```text
tuples: 3273475 removed, 10000 remain, 0 are dead but not yet removable
```

But the table didn't get smaller:

| REPEATABLE READ scenario | Size | Full scan | Lookup |
|---|---:|---:|---:|
| Before the test | 712 kB | 0.28 ms | 0.032 ms |
| End of the test, transaction still open | 166 MB | 31 ms | 0.230 ms |
| Transaction ended, `VACUUM` | **166 MB** | **6.9 ms** | 0.042 ms |
| `VACUUM FULL`* | 680 kB | 0.42 ms | 0.034 ms |

\* I ran `VACUUM FULL` once, at the end, on the table from the long-running query scenario, which had followed the same pattern: 179 MB, and a 7.5 ms full scan after its query ended and `VACUUM` ran.

`VACUUM` marks the space as free for new rows, but it only gives space back to the operating system when the empty pages are at the very end of the table. Here, the 10,000 live rows were spread across 17,753 pages, so the file stayed 166 MB. Lookups by primary key recovered, but full scans still had to read 166 MB of mostly empty pages: about **25 times slower** than before the test, and that doesn't fix itself.

`VACUUM FULL` rewrote that 179 MB table in 36 ms and brought it back to 680 kB. It takes an `ACCESS EXCLUSIVE` lock while it runs, which blocks **all** reads and writes on the table. That was fine for a table this size on a laptop, and it's [a problem on a big, busy production table](/tech/migrations-that-lock-production/), where tools like `pg_repack` exist for exactly this.

## 5. Finding it and stopping it

This query shows the sessions that are holding back cleanup, oldest first:

```sql
SELECT pid, datname, usename, application_name, state,
       now() - xact_start AS transaction_age,
       backend_xid, backend_xmin, age(backend_xmin) AS xmin_age,
       left(query, 60) AS last_query
FROM pg_stat_activity
WHERE backend_xid IS NOT NULL OR backend_xmin IS NOT NULL
ORDER BY xact_start;
```

For an `idle in transaction` session, `query` is the **last** statement it ran, which is often the best clue to which code opened it. Setting `application_name` in each app's connection settings makes the culprit much easier to find.

Two settings end these sessions automatically. Both closed the connection in my test:

```sql
SET idle_in_transaction_session_timeout = '5s';
BEGIN ISOLATION LEVEL REPEATABLE READ;
SELECT count(*) FROM book;
-- 5 seconds later, in the server log:
-- FATAL:  terminating connection due to idle-in-transaction timeout

SET transaction_timeout = '5s';   -- PostgreSQL 17 and later
BEGIN;
SELECT pg_sleep(10);
-- FATAL:  terminating connection due to transaction timeout
```

- **`idle_in_transaction_session_timeout`** ends a session that has been idle inside a transaction for too long. It doesn't affect a long-running query.
- **`transaction_timeout`** (PostgreSQL 17+) ends a session whose transaction has been open for too long, idle or not.
- **`statement_timeout` doesn't help with idle transactions.** With `statement_timeout = '5s'`, my idle REPEATABLE READ transaction was still open after 8 seconds: it limits how long each statement runs, not the gaps between them.

They can be set for the whole server, per database, or per user (`ALTER ROLE app_user SET idle_in_transaction_session_timeout = '60s'`), so an app's role can get a strict limit while a reporting role gets a longer one. When one fires, the application sees a closed connection on its next statement, and the transaction is rolled back.

> [!NOTE] Not measured
> Other things hold back cleanup the same way, and I didn't test them: prepared transactions (`PREPARE TRANSACTION`) left behind, replication slots that nothing is reading, and read replicas with `hot_standby_feedback = on` running long queries. They don't show up as a session in `pg_stat_activity` on the primary, so check `pg_prepared_xacts` and `pg_replication_slots` too. I also didn't measure bigger tables, where the extra size and the slower scans would take longer to build up but would be much more expensive to fix.

## The results

2 minutes, 8 clients updating a 10,000-row table:

| What | Result |
|---|---|
| Nothing else open | 1.1 MB, 61,380 updates/s |
| One idle REPEATABLE READ transaction, on another table | **166 MB**, 3.3M dead rows, **27,280** updates/s |
| Idle READ COMMITTED after a `SELECT` | no effect |
| Idle READ COMMITTED after one `UPDATE` | **169 MB** |
| One long-running query | **179 MB** |
| Idle transaction in another database | no effect |
| JDBC read with a fetch size, idle between rows | holds back cleanup |
| `VACUUM` while the transaction was open | **0** rows removed |
| After the transaction ended, `VACUUM` | dead rows removed, still **166 MB**, full scan about 25× slower |
| `VACUUM FULL` | 680 kB, back to normal, table locked while it runs |

## The checklist

- [ ] `idle_in_transaction_session_timeout` is set, for the server or at least for each application's role
- [ ] On PostgreSQL 17+, `transaction_timeout` is set for roles that should never have long transactions
- [ ] Every app sets `application_name`, so a long transaction can be traced back to its code
- [ ] There's an alert on the age of the oldest transaction (`now() - xact_start`) and of the oldest `backend_xmin`
- [ ] `@Transactional` methods don't make HTTP calls or wait on anything slow after their first write
- [ ] Long exports and batch jobs read in short transactions (for example, keyset pages), not one transaction for the whole table
- [ ] Reports that need a consistent snapshot for a long time run on a replica, with its effect on the primary understood
- [ ] `VACUUM (VERBOSE)` output is checked for "dead but not yet removable" when a table grows for no clear reason
- [ ] Bloated tables are rebuilt with a tool that doesn't hold an exclusive lock for long, not `VACUUM FULL` on a busy table
