---
title: "The Batch Job That Got Slower Every Minute: 20,000 Entities, 67 Seconds, and Hibernate's Auto Flush"
date: 2026-12-17T00:02:00Z
draft: false
slug: hibernate-dirty-checking-slow-batch
description: "A Hibernate batch job loaded 20,000 books, then ran one small query per book while updating them. It took 67 seconds; the same work took 0.8 s with the query's flush mode set to COMMIT. Doubling the number of loaded entities made it 3 to 4× slower, Hibernate's statistics showed a single flush, and nothing was written early. Pages of 500 with flush and clear: 2.4 s. readOnly = true saved little memory but made the commit 7 to 9× faster."
topics: ["spring-jpa", "performance"]
tags: ["hibernate", "jpa", "batch", "flush", "transactions"]
related: ["jpa-bulk-inserts", "reading-big-tables-out-of-memory", "transactional-surprises"]
tested_with: ["JDK 25", "Spring Boot 3.5", "Hibernate 6.6", "PostgreSQL 18"]
results:
  - value: "67 s → 0.8 s"
    label: "same job, query flush mode AUTO vs COMMIT"
  - value: "3–4×"
    label: "slower every time the loaded entities doubled"
  - value: "1"
    label: "flush in Hibernate's statistics, during all of it"
---

> **TL;DR:** A batch job in one transaction loaded **20,000 books** with Hibernate, then for each book ran **one small query** (look up its category) and changed two fields. It took **67 seconds**. Setting that query's flush mode to **`COMMIT`** made the same job take **0.8 s**; loading the categories once, before the loop, **0.3 s**. Before every query, in the default **`AUTO`** flush mode, Hibernate checks **every loaded entity** for changes, so the cost grows with the square of the number of entities: **2,500** books took **1.3 s**, **5,000** took **4.3 s**, **10,000** took **15.7 s**. Hibernate's statistics reported **1 flush** the whole time, and nothing was written early. Processing in **pages of 500** with `flush()` and `clear()` took **2.4 s**, at a steady speed. `@Transactional(readOnly = true)` held only **about 8% less** memory for 200,000 loaded books, but made the commit **7 to 9× faster**.

This one shows up as "the job is fine in tests and takes forever in production". Tests have 100 rows. Production has 20,000, and the job doesn't fail: it just gets slower the longer it runs, without a slow query anywhere.

## The setup

- **JDK 25**, **Spring Boot 3.5**, **Hibernate 6.6**, **PostgreSQL 18**, all local.
- A `book` table with **200,000** rows and a `category` table with 50.
- The job, in one transaction:

```java
List<Book> books = em.createQuery("select b from Book b where b.id <= :n", Book.class)
        .setParameter("n", 20_000L).getResultList();

for (Book book : books) {
    Category category = em.createQuery("select c from Category c where c.name = :name", Category.class)
            .setParameter("name", categoryNameFor(book))
            .getSingleResult();
    book.category = category;
    book.priceCents += 100;
}
// commit
```

That's a very normal-looking loop: a repository call inside a `for` over entities, inside `@Transactional`.

## 1. 67 seconds, then 0.8

| Version | Total | First 1,000 books | Last 1,000 books |
|---|---:|---:|---:|
| **Query in the loop, default flush mode (`AUTO`)** | **66.7 s** | 2.2 s | **4.6 s** |
| Same, query with `setFlushMode(FlushModeType.COMMIT)` | **0.8 s** | 41 ms | 28 ms |
| Categories loaded once before the loop, no query inside | **0.3 s** | 0 ms | 0 ms |
| Pages of 500 books, `flush()` + `clear()` after each page | **2.4 s** | 134 ms | 126 ms |

{{< bars title="Time to update 20,000 books in one transaction" unit=" s" >}}
query in the loop (AUTO) | 66.7
query in the loop (COMMIT) | 0.8
categories loaded once | 0.3
pages of 500, flush + clear | 2.4
{{< /bars >}}

All four versions wrote the same 20,000 updates. The only difference in the first two is one line on the query: the work Hibernate does **before** it.

## 2. What `AUTO` does before every query

A query reads from the database, but some of your changes might still only be in memory, waiting to be written at commit. To make sure a query sees them, Hibernate's default `AUTO` mode works out, before running it, which loaded entities have changed, and writes them first if they could affect the query.

Working out what changed means comparing every loaded entity with the copy of its state Hibernate kept when it loaded it. With 20,000 books loaded, every one of the 20,000 queries compares 20,000 books: **400 million** entity comparisons, to run 20,000 queries that take a fraction of a millisecond each.

