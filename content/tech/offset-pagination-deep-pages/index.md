---
title: "Page 1 Takes 0.1 ms, Page 50,000 Takes 104 ms: OFFSET Pagination, Measured"
date: 2026-12-13T00:06:00Z
draft: false
slug: offset-pagination-deep-pages
description: "On a 1 million row table, LIMIT 20 OFFSET n went from 0.08 ms on the first page to 104 ms on the last, while keyset pagination stayed at 0.1 ms everywhere. 1% of requests on deep pages cut throughput by 8×. Spring Data's Page ran a count on every request, its built-in keyset scrolling was as slow as OFFSET in the middle of the table, and sorting on a column with ties showed only 636 distinct books in 50 pages of 20."
topics: ["databases", "spring-jpa"]
tags: ["postgresql", "pagination", "spring-data", "performance", "sql"]
related: ["postgres-ignores-your-index", "hibernate-n-plus-one", "jpa-bulk-inserts", "reading-big-tables-out-of-memory", "count-star-is-slow"]
tested_with: ["JDK 25", "Spring Boot 3.5", "Hibernate 6.6", "PostgreSQL 18"]
results:
  - value: "0.08 ms → 104 ms"
    label: "OFFSET, first page vs last page of 1M rows"
  - value: "0.1 ms"
    label: "keyset pagination, at every depth"
  - value: "61 s → 0.5 s"
    label: "reading all 1M rows in pages of 1,000"
---

> **TL;DR:** On a table of **1 million** books with the right index, `ORDER BY added_at DESC, id DESC LIMIT 20 OFFSET n` took **0.08 ms** for the first page and **104 ms** for the last, because PostgreSQL reads and throws away every skipped row. **Keyset pagination** (`WHERE (added_at, id) < (?, ?)`) took **0.1 ms at every depth**. With 8 clients, sending just **1% of requests to deep pages** cut total throughput from about 59,700 to 7,500 queries per second. Reading the whole table in pages of 1,000 took **61 s** with OFFSET and **0.5 s** with keyset. In Spring Data, `Page` ran a **`count` on every request** (17 of the 18 ms of a first page), and the built-in keyset scrolling (`Window`, `ScrollPosition`) generated an `OR` condition that PostgreSQL **couldn't use as an index condition**: in the middle of the table it was just as slow as OFFSET. An HQL row comparison fixed it. Finally, sorting on a column with ties and no tie-breaker returned only **636 distinct books in 1,000 rows**: some appeared on up to 10 pages, and 364 others never appeared at all.

Almost every list endpoint starts the same way:

```sql
SELECT ... FROM book ORDER BY added_at DESC LIMIT 20 OFFSET 40;
```

It's simple, it maps directly to "page 3", and with test data it's instant. The usual warning is that "OFFSET gets slow on deep pages". I wanted to know how slow, how much it costs everyone else when a few requests go deep, what the alternative really costs, and what Spring Data does for you in each case.

## The setup

- **JDK 25**, **Spring Boot 3.5** with Spring Data JPA (**Hibernate 6.6**), **PostgreSQL 18** with pgjdbc 42.7, on an 8-core laptop, all on the same machine.
- A `book` table with **1,000,000** rows (260 MB): title, author, genre, pages, `added_at`, and a short blurb. Four books share each `added_at` second, so the timestamp alone isn't unique.
- One index: `(added_at, id)`, matching the sort order. Every query in this post can use it.
- The table was warm: everything came from memory, not disk. On a cold cache, every number for the slow queries would be worse.
- Plain SQL timings are `pgbench` averages over 30 runs. Spring Data timings are the median of 15 calls in one JVM, each in its own transaction, so they include about 1 ms of JDBC and Hibernate overhead.

## 1. OFFSET reads every row it skips

Newest books first, 20 per page:

```sql
-- OFFSET
SELECT id, title, author, added_at FROM book
ORDER BY added_at DESC, id DESC
LIMIT 20 OFFSET :offset;

-- keyset: "the 20 rows after the last one I showed you"
SELECT id, title, author, added_at FROM book
WHERE (added_at, id) < (:last_added_at, :last_id)
ORDER BY added_at DESC, id DESC
LIMIT 20;
```

I checked that both return exactly the same rows at the same position, then timed them at different depths:

| Rows skipped | Page | OFFSET | Keyset |
|---:|---:|---:|---:|
| 0 | 1 | 0.075 ms | 0.111 ms |
| 1,000 | 51 | 0.139 ms | 0.118 ms |
| 10,000 | 501 | 0.748 ms | 0.113 ms |
| 100,000 | 5,001 | 8.05 ms | 0.114 ms |
| 500,000 | 25,001 | 40.9 ms | 0.115 ms |
| 999,980 | 50,000 (last) | **104 ms** | **0.099 ms** |

