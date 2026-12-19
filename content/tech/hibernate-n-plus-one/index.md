---
title: "Hibernate N+1: A Page of 20 Books, 21 Queries, and Fixes That Backfire"
date: 2026-11-30T00:04:00Z
draft: false
slug: hibernate-n-plus-one
description: "Why showing 20 books ran 21 queries, why EAGER makes it worse, three fixes that work, one popular fix that loaded 100,000 rows to show 20, and how Spring's open-in-view default hides the whole thing. Every query counted on Hibernate 6.6 and PostgreSQL 18."
topics: ["spring-jpa", "performance"]
tags: ["hibernate", "n-plus-one", "spring", "postgresql"]
related: ["foreign-keys-might-not-exist", "db-locks-during-http-calls", "virtual-threads-surprises", "optimistic-locking-lost-updates", "transactional-surprises", "postgres-ignores-your-index", "jpa-bulk-inserts", "offset-pagination-deep-pages", "jpa-equals-hashcode", "where-in-thousands-of-ids", "hibernate-cartesian-product"]
tested_with: ["Spring Boot 3.5", "Hibernate 6.6.15", "PostgreSQL 18"]
results:
  - value: "21"
    label: "queries to show 20 books"
  - value: "100,000"
    label: "rows loaded by a popular fix to show 20"
---

> **TL;DR:** Loading a list and then touching a lazy relation on each item runs one extra query per item: that's N+1. `EAGER` doesn't fix it, it makes it happen even when you don't need the data. Fix it with a join fetch, an `@EntityGraph`, or batch fetching. Never fetch-join a collection together with pagination: Hibernate quietly loads *everything* and pages in memory. Turn off `open-in-view` so these problems fail loudly, and count queries in your tests.

N+1 is probably the most famous ORM performance problem, and it's still everywhere. Partly because the code looks completely innocent, and partly because, as I found out, on a developer laptop it often doesn't *look* slow at all.

I wanted to see every variant with real numbers, so I built a small bookstore app:

- **Spring Boot 3.5.0**, **Hibernate 6.6.15**, **PostgreSQL 18**
- **500 authors, 20,000 books, 100,000 reviews**
- every SQL statement Hibernate sends is **recorded and counted**

All query counts, SQL and timings below are copied from those runs.

## How I counted the queries

Hibernate lets you plug in a `StatementInspector` that sees every SQL statement before it runs. A tiny one is enough to count them:

```java
public class SqlRecorder implements StatementInspector {
    static final List<String> SQL = Collections.synchronizedList(new ArrayList<>());

    @Override
    public String inspect(String sql) {
        SQL.add(sql);
        return sql;
    }
}
```

```properties
spring.jpa.properties.hibernate.session_factory.statement_inspector=demo.SqlRecorder
```

Keep this one in mind. It comes back at the end as the best way to stop N+1 from ever coming back.

## 1. What N+1 looks like

The model is as simple as it gets: a `Book` has one `Author`, mapped as lazy.

```java
@Entity
public class Book {
    @Id Long id;
    String title;

    @ManyToOne(fetch = FetchType.LAZY)
    Author author;
}
```

Now show the first 20 books with their authors:

```java
List<Book> books = bookRepository.findByIdBetweenOrderByIdAsc(1, 20);
for (Book b : books) {
    System.out.println(b.getTitle() + " by " + b.getAuthor().getName());
}
```

```
lazy-author-names          queries=21     20 books, 20 authors
```

**21 queries.** One for the list, then one per book, at the moment `getAuthor().getName()` is called:

```
select lb1_0.id,lb1_0.author_id,lb1_0.title from book lb1_0 where lb1_0.id between ? and ? order by lb1_0.id
select a1_0.id,a1_0.name from author a1_0 where a1_0.id=?
select a1_0.id,a1_0.name from author a1_0 where a1_0.id=?
... 18 more
```

That's the "N+1": **1** query for the list, plus **N** for the relation. A page of 100 books would mean 101 queries, and if each book also showed its reviews, another 100 on top.

## 2. `EAGER` doesn't fix it

A common reaction is "the author is always needed, so make it eager". Here's the thing: **`@ManyToOne` is already eager by default**. I mapped the same table without `fetch = LAZY`, and loaded the same 20 books *without ever touching the author*:

```
eager-no-access            queries=21     20 books, titles only
lazy-no-access             queries=1      20 books, titles only
```

With the default `EAGER`, the 21 queries happen **even when the code only wants titles**. When you load entities with a query (as Spring Data repositories do), Hibernate runs the query first and then fetches each eager relation **separately**. Eager means "always load it", not "load it efficiently".

**The rule:** make every `@ManyToOne` and `@OneToOne` explicitly `LAZY`, and decide *per query* what to fetch. The next three fixes are how.

## 3. Fix: a join fetch, or an entity graph

