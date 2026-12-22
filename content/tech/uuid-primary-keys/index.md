---
title: "Random UUID Primary Keys: 90× Slower to Read Recent Rows, and What UUIDv7 Changes"
date: 2026-12-16T00:04:00Z
draft: false
slug: uuid-primary-keys
description: "I inserted 5 million rows into PostgreSQL 18 with bigint, random UUID (v4) and time-ordered UUID (v7) primary keys, with a 64 MB cache. Random UUIDs read 1.5 million index pages during the inserts, left the index 71% full and 27% bigger than with v7, and made reading the 10,000 newest rows take 841 ms instead of 9 ms. UUIDv7 behaved almost like bigint, apart from its size."
topics: ["databases", "performance"]
tags: ["postgresql", "uuid", "indexes", "primary-keys", "btree"]
related: ["jpa-bulk-inserts", "postgres-ignores-your-index", "where-in-thousands-of-ids", "index-write-cost", "postgres-sequence-gaps"]
tested_with: ["PostgreSQL 18"]
results:
  - value: "841 ms vs 9 ms"
    label: "to read the 10,000 newest rows, UUIDv4 vs UUIDv7"
  - value: "1.5 million"
    label: "index pages read during inserts with random UUIDs, vs 1"
  - value: "71% vs 90%"
    label: "index pages filled, UUIDv4 vs UUIDv7 and bigint"
---

> **TL;DR:** I inserted **5 million rows** into three PostgreSQL 18 tables that differ only in the primary key: **`bigint`**, **random UUID** (`gen_random_uuid()`, version 4) and **time-ordered UUID** (`uuidv7()`, new in PostgreSQL 18), with a **64 MB** cache so the indexes outgrow it quickly. With random UUIDs, inserts slowed down as the index grew, PostgreSQL read **1.5 million index pages** from outside its cache (against **1** for the others), the index ended **71% full** instead of 90% and **27% bigger** than with UUIDv7, and **reading back the 10,000 newest rows** took **841 ms** instead of **9 ms**. UUIDv7 behaved almost like `bigint`, apart from being twice the size per key. Generating either kind of UUID cost about **0.2 µs**.

UUID primary keys are popular for good reasons: they can be generated anywhere (in the app, offline, in another service) without asking the database, they don't reveal how many orders you have, and they're unique across tables and systems. The usual warning is that they're "bad for indexes". I wanted to see how bad, and whether the newer, time-ordered UUIDs fix it.

## The setup

