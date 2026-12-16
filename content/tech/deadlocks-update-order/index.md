---
title: "29 Deadlocks Cut Throughput by 20×: Update Order in PostgreSQL and JPA"
date: 2026-12-14T00:01:00Z
draft: false
slug: deadlocks-update-order
description: "Orders that took stock from 3 books each, in whatever order they came in, hit only 29 deadlocks in 20 seconds, but ran at 126 orders per second instead of 2,464 with the same updates sorted by id. Every deadlock froze the requests behind it for PostgreSQL's 1-second deadlock_timeout. Retrying saved every order and kept the throughput low. With JPA entities, one Hibernate setting, order_updates, removed the deadlocks."
topics: ["databases", "spring-jpa"]
tags: ["postgresql", "deadlocks", "hibernate", "jpa", "transactions", "performance"]
related: ["optimistic-locking-lost-updates", "transactional-surprises", "double-click-two-orders", "postgres-job-queue-skip-locked"]
tested_with: ["JDK 25", "Spring Boot 3.5", "Hibernate 6.6", "PostgreSQL 18"]
results:
  - value: "126 → 2,464"
    label: "orders per second, update order random vs sorted by id"
  - value: "29"
    label: "deadlocks in 20 seconds, enough to cause it"
  - value: "546 → 3,700"
    label: "orders/s with JPA entities, after hibernate.order_updates=true"
---

> **TL;DR:** 16 threads placed orders for 3 random books each, out of 100 popular books, by running `UPDATE book SET stock = stock - 1` for each book in the order the customer added them. In 20 seconds, only **29** orders failed with `deadlock detected`. But the app handled **126 orders per second**, and the same code with the book ids **sorted** first handled **2,464**, with no deadlocks at all. The failures weren't the expensive part: PostgreSQL waits **1 second** (`deadlock_timeout`) before checking for a deadlock, and during that second every other order that needs one of those books waits too. **Retrying** deadlocked orders made every order succeed, but throughput stayed at 151 per second, with a p99 of 2 seconds. With JPA entities, Hibernate sends its updates in the order the entities were loaded, so the same deadlocks happened at commit; **`hibernate.order_updates=true`** sorted them and took it from 546 to **3,700** orders per second.

A deadlock sounds like something that happens in complicated code: nested locks, background jobs, a mistake somewhere. In a web app, the most common one is much simpler: two requests update the **same rows** in a **different order**.

The usual advice is "sort your updates", and "deadlocks are rare and PostgreSQL resolves them, so just retry". I wanted to see how much each of those matters, and what Spring and Hibernate do on their own.

## The smallest deadlock

Two sessions, each updating books 1 and 2, in opposite order, with a short pause in between:

```sql
-- session 1                                 -- session 2
BEGIN;                                       BEGIN;
UPDATE book SET stock = stock - 1            UPDATE book SET stock = stock - 1
 WHERE id = 1;                                WHERE id = 2;
-- (0.5 s of other work)                     -- (0.5 s of other work)
UPDATE book SET stock = stock - 1            UPDATE book SET stock = stock - 1
 WHERE id = 2;   -- waits for session 2       WHERE id = 1;   -- waits for session 1
```

Each session holds a row lock the other one needs, so neither can continue. PostgreSQL doesn't check for this immediately. A session that has been waiting for a lock for **`deadlock_timeout`** (1 second by default) runs the check, finds the cycle, and cancels one of the transactions:

```text
ERROR:  deadlock detected
DETAIL:  Process 1587 waits for ShareLock on transaction 756; blocked by process 1591.
         Process 1591 waits for ShareLock on transaction 755; blocked by process 1587.
HINT:  See server log for query details.
CONTEXT:  while updating tuple (0,2) in relation "book"
```

The other transaction then continues as if nothing happened. The waiting is on purpose: most lock waits end on their own, and checking every waiting session for cycles all the time would be expensive.

## The setup

- **JDK 25**, **Spring Boot 3.5** with Spring Data JPA (**Hibernate 6.6**, a pool of 20 connections), **PostgreSQL 18** with its defaults, on a laptop.
- A `book` table with 10,000 rows (id, title, stock).
- **16 threads** place orders in a loop for 20 seconds. Each order takes 1 from the stock of **3 different books**, chosen at random from the **100 most popular** (ids 1 to 100), in one transaction.
- Between books, each order spends **1 ms** on "other work", the way real code builds order lines, checks prices or writes an audit row.
- I count orders that committed, orders that failed, and the latency of each order from the first attempt to the end (including retries).

The stock update is a plain Spring Data query, run once per book:

```java
@Modifying
@Query("update Book b set b.stock = b.stock - :n where b.id = :id")
int takeStock(long id, int n);

@Transactional
public void placeOrder(List<Long> bookIds) {
    for (Long id : bookIds) {           // in the order the customer added them
        bookRepository.takeStock(id, 1);
        // ...other work for this line
    }
}
```

## 1. 29 deadlocks, 20 times slower

| Update order | Orders/s | Failed | p50 | p99 | Slowest |
|---|---:|---:|---:|---:|---:|
| As the customer added them | **126** | 29 | 5.6 ms | **1,028 ms** | 2,058 ms |
| Sorted by book id | **2,464** | **0** | 5.0 ms | 21 ms | 58 ms |

{{< bars title="Orders per second, 16 threads, 3 of 100 popular books per order" unit="" >}}
random order | 126
random order + retry | 151
random order, deadlock_timeout 100 ms | 918
*sorted by id | 2464
{{< /bars >}}

29 failed orders out of 2,547 is about 1%. If you only looked at the error rate, it would look like a minor problem: retry and move on.

The throughput tells a different story. Sorting the ids made the same code **20 times faster**. Without sorting, the median order still took 5.6 ms, but 1% of orders took over a second, and those slow orders held row locks on popular books the whole time. Any other order that needed one of those books queued behind them, and so did the orders behind those. With 16 threads and 100 popular books, a single deadlock stalled a good part of the app for a full second. With 29 of them in 20 seconds, the app spent a large share of the test waiting for `deadlock_timeout` to expire.

Sorting doesn't remove the waiting. Two orders that need the same book still wait for each other, which is why the sorted version's p99 was 21 ms and not 6. But every order now takes its locks in the same order, so a waiting order is always waiting for one that can finish. There's never a cycle, so nothing ever waits for `deadlock_timeout`.

## 2. Retrying: every order succeeded, still slow

The common fix is to catch the error and retry the whole transaction. Spring translates PostgreSQL's deadlock error (SQL state `40P01`) into a `CannotAcquireLockException`, a `PessimisticLockingFailureException`:

```text
org.springframework.dao.CannotAcquireLockException: JDBC exception executing SQL [update book b1_0 set stock=(b1_0.stock-?) where b1_0.id=?] [ERROR: deadlock detected
 <- org.hibernate.exception.LockAcquisitionException: ...
 <- org.postgresql.util.PSQLException: ERROR: deadlock detected
```

I retried deadlocked orders, up to 3 attempts in total, with a random pause of 5–20 ms before each retry:

| Random order | Orders/s | Failed | Retries | p99 | Slowest |
|---|---:|---:|---:|---:|---:|
| No retry | 126 | 29 | 0 | 1,028 ms | 2,058 ms |
| Up to 3 attempts | 151 | **0** | 24 | **2,005 ms** | 3,031 ms |

Every order succeeded, and nothing else improved. Retrying deals with the failed transaction; it does nothing about the second that every deadlock costs the others. A retried order also paid for the deadlock once, and then waited again, so its p99 doubled to 2 seconds.

The retry has to wrap the **whole transaction**, not the statement that failed: after the error, the transaction is aborted, and every statement in it is rolled back. In Spring, that means retrying outside the `@Transactional` method (with Spring Retry, or a loop in the caller), never inside it.

## 3. A shorter `deadlock_timeout` helped, but didn't fix it

If the 1-second wait is the expensive part, what about waiting less? I set `deadlock_timeout` to 100 ms and ran the random-order version again:

| Random order | Orders/s | Deadlocks | p99 | Slowest |
|---|---:|---:|---:|---:|
| `deadlock_timeout = 1s` (default) | 126 | 29 | 1,028 ms | 2,058 ms |
| `deadlock_timeout = 100ms` | 918 | **203** | 132 ms | 423 ms |
| `deadlock_timeout = 100ms`, with retry | 886 | 195 (all retried) | 201 ms | 389 ms |
| Sorted, default 1 s | **2,464** | 0 | 21 ms | 58 ms |

Throughput went up 7×, and there were 7 times as many deadlocks: with less time spent stuck, more orders ran, and more of them collided. It's still well under the sorted version. It also changes a server-wide setting: every lock wait longer than 100 ms in the database now runs the deadlock check, and lock waits get logged sooner if `log_lock_waits` is on. It's a way to limit the damage of deadlocks you can't avoid, not a replacement for avoiding them.

## 4. JPA entities: the update order is the load order

Most JPA code doesn't run `UPDATE` queries itself. It loads entities, changes them, and lets Hibernate write the changes at commit:

```java
@Transactional
public void placeOrder(List<Long> bookIds) {
    for (Long id : bookIds) {
        Book book = bookRepository.findById(id).orElseThrow();
        book.setStock(book.getStock() - 1);
        // ...other work for this line
    }
}   // Hibernate flushes here: one UPDATE per changed book
```

The `SELECT`s don't lock anything, so all the row locks are taken at the end, in a burst. That's why this version was faster than the one above even with random order: each lock was held for a fraction of a millisecond, not for the rest of the order. But the `UPDATE`s are still sent in some order, and by default Hibernate sends them in the order the entities were loaded, which here is the customer's order:

| JPA entities | Orders/s | Failed | p99 | Slowest |
|---|---:|---:|---:|---:|
| Loaded in random order (default) | 546 | 23 | **1,005 ms** | 2,011 ms |
| Loaded in random order, `hibernate.order_updates=true` | **3,700** | **0** | 5 ms | 61 ms |
| Loaded in sorted order | 3,665 | 0 | 6 ms | 65 ms |

**`hibernate.order_updates=true`** makes Hibernate sort the updates in each flush by entity type and id before sending them, so it fixed the deadlocks without changing the code that loads the entities:

```properties
spring.jpa.properties.hibernate.order_updates=true
```

It's off by default. It only sorts within one flush, so it doesn't help if the code flushes in the middle of the transaction (explicitly, or because Hibernate flushes before running a query), or if the transaction mixes entity changes with `UPDATE` queries like the ones in the earlier sections. In those cases, sorting the ids yourself is the reliable fix.

> [!NOTE] Not measured
> Deadlocks also come from places I didn't test here: a `SELECT ... FOR UPDATE` on a list of rows without an `ORDER BY`, an `UPDATE` that changes many rows at once in the order it happens to find them, inserts that conflict on a unique key, and foreign key checks. The fix is usually the same idea (take the locks in a consistent order, or fewer of them), but I didn't measure them.

## 5. Finding them

Deadlocks are easy to miss. The application sees an occasional `CannotAcquireLockException`, maybe retried and never logged, and slow requests with no obvious cause. A few places to look:

- **PostgreSQL's log**, which records every deadlock with the queries involved. With prepared statements, it shows the parameters as `$1`, `$2`, not their values:

  ```text
  ERROR:  deadlock detected
  DETAIL:  Process 1986 waits for ShareLock on transaction 251713; blocked by process 1983.
           Process 1983 waits for ExclusiveLock on tuple (77,98) of relation 16385 of database 16384; blocked by process 1991.
           Process 1991 waits for ShareLock on transaction 251723; blocked by process 1986.
           Process 1986: update book b1_0 set stock=(b1_0.stock-$1) where b1_0.id=$2
  ```

  That one involved **three** orders, each waiting for the next.
- **`pg_stat_database.deadlocks`**, a counter per database that's easy to graph and alert on.
- **`log_lock_waits = on`**, which logs every lock wait longer than `deadlock_timeout`. Long waits are often the same problem before it becomes a deadlock.
- **Latency percentiles** with a cluster just above `deadlock_timeout`: here, the p99 sat at 1,005–1,028 ms in every random-order run without retries.

## The results

16 threads, 20 seconds, 3 of 100 popular books per order:

| What | Orders/s | Failed | p99 |
|---|---:|---:|---:|
| `UPDATE` per book, random order | 126 | 29 | 1,028 ms |
| Same, retried | 151 | 0 | 2,005 ms |
| Same, `deadlock_timeout = 100ms` | 918 | 203 | 132 ms |
| **`UPDATE` per book, sorted by id** | **2,464** | **0** | **21 ms** |
| JPA entities, random order | 546 | 23 | 1,005 ms |
| **JPA entities, `order_updates=true`** | **3,700** | **0** | **5 ms** |
| JPA entities, sorted | 3,665 | 0 | 6 ms |

The number of deadlocks wasn't the problem: 29 in 20 seconds. Each one stopped everything that needed the same rows for a full second.

## The checklist

- [ ] Transactions that update several rows of the same table update them in a consistent order, usually sorted by primary key
- [ ] `hibernate.order_updates=true` is set in apps that change several entities of the same type in one transaction
- [ ] Code doesn't flush in the middle of such transactions, or sorts the ids itself
- [ ] Deadlock retries wrap the whole transaction, with a limit and a short random pause, and every retry is logged or counted
- [ ] `pg_stat_database.deadlocks` is graphed, with an alert when it rises
- [ ] `log_lock_waits` is on, so long lock waits show up before they become deadlocks
- [ ] `deadlock_timeout` is only lowered as a stopgap, after the update order is fixed where possible
- [ ] Load tests use realistic hot rows (a few popular items), not uniformly random ones that never collide