In this job, none of it was even needed. The query reads `category`, and the changes were to `book`, so Hibernate decided not to write anything early: all 20,000 updates went out at commit, as they would have anyway. The checking happened regardless.

The last 1,000 books took twice as long as the first 1,000. By then, most books had changed, and most likely Hibernate does more work for each changed entity it finds, even when it ends up not writing it.

## 3. Twice the entities, four times the time

| Books loaded | `AUTO` | `COMMIT` |
|---:|---:|---:|
| 2,500 | 1.3 s | 0.14 s |
| 5,000 | 4.3 s | 0.20 s |
| 10,000 | 15.7 s | 0.38 s |
| 20,000 | **66.7 s** | 0.83 s |

Each time the number of books doubled, the `AUTO` version got **3.2 to 4.2× slower**: more queries, each checking more entities. The `COMMIT` version grew roughly in line with the work. That's why the job is fine with test data, and why it "gets slower every minute" in production: each new book processed makes every following query a bit more expensive.

## 4. Nothing in the statistics

With `hibernate.generate_statistics=true`, Hibernate counts flushes. For the 67-second run, it reported:

```text
flushes: 1
```

The one at commit. The checks before each query that found nothing to write aren't counted as flushes. There's also no slow SQL to find: every query took well under a millisecond. I didn't profile it; the evidence is the table above: changing only the query's flush mode removed **99%** of the time. To anyone looking at logs or SQL, it just looks like a slow loop.

## 5. The fixes

- **Don't query inside the loop.** Load what the loop needs first (50 categories into a map): **0.3 s**. This also removes 20,000 round trips to the database.
- **Tell the query not to flush**, when you know it doesn't depend on unsaved changes: `query.setFlushMode(FlushModeType.COMMIT)`, or `@QueryHints` on a Spring Data repository method: **0.8 s**. The risk: if the query *does* read something you changed, it returns the old value.
- **Keep the number of loaded entities small.** Process in pages and call `flush()` and `clear()` after each one: **2.4 s**, and the same speed at the end as at the start. The persistence context never holds more than 500 books, so each check is cheap, and memory stays flat, as I measured [when reading 2 million rows](/tech/reading-big-tables-out-of-memory/).

Setting the whole session to `FlushMode.COMMIT` also works, with the same risk for every query in the transaction.

## 6. What `readOnly = true` changes

Spring's `@Transactional(readOnly = true)` tells Hibernate the entities won't be changed, so it doesn't keep copies of their state and doesn't check them at commit. I loaded all 200,000 books, read a field from each, and committed, twice for each setting:

| | Load | Heap held during the transaction | Commit |
|---|---:|---:|---:|
| `readOnly = false` (default) | 203–247 ms | 148–150 MB | **115–189 ms** |
| `readOnly = true` | 187–229 ms | 137 MB | **13–28 ms** |

The commit was **7 to 9× faster** (comparing each pair of runs), because there was nothing to check. The memory saving was smaller than I expected, **about 8%**. Most likely that's because the copy Hibernate keeps points to the same `String` objects as the entity, rather than copying them, so it costs an array of references per entity, not a second copy of the data.

`readOnly` doesn't help the batch job above, which changes the books. It's for the other half of the code: reports, exports and pages that only read.

> [!NOTE] Not measured
> I didn't test entities with many fields or embedded objects (more to compare per entity), bytecode enhancement with dirty tracking (where entities record their own changes, which avoids comparing every field), Hibernate's `StatelessSession`, or a native SQL query in the loop (which, in `AUTO` mode, may write everything first because Hibernate can't tell which tables it reads).

## The results

| What | Result |
|---|---|
| 20,000 entities, a query per entity, `AUTO` | **66.7 s** |
| Same, `COMMIT` on the query | **0.8 s** |
| No query in the loop | **0.3 s** |
| Pages of 500 with `flush()` + `clear()` | **2.4 s**, steady speed |
| Loaded entities doubled | **3.2–4.2×** slower with `AUTO` |
| Flushes in Hibernate's statistics | **1** |
| `readOnly = true`, 200,000 entities | commit **7–9× faster**, heap **~8% smaller** |

## The checklist

- [ ] Batch jobs don't run queries or repository calls inside a loop over many managed entities
- [ ] Data the loop needs (lookups, categories, settings) is loaded once, before it
- [ ] Long jobs process in pages, with `flush()` and `clear()` after each page
- [ ] Queries that don't depend on unsaved changes can use flush mode `COMMIT`, on purpose and with a comment
- [ ] Jobs are tested with production-sized data, and their speed checked at the end, not just the start
- [ ] Read-only work uses `@Transactional(readOnly = true)`