Tell Hibernate up front that this query needs the authors:

```java
@Query("select b from Book b join fetch b.author where b.id between :from and :to order by b.id")
List<Book> findWithAuthor(long from, long to);
```

```
join-fetch                 queries=1      20 books with authors
```

One query, with a join:

```
select lb1_0.id,a1_0.id,a1_0.name,lb1_0.title from book lb1_0 join author a1_0 on a1_0.id=lb1_0.author_id where lb1_0.id between ? and ? order by lb1_0.id
```

If you'd rather not write JPQL, an **`@EntityGraph`** says the same thing declaratively:

```java
@EntityGraph(attributePaths = "author")
@Query("select b from Book b where b.id between :from and :to order by b.id")
List<Book> findWithAuthorGraph(long from, long to);
```

```
entity-graph               queries=1      20 books with authors
```

Same result: 1 query. This is the right tool when you know exactly what a use case needs.

## 4. Fix: batch fetching, the safety net

Sometimes you can't predict every access path, for example in code shared by several screens. For that, Hibernate can **load lazy relations in batches** instead of one by one. It's a single global setting:

```properties
spring.jpa.properties.hibernate.default_batch_fetch_size=50
```

The exact same loop from section 1, with no code changes:

```
lazy-author-names          queries=2      20 books, 20 authors
```

```
select lb1_0.id,lb1_0.author_id,lb1_0.title from book lb1_0 where lb1_0.id between ? and ? order by lb1_0.id
select a1_0.id,a1_0.name from author a1_0 where a1_0.id = any (?)
```

When the first author is needed, Hibernate loads all the pending ones in one go. It works for collections too. Showing the review count for a page of 20 books dropped from **22 queries to 3** (the page, its count query, and one batch of reviews). It even rescues the accidental `EAGER` mapping from section 2: **21 → 2**.

It's not as tight as a join fetch, but it turns N+1 into "N/50 + 1", which is usually good enough, and it protects you everywhere at once. I'd turn it on in every project.

## 5. The fix that backfires: fetch join + pagination

Now the nasty one. A page of 20 books, each with its reviews. A join fetch worked so well for authors that it's tempting to do the same here:

```java
@Query(value = "select b from Book b left join fetch b.reviews order by b.id",
       countQuery = "select count(b) from Book b")
Page<Book> pageWithReviews(Pageable pageable);
```

It runs, returns 20 books with their reviews, and uses only 2 queries. Looks perfect. But Hibernate logs this:

```
WARN org.hibernate.orm.query : HHH90003004: firstResult/maxResults specified with collection fetch; applying in memory
```

And here's the SQL it actually sent:

```
select lb1_0.id,lb1_0.author_id,r1_0.book_id,r1_0.id,r1_0.stars,lb1_0.title from book lb1_0 left join review r1_0 on lb1_0.id=r1_0.book_id order by lb1_0.id
```

**There's no `LIMIT`.** With a collection join, one book becomes several rows, so Hibernate can't let the database cut the result at "20 books". Instead it loads **every book with every review**, all **100,000 rows**, and picks the first 20 books in memory.

Compare it with a **two-step** query: first page the IDs, then fetch just those books with their reviews:

```java
Page<Long> ids = bookRepository.pageIds(PageRequest.of(0, 20));          // select b.id ... with LIMIT
List<Book> books = bookRepository.findWithReviews(ids.getContent());     // join fetch ... where b.id in :ids
```

This time the limit reaches the database:

```
select lb1_0.id from book lb1_0 order by lb1_0.id fetch first ? rows only
select count(lb1_0.id) from book lb1_0
select distinct lb1_0.id,lb1_0.author_id,r1_0.book_id,r1_0.id,r1_0.stars,lb1_0.title from book lb1_0 left join review r1_0 on lb1_0.id=r1_0.book_id where lb1_0.id in (?,?,?, ...)
```

Six runs each, warm runs only:

| Approach | Queries | Rows from DB | Time per page | Memory allocated |
|---|---|---|---|---|
| Fetch join + `Pageable` | 2 | 100,000 | 114 – 186 ms | ~76 MB |
| Two-step (IDs, then fetch) | 3 | 121 | 3 – 5 ms | < 1 MB |
| Batch fetching (section 4) | 3 | 121 | 3 – 9 ms | < 1 MB |

About **30 times slower and 76 MB of garbage per page view**, to show 20 books. And it gets worse as the table grows, which is exactly why it passes every test on a small dataset.

You can make Hibernate **refuse** to do this, which I'd recommend:

```properties
spring.jpa.properties.hibernate.query.fail_on_pagination_over_collection_fetch=true
```

```
HibernateException: setFirstResult() or setMaxResults() specified with collection fetch join (in-memory pagination was about to be applied, but 'hibernate.query.fail_on_pagination_over_collection_fetch' is enabled)
```

