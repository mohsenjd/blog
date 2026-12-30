---
title: "@Transactional Doesn't Do What You Think: 5 Traps"
date: 2026-12-02T00:03:00Z
draft: false
slug: transactional-surprises
description: "A @Transactional method with no transaction, a failed order that still commits, an exception you caught that rolls everything back anyway, a readOnly change that silently disappears, and REQUIRES_NEW taking the whole app down at exactly 10 concurrent requests. Five Spring traps, each reproduced with PostgreSQL."
topics: ["spring-jpa", "databases"]
tags: ["spring", "transactions", "hibernate", "hikaricp", "postgresql"]
related: ["optimistic-locking-lost-updates", "hibernate-n-plus-one", "db-locks-during-http-calls", "migrations-that-lock-production", "bigger-connection-pool-slower", "connection-pool-leaks", "open-in-view-holds-connections", "long-transactions-block-vacuum", "deadlocks-update-order", "hibernate-dirty-checking-slow-batch", "write-skew-isolation-levels", "spring-bean-scope-surprises", "spring-events-transactional-listener", "spring-proxy-self-invocation"]
tested_with: ["Spring Boot 3.5", "Hibernate 6.6", "PostgreSQL 18"]
results:
  - value: "10"
    label: "concurrent requests to stall the app with REQUIRES_NEW"
---

> **TL;DR:** `@Transactional` only works when the call goes **through Spring's proxy**: calling a method in the same class, or a `private` method, gets no transaction at all. Checked exceptions **commit** by default. Catching an exception thrown by another `@Transactional` method can still roll back everything, with `UnexpectedRollbackException`. `readOnly = true` silently drops entity changes. And `REQUIRES_NEW` needs a **second connection**, so with Spring Boot's default pool of 10, ten concurrent requests wait for each other until they all time out.

`@Transactional` looks like the simplest annotation in Spring: put it on a method, and everything inside either happens completely or not at all. Most of the time, that's true. But it has a few rules that aren't visible in the code, and when you break one, nothing warns you. The method just runs without the guarantee you thought you had.

I reproduced each trap with **Spring Boot 3.5.0** (Hibernate 6.6, HikariCP) and **PostgreSQL 18**, in a small bookstore app: orders, stock and an audit log. Every output below is copied from real runs.

## 1. Calls inside the same class skip the transaction

An order import saves several orders. The import should be all or nothing, so `saveAll` is `@Transactional`:

```java
@Service
class OrderService {

    public void importOrders(List<String> titles) {
        saveAll(titles);
    }

    @Transactional
    public void saveAll(List<String> titles) {
        for (String t : titles) {
            if (t.isBlank()) throw new IllegalArgumentException("order without a title");
            jdbc.update("insert into orders(title, status) values (?, 'NEW')", t);
        }
    }
}
```

I imported three orders, where the third one is invalid, and checked inside `saveAll` whether a transaction was actually running:

```
saveAll: transaction active = false
saved order for Dune
saved order for Emma
failed: order without a title
orders in database: 2
```

**No transaction.** The import failed, and two of the three orders stayed in the database anyway.

Now the exact same `saveAll`, called from a *different* bean:

```
saveAll: transaction active = true
saved order for Dune
saved order for Emma
failed: order without a title
orders in database: 0
```

All or nothing, as intended.

The reason: Spring doesn't change your class. It wraps the bean in a **proxy**, and the proxy starts and ends the transaction around each call that goes *through* it. Other beans call the proxy. But `importOrders` calls `saveAll` directly on `this`, the real object, so the proxy never sees the call and `@Transactional` is ignored.

**`private` methods are ignored too**, for the same reason: the proxy can't intercept them.

```java
@Transactional
private void savePrivately(List<String> titles) { ... }
```

```
savePrivately: transaction active = false
failed: order without a title
orders in database: 2
```

**The fix:** make sure the call goes through the proxy:

- Put `@Transactional` on the method that's called from outside (here, `importOrders`).
- Or move the transactional method to a separate bean and call it from there.
- Or use `TransactionTemplate` when you need a transaction around just part of a method. It's plain code, so it can't be skipped.

## 2. Checked exceptions commit

An order is saved first, then stock is checked. Not enough stock throws a checked exception:

```java
class OutOfStockException extends Exception { ... }

@Transactional
public void placeOrder(String title, int qty) throws OutOfStockException {
    jdbc.update("insert into orders(title, status) values (?, 'NEW')", title);
    int stock = jdbc.queryForObject("select stock from books where title = ?", Integer.class, title);
    if (stock < qty) throw new OutOfStockException("only " + stock + " left of " + title);
}
```

One copy of *Dune* in stock, an order for two:

```
failed: OutOfStockException: only 1 left of Dune
orders in database: 1
```

The method failed, and **the order was committed anyway**.

By default, Spring only rolls back for **unchecked** exceptions (`RuntimeException` and `Error`). For a checked exception it assumes you're signalling an expected business outcome, and commits whatever happened before it. That's a convention from Java EE, and it surprises almost everyone the first time.

**The fix:** tell Spring to roll back on any exception:

```java
@Transactional(rollbackFor = Exception.class)
```

```
failed: OutOfStockException: only 1 left of Dune
orders in database: 0
```

Or use unchecked exceptions for failures that should undo the work. Many teams simply make all their business exceptions extend `RuntimeException` for this reason.

## 3. Catching an exception doesn't save the transaction

The shop tries to reserve stock. If that fails, it should save a backorder instead. The stock reservation lives in another bean and is `@Transactional` too:

```java
@Service
class Inventory {
    @Transactional
    public void reserve(String title, int qty) {
        int updated = jdbc.update(
            "update books set stock = stock - ? where title = ? and stock >= ?", qty, title, qty);
        if (updated == 0) throw new IllegalStateException("not enough stock for " + title);
    }
}

@Service
class Shop {
    @Transactional
    public void placeOrderOrBackorder(String title, int qty) {
        try {
            inventory.reserve(title, qty);
            jdbc.update("insert into orders(title, status) values (?, 'NEW')", title);
        } catch (IllegalStateException e) {
            log("caught: " + e.getMessage() + ", saving a backorder instead");
            jdbc.update("insert into orders(title, status) values (?, 'BACKORDER')", title);
        }
        log("placeOrderOrBackorder finished normally");
    }
}
```

The exception is caught, the backorder is saved, the method finishes normally. And then:

```
caught: not enough stock for Dune, saving a backorder instead
placeOrderOrBackorder finished normally
failed: UnexpectedRollbackException: Transaction silently rolled back because it has been marked as rollback-only
orders in database: []
```

**Nothing was saved**, not even the backorder.

`reserve` didn't get its own transaction. By default (`Propagation.REQUIRED`), it **joins** the one that `placeOrderOrBackorder` already started. When the exception passed through `reserve`'s proxy, Spring marked that shared transaction as **rollback-only**. Catching the exception afterwards doesn't undo the mark, so at the end, the commit turns into a rollback and Spring throws `UnexpectedRollbackException`.

**The fix:** don't use exceptions across a transactional boundary for things you plan to handle:

- Let `reserve` **return a result** (`boolean`, or a small result type) instead of throwing for "not enough stock".
- Or check the stock first, and only call `reserve` when it can succeed.
- `@Transactional(noRollbackFor = IllegalStateException.class)` on `reserve` also works, but it's easy to forget why it's there.

(`REQUIRES_NEW` on `reserve` would also avoid this, but see section 5 first.)

## 4. `readOnly` silently drops changes

A method that's supposed to read the catalog is marked `readOnly`, which is good practice. Later, someone adds a small change to it:

```java
@Transactional(readOnly = true)
public void rename(long id, String title) {
    Book b = em.find(Book.class, id);
    b.title = title;
}
```