{{< bars title="Time for one page of 20 rows, by depth" unit=" ms" note="Same index, same rows returned. Keyset was 0.10–0.12 ms at every depth." >}}
page 1 | 0.075
page 501 | 0.748
page 5,001 | 8.05
page 25,001 | 40.9
page 50,000 | 104
*keyset, any page | 0.11 | 0.1 ms
{{< /bars >}}

The OFFSET time grows in a straight line with the offset. `EXPLAIN ANALYZE` shows why:

```text
-- OFFSET 999980
Limit (actual rows=20.00 loops=1)
  Buffers: shared hit=20243 read=16924
  ->  Index Scan Backward using book_added_at_id on book (actual rows=1000000.00 loops=1)

-- keyset, same page
Limit (actual rows=20.00 loops=1)
  Buffers: shared hit=4
  ->  Index Scan Backward using book_added_at_id on book (actual rows=20.00 loops=1)
        Index Cond: (ROW(added_at, id) < ROW('2026-01-01 00:00:05+00'::timestamp with time zone, 21))
```

Both use the index. The difference is where they start. OFFSET starts at the beginning, fetches **1,000,000 rows** (37,000 pages of memory), and throws away all but the last 20. There's no way to skip ahead in an index by count. Keyset starts the index scan **at** the last row you saw, reads 20 rows, and stops: 4 pages, whatever the depth.

## 2. A few deep requests slow down everyone

One slow page isn't a problem on its own. The real cost shows up under load, because a deep page uses the database's CPU the whole time. I ran `pgbench` with 8 clients for 15 seconds on the 8-core laptop:

| Traffic | Queries per second | Average latency |
|---|---:|---:|
| Only the first 50 pages, OFFSET | 59,677 | 0.13 ms |
| Random pages anywhere, OFFSET | **111** | 72 ms |
| Random pages anywhere, keyset | **82,529** | 0.10 ms |
| 99% first 50 pages + **1%** random pages, OFFSET | **7,464** | 1.07 ms |

{{< bars title="Queries per second, 8 clients" unit=" q/s" >}}
OFFSET, first 50 pages only | 59677 | 59,677
OFFSET, 99% shallow + 1% deep | 7464 | 7,464
OFFSET, random pages | 111 | 111
*keyset, random pages | 82529 | 82,529
{{< /bars >}}

The last row is the one that matters in practice. Real users mostly stay on the first few pages, but crawlers, scripts and "export everything" jobs don't. With **1 deep request in 100**, total throughput fell by **8×**, and the shallow pages themselves went from 0.13 ms to 0.22 ms on average. The deep requests were 1% of the traffic and about **80% of the database time**.

The same effect, from the point of view of a job that reads the whole table in pages of 1,000 (a JDBC loop, ascending order):

| Walk all 1,000,000 rows | Total time | Slowest page |
|---|---:|---:|
| OFFSET | **61.0 s** | 340 ms |
| Keyset | **0.5 s** | 23 ms (the first one) |

Both returned all 1,000,000 distinct rows. With OFFSET, page *n* re-reads every row of the pages before it, so the total work grows with the **square** of the table size: double the table, and the export takes four times as long.

## 3. Spring Data: `Page` runs a count every time

Here's the usual Spring Data version:

```java
Page<Book> page = bookRepository.findAll(
    PageRequest.of(pageNumber, 20, Sort.by(desc("addedAt"), desc("id"))));
```

With `show-sql` on, every call sends two queries:

```sql
select ... from book b1_0 order by b1_0.added_at desc,b1_0.id desc offset ? rows fetch first ? rows only
select count(b1_0.id) from book b1_0
```

The count exists so `Page` can tell you `getTotalElements()` and `getTotalPages()`, the "page 3 of 50,000" in the UI. Counting 1 million rows took **13 ms**; with a filter (`where genre = 'crime'`), **39 ms**. PostgreSQL has no stored row count to read, so it counts the rows (or index entries) every time.

If you don't need the total, return a `Slice` instead. It fetches one extra row to know whether there's a next page, and skips the count:

```java
Slice<Book> findAllBy(Pageable pageable);
```

| Page | `Page` (OFFSET + count) | `Slice` (OFFSET only) |
|---:|---:|---:|
| 1 | 18.1 ms | 1.5 ms |
| 501 | 18.9 ms | 2.8 ms |
| 5,001 | 26.4 ms | 9.6 ms |
| 25,001 | 56.2 ms | 36.9 ms |
| 50,000 | 139 ms | 136 ms |