A failing test in development is much better than a slow, memory-hungry page in production.

## 6. Why N+1 often doesn't *look* slow

Here's something that surprised me. The plain N+1 for review counts (22 queries) took about **58 ms** per page. That's slow for a local database, so I looked at one of those queries:

```
Seq Scan on review r  (actual time=0.007..2.747 rows=5.00 loops=1)
  Rows Removed by Filter: 99995
Execution Time: 2.770 ms
```

Hibernate had created the foreign key `review.book_id → book.id`, but **PostgreSQL doesn't automatically index foreign-key columns**, and Hibernate didn't add one either. So every one of those 20 queries scanned all 100,000 reviews to find 5. After adding an index:

```sql
create index review_book_id_idx on review(book_id);
```

```
Index Scan using review_book_id_idx on review r  (actual time=0.016..0.017 rows=5.00 loops=1)
Execution Time: 0.038 ms
```

| Review counts for 20 books | Queries | No FK index | With FK index |
|---|---|---|---|
| Plain N+1 | 22 | 57 – 61 ms | 4 – 9 ms |
| Batch fetching | 3 | 7 – 9 ms | 3 – 7 ms |

With the index, the N+1 version takes **about 5 ms on my laptop**. Looks fine! But that's because the database is on the same machine, so each round trip is almost free. In a real deployment, the database is across a network, and every one of those 22 queries pays the network round trip on top of its own work. So:

- **Count queries, don't time them locally.** The number of queries is the thing that grows with data and network distance. Local timings hide it.
- **Index your foreign-key columns** (in PostgreSQL you have to do this yourself). Missing indexes turn every N+1 query into a table scan.

## 7. `open-in-view` hides it in web apps

Spring Boot turns on a feature called **Open Session in View** by default. It keeps the Hibernate session open for the whole web request, so lazy loading keeps working even in the controller, after the service method has returned. Spring is honest about it: it logs this at startup.

```
spring.jpa.open-in-view is enabled by default. Therefore, database queries may be performed during view rendering. Explicitly configure spring.jpa.open-in-view to disable this warning
```

Here's a controller with **no transaction at all**. The repository call runs on its own, and then the loop touches each book's author:

```java
@GetMapping("/books")
Map<String, Object> list() {
    List<Book> page = books.findByIdBetweenOrderByIdAsc(1, 20);
    List<String> rows = new ArrayList<>();
    for (Book b : page) rows.add(b.getTitle() + " by " + b.getAuthor().getName());
    return Map.of("books", rows.size(), "queries", SqlRecorder.count());
}
```

With the default:

```
{"queries":21,"books":20}  (HTTP 200)
```

It works, and quietly runs 21 queries from inside the controller, where nobody thinks to look for database access. With `spring.jpa.open-in-view=false` (response trimmed):

```
{"status":500,"error":"Internal Server Error","path":"/books"}  (HTTP 500)
LazyInitializationException: Could not initialize proxy [demo.Author#1] - no session
```

The exception is annoying at first, but it's **honest**. It points at exactly the place where data is loaded that the service didn't plan for. The fix is to fetch what the page needs in the service (a join fetch, an entity graph, or a DTO query) instead of letting the controller lazy-load its way through.

**The rule:** set `spring.jpa.open-in-view=false` in new projects, so lazy loading outside a transaction fails loudly instead of silently running queries.

## 8. Catch it in tests

The best defence is a test that **counts queries**, using the same recorder from the start of this post:

```java
@Test
void bookListUsesAFixedNumberOfQueries() {
    SqlRecorder.SQL.clear();

    List<BookView> page = bookService.firstPage();

    assertThat(page).hasSize(20);
    assertThat(SqlRecorder.SQL).hasSize(1);   // fails with 21 if someone reintroduces N+1
}
```

A test like this doesn't care how fast your laptop is or how small the test data is. If someone adds a lazy access in a loop, it fails with "expected 1, was 21". Libraries such as datasource-proxy offer the same kind of query counting, if you prefer something ready-made.

## The checklist

- [ ] Every `@ManyToOne` / `@OneToOne` is explicitly **`LAZY`**
- [ ] Each use case fetches what it needs: **join fetch**, **`@EntityGraph`** or a DTO query
- [ ] **`default_batch_fetch_size`** is set as a global safety net
- [ ] No **fetch join of a collection with pagination**. Use two steps or batch fetching.
- [ ] **`fail_on_pagination_over_collection_fetch=true`**, so it can't sneak back in
- [ ] **Foreign-key columns are indexed** (PostgreSQL won't do it for you)
- [ ] **`spring.jpa.open-in-view=false`**, so lazy loading outside a transaction fails loudly
- [ ] Important queries have a **query-count test**

N+1 isn't really a Hibernate bug. It's what happens when the code that *loads* data and the code that *uses* it don't talk to each other. Counting queries is how you make them talk.
