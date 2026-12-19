---
title: "100,000 Rows in 3 Minutes or 4 Seconds: Bulk Inserts With JPA, Measured"
date: 2026-12-12T00:05:00Z
draft: false
slug: jpa-bulk-inserts
description: "Saving 100,000 books with Spring Data's saveAll took 174 seconds over a 1 ms network with IDENTITY ids, and hibernate.jdbc.batch_size changed nothing. Sequence ids with batching took 4 seconds. An allocationSize of 1 or a UUID set in the constructor brought it back to 93 seconds, each for a different reason. I measured each case, plus flush and clear, JDBC batches and COPY."
topics: ["spring-jpa", "databases"]
tags: ["hibernate", "jpa", "postgresql", "jdbc", "performance"]
related: ["hibernate-n-plus-one", "optimistic-locking-lost-updates", "bigger-connection-pool-slower", "offset-pagination-deep-pages", "reading-big-tables-out-of-memory", "where-in-thousands-of-ids", "uuid-primary-keys", "hibernate-dirty-checking-slow-batch", "index-write-cost"]
tested_with: ["JDK 25", "Spring Boot 3.5", "Hibernate 6.6", "PostgreSQL 18"]
results:
  - value: "174 s → 4 s"
    label: "100,000 rows over a 1 ms network"
  - value: "0"
    label: "batches with IDENTITY, even with batch_size=50"
  - value: "93 s → 2.6 s"
    label: "UUID ids, after telling Spring Data they're new"
---

> **TL;DR:** I saved 100,000 books with Spring Data's `saveAll` against PostgreSQL, once on the same machine and once through a proxy adding about **1 ms** of network round trip, which is typical between an app and its database. With **`GenerationType.IDENTITY`**, it took **174 seconds**, and setting **`hibernate.jdbc.batch_size=50`** changed nothing: Hibernate sent **0 batches**, and logged nothing about it. Switching to a **sequence** with batching took **4 seconds**, 44× faster. Two details brought it back to 93 seconds: a sequence with **`allocationSize = 1`** (one extra round trip per row), and a **UUID set in the constructor** (Spring Data ran a `SELECT` per row to check whether each book already existed). `reWriteBatchedInserts` barely mattered for Hibernate's batches of 50, but did for plain JDBC batches of 1,000. Flushing and clearing every 1,000 rows halved the memory. Over the same network, plain JDBC batches took under a second and `COPY` 0.3 s.

Importing a catalog, loading a CSV, copying data between systems: sooner or later, someone writes this, and it works fine in the tests with 50 rows:

```java
List<Book> books = parse(file);
bookRepository.saveAll(books);
```

With 100,000 rows in production, it takes minutes. The usual advice is "turn on JDBC batching", and depending on how your entity's id is generated, that setting may do nothing at all.

I wanted to see exactly what each piece changes: the id strategy, batching, the PostgreSQL driver's rewrite option, memory, and how far you get by stepping outside JPA.

## The setup

- **JDK 25**, **Spring Boot 3.5** with Spring Data JPA (**Hibernate 6.6**), **PostgreSQL 18** with pgjdbc 42.7, on a laptop.
- A `book` table with five columns (title, author, ISBN, pages, publication date), and one copy of it per id strategy.
- Each run inserts **100,000** books in one transaction, in a fresh JVM, into an empty table.
- Hibernate's statistics count how many statements and batches it sent.
- Every run was done twice:
  - **Same machine**: a round trip to PostgreSQL took **0.035 ms**. Three runs each, median reported.
  - **Through a 1 ms network**: a small TCP proxy I wrote, which delays every packet by 0.25 ms in each direction. A measured round trip took **0.96 ms**, which is typical inside one data center. The proxy also counts how many times the app sent something to the database. One run each, since every run took seconds to minutes.

The second setup is the one that matters. On the same machine, round trips are nearly free and most of the differences shrink to a few seconds. In production they don't.

## 1. `IDENTITY`: one insert, two round trips, no batching

This is the most common mapping, and the one most tutorials show:

```java
@Entity
class Book {
    @Id @GeneratedValue(strategy = GenerationType.IDENTITY)
    Long id;
    ...
}
```

The database assigns the id when the row is inserted. That means Hibernate can't know a book's id until its insert has run, so it inserts each book on its own. Batching is turned off for that entity, and setting `batch_size` doesn't change that:

```
                                     same machine   1 ms network   statements   batches   sends to DB
IDENTITY, default settings               4.9 s         174.1 s       100,000         0      200,061
IDENTITY, hibernate.jdbc.batch_size=50   5.1 s         173.5 s       100,000         0      200,061
```

