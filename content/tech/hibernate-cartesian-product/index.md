---
title: "Three Join Fetches, One Million Rows: The Hidden Cartesian Product in Hibernate, Measured"
date: 2026-12-19T00:07:00Z
draft: false
slug: hibernate-cartesian-product
description: "Join-fetching two List collections in Hibernate 6.6 throws MultipleBagFetchException. Changing them to Set makes the error go away and the query return a cartesian product. For 1,000 books with 20 reviews, 10 tags and 5 editions each, one query with three join fetches returned 1,000,000 rows, took 833 ms and allocated 820 MB. Three separate queries loaded the same 35,000 child rows in 42 ms, SUBSELECT fetching in 25 ms, and batch fetching in 33 ms."
topics: ["spring-jpa", "performance"]
tags: ["hibernate", "jpa", "join-fetch", "postgresql", "performance"]
related: ["hibernate-n-plus-one", "where-in-thousands-of-ids", "reading-big-tables-out-of-memory"]
tested_with: ["JDK 25", "Hibernate 6.6", "PostgreSQL 18", "pgjdbc 42.7"]
results:
  - value: "1,000,000"
    label: "rows returned for 1,000 books with three join fetches"
  - value: "833 vs 42 ms"
    label: "one query with three join fetches vs three separate queries"
  - value: "820 vs 40 MB"
    label: "memory allocated for the same data"
---

> **TL;DR:** In Hibernate 6.6, join-fetching two `List` collections in one query throws **`MultipleBagFetchException`**. The common fix online is to change them to **`Set`**. That makes the error go away, and makes the database return a **cartesian product**: every review repeated once per tag and once per edition. For **1,000 books** with 20 reviews, 10 tags and 5 editions each, one query with three join fetches returned **1,000,000 rows** to load **35,000** child rows. It took **833 ms** and allocated **820 MB**. Loading the same data with **three separate queries** took **42 ms** and 40 MB. **`@Fetch(SUBSELECT)`** took **25 ms**, and **`default_batch_fetch_size`** took **33 ms**. The results were identical in every case; only the cost changed.

Join fetching is the standard cure for N+1 queries (see [the N+1 post](/tech/hibernate-n-plus-one/)). With one collection it works well. When a screen needs two or three collections of the same entity, the obvious next step is to add more `join fetch` clauses to the same query. Hibernate stops you the first time, and the usual fix makes the error go away without fixing anything.

## The setup

- **Hibernate 6.6** (the version Spring Boot 3.5 brings in), **pgjdbc 42.7**, **PostgreSQL 18**, **JDK 25**, all local.
- **1,000 books**. Each has **20 reviews** (about 200 characters of text each), **10 tags** (many-to-many) and **5 editions**: 35,000 child rows in total.
- Each approach ran 7 times, with a new `EntityManager` each time. I report the **median of the last 5**, the memory the thread allocated (from `ThreadMXBean`), and the number of SQL statements (counted with a `StatementInspector`).
- After loading, the code counted every collection to check that each approach returned the same data: 1,000 books, 20,000 reviews, 10,000 tags, 5,000 editions. It did, every time.

## 1. Two `List`s: Hibernate refuses

```java
@OneToMany List<Review> reviews;
@ManyToMany List<Tag> tags;

em.createQuery("select b from BookList b join fetch b.reviews join fetch b.tags", BookList.class);
```

```text
IllegalArgumentException / MultipleBagFetchException:
  cannot simultaneously fetch multiple bags: [BookList.reviews, BookList.tags]
```

A `List` without an index column is what Hibernate calls a **bag**: a collection that may contain duplicates. With two bags joined in one query, Hibernate can't tell whether a review that appears 10 times is 10 reviews or one review repeated once per tag. So it refuses.

## 2. Change them to `Set`: it works, and gets expensive

The fix you find most often is to change `List` to `Set`. A `Set` can't hold duplicates, so Hibernate can just throw the repeated rows away, and the query runs:

```java
@OneToMany Set<Review> reviews;
@ManyToMany Set<Tag> tags;
@OneToMany Set<Edition> editions;

select b from Book b
  left join fetch b.reviews
  left join fetch b.tags
  left join fetch b.editions
```

The SQL is one query with three joins. For each book, the database returns every **combination** of review, tag and edition: 20 × 10 × 5 = **1,000 rows per book**.

| Join fetches | Rows from the database for 1,000 books | Child rows actually needed |
|---|---|---|
| reviews | 20,000 | 20,000 |
| reviews + tags | **200,000** | 30,000 |
| reviews + tags + editions | **1,000,000** | 35,000 |

I checked the row counts by running the same joins in psql. The database itself was quick: the three-join query ran in **81 ms** in `EXPLAIN ANALYZE`. But the rows add up to about **311 MB** of row data, against 5.4 MB for the reviews alone. Every 200-character review body is in there **50 times**, once for each combination of tag and edition. All of that has to be sent to the app, read by the driver and processed by Hibernate, which ends up with 35,000 child objects from 1,000,000 rows.

Each extra collection **multiplies** the rows instead of adding to them. A book with 100 reviews instead of 20 would make it five times worse again.

## 3. The same data, four ways

{{< bars title="Loading 1,000 books with reviews, tags and editions" unit=" ms" >}}
3 join fetches, 1 query | 833
3 separate queries | 42
default_batch_fetch_size = 100 | 33
@Fetch(SUBSELECT) | 25
{{< /bars >}}

