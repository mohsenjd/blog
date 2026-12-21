---
title: "WHERE id IN (...) With 65,536 Ids Fails: IN Lists, = ANY, and Chunks, Measured"
date: 2026-12-16T00:03:00Z
draft: false
slug: where-in-thousands-of-ids
description: "I looked up thousands of ids in a 1-million-row PostgreSQL table from JDBC. An IN list with 65,536 parameters failed before reaching the database. = ANY with an array handled 200,000 ids in 81 ms. Splitting into chunks of 1,000 was up to 3.7× slower and returned 18,622 duplicate rows. And 200 different list sizes left 200 prepared statements and 11 MB of memory on the database connection."
topics: ["databases", "performance"]
tags: ["postgresql", "jdbc", "sql", "prepared-statements", "hibernate"]
related: ["hibernate-n-plus-one", "postgres-ignores-your-index", "jpa-bulk-inserts", "uuid-primary-keys", "hibernate-cartesian-product", "not-in-null-trap"]
tested_with: ["JDK 25", "PostgreSQL 18", "pgjdbc 42.7"]
results:
  - value: "65,536"
    label: "ids in an IN list: the query fails"
  - value: "81 ms"
    label: "for 200,000 ids with = ANY (?)"
  - value: "18,622"
    label: "duplicate rows from splitting into chunks"
---

> **TL;DR:** "Load these ids" starts with 10 ids, and one day it's a list of 70,000 from an import or an export. I looked up ids in a **1-million-row** PostgreSQL table from JDBC. An **IN list** of `?` placeholders worked up to **65,535** ids, and with **65,536** the driver **refused to send it**. **`= ANY (?)`** with one array parameter has no such limit: **200,000 ids in 81 ms**, and it was **4 to 21% faster** than the IN list from 1,000 ids up. The usual workaround, **chunks of 1,000**, was **2.2 to 3.7× slower** than one array, and returned **18,622 duplicate rows** when the same id appeared in different chunks. And because every list size is a different SQL statement, **200 sizes** left **200 prepared statements** and **11 MB** of memory on one database connection, against **1.8 MB** with an array.

## The setup

- **PostgreSQL 18**, **JDK 25**, plain JDBC with **pgjdbc 42.7**.
- A `book` table with **1,000,000** rows and `id` as the primary key.
- Random ids between 1 and 1,000,000. Each measurement is the best of 10 runs, after 3 warm-up runs.

Three ways to send the ids:

```java
// 1. IN list: one placeholder per id
"select id, title from book where id in (?, ?, ?, ...)"

// 2. One array parameter
var p = c.prepareStatement("select id, title from book where id = any (?)");
p.setArray(1, c.createArrayOf("bigint", ids));

// 3. IN lists of at most 1,000 ids, one query per chunk
```

## 1. The limit: 65,535 parameters

| Ids | IN (?, ?, ...) | = ANY (?) | IN, chunks of 1,000 |
|---:|---:|---:|---:|
| 10 | 0.14 ms | 0.13 ms | 0.11 ms |
| 100 | 0.25 ms | 0.22 ms | 0.24 ms |
| 1,000 | 1.39 ms | 1.10 ms | 1.12 ms |
| 10,000 | 10.9 ms | 8.9 ms | 13.9 ms |
| 32,768 | 22.6 ms | 21.7 ms | 47.6 ms |
| 65,535 | 38.1 ms | 34.5 ms | 94.0 ms |
| **65,536** | **failed** | **35.2 ms** | 95.7 ms |
| **200,000** | **failed** | **80.9 ms** | **302.6 ms** |

At 65,536 ids, the driver threw an exception before anything reached the database:

```text
PreparedStatement can have at most 65,535 parameters. Please consider using
arrays, or splitting the query in several ones, or using COPY.
```

The number of parameters in PostgreSQL's protocol is a 2-byte field, so this is a hard limit, and the exact number you hit depends on your driver version. Either way, it's an error that never shows up in tests with 10 ids, and shows up the first time a real list is big enough.

## 2. `= ANY` was never slower

