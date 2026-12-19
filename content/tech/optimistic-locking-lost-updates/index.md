---
title: "Optimistic Locking: The Lost Update Nobody Noticed"
date: 2026-12-02T00:01:00Z
draft: false
slug: optimistic-locking-lost-updates
description: "Two people edit the same book, both get a success message, and one change silently disappears. Why that happens in JPA, why @DynamicUpdate only half-fixes it, what @Version catches, the two common cases it doesn't (edits across HTTP requests, bulk updates), and how to tell the user. Reproduced with Hibernate 6.6 and PostgreSQL 18."
topics: ["spring-jpa", "databases"]
tags: ["jpa", "hibernate", "optimistic-locking", "concurrency", "rest"]
related: ["second-instance-surprises", "db-locks-during-http-calls", "hibernate-n-plus-one", "transactional-surprises", "double-click-two-orders", "jpa-bulk-inserts", "deadlocks-update-order", "write-skew-isolation-levels"]
tested_with: ["Spring Boot 3.5", "Hibernate 6.6.15", "PostgreSQL 18"]
---

> **TL;DR:** When two people edit the same row, the last save wins and the first change is silently lost. No error, no log line. `@DynamicUpdate` only helps when they change different fields. `@Version` makes the second save fail instead, **but only within one transaction**: the usual "load, copy the form's fields, save" REST endpoint still loses updates unless you compare the version the client saw. Bulk `UPDATE` queries skip the version entirely. And when a conflict happens, return a **409** (or use `ETag` and `If-Match`), and don't blindly retry.

Here's a bug that never shows up in logs, monitoring or tests.

Two people in the bookstore's admin panel open the same book, *Dune*, at about the same time. Alice lowers the price from 19.99 to 14.99 for a sale. Bob receives two new copies and changes the stock from 10 to 12. Both click "Save". Both see "Saved successfully".

Afterwards the database says: price **19.99**, stock 12. Alice's sale is gone. Nobody gets an error, and Alice only finds out when a customer asks why the sale price isn't showing.

This is called a **lost update**, and with JPA it's the default behaviour. I reproduced it, and every fix, with **Spring Boot 3.5.0**, **Hibernate 6.6.15** and **PostgreSQL 18**. Every output below is copied from real runs.

## 1. The lost update

A plain entity, nothing special:

```java
@Entity
class Book {
    @Id Long id;
    String title;
    BigDecimal price;
    int stock;
}
```

Two transactions load the same book. Alice's commits first, then Bob's:

```
A loaded: price=19.99, stock=10
B loaded: price=19.99, stock=10
A sets price 14.99, commits
update plain_books set price=?,stock=?,title=? where id=?
B sets stock 12, commits
update plain_books set price=?,stock=?,title=? where id=?
database now: {price=19.99, stock=12}
```

Look at the SQL. Bob only changed `stock`, but Hibernate's `UPDATE` writes **every column**, using the values Bob loaded before Alice saved. So Bob's update quietly writes the old price back.

Both transactions were correct on their own. Nothing failed. The database did exactly what it was told. That's what makes lost updates so hard to notice: there's simply no signal.

## 2. `@DynamicUpdate` only half-fixes it

If the problem is that Hibernate writes all columns, why not only write the changed ones? That's what `@DynamicUpdate` does:

```java
@Entity
@DynamicUpdate
class Book { ... }
```

Same two edits:

```
A sets price 14.99, commits
update dynamic_books set price=? where id=?
B sets stock 12, commits
update dynamic_books set stock=? where id=?
database now: {price=14.99, stock=12}
```

Both changes survive. But only because Alice and Bob changed **different** fields. If they both change the price, say Alice to 14.99 and Bob to 17.99:

```
A sets price 14.99, commits
update dynamic_books set price=? where id=?
B sets price 17.99, commits
update dynamic_books set price=? where id=?
database now: {price=17.99, stock=10}
```

Bob overwrote Alice's price without ever seeing it. Maybe that's what Bob wanted, maybe not. The point is that nobody *decided*: the change that happened to commit last won.

`@DynamicUpdate` makes lost updates rarer, which arguably makes them worse: they still happen, just not often enough to be noticed.

## 3. `@Version`: make the second save fail

The actual fix is **optimistic locking**: add a version number to the row, and only allow an update if the version is still the one you loaded.

```java
@Entity
class Book {
    @Id Long id;
    String title;
    BigDecimal price;
    int stock;
    @Version Long version;
}
```

Same race as in section 1:

```
A loaded: price=19.99, stock=10, version=0
B loaded: price=19.99, stock=10, version=0
A sets price 14.99, commits
update books set price=?,stock=?,title=?,version=? where id=? and version=?
B sets stock 12, commits
update books set price=?,stock=?,title=?,version=? where id=? and version=?
B failed: ObjectOptimisticLockingFailureException: Row was updated or deleted by another transaction (or unsaved-value mapping was incorrect): [demo.Book#1]
database now: {price=14.99, stock=10, version=1}
```