| Approach, 1,000 books | Statements | Median | Allocated |
|---|---|---|---|
| **3 join fetches in one query** | 1 | **833 ms** | **820 MB** |
| **3 separate queries**, one join fetch each | 3 | **42 ms** | 40 MB |
| Lazy, with `default_batch_fetch_size = 100` | 31 | 33 ms | 31 MB |
| Lazy, with `@Fetch(FetchMode.SUBSELECT)` | 4 | **25 ms** | 31 MB |
| Lazy, nothing configured (N+1) | 3,001 | 98 ms | 37 MB |

One query with three join fetches was the **slowest of all**, slower even than 3,001 separate N+1 queries to a local database. On a real network, N+1 would get much worse, because each of those 3,001 queries pays the round trip. The cartesian product would get worse too, for a different reason: 311 MB has to cross that network.

**Three separate queries** use the persistence context. The first query loads the books with their reviews. The next two fetch the tags and then the editions for the **same books**, and Hibernate fills in those collections on the book objects it already has:

```java
List<Book> books = em.createQuery(
    "select b from Book b left join fetch b.reviews where b.id <= :n", Book.class)
  .setParameter("n", 1000L).getResultList();
em.createQuery("select b from Book b left join fetch b.tags where b in :books", Book.class)
  .setParameter("books", books).getResultList();
em.createQuery("select b from Book b left join fetch b.editions where b in :books", Book.class)
  .setParameter("books", books).getResultList();
// books now have all three collections loaded
```

That's 20,000 + 10,000 + 5,000 rows instead of 1,000,000. It has to happen inside one transaction or `EntityManager`, and `in :books` with a very large list has limits of its own (see [WHERE IN with thousands of IDs](/tech/where-in-thousands-of-ids/)).

**`@Fetch(FetchMode.SUBSELECT)`** on each collection does the same thing automatically. When the first book's reviews are accessed, Hibernate loads the reviews for **every** book from the original query, using that query as a subselect: one statement per collection. **`hibernate.default_batch_fetch_size = 100`** loads the collections of up to 100 books at a time, so 1,000 books × 3 collections took 30 queries plus the first one. Both keep the collections lazy, so code that doesn't touch them pays nothing.

## 4. With a page of 20 books

The same comparison for 20 books, the size of a typical page:

| Approach, 20 books | Statements | Median | Allocated |
|---|---|---|---|
| 3 join fetches in one query | 1 | **14 ms** | **15 MB** |
| 3 separate queries | 3 | 3 ms | < 1 MB |
| `@Fetch(SUBSELECT)` | 4 | 2 ms | < 1 MB |
| `default_batch_fetch_size = 100` | 4 | 1 ms | < 1 MB |

At 20 books, the cartesian product is 20,000 rows. 14 ms is easy to miss in development, especially with small test data where each book has two reviews and one tag. It grows with **the product of the collection sizes**, so the first book with 500 reviews and 30 tags is where it shows up.

> [!NOTE] Pagination makes it worse
> Adding `setMaxResults` or a Spring Data `Pageable` to a query with collection join fetches doesn't help here. Hibernate can't put a `LIMIT` on the SQL, because one book is many rows, so it loads everything and pages in memory. That case is measured in [the N+1 post](/tech/hibernate-n-plus-one/).

## The results

| What I measured | Result |
|---|---|
| Two `List` collections, join-fetched together | **`MultipleBagFetchException`** |
| Rows for 1,000 books: 1 / 2 / 3 collections join-fetched | **20,000 / 200,000 / 1,000,000** |
| Size of the 3-collection result in the database | about **311 MB** (5.4 MB for reviews alone) |
| 3 join fetches in one query | **833 ms**, **820 MB** |
| 3 separate queries | **42 ms**, 40 MB |
| `@Fetch(SUBSELECT)` / batch size 100 | **25 ms** / **33 ms** |
| N+1, for comparison | 98 ms, 3,001 statements |

## What I'd do

- **Join-fetch at most one collection per query.** Join-fetching `@ManyToOne` relations alongside it is fine; they don't multiply rows.
- **Treat `MultipleBagFetchException` as a warning about the query**, not as a mapping problem to fix by switching to `Set`. Switching hides the error and keeps the cost.
- **Load other collections with separate queries** in the same transaction, or turn on **`hibernate.default_batch_fetch_size`** (or `spring.jpa.properties.hibernate.default_batch_fetch_size`) globally, so lazy collections load in batches instead of one by one.
- **For read-only screens, consider a DTO query** that selects exactly the columns the screen shows.
- **Test with realistic collection sizes.** With 2 reviews and 1 tag per book, every approach looks the same.

> [!NOTE] Not measured
> I didn't test `@EntityGraph` with several collections (it produces the same kind of joins), Hibernate's `@BatchSize` on individual collections, Spring Data repository methods, second-level caching, or a database across a network. The time and memory numbers come from one local machine; the row counts don't depend on it.

## The checklist

- [ ] Does any query join-fetch more than one collection?
- [ ] Was a `List` changed to a `Set` to get rid of `MultipleBagFetchException`?
- [ ] Is `default_batch_fetch_size` set?
- [ ] Does test data have realistic numbers of children per parent?
- [ ] For the biggest screens, how many rows does the SQL actually return, compared with the objects shown?

Related: the problem this fix started from is [N+1 queries](/tech/hibernate-n-plus-one/), and loading large results without running out of memory is in [reading big tables](/tech/reading-big-tables-out-of-memory/).