An array is a single parameter, whatever its size, so there's no limit on the number of ids. And at every size I tested, it was as fast as the IN list or faster, by **4 to 21%** from 1,000 ids up. PostgreSQL turns `id in (1, 2, 3)` into `id = any ('{1,2,3}')` internally anyway; with the array, the driver sends one value instead of thousands, and the server parses one parameter instead of thousands.

The difference in speed is small, so it's not a reason to rewrite working code. The missing limit is.

## 3. Chunks: slower, and duplicate rows

Splitting the list into chunks of 1,000 also avoids the limit, and is a common fix. It cost a query per chunk: **2.2 to 3.7× slower** than one array from 32,768 ids up, because each chunk is a round trip and a separate index scan.

The bigger surprise was in the row counts. With 200,000 random ids, some appear more than once:

| | Rows returned |
|---|---:|
| `= ANY (?)` | 181,278 |
| IN, chunks of 1,000 | **199,900** |

Within one query, PostgreSQL returns each matching row once, however many times its id is in the list. Across chunks, nothing removes duplicates: an id in chunk 3 and chunk 150 comes back twice. **18,622 extra rows**, which would be 18,622 extra lines in an export, or items counted twice in a total. Removing duplicates from the ids before splitting them fixes it, and is easy to forget.

## 4. Every list size is a different statement

`in (?, ?)` and `in (?, ?, ?)` are different SQL strings. pgjdbc prepares a statement on the server after it has been used 5 times on a connection, and keeps up to 256 of them per connection by default. I ran **5,000 queries** with a random number of ids, on a new connection for each style:

| Random sizes | Style | Time per query | Prepared statements on the server | Connection memory |
|---|---|---:|---:|---:|
| 1 to 200 | IN (?, ?, ...) | 0.25 ms | **200** | **11 MB** |
| 1 to 200 | = ANY (?) | 0.26 ms | **1** | 1.8 MB |
| 1 to 1,000 | IN (?, ?, ...) | 1.17 ms | 1 | 1.9 MB |
| 1 to 1,000 | = ANY (?) | 1.05 ms | 1 | 1.8 MB |

With up to 200 different sizes, the IN list left **200** prepared statements on the connection, each with its own cached plan: **11 MB** of memory in that database process, against 1.8 MB for the single array statement. That's per connection, so a connection pool multiplies it.

With up to 1,000 different sizes, there were more shapes than the driver's cache holds, so statements were thrown out before they were used often enough to be prepared: low memory, but most IN queries were parsed and planned each time, and the IN list was **11% slower** than the array. With up to 200 sizes, the speed was the same; the difference was memory.

Hibernate has the same problem with its own query plan cache, and a setting for it, `hibernate.query.in_clause_parameter_padding`, which rounds IN lists up to the next power of 2 (so 129 to 256 ids share one statement). I didn't measure it here. It reduces the number of shapes, but doesn't remove the 65,535 limit.

> [!NOTE] Not measured
> I didn't test other databases (their limits are different, and some limit the number of items in an IN list itself), very large arrays near PostgreSQL's limits, joining against a temporary table or `unnest` with `COPY`, or `NOT IN` (which behaves differently with nulls). The times are for a local database; over a network, each extra chunk adds a full round trip.

## The results

| What | Result |
|---|---|
| IN list, 65,536 ids | **failed** in the driver |
| `= ANY (?)`, 200,000 ids | **80.9 ms** |
| `= ANY` vs IN list, 1,000 ids and up | **4–21% faster** |
| Chunks of 1,000 vs one array, 32,768 ids and up | **2.2–3.7× slower** |
| Chunks, 200,000 random ids | **18,622 duplicate rows** |
| 200 list sizes, IN list | **200** prepared statements, **11 MB** on one connection |
| Same with `= ANY` | **1** statement, **1.8 MB** |

## The checklist

- [ ] Lists of ids from users, files or other queries use `= ANY (?)` with an array, not a list of placeholders
- [ ] Code that builds IN lists is tested with more than 65,535 ids, or limits the size explicitly
- [ ] If the list is split into chunks, duplicates are removed first
- [ ] Chunk sizes are large (thousands), not one query per few ids
- [ ] Hibernate queries with variable IN lists use `in_clause_parameter_padding`, or arrays
- [ ] Very large sets (hundreds of thousands) are loaded into a temporary table and joined, instead of sent as a parameter