```
select b1_0.id,b1_0.stock,b1_0.title from books b1_0 where b1_0.id=?
renamed in memory to: Dune (Deluxe Edition)
title in database: Dune
```

**No error, no `UPDATE`, no change.** Normally Hibernate notices that a loaded entity changed and writes it at commit. In a read-only transaction, Spring tells Hibernate not to flush, so the change exists only in memory and is thrown away.

The same method writing with `JdbcTemplate` instead does fail, because Spring also marks the database connection as read-only, and PostgreSQL enforces it:

```
failed: UncategorizedSQLException: ... ERROR: cannot execute INSERT in a read-only transaction
```

So `readOnly` is more than documentation: it changes behaviour, and with JPA, the change is **silent**. Keep it on methods that really only read (it saves Hibernate some work), and make sure a method that writes never ends up running inside one. That includes a write method called from a `readOnly` method: with the default propagation it joins the read-only transaction.

## 5. `REQUIRES_NEW` can freeze the whole app

Every order should write an audit row, and the audit row should be saved even if the order later fails. That sounds like a job for `REQUIRES_NEW`:

```java
@Service
class AuditLog {
    @Transactional(propagation = Propagation.REQUIRES_NEW)
    public void record(String event) {
        jdbc.update("insert into audit_log(event) values (?)", event);
    }
}

@Transactional
public void placeOrder(String title) {
    jdbc.update("insert into orders(title, status) values (?, 'NEW')", title);
    // ...other work, about 200 ms
    audit.record("order placed: " + title);
}
```

`REQUIRES_NEW` *pauses* the current transaction and starts a new one. A transaction is tied to a database connection, so the new one needs a **second connection**, while the first is still held. Each order now needs two connections at the same time.

With Spring Boot's defaults (a HikariCP pool of **10** connections, and a **30-second** wait for a free one), I sent 9 orders at the same time, then 10:

```
9 concurrent order(s): 9 succeeded in 296 ms; orders=9, audit rows=9
10 concurrent order(s): 0 succeeded in 30220 ms; orders=0, audit rows=0
```

Nine orders: fine, in 0.3 seconds. Ten orders: **all ten failed, after 30 seconds**:

```
HikariPool-1 - Connection is not available, request timed out after 30006ms (total=10, active=10, idle=0, waiting=4)
failed: CannotCreateTransactionException: Could not open JPA EntityManager for transaction
```

Ten requests took all ten connections for their orders. Then each one asked for a second connection for its audit row, and none was free, because every connection was held by a request that was itself waiting. They all waited for each other until the timeout. And during those 30 seconds, **every other request** in the app that needed the database waited too.

It's a cliff, not a slope: everything works perfectly up to the pool size, so it passes every test, and then falls over completely under real load.

**The fixes:**

- **Use one transaction** when the audit row may be rolled back together with the order. That's often fine: if the order didn't happen, the "order placed" entry shouldn't exist either. With the audit in the same transaction, even a pool of **2** handled 10 concurrent orders:

  ```
  10 concurrent order(s): 10 succeeded in 1069 ms; orders=10, audit rows=10
  ```

- **Write the audit after the transaction**, if it must survive a failed order: call it from the caller, *after* the transactional method returns, so the request never holds two connections at once.
- If you do keep `REQUIRES_NEW`, size the pool for it: requests that need two connections, times your maximum concurrency, must fit in the pool, including the time the inner transaction takes.

## The checklist

- [ ] `@Transactional` methods are called **from another bean**, never via `this`, and are never `private`
- [ ] Failures that should undo work are **unchecked**, or use `rollbackFor = Exception.class`
- [ ] Methods called inside a transaction **return results** for expected outcomes instead of throwing exceptions you plan to catch
- [ ] `readOnly = true` is only on methods that never write, and no write method runs inside one
- [ ] `REQUIRES_NEW` is rare, and the pool is sized for **two connections per request** where it's used
- [ ] A test checks that a failure **actually rolls back**: assert the database is unchanged after an exception, not only that the exception was thrown
