---
title: "setFetchSize(1000) Did Nothing: Reading 2 Million Rows Without Running Out of Memory"
date: 2026-12-13T00:08:00Z
draft: false
slug: reading-big-tables-out-of-memory
description: "Reading 2 million rows with JDBC and setFetchSize(1000) still loaded every row into memory first and failed with a 256 MB heap, because PostgreSQL's driver ignores the fetch size when autocommit is on. Inside a transaction, the same code used 37 MB and returned its first row in 5 ms. A Spring Data JPA Stream with a fetch size streamed from the database but still ran out of memory after 350,000 rows, read-only or not, until each entity was detached."
topics: ["databases", "spring-jpa"]
tags: ["postgresql", "jdbc", "hibernate", "jpa", "memory", "performance"]
related: ["offset-pagination-deep-pages", "jpa-bulk-inserts", "oomkilled-but-the-heap-was-fine", "long-transactions-block-vacuum", "hibernate-dirty-checking-slow-batch", "hibernate-cartesian-product", "reading-files-in-java"]
tested_with: ["JDK 25", "Spring Boot 3.5", "Hibernate 6.6", "PostgreSQL 18"]
results:
  - value: "907 MB → 37 MB"
    label: "same JDBC loop, autocommit on vs off"
  - value: "819 ms → 5 ms"
    label: "time to the first of 2M rows"
  - value: "350,000"
    label: "rows a JPA Stream read before running out of 256 MB"
---

> **TL;DR:** I read a table of **2 million** books (460 MB) from a Spring Boot app in different ways, with a 4 GB heap and again with **256 MB**. Plain JDBC with **`setFetchSize(1000)`** still loaded **every row** before returning the first one (819 ms, about 900 MB of heap) and ran out of memory with 256 MB: PostgreSQL's driver **ignores the fetch size when autocommit is on**, and connections from the pool are in autocommit mode unless you're in a transaction. The **same code inside a transaction** returned its first row in **5 ms** and needed **37 MB**. `JdbcTemplate.setFetchSize` behaved the same way. In JPA, `findAll()` needed about 2.5 GB. A Spring Data **`Stream` with a fetch size hint** did stream from the database, but Hibernate kept every entity it had loaded, so it still failed after **349,525 rows**. A **read-only** transaction didn't change that. Detaching each entity, or using a **`StatelessSession`**, read all 2 million rows in about 2 s with a 256 MB heap.

Exports, reports, reindexing, "send an email to every customer who…": sooner or later, a job has to read a whole table, and it's written like this:

```java
for (Book book : bookRepository.findAll()) {
    export(book);
}
```

It works in the tests. In production, with a few million rows, it fails with an `OutOfMemoryError`, or the container gets killed. The usual answer is "stream it, and set a fetch size". I wanted to see which ways of streaming actually keep memory flat, and which only look like they do.

## The setup

- **JDK 25**, **Spring Boot 3.5** with Spring Data JPA (**Hibernate 6.6**, HikariCP with its defaults), **PostgreSQL 18** with pgjdbc 42.7, on a laptop, all on the same machine.
- One `book` table, **2,000,000 rows**, 460 MB: id, title, author, genre, pages, a timestamp, and a short blurb.
- Each run starts a new JVM, reads every row, and for each one adds its id and title length to a checksum. Nothing is kept.
- Every way of reading ran twice: with **`-Xmx4g`**, to see how much heap it used, and with **`-Xmx256m`**, to see whether it survived.
- **Peak heap** is sampled every 5 ms, above what was in use before the read started. It includes garbage the GC hadn't collected yet, so it's an upper bound; the 256 MB run is the real test.
- **First row** is the time from running the query to the first row reaching my code.

## 1. JDBC: the fetch size only works inside a transaction

This is the plain JDBC loop, with a fetch size of 1,000:

```java
try (Connection c = dataSource.getConnection();
     PreparedStatement ps = c.prepareStatement("select id, title, author, genre, pages, added_at, blurb from book")) {
    ps.setFetchSize(1000);
    try (ResultSet rs = ps.executeQuery()) {
        while (rs.next()) {
            process(rs);
        }
    }
}
```

The only difference between the two runs is `c.setAutoCommit(...)`:

| JDBC, `setFetchSize(1000)` | First row | Total | Peak heap | With 256 MB |
|---|---:|---:|---:|---|
| Autocommit **on** (the pool's default) | **819 ms** | 1.02 s | **907 MB** | `OutOfMemoryError`, 0 rows processed |
| Autocommit **off** | **5 ms** | 0.83 s | **56 MB** | 2,000,000 rows, 37 MB |

{{< bars title="Peak heap, reading 2M rows with setFetchSize(1000)" unit=" MB" >}}
JDBC, autocommit on | 907
JdbcTemplate, no transaction | 903
JdbcTemplate, in a transaction | 68
*JDBC, autocommit off | 56
{{< /bars >}}

With autocommit on, the driver read **all 2 million rows** into memory before `executeQuery()` returned. My loop didn't see a single row until 819 ms in, and with 256 MB it never saw one.

That's documented behavior of the PostgreSQL JDBC driver: it only uses a cursor, fetching `fetchSize` rows at a time, when the connection is **not** in autocommit mode (and the result set is forward-only, which is the default). Otherwise it silently ignores the fetch size. There's no warning, and the code looks the same either way.

HikariCP hands out connections with autocommit **on** by default. A Spring transaction turns it off for its duration, so whether the fetch size works depends on whether the code happens to run inside `@Transactional`:

```java
jdbcTemplate.setFetchSize(1000);
jdbcTemplate.query("select ... from book", rs -> { process(rs); });
```

| `JdbcTemplate`, `setFetchSize(1000)` | First row | Peak heap | With 256 MB |
|---|---:|---:|---|
| Called outside a transaction | 763 ms | 903 MB | `OutOfMemoryError` |
| Called inside `@Transactional` | 9 ms | 68 MB | 2,000,000 rows, 34 MB |

The same line of code, the same fetch size, and a 13× difference in memory, depending on the caller.

## 2. JPA: `findAll()`, and a stream that wasn't enough

| JPA | First row | Total | Peak heap (4 GB) | With 256 MB |
|---|---:|---:|---:|---|
| `findAll()` | 2,951 ms | 4.0 s | **2,489 MB** | `OutOfMemoryError`, 0 rows |
| `Stream`, no fetch size hint | 838 ms | 3.8 s | 2,418 MB | `OutOfMemoryError`, 0 rows |
| `Stream` + fetch size 1,000 | **43 ms** | 3.8 s | 1,573 MB | **`OutOfMemoryError` after 349,525 rows** |
| `Stream` + fetch size, read-only transaction | 41 ms | 3.0 s | 1,410 MB | `OutOfMemoryError` after about 350,000 rows |
| `Stream` + fetch size + `detach` each entity | 51 ms | 2.3 s | **75 MB** | **2,000,000 rows**, 35 MB |
| `StatelessSession` + scroll | 36 ms | 2.1 s | **77 MB** | **2,000,000 rows** |

`findAll()` builds a `List` of 2 million entities: about 2.5 GB of heap for a 460 MB table.

Spring Data can return a `Stream` instead, which has to be used inside a transaction:

```java
@QueryHints(@QueryHint(name = HibernateHints.HINT_FETCH_SIZE, value = "1000"))
@Query("select b from Book b")
Stream<Book> streamAll();

@Transactional(readOnly = true)
public void exportAll() {
    try (Stream<Book> books = bookRepository.streamAll()) {
        books.forEach(this::export);
    }
}
```

**Without the fetch size hint**, the stream is a stream in name only: the driver still loads every row first (838 ms to the first row, the same as JDBC with autocommit on), and it failed before processing a single row.

**With the hint**, the first row arrived in 43 ms, so the database side was streaming. It still failed with 256 MB, after **349,525 rows**. The rows were no longer piling up in the driver; the **entities** were piling up in Hibernate's persistence context. Every entity loaded in a session stays there until the session ends, so Hibernate can return the same object if you ask for it again and check it for changes at commit. A stream over 2 million rows is still one session.

**Read-only didn't fix it.** `@Transactional(readOnly = true)` makes Hibernate skip the copy it keeps to detect changes, but the entities themselves stay in the persistence context. It got to about 350,000 rows with 256 MB, the same as without it. With 512 MB, it got past 750,000 rows instead of 700,000.

Two things did work:

```java
// 1. Detach each entity once you're done with it
books.forEach(book -> {
    export(book);
    entityManager.detach(book);
});
```

```java
// 2. A StatelessSession: no persistence context at all
try (StatelessSession session = sessionFactory.openStatelessSession()) {
    Transaction tx = session.beginTransaction();
    try (ScrollableResults<Book> books = session
            .createQuery("select b from Book b", Book.class)
            .setFetchSize(1000)
            .scroll(ScrollMode.FORWARD_ONLY)) {
        while (books.next()) {
            export(books.get());
        }
    }
    tx.commit();
}
```

Both read all 2 million rows with a 256 MB heap, in about 2 seconds. Calling `entityManager.clear()` every few thousand rows works too, but it also detaches anything else the transaction loaded, so it's easier to get wrong in a method that does more than one thing.

> [!TIP]
> If the job doesn't need entities at all (no lazy loading, no updates), JDBC inside a transaction was the fastest and smallest here: 0.83 s and 37 MB for 2 million rows, against about 2 s for the JPA options that survived.

## 3. How big should the fetch size be?

JDBC inside a transaction, 2 million rows, same machine:

| Fetch size | Round trips | Total | Peak heap |
|---:|---:|---:|---:|
| 10 | 200,000 | 4.04 s | 36 MB |
| 100 | 20,000 | 1.20 s | 36 MB |
| 1,000 | 2,000 | 0.86 s | 56 MB |
| 10,000 | 200 | 0.86 s | 87 MB |
| 100,000 | 20 | 0.96 s | 416 MB |

Each fetch is one round trip, so very small fetch sizes are slow, even here, where a round trip takes a fraction of a millisecond. Past 1,000 it stopped getting faster and only used more memory. With a real network between the app and the database, small fetch sizes would cost more: 200,000 round trips at 1 ms each is over 3 minutes.

> [!NOTE] Not measured
> I didn't test over a real network, with rows much wider than these, or with other databases. MySQL's driver, for example, has its own rules for when it streams rows. I also didn't measure how long a long-running read transaction holds back `VACUUM` on a busy table, which is the main cost of reading in one transaction on PostgreSQL. For very long jobs, reading in [keyset pages](/tech/offset-pagination-deep-pages/) with a short transaction per page avoids that.

## The results

2,000,000 rows, 460 MB table:

| What | First row | Total | Peak heap | 256 MB heap |
|---|---:|---:|---:|---|
| JDBC, fetch size 1,000, autocommit on | 819 ms | 1.02 s | 907 MB | OOM |
| **JDBC, fetch size 1,000, in a transaction** | **5 ms** | **0.83 s** | **56 MB** | ✓ |
| `JdbcTemplate`, fetch size, no transaction | 763 ms | 0.96 s | 903 MB | OOM |
| `JdbcTemplate`, fetch size, in a transaction | 9 ms | 0.83 s | 68 MB | ✓ |
| JPA `findAll()` | 2,951 ms | 4.01 s | 2,489 MB | OOM |
| JPA `Stream`, no hint | 838 ms | 3.78 s | 2,418 MB | OOM |
| JPA `Stream` + fetch size | 43 ms | 3.78 s | 1,573 MB | OOM at 349,525 rows |
| JPA `Stream` + fetch size, read-only | 41 ms | 2.96 s | 1,410 MB | OOM at ~350,000 rows |
| JPA `Stream` + fetch size + `detach` | 51 ms | 2.27 s | 75 MB | ✓ |
| `StatelessSession` + scroll | 36 ms | 2.09 s | 77 MB | ✓ |

Two separate things have to be true for memory to stay flat: the **driver** has to stream (a fetch size, inside a transaction), and **your code and your ORM** must not keep what they've already read. Each fix on its own wasn't enough.

## The checklist

- [ ] Jobs that read whole tables don't use `findAll()` or any method that returns a `List`
- [ ] Every streamed query sets a fetch size (`setFetchSize`, `JdbcTemplate.setFetchSize`, or `HINT_FETCH_SIZE`)
- [ ] With PostgreSQL, streamed queries run inside a transaction, or on a connection with autocommit off
- [ ] JPA streams detach each entity (or clear the persistence context regularly), or use a `StatelessSession`
- [ ] Nobody relies on `readOnly = true` to keep memory down
- [ ] Jobs that only read and transform data consider plain JDBC instead of entities
- [ ] Very long reads use keyset pages with short transactions, so they don't hold back `VACUUM`
- [ ] The job is tested with a production-sized table and a production-sized heap, not 50 rows