The setting was definitely applied: it was listed in Hibernate's settings at startup. Even with Hibernate's logging at `DEBUG`, there was **not one line** saying that batching was off for this entity. The only way to see it was to count.

On the same machine, it's 5 seconds, which is easy to live with. Over a 1 ms network, it's almost **3 minutes**, because every row waits for the database.

> [!NOTE] Not explained
> Each insert cost **two** round trips, not one: the proxy counted 200,061 sends for 100,000 rows. From the sixth insert on, pgjdbc sent a lone `Sync` message before each one. A plain JDBC loop doing the same insert with generated keys needed only one send per row. I didn't track down which call in the stack sends the extra one.

## 2. A sequence, with batching: 4 seconds

With a sequence, Hibernate can get ids **before** inserting, so it can collect inserts and send them together:

```java
@Id
@GeneratedValue(strategy = GenerationType.SEQUENCE, generator = "book_seq")
@SequenceGenerator(name = "book_seq", sequenceName = "book_seq", allocationSize = 50)
Long id;
```

```sql
create sequence book_seq increment by 50;   -- must match allocationSize
```

With `allocationSize = 50`, one call to the sequence reserves 50 ids, and Hibernate hands them out in memory. Batching still has to be turned on; Spring Boot doesn't set it:

```properties
spring.jpa.properties.hibernate.jdbc.batch_size=50
```

```
                                     same machine   1 ms network   statements   batches   sends to DB
sequence, no batching                    2.9 s          89.8 s       102,000         0      102,056
sequence, batch_size=50                  1.1 s           4.0 s         2,000     2,000        4,057
sequence, batch_size=50, rewrite         1.1 s           4.1 s         2,000     2,000        4,057
```

Without batching, the sequence alone halved the time: one round trip per row instead of two, plus a sequence call every 50 rows (the extra 2,000 statements). **With batching, 174 seconds became 4**: 2,000 batches of 50 inserts, plus 2,000 sequence calls.

The third line adds pgjdbc's **`reWriteBatchedInserts=true`** to the JDBC URL, which turns a batch of single-row inserts into multi-row `insert ... values (...), (...), ...` statements. With Hibernate's batches of 50, it made no measurable difference here. It did with bigger batches (section 5).

{{< bars title="100,000 rows over a 1 ms network" unit=" s" >}}
IDENTITY | 174.1
IDENTITY + batch_size | 173.5
sequence, no batching | 89.8
sequence, allocationSize = 1 | 92.9
UUID set in code | 93.3
UUID + Persistable | 2.6
*sequence + batch_size | 4.0
JDBC batchUpdate | 0.84 | 0.84 s
COPY | 0.31 | 0.31 s
{{< /bars >}}

## 3. `allocationSize = 1`: batching, and still 93 seconds

`allocationSize = 1` looks harmless, and it's common: it's what people choose hoping for ids without gaps (sequences have gaps anyway, after every rollback), or what you get if the sequence in the database was created with the default `increment by 1` and someone matched the annotation to it.

```
                                          same machine   1 ms network   statements   batches   sends to DB
sequence, allocationSize = 1, batch, rewrite    3.0 s         92.9 s      100,000     2,000      102,057
```

The inserts were still batched: 2,000 batches. But every single book needed its own call to the sequence first, so that's 100,000 round trips again, and almost all of the gain from batching was gone.

If the sequence's `increment by` and `allocationSize` have to change, change them **together**: the annotation tells Hibernate how many ids one call reserves, and the sequence has to actually step by that much.

## 4. UUIDs set in the constructor: a `SELECT` for every row

UUIDs avoid the sequence entirely, and generating them in Java is common:

```java
@Entity
class Book {
    @Id
    UUID id = UUID.randomUUID();
    ...
}
```

```
                                   same machine   1 ms network   statements   batches   sends to DB
UUID set in code, batch, rewrite       3.5 s         93.3 s        100,000     2,000      102,057
```

There's no sequence here, so where do the 100,000 statements come from? With SQL logging on, the answer was right there (columns shortened):

```sql
select ... from book where id=?
select ... from book where id=?
select ... from book where id=?
insert into book (author,isbn,pages,published,title,id) values (?,?,?,?,?,?)
...
```

Spring Data's `save()` has to decide whether an entity is new (`persist`) or existing (`merge`). By default, it looks at the id: `null` means new. These books already have an id the moment they're created, so Spring Data treats every one as existing and calls `merge`, and `merge` loads the row first to see if it's there. One `SELECT` per book, then the batched inserts.

The fix is to tell Spring Data when an entity is new:

```java
@Entity
class Book implements Persistable<UUID> {
    @Id
    UUID id = UUID.randomUUID();

    @Transient
    boolean isNew = true;

    public UUID getId() { return id; }
    public boolean isNew() { return isNew; }

    @PostPersist @PostLoad
    void markNotNew() { isNew = false; }
}
```