On the first page, the count was **17 of the 18 ms**. On deep pages, `Slice` doesn't help: it's still OFFSET.

## 4. Spring Data's keyset scrolling was still slow in the middle

Spring Data 3.1 added keyset pagination built in, through `ScrollPosition` and `Window`:

```java
Window<Book> findFirst20ByOrderByAddedAtDescIdDesc(ScrollPosition position);

// first page
Window<Book> w = repo.findFirst20ByOrderByAddedAtDescIdDesc(ScrollPosition.keyset());
// next page
w = repo.findFirst20ByOrderByAddedAtDescIdDesc(w.positionAt(w.size() - 1));
```

It's the right idea, and it returns the right rows. Here's the SQL it generated:

```sql
select ... from book b1_0
where b1_0.added_at<? or b1_0.added_at=? and b1_0.id<?
order by b1_0.added_at desc,b1_0.id desc
fetch first ? rows only
```

That's the same condition as a row comparison, written with `OR`. The results:

| Page | `Window` (keyset, `OR`) | HQL row comparison |
|---:|---:|---:|
| 1 | 2.0 ms | 1.9 ms |
| 51 | 2.2 ms | 1.4 ms |
| 501 | 3.0 ms | 1.4 ms |
| 5,001 | 10.1 ms | 1.5 ms |
| 25,001 | **40.4 ms** | **1.6 ms** |
| 50,000 | 1.9 ms | 1.2 ms |

{{< bars title="Page 25,001 (500,000 rows deep), Spring Data" unit=" ms" >}}
Page (OFFSET + count) | 56.2
Slice (OFFSET) | 36.9
Window (keyset with OR) | 40.4
*HQL row comparison | 1.6
{{< /bars >}}

Halfway through the table, the built-in keyset scrolling was as slow as OFFSET. The plan for the same query in `psql`:

```text
Limit (actual rows=21.00 loops=1)
  ->  Index Scan Backward using book_added_at_id on book (actual rows=21.00 loops=1)
        Filter: ((added_at < '2026-01-02 10:43:20+00'::timestamp with time zone) OR ((added_at = '2026-01-02 10:43:20+00'::timestamp with time zone) AND (id < 500001)))
        Rows Removed by Filter: 500000
Execution Time: 46.377 ms
```

PostgreSQL used the index for the **order**, but treated the `OR` as a **filter**, not as a place to start the scan. It walked down the index from the newest book and discarded **500,000** rows before finding the first match: exactly the work OFFSET does. On the last page, it was fast for a different reason: so few rows matched that the planner picked a bitmap scan for each side of the `OR` and sorted the 21 results.

With the same index, two ways to get a real start position:

```sql
-- 1. a row comparison: 0.12 ms
WHERE (added_at, id) < (:t, :id)

-- 2. keep the OR, add a redundant condition the index can start from: 0.12 ms
WHERE added_at <= :t AND (added_at < :t OR (added_at = :t AND id < :id))
```

The first shows up in the plan as `Index Cond: (ROW(added_at, id) < ROW(...))`, the second as `Index Cond: (added_at <= ...)` with only 3 rows removed by the filter. From 1,000 to 500,000 rows deep, the `OR` alone took between 0.2 and 40.8 ms. Both fixes took 0.11–0.12 ms at every depth.

In Spring Data, Hibernate 6 accepts a row comparison in HQL and passes it through to the SQL as is:

```java
@Query("""
    select b from Book b
    where (b.addedAt, b.id) < (:addedAt, :id)
    order by b.addedAt desc, b.id desc
    limit 20""")
List<Book> nextPage(Instant addedAt, Long id);
```

```sql
select ... from book b1_0 where (b1_0.added_at,b1_0.id)<(?,?) order by b1_0.added_at desc,b1_0.id desc fetch first 20 rows only
```

That's the right column of the table: about 1.5 ms at every depth, nearly all of it JDBC and Hibernate overhead.

> [!NOTE] Not measured
> I only tested this with PostgreSQL 18 and this one index. Other databases, other PostgreSQL versions, or a sort with columns in mixed directions (`added_at DESC, title ASC`, which a single row comparison can't express) may behave differently. The thing to check is the same everywhere: run `EXPLAIN` on the query your framework actually sends, and look for an index condition, not a filter.

## 5. Ties: rows shown twice, and rows never shown

The previous sections sorted by `(added_at, id)`. A common shortcut is to sort by a single column that isn't unique. I sorted by `pages` (1,111 books share each value, and there's no index on it), read the first 50 pages of 20 with OFFSET, and collected the ids:

```sql
SELECT id FROM book ORDER BY pages LIMIT 20 OFFSET :offset;
```