Every `UPDATE` now has `and version=?` at the end and sets a new version. Alice's update matches version 0 and sets it to 1. Bob's update also asks for version 0, which no longer exists, so it updates **zero rows**. Hibernate notices and throws. Alice's price is safe, and Bob gets an error instead of silently destroying her change.

It's called "optimistic" because nothing is locked while people are editing: it assumes conflicts are rare and only checks at the moment of saving. That's exactly right for edit forms, where someone might keep a page open for ten minutes. (Holding a real database lock for ten minutes would be a disaster: see [Don't Hold a Database Lock While You Make an HTTP Call](/tech/db-locks-during-http-calls/).)

So add `@Version` and you're done? Not quite. In a typical REST API, the setup above almost never happens.

## 4. Gap one: edits that span two HTTP requests

In section 3, both edits happened inside transactions that were open at the same time. Real edits don't work like that. Alice's edit is **two separate requests**: a `GET` that loads the form, and a `PUT` minutes later that saves it. The transaction from the `GET` is long gone by the time she clicks "Save".

Here's the most common way to write the `PUT`, with `@Version` on the entity:

```java
@PutMapping("/books/{id}")
@Transactional
BookDto update(@PathVariable long id, @RequestBody BookDto form) {
    Book book = em.find(Book.class, id);
    book.title = form.title();
    book.price = form.price();
    book.stock = form.stock();
    return BookDto.of(book);
}
```

Alice and Bob each load the form, then save:

```
GET (Alice): {"id":1,"title":"Dune","price":19.99,"stock":10,"version":0}
GET (Bob):   {"id":1,"title":"Dune","price":19.99,"stock":10,"version":0}
Alice saves price 14.99  [HTTP 200]
Bob saves stock 12       [HTTP 200]
GET:         {"id":1,"title":"Dune","price":19.99,"stock":12,"version":2}
```

**Alice's price is lost again**, with `@Version` on the entity and two successful responses. The version went from 0 to 2, so it did its job... for each `PUT` on its own. Bob's `PUT` loaded the *current* book (version 1, with Alice's price), then copied all of his form's fields onto it, including the old price. From the database's point of view, Bob's update was perfectly up to date.

The version that matters is the one **Bob saw when he opened the form**, and the server never looked at it.

### Copying the version onto the entity doesn't work

The tempting fix is to set the version from the form before saving:

```java
Book book = em.find(Book.class, id);
book.version = form.version();   // 0, from Bob's form
book.price = form.price();
...
```

```
Alice saves price 14.99  [HTTP 200]
Bob saves stock 12       [HTTP 200]
GET:         {"id":1,"title":"Dune","price":19.99,"stock":12,"version":2}
```

Same lost update. For an entity it has loaded, Hibernate checks against the version **it loaded**, not the value in the field. Changing the field doesn't change the check. (The JPA specification also says applications shouldn't modify the version field.)

### Compare the version explicitly

What works is comparing the client's version with the current one, yourself:

```java
@PutMapping("/books/{id}")
@Transactional
BookDto update(@PathVariable long id, @RequestBody BookDto form) {
    Book book = em.find(Book.class, id);
    if (!book.version.equals(form.version())) {
        throw new ResponseStatusException(HttpStatus.CONFLICT,
            "This book was changed by someone else");
    }
    book.title = form.title();
    book.price = form.price();
    book.stock = form.stock();
    return BookDto.of(book);
}
```

```
Alice saves price 14.99  [HTTP 200]
Bob saves stock 12       [HTTP 409]
GET:         {"id":1,"title":"Dune","price":14.99,"stock":10,"version":1}
```

Alice's price survives, and Bob is told that the book changed.

But isn't there still a race? If both requests check the version at the same moment, both checks pass. That's where `@Version` comes back in. I made the endpoint pause for half a second after the check and sent both saves at nearly the same time, so **both passed the check**:

```
Alice  [HTTP 200]
Bob    [HTTP 409]
GET:   {"id":1,"title":"Dune","price":14.99,"stock":10,"version":1}
```

Bob's `UPDATE ... where version=0` matched zero rows at commit, exactly like section 3. So the two work together: **your check** catches edits based on an old form, and **`@Version`** catches the tiny window between your check and the commit.

## 5. Gap two: bulk updates skip the version

The shop's checkout sells a copy with a single, efficient statement:

```java
em.createNativeQuery("update books set stock = stock - 1 where id = 1").executeUpdate();
```

Meanwhile, Bob is changing the price in the admin panel:

```
A loaded: price=19.99, stock=10, version=0
B loaded: price=19.99, stock=10, version=0
update books set stock = stock - 1 where id = 1
A sells one copy with a native update, commits
B sets price 17.99, commits
update books set price=?,stock=?,title=?,version=? where id=? and version=?
database now: {price=17.99, stock=10, version=1}
```

**The sale disappeared.** Stock is back at 10, but one copy was sold. The native `UPDATE` didn't touch the version, so Bob's version check passed, and his update wrote the stock he had loaded before the sale.

A JPQL bulk update does the same:

```
update books b1_0 set stock=(b1_0.stock-1) where b1_0.id=1
A sells one copy with a JPQL update, commits
B sets price 17.99, commits
update books set price=?,stock=?,title=?,version=? where id=? and version=?
database now: {price=17.99, stock=10, version=1}
```

Bulk updates, JPQL or native, go straight to the database and bypass the entity's versioning. That's documented, but very easy to miss, especially when the bulk update and the entity edit live in different parts of the code.

**The fix:** make bulk updates increase the version too. Hibernate has a keyword for that, `update versioned`:

```java
em.createQuery("update versioned Book b set b.stock = b.stock - 1 where b.id = 1").executeUpdate();
```

```
update books b1_0 set stock=(b1_0.stock-1),version=(b1_0.version+1) where b1_0.id=1
A sells one copy with 'update versioned', commits
B sets price 17.99, commits
B failed: ObjectOptimisticLockingFailureException: Row was updated or deleted by another transaction (or unsaved-value mapping was incorrect): [demo.Book#1]
database now: {price=19.99, stock=9, version=1}
```

The sale is kept, and Bob's stale update fails. In native SQL, do the same yourself: `set stock = stock - 1, version = version + 1`.

## 6. What to tell the user

An `ObjectOptimisticLockingFailureException` that isn't handled becomes a **500 Internal Server Error**, which is wrong: nothing is broken on the server. The right answer is **409 Conflict**, with a message the user can act on. A `@RestControllerAdvice` turns the exception into one everywhere:

```java
@RestControllerAdvice
class Errors {
    @ExceptionHandler(ObjectOptimisticLockingFailureException.class)
    ProblemDetail conflict(ObjectOptimisticLockingFailureException e) {
        return ProblemDetail.forStatusAndDetail(HttpStatus.CONFLICT,
            "This book was changed by someone else. Reload it and apply your change again.");
    }
}
```

```
{"type":"about:blank","title":"Conflict","status":409,"detail":"This book was changed by someone else. Reload it and apply your change again.","instance":"/books/1/slow-checked"}
```

Use a `ProblemDetail` (or your own body) for the message. With the `ResponseStatusException` from section 4, Spring Boot's default error response **leaves the reason out**: Bob's 409 body didn't contain "This book was changed by someone else" at all.

### Or let HTTP do it: `ETag` and `If-Match`

HTTP has a built-in way to do exactly this. The `GET` returns the version as an **`ETag`** header, and the client sends it back in an **`If-Match`** header when saving:

```
GET /books/1           -> ETag: "0"
Alice: If-Match: "0"   -> HTTP 200
Bob:   If-Match: "0"   -> HTTP 412, ETag: "1"
No If-Match header     -> HTTP 428
```

**412 Precondition Failed** means "the thing you based your change on has changed". **428 Precondition Required** means "you must tell me which version you're changing", so clients can't skip the check by leaving the header out. It's the same version check as section 4, in a form that HTTP clients, caches and API tools already understand.

### Don't blindly retry

The natural reaction to an exception is to catch it and try again. For a form edit, that's exactly wrong: retrying Bob's save means reloading the book and applying **his stale form** again, which is the lost update all over again, just with extra steps.

Whether retrying is right depends on what the change *means*:

- **"Set the price to 19.99"** (a form): don't retry. Show the user the current data and let them decide.
- **"Sell one copy"** (an action): retrying is fine, as long as each attempt **reloads** the book and applies the action again, so it subtracts 1 from the *current* stock.

## Optimistic or pessimistic?

The alternative is pessimistic locking: lock the row (`select ... for update`) so the second transaction waits instead of failing. It works well when the whole read-change-write happens in one short transaction, like "sell one copy". It doesn't work for edit forms: you can't hold a database lock while someone has a page open.

As a rule of thumb: **anything a human edits** gets optimistic locking. **Short, automatic operations** can use a pessimistic lock, or better, a single atomic `UPDATE`, as in [5 Things That Break When You Run a Second Instance](/tech/second-instance-surprises/).

## The checklist

- [ ] Entities that people edit have a **`@Version`** field
- [ ] The version is **sent to the client** with the data, and **sent back** with the change
- [ ] Update endpoints **compare** the client's version with the current one (copying it onto the entity doesn't work)
- [ ] Bulk updates use **`update versioned`**, or increase the version in SQL
- [ ] Conflicts return **409** (or **412** with `If-Match`) with a useful message, not a 500
- [ ] Nothing **retries a form edit** automatically; actions that retry reload the data first