```
                                   same machine   1 ms network   statements   batches   sends to DB
UUID + Persistable, batch, rewrite     1.2 s          2.6 s              0     2,000        2,058
```

No `SELECT`s, and no sequence calls either, so this was even faster than the sequence version: **93 seconds became 2.6**.

> [!NOTE] Not measured
> A `@Version` field with a wrapper type (`Long`, `null` until the first save) also makes Spring Data treat the entity as new, and gives you [optimistic locking](/tech/optimistic-locking-lost-updates/). I didn't measure it here.

## 5. Memory, and stepping outside JPA

`saveAll` with a list keeps every entity alive until the transaction ends: the list holds them, and so does Hibernate's persistence context, which tracks every entity it has saved. A plain loop that flushes and clears every 1,000 rows lets them go:

```java
@Transactional
public void importBooks(Iterator<BookRow> rows) {
    int i = 0;
    while (rows.hasNext()) {
        entityManager.persist(toBook(rows.next()));
        if (++i % 1_000 == 0) {
            entityManager.flush();
            entityManager.clear();
        }
    }
}
```

```
                                       same machine   1 ms network   peak heap
saveAll(list of 100,000), sequence         1.1 s           4.0 s      182–199 MB
persist + flush/clear every 1,000          0.8 s           4.1 s      104–106 MB
```

Half the memory, and about the same speed. (The first case also builds the whole list up front, so the difference is the list and the persistence context together.) With 100,000 small rows, both fit easily. With millions, or wide rows, the first one is the version that runs out of memory.

And if you don't need entities at all, JDBC is right there:

```java
jdbcTemplate.batchUpdate(
    "insert into book (title, author, isbn, pages, published) values (?,?,?,?,?)",
    books, 1_000,
    (ps, b) -> {
        ps.setString(1, b.title());
        ps.setString(2, b.author());
        ps.setString(3, b.isbn());
        ps.setInt(4, b.pages());
        ps.setObject(5, b.published());
    });
```

PostgreSQL's `COPY` is faster still. pgjdbc exposes it through `CopyManager`:

```java
try (Connection c = dataSource.getConnection()) {
    CopyManager copy = c.unwrap(PGConnection.class).getCopyAPI();
    copy.copyIn("copy book (title, author, isbn, pages, published) from stdin", reader);
}
```

```
                                       same machine   1 ms network   sends to DB
JDBC batchUpdate, batches of 1,000        0.53 s         0.84 s          1,192
... with reWriteBatchedInserts            0.33 s         0.47 s            838
COPY                                      0.21 s         0.31 s            206
```

Here, with batches of 1,000, `reWriteBatchedInserts` cut the time by about 40%. Both skip everything JPA gives you: no entity callbacks, no cascades, no generated ids in your objects. For an import job, that's often fine.

## The results

All numbers are for 100,000 rows in one transaction.

| What | Same machine | 1 ms network |
|---|---:|---:|
| `IDENTITY`, with or without `batch_size` | 4.9–5.1 s | **174 s** |
| Sequence, no batching | 2.9 s | 90 s |
| Sequence, `allocationSize = 1`, batched | 3.0 s | 93 s |
| UUID set in code, batched | 3.5 s | 93 s |
| **Sequence (50) + `batch_size=50`** | 1.1 s | **4.0 s** |
| UUID + `Persistable`, batched | 1.2 s | 2.6 s |
| JDBC `batchUpdate` + rewrite | 0.33 s | 0.47 s |
| `COPY` | 0.21 s | 0.31 s |

The pattern in every row is the same: **count the round trips**. Anything that needs one per row costs about 90 seconds per 100,000 rows at 1 ms. `IDENTITY` paid that twice. Batching only helps if nothing else is still making a round trip per row.

## The checklist

- [ ] Entities you insert in bulk don't use `GenerationType.IDENTITY`; batching is silently off for them
- [ ] `spring.jpa.properties.hibernate.jdbc.batch_size` is set; Spring Boot doesn't set it for you
- [ ] Sequences use an `allocationSize` above 1, and the sequence's `increment by` matches it
- [ ] Entities with ids set in code implement `Persistable` (or have a `@Version`), so `save()` doesn't run a `SELECT` per row
- [ ] Hibernate's statistics or SQL log confirm batches are actually being sent; the logs won't tell you otherwise
- [ ] Bulk loops flush and clear every few hundred or thousand rows
- [ ] Imports that don't need entities use JDBC batches with `reWriteBatchedInserts=true`, or `COPY`
- [ ] Bulk insert performance is tested against a database over a real network, not on the same machine