| Sort | Rows read over 50 pages | Distinct rows |
|---|---:|---:|
| `ORDER BY pages` | 1,000 | **636** |
| `ORDER BY pages`, parallel query off | 1,000 | **448** |
| `ORDER BY pages, id` | 1,000 | 1,000 |

With `ORDER BY pages`, **364 of the 1,000 rows were books already shown on an earlier page**, so **364 books that belonged in those 50 pages never appeared at all**. A second run gave 621 distinct books, and one book showed up on 10 different pages. No error, and every single page looked correct. Running exactly the same page query three times gave three different sets of rows, because the parallel workers finish in a different order each time. With parallel query off, each page was repeatable, and the result was worse: 448 distinct rows. For a `LIMIT`, PostgreSQL uses a "top-N heapsort" that only keeps the first `offset + 20` rows, and how it orders tied rows depends on that number, so page 3 and page 4 don't agree on which tied row comes first.

SQL only guarantees an order for the columns you list. Adding a unique column at the end (`ORDER BY pages, id`) fixed it completely. Keyset pagination needs that unique last column anyway, or the cursor can't say where to continue.

## 6. Rows added or deleted while someone is paging

OFFSET counts positions, so the pages shift when rows are added or removed in front of them. Newest first:

1. Read page 1 (offset 0). The last book on it was id 999981.
2. Three new books are added.
3. Read page 2 (offset 20). Its first three rows were **999981, 999982 and 999983**: the last three rows of page 1, shown again.

Deleting works the other way: after page 1, I deleted the 3 newest books, and page 2 started at 999977. **Three books (999978–999980) were skipped** and never shown to that reader.

With keyset, page 2 asks for "rows after (the `added_at` of 999981, 999981)". After the same three inserts, it started at 999980, with no repeats. New rows show up on page 1 the next time it's loaded, not in the middle of the list.

For an infinite scroll, a feed, or a job that processes "all rows, page by page" while others write to the table, the OFFSET behavior is a real bug: duplicates in an export, or rows that are never processed.

## What keyset pagination costs you

It isn't free:

- **No "jump to page 7,431".** You can only go to the next or previous page from one you have. For most lists that's fine: very few people go past page 5, and the ones that do are usually scripts that should be reading by keyset anyway.
- **The cursor is part of the API.** The client sends back the last row's sort values (often as an opaque, encoded token) instead of a page number.
- **The sort needs a unique last column**, and an index that matches the sort, columns and direction.
- **Nullable sort columns need care.** A row comparison with a `NULL` in it is neither true nor false, so those rows drop out. Sort on non-null columns, or handle `NULL`s explicitly.
- **"Page X of Y" still needs a count.** If the UI must show the total, that's a separate query, and you can cache it or show an estimate.

## The results

| What | Result |
|---|---|
| OFFSET, first page → last page of 1M rows | 0.08 ms → **104 ms** |
| Keyset, any page | **0.10–0.12 ms** |
| 8 clients, 1% of requests on deep pages | throughput **59,677 → 7,464** q/s |
| Read all 1M rows in pages of 1,000 | OFFSET **61 s**, keyset **0.5 s** |
| Spring Data `Page`, first page | 18.1 ms, 17 ms of it the count |
| Spring Data `Window` (keyset with `OR`), page 25,001 | **40.4 ms**, same as OFFSET |
| HQL row comparison, page 25,001 | **1.6 ms** |
| `ORDER BY` a column with ties, 50 pages | **636** distinct rows of 1,000 |
| 3 rows inserted between page 1 and page 2 | 3 rows shown twice with OFFSET, 0 with keyset |

OFFSET isn't wrong for small tables, admin screens, or lists nobody pages through. It's wrong for anything large that a script, a crawler or an export can walk to the end.

## The checklist

- [ ] Every paginated `ORDER BY` ends with a unique column (usually the id)
- [ ] There's an index that matches the full sort: same columns, same order, same directions
- [ ] Large lists, feeds, infinite scrolls and exports use keyset pagination, not OFFSET
- [ ] Batch jobs that read a whole table page by page use keyset; with OFFSET, the time grows with the square of the table size
- [ ] Spring Data methods return `Slice` (or a `List`) instead of `Page` unless the total is really shown
- [ ] If the UI shows a total, the count is cached, estimated, or only computed on the first page
- [ ] Keyset queries use a row comparison, or an `OR` with a redundant `<=` condition, and `EXPLAIN` shows an `Index Cond`, not just a `Filter`
- [ ] Spring Data's `Window` / `ScrollPosition` queries are checked with `EXPLAIN` at a deep position, not just the first page
- [ ] The maximum offset (or page number) an API accepts is limited, so one request can't scan the whole table
