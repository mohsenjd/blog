---
title: "Why PostgreSQL Ignores Your Index: 6 Traps, Measured"
date: 2026-12-06T00:04:00Z
draft: false
slug: postgres-ignores-your-index
description: "The index exists, but EXPLAIN says Seq Scan. I measured six common reasons on PostgreSQL 18 with 5 million orders: a function on the column, LIKE and collations, a BigDecimal parameter from JDBC, the wrong column order, statistics that are out of date, and the case where skipping the index is right."
topics: ["databases", "performance"]
tags: ["postgresql", "indexes", "sql", "jdbc", "performance"]
related: ["hibernate-n-plus-one", "migrations-that-lock-production", "bigger-connection-pool-slower", "offset-pagination-deep-pages", "where-in-thousands-of-ids", "uuid-primary-keys", "count-star-is-slow", "jsonb-indexes-and-updates", "soft-delete-surprises", "prepared-statement-generic-plans", "index-write-cost", "postgres-text-search", "not-in-null-trap"]
tested_with: ["PostgreSQL 18"]
results:
  - value: "0.04 → ~50 ms"
    label: "with lower(email)"
  - value: "0.1 → 89 ms"
    label: "with a BigDecimal parameter"
  - value: "5 M"
    label: "orders in the test table"
---

> **TL;DR:** An index only helps if the query is written in a way the index can answer. On PostgreSQL 18 with 5 million orders, I measured six common reasons it doesn't: a **function on the column** (`lower(email)`: 0.04 ms → about 50 ms), **`LIKE`** with a non-C collation or a leading `%`, a **`BigDecimal` parameter** from JDBC on a `bigint` column (0.1 ms → 89 ms), a two-column index used **without its first column**, and **statistics that are out of date** after a bulk load. The sixth: sometimes the planner skips the index because the table really is faster. For each one: what `EXPLAIN ANALYZE` showed, and the fix.

You add an index, run the query, and it's still slow. `EXPLAIN` says `Seq Scan`. The index is right there, and PostgreSQL acts as if it doesn't exist.

It almost never is a bug. The planner can only use an index when the query asks for something the index has **sorted**. The traps are all ways of asking for something slightly different from what you indexed.

## The setup

- **PostgreSQL 18** on a laptop, with an `en_US.UTF-8` database, like most real installations.
- A bookstore: **1 million customers**, **200,000 books**, **5 million orders**.
- Every SQL query ran three times; the numbers are from the third run, with the data in memory. The JDBC timings are averages of 20 calls. On a server where the data has to come from disk, the slow cases can get much slower.

## 1. A function on the column

The customers table has an index on `email`. Login looks up the email case-insensitively:

```sql
select id from customers where email = 'customer4711@example.com';
--  Index Scan using customers_email_idx       0.040 ms

select id from customers where lower(email) = 'customer4711@example.com';
--  Parallel Seq Scan on customers             52.8 ms
--    Rows Removed by Filter: 333333 (per worker)
```

The index stores `email` values in order. It doesn't know anything about `lower(email)`, so PostgreSQL has to compute it for all million rows. The fix is to index exactly what you search for:

```sql
create index customers_lower_email on customers (lower(email));
--  Index Scan using customers_lower_email     0.038 ms
```

The same trap hides in date queries. With an index on `created_at`:

```sql
select count(*) from orders where created_at::date = '2024-06-01';
--  Parallel Seq Scan on orders                113 ms

select count(*) from orders
 where created_at >= '2024-06-01' and created_at < '2024-06-02';
--  Index Only Scan using orders_created_at_idx   0.27 ms
```

400 times faster, same result. And you can't fix the first one with an expression index:

```
create index on orders ((created_at::date));
ERROR:  functions in index expression must be marked IMMUTABLE
```

`created_at` is a `timestamptz`, and which **date** a moment falls on depends on the session's time zone. So write the range instead, and decide explicitly which time zone the day is in.