- **PostgreSQL 18**, on a laptop SSD, with `shared_buffers` (PostgreSQL's own cache) set to **64 MB**. A production database has a much bigger cache and a much bigger table; the small cache makes the same thing happen at 5 million rows instead of hundreds of millions.
- Three tables, identical apart from the key:

```sql
create table k_bigint (id bigint generated always as identity primary key, title text, created_at timestamptz default now());
create table k_uuid4  (id uuid default gen_random_uuid() primary key, title text, created_at timestamptz default now());
create table k_uuid7  (id uuid default uuidv7() primary key, title text, created_at timestamptz default now());
```

- **5,000,000 rows** per table, in 50 batches of 100,000, one table at a time, after a checkpoint.

The difference between the two UUIDs: a **v4** UUID is 122 random bits, so each new key lands at a random place in the index. A **v7** UUID starts with the current time in milliseconds, followed by random bits, so new keys are always near the end of the index, like an increasing `bigint`.

## 1. Inserts: random keys slowed down as the index grew

| Key | First batch | Batch 20 | Batch 50 | **All 5M rows** |
|---|---:|---:|---:|---:|
| bigint | 173 ms | 160 ms | 208 ms | **9 s** |
| UUIDv7 | 234 ms | 417 ms | 387 ms | **20 s** |
| **UUIDv4** | 230 ms | 370 ms | **882 ms** (one batch: 1,288 ms) | **28 s** |

{{< bars title="Time to insert 5 million rows" unit=" s" >}}
bigint | 9
UUIDv7 | 20
UUIDv4 | 28
{{< /bars >}}

`bigint` and UUIDv7 stayed roughly flat once they got going. UUIDv4 got slower as the index grew past the cache: by the last batches, inserting 100,000 rows took **3.8×** as long as the first batch.

UUIDv7 was more than twice as slow as `bigint` here. Generating the UUIDs wasn't the reason (more on that below), and I didn't dig into where the rest of the difference comes from; the bigger keys make a bigger index and more WAL, which is part of it.

## 2. Why: every insert touches a random index page

| Key | Index size | Pages filled | Index pages read from outside the cache | WAL written |
|---|---:|---:|---:|---:|
| bigint | 107 MB | 90% | **1** | 752 MB |
| UUIDv7 | 150 MB | 90% | **1** | 819 MB |
| **UUIDv4** | **191 MB** | **71%** | **1,565,305** | **968 MB** |

With increasing keys, every insert goes to the last page of the index, which is always in the cache. When it's full, PostgreSQL starts a new one and the old one is never touched again: pages stay **90%** full (the default fill factor for indexes), and the whole insert run read the index from outside the cache **once**.

With random keys, each insert goes to a random page among all of them. Once the index is bigger than the cache, most of those pages aren't in it, so PostgreSQL reads them in, **1.5 million times** for 5 million inserts. Full pages split in half wherever the new key lands, leaving half-empty pages all over the index: **71%** full on average, which made it **27% bigger** than the UUIDv7 index with the same keys and the same number of rows.

The WAL (the log PostgreSQL writes for every change, also used for replicas and backups) was **18% bigger** than with UUIDv7. After each checkpoint, the first change to any page writes the whole page to the WAL, and random inserts change far more distinct pages.

UUIDs are 16 bytes against 8 for a `bigint`, which is why the UUIDv7 index is still **40% bigger** than the `bigint` one with the same, perfect, fill.

## 3. Reading recent rows: 841 ms instead of 9 ms

Most applications read new data far more often than old data: today's orders, the latest messages, the job someone just created. I looked up the **10,000 rows inserted last**, by id, after restarting PostgreSQL (so its own cache was empty, though the operating system's file cache wasn't):

| Key | Time | Pages read from outside the cache |
|---|---:|---:|
| bigint | **6.8 ms** | 156 |
| UUIDv7 | **9.3 ms** | 185 |
| **UUIDv4** | **841 ms** | **8,387** |

With `bigint` and UUIDv7, the newest rows are next to each other at the end of the index, so 10,000 of them fit in a few hundred pages that are read once. With UUIDv4, they're spread across the whole index, so reading them means reading pages from everywhere: **45× more page reads**, and **90× slower** than with UUIDv7.

On a real system with a big cache, the newest part of a `bigint` or UUIDv7 index stays in memory almost for free. With random UUIDs, the whole index has to fit in memory for the same speed.

## 4. Generating UUIDs is cheap

| Expression, 5 million times | Time |
|---|---:|
| Just counting rows | 562 ms |
| `gen_random_uuid()` (v4) | 1,634 ms |
| `uuidv7()` | 1,619 ms |

About **0.2 µs** per UUID, the same for both versions. The cost of UUIDs is where they land in the index, not creating them.

## Using UUIDv7 from Java

- PostgreSQL 18 has `uuidv7()` built in, so `default uuidv7()` on the column is the simplest way.
- Java's `UUID.randomUUID()` creates **version 4**: the random kind. The JDK has no UUIDv7 generator, so generating them in the application needs a library or a few lines of code that follow the standard (RFC 9562).
- `java.util.UUID` stores and compares v7 values fine; it's just 128 bits.

One trade-off to know: a UUIDv7 contains the time it was created, to the millisecond, and anyone who sees the id can read it. That's usually fine, but it matters if ids are public and creation times shouldn't be.

> [!NOTE] Not measured
> I didn't test a production-sized cache and table, mixed reads and writes at the same time, replicas, `uuid` stored as text (which is much bigger and slower to compare), foreign keys pointing at UUID columns (every one of them carries the 16 bytes too), or other databases. MySQL's InnoDB stores the table itself in primary key order, so random keys there affect the table as well as the index.

## The results

| What | bigint | UUIDv7 | UUIDv4 |
|---|---:|---:|---:|
| Insert 5M rows | 9 s | 20 s | **28 s** |
| Last batch vs first | 1.2× | 1.7× | **3.8×** |
| Index size | 107 MB | 150 MB | **191 MB** |
| Index pages filled | 90% | 90% | **71%** |
| Index pages read during inserts | 1 | 1 | **1,565,305** |
| WAL written | 752 MB | 819 MB | **968 MB** |
| Read the 10,000 newest rows | 6.8 ms | 9.3 ms | **841 ms** |

## The checklist

- [ ] New tables with UUID keys use time-ordered UUIDs (v7), not random ones (v4)
- [ ] `UUID.randomUUID()` isn't used for primary keys of large, growing tables
- [ ] UUIDs are stored as `uuid`, not `text` or `varchar`
- [ ] Existing tables with random UUID keys have an index that fits in memory, or are planned for
- [ ] If ids are public, it's fine that a UUIDv7 reveals when the row was created
- [ ] A `bigint` is still the smallest and fastest choice when ids don't need to be generated outside the database