## 2. `LIKE`: collations and leading wildcards

Searching books by the start of the title, with a normal index on `title`:

```sql
select count(*) from books where title like 'Dune 4712%';
--  Seq Scan on books   (Rows Removed by Filter: 199997)   6.9 ms
```

A prefix search on an indexed column, and no index. The reason is the **collation**. In `en_US.UTF-8`, text is sorted by language rules, not byte by byte, and PostgreSQL can't turn `LIKE 'Dune 4712%'` into a range of that index. In a database with the `C` collation, the same index works; that's why this often works on a developer's machine and not in production.

The fix is an index with the `text_pattern_ops` operator class, which sorts byte by byte:

```sql
create index books_title_pattern on books (title text_pattern_ops);
--  Index Only Scan using books_title_pattern   0.061 ms
--    Index Cond: ((title ~>=~ 'Dune 4712') AND (title ~<~ 'Dune 4713'))
```

It also handled `title = '...'`. What it can't do is `ORDER BY title` in the language's sort order, so keep the normal index if you need that.

A `%` at the **start** is different: no B-tree can help, because the index is sorted by the beginning of the value.

```sql
select count(*) from books where title like '%4711';
--  Seq Scan on books                               10.1 ms
```

For "contains" searches, the **pg_trgm** extension indexes every three-letter piece of the text:

```sql
create extension pg_trgm;
create index books_title_trgm on books using gin (title gin_trgm_ops);

select count(*) from books where title like '%4711';
--  Bitmap Index Scan on books_title_trgm           0.13 ms
select count(*) from books where title ilike '%hyperion 4711%';
--  Bitmap Index Scan on books_title_trgm           0.86 ms
```

It works for `ILIKE` too. Trigram indexes are bigger and slower to update than a B-tree, so use them where you need them.

## 3. The wrong parameter type from Java

This one doesn't show up in the SQL at all. A lookup by primary key from JDBC:

```java
PreparedStatement ps = connection.prepareStatement("select qty from orders where id = ?");
```

```
id = ?  setLong              avg  0.09 ms
id = ?  setBigDecimal        avg 89.06 ms
id = ?  setObject(Double)    avg 54.39 ms
```

The same statement, the same values. The only difference is the Java type of the parameter. `orders.id` is a `bigint`. A `BigDecimal` is sent as `numeric`, and PostgreSQL can't compare a `bigint` index with a `numeric` value without converting, so it converts the **column**, every row of it:

```
Parallel Seq Scan on orders
  Filter: ((id)::numeric = '4711'::numeric)
  Rows Removed by Filter: 1666666
```

A primary-key lookup turned into a scan of 5 million rows, **about 900 times slower**. It happens more often than you'd think: an id that went through a generic JSON `Map` and came back as a `Double` or a `BigDecimal`, an entity field declared with the wrong type, or `setObject()` on whatever value happened to be there. The SQL in the code looks perfect, so nobody suspects it.

The fix is to use the Java type that matches the column: `Long` for `bigint`, `Integer` for `integer`. If you see `(column)::numeric` or `::double precision` on the **column** side of a filter in a plan, this is why.

## 4. A two-column index used from the wrong end

An index on `(customer_id, created_at)` is sorted by customer first, then by date within each customer. Like a phone book sorted by last name, then first name:

```sql
select count(*) from orders where customer_id = 4711;
--  Index Only Scan using orders_customer_id_created_at_idx     0.064 ms

select count(*) from orders
 where created_at >= '2024-06-01' and created_at < '2024-06-02';
--  Parallel Seq Scan on orders                                  85.8 ms
```

Searching by the first column is fast. Searching by the second alone means looking in every customer's section, all million of them, so PostgreSQL scanned the table instead.

PostgreSQL 18 added **skip scan**, which does exactly that "look in every section" efficiently when there are **few** sections. With an index on `(status, created_at)`, where `status` has just a few values:

```
Index Only Scan using orders_status_created on orders
  Index Cond: ((created_at >= '2024-06-01 ...') AND (created_at < '2024-06-02 ...'))
  Index Searches: 5
Execution Time: 0.368 ms
```

Five small searches instead of a full scan. Useful, but only when the first column has few distinct values. With a million customers, it didn't help. The rule is still: put the column you **always** filter on first, and if you also filter by the second column alone, that's a second index.

## 5. Statistics that are out of date

The planner doesn't count rows when it plans; it uses **statistics** collected by `ANALYZE`, which autovacuum runs in the background now and then. Right after a bulk load, they can be wrong. I inserted 1.5 million orders with a new status, `returned`, and queried them before the statistics caught up:

```
Index Scan using orders_status_created on orders  (estimated rows=1) (actual rows=1500000)
Execution Time: 1181 ms
```

The planner expected **1 row** and got **1.5 million**. It chose a plan that's perfect for one row and terrible for 1.5 million. (Part of the first run's 1.2 seconds was PostgreSQL's one-time work on freshly inserted rows; the next two runs took 186 and 109 ms.) After `ANALYZE`:

```
Bitmap Index Scan on orders_status_idx  (estimated rows=1512548) (actual rows=1500000)
Execution Time: 52.7 ms
```

The estimate was now close, and the query took about half the time of the warm runs before. Autovacuum would have fixed this eventually, but a batch job that loads data and **immediately** queries it runs in exactly that gap. If you load data in bulk, run `ANALYZE` on the table yourself before using it.

The thing to look for in a plan is the gap between **estimated** and **actual** rows. When they differ by orders of magnitude, the planner was working with wrong information, and its choice of index (or no index) can't be trusted.

## 6. Sometimes the planner is right

Not every `Seq Scan` is a mistake. 99.9% of orders are `shipped`:

```sql
select sum(qty) from orders where status = 'shipped';
--  Parallel Seq Scan on orders                    113 ms

-- the same query with the index forced (enable_seqscan = off, enable_bitmapscan = off)
--  Parallel Index Scan using orders_status_idx     133 ms
```

The forced index scan was **slower**. When a query needs most of the table, reading the table straight through is cheaper than jumping back and forth through an index. An index on a column where one value covers most rows only helps for the **rare** values: here, the same query for `status = 'pending'` used it and took a few milliseconds. For that, a **partial index** is even better: `create index on orders (created_at) where status = 'pending'` indexes only the 0.1% of rows you actually look up.

## How to find these

- **Read the plan.** `EXPLAIN (ANALYZE, BUFFERS)` on the slow query. Look for `Seq Scan` with a big `Rows Removed by Filter`, a function or cast on the **column** in the filter, and estimated rows far from actual rows.
- **Run it the way the app runs it.** The `BigDecimal` trap is invisible when you paste the SQL into a console with a literal number. Log or capture the plan of the real statement: the `auto_explain` module can log plans of slow queries automatically.
- **Find the slow queries first.** `pg_stat_statements` shows which statements take the most total time. That's where to start, not with the query someone complained about last.
- **Test with production-like data and settings.** The same collation, a realistic number of rows, and realistic skew. Several of these traps don't exist on an empty `C`-collation database.

## The checklist

- [ ] No **functions or casts on indexed columns** in `WHERE`; or an expression index that matches exactly
- [ ] Date filters use **ranges**, not `::date` on a `timestamptz`
- [ ] Prefix `LIKE` on non-C collations has a **`text_pattern_ops`** index; "contains" searches use **pg_trgm**
- [ ] JDBC parameters use the **Java type that matches the column**: no `BigDecimal` or `Double` for `bigint` ids
- [ ] Multi-column indexes start with the column that is **always** filtered on
- [ ] Bulk loads are followed by **`ANALYZE`** before the data is queried
- [ ] Plans are checked for **estimated vs actual** rows, not just for "is there an Index Scan"
- [ ] Indexes on skewed columns are **partial indexes** for the rare values you actually search for
