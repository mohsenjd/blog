---
title: "Spring Events and @TransactionalEventListener: Where the Listener Runs, and When It Never Does"
date: 2026-12-26T00:01:00Z
draft: false
slug: spring-events-transactional-listener
description: "I ran Spring application events inside and outside transactions. A plain listener ran inside the publisher's transaction, added its 100 ms to the call, and rolled the order back when it threw. An AFTER_COMMIT listener never ran without a transaction, and its exception reached nobody but the log. An @Async listener could not see the row it was told about."
topics: ["java", "spring-jpa", "practices"]
tags: ["spring", "events", "transactions", "async", "listener"]
related: ["transactional-surprises", "db-locks-during-http-calls", "async-default-executor-lookup"]
tested_with: ["JDK 25", "Spring Framework 6.2", "H2 2.3 (in-memory)"]
results:
  - value: "123 ms vs 15 ms"
    label: "publishing call with a 100 ms plain listener vs a transaction listener that does no work"
  - value: "0 rows"
    label: "left in the table when a plain listener threw: the order was rolled back"
  - value: "no error"
    label: "seen by the caller when an AFTER_COMMIT listener threw: one log line, order committed"
---

> **TL;DR:** "Save the order, then publish an event, and let a listener send the email" looks like a clean separation. I tested it with Spring Framework 6.2, JDK 25 and an in-memory database. (1) A plain **`@EventListener` is just a method call**, on the publisher's thread, **inside its transaction**: a 100 ms listener made the call take **123 ms**, and a listener that threw **rolled back the order** (0 rows). (2) **`@TransactionalEventListener`** (after commit) ran after the commit, and when the order failed it did **not run at all**. (3) Published **without a transaction**, it was **silently skipped** unless `fallbackExecution = true`. (4) When it **threw**, the caller **returned normally**, the order stayed committed, and the only trace was one log line. (5) A database write in it was kept or lost **depending on the connection's auto-commit setting**, and `REQUIRES_NEW` made it safe. (6) An `@Async` plain listener started about 10 ms after the event and **could not see the order row**, while `@Async` plus after-commit could.

Events are a nice way to keep "what happened" apart from "what to do about it". The catch is that Spring's rules for *when* and *on which thread* a listener runs depend on the annotation, on whether there is a transaction, and on the thread pool. These are the cases I ran.

## The setup

- **Spring Framework 6.2.19**, **JDK 25**, an in-memory **H2** database, and a plain `AnnotationConfigApplicationContext` with `@EnableTransactionManagement` and `@EnableAsync`. No web server, no Boot.
- A `Shop` bean with a `@Transactional place(...)` method: it inserts a row into `orders`, publishes `OrderPlaced`, optionally pauses, and optionally throws.
- Listeners print the thread name and the time. After each run I count the rows from a **new** connection, so I see what was really committed.
- The data is made up: one order for a book called "Dune".

## 1. A plain `@EventListener` is a method call inside your transaction

```java
@Transactional
public void place(...) {
  jdbc.update("insert into orders ...");
  events.publishEvent(new OrderPlaced(id, title));   // listener runs right here
}
```

With a listener that "sends an email" (100 ms):

```text
[   7 ms] main   row inserted
[  16 ms] main   plain @EventListener starts; actual tx active = true
[ 121 ms] main   plain listener done
[ 121 ms] main   publishEvent returned
caller: returned normally after 123 ms
```

It ran on the **same thread** (`main`), **inside the open transaction**, and the publisher waited for it. If the listener is a mail call, the database transaction (and its connection) stays open for the length of the mail call.

Then a listener that throws:

| Case | What the caller saw | Rows in `orders` |
|---|---|---|
| listener throws `IllegalStateException` | the **same exception**, thrown out of `place(...)` | **0** |

The event "decoupled" nothing: a failing email listener cancelled the order that had just been inserted.

## 2. `@TransactionalEventListener`: after the commit, or never

`@TransactionalEventListener` waits for the transaction. The default phase is `AFTER_COMMIT`.

| Case | Order of events | Rows |
|---|---|---|
| order succeeds | row inserted, `publishEvent` returns, **then** the listener runs (15 ms total) | 1 |
| order throws after publishing | row inserted, `publishEvent` returns, only the `AFTER_ROLLBACK` listener runs | 0 |

So an after-commit listener never reports an order that was rolled back. That is the main reason to use it. Two details I saw:

- It still ran on **`main`**, the caller's thread. Slow work in it still delays the caller, only after the commit instead of before.
- Inside it, `actual tx active = true` but `synchronization active = false`. The transaction is already committed, and the connection is still attached to the thread. That's the source of section 5.

## 3. No transaction: the listener silently doesn't run

I published the same event from a method **without** `@Transactional`:

| Listener | Did it run? |
|---|---|
| `@TransactionalEventListener` | **No.** No error, no log line. The order was saved (1 row). |
| `@TransactionalEventListener(fallbackExecution = true)` | Yes, right at `publishEvent` |

An after-commit listener fires only when there is a transaction to wait for. If someone calls the same service method from a place that has no transaction (a scheduled job, a test, another thread, a refactoring that moved the `@Transactional`), the email just stops being sent, and nothing says so.

## 4. A failing after-commit listener: the caller never finds out

| Step | Result |
|---|---|
| listener throws `IllegalStateException` | the caller **returned normally**, after 17 ms |
| rows in `orders` | **1** (committed) |
| where the error went | one `SEVERE` log line: "TransactionSynchronization.afterCompletion threw exception", with the stack trace |

That is arguably the right behaviour (the order really is committed), but it means that **a lost email is a log line and nothing else**. There is no retry, no failed request, and the user sees a success. If the side effect must not be lost, an event is not enough: store a row in the same transaction ("email to send") and let a job send it and mark it done. That is advice, not something I measured.

## 5. A database write inside an after-commit listener

I made the listener insert an audit row with `JdbcTemplate`:

| Case | Audit rows afterwards |
|---|---|
| listener writes, connection handed out with **auto-commit on** | **1** (kept) |
| listener writes, connection handed out with **auto-commit off** | **0** (lost, with no error) |
| listener is `@Transactional(propagation = REQUIRES_NEW)` | **1** in both setups |
| listener is annotated with plain `@Transactional` | the **application refused to start** |

The write runs on the connection of the transaction that has already committed. My explanation (I didn't trace the driver): with auto-commit on, resetting the connection after the transaction commits the pending write as a side effect. With auto-commit off, it is dropped. So the same code works in one environment and loses data in another, which is the worst kind of bug. The startup error for plain `@Transactional` is helpful:

```text
@TransactionalEventListener method must not be annotated with @Transactional
unless when declared as REQUIRES_NEW or NOT_SUPPORTED
```

The [lock and connection post](/tech/db-locks-during-http-calls/) shows the same trap from the other side. Declare `REQUIRES_NEW` on any listener that writes.

## 6. `@Async` listeners and the row that isn't there yet

To get the email off the request path, people add `@Async`. I made the publisher wait 200 ms before it commits, as a busy transaction might, and had the listener look for the new row:

| Listener | Time it ran | Could it see the order row? | Caller took |
|---|---|---|---|
| `@Async @EventListener` | about **10 ms** after the event was published | **No** (`false`) | 230 ms |
| `@Async @TransactionalEventListener` (after commit) | after the commit | **Yes** (`true`) | 228 ms |

The plain async listener starts immediately, on another thread, **before the commit**, so it reads the database as it was and finds nothing. In real code that shows up as "order not found" errors that happen only sometimes, depending on timing. After-commit plus `@Async` waits for the commit and then runs on another thread. Which pool that thread comes from is a separate question (see the post on [default executors](/tech/async-default-executor-lookup/)).

## The results

| What I ran | Result |
|---|---|
| Plain `@EventListener`, 100 ms of work | on the caller's thread, **inside** the transaction, call took **123 ms** |
| Plain listener throws | exception reaches the caller, **0 rows** (order rolled back) |
| After-commit listener, order succeeds | runs **after** the commit, 15 ms total |
| After-commit listener, order fails | **not run**; only the rollback listener runs |
| After-commit listener, no transaction | **silently skipped**; runs with `fallbackExecution = true` |
| After-commit listener throws | caller returns normally, order stays, **one log line** |
| After-commit listener writes a row | **kept** with auto-commit on, **lost** with it off, safe with `REQUIRES_NEW` |
| Plain `@Transactional` on such a listener | **startup failure** |
| `@Async` plain listener | ran before the commit and **couldn't see** the row |
| `@Async` after-commit listener | ran after the commit and **saw** the row |

## What I'd do

- **Know which kind of listener you wrote.** `@EventListener` is part of the publisher's transaction and can fail it. `@TransactionalEventListener` is after it.
- **Use after-commit for side effects outside the database** (email, messages, cache clearing), and `@Async` on it when they're slow.
- **Never use `@Async` with a plain `@EventListener` when the listener reads data the publisher just wrote.**
- **Put `REQUIRES_NEW` on any listener that writes to the database.**
- **Decide about no-transaction callers**: add `fallbackExecution = true` if the side effect should still happen, and a test that publishes both with and without a transaction.
- **Treat a thrown exception in an after-commit listener as a lost job.** Catch it, record it somewhere you will see it, and if it matters, use a row in the same transaction instead of an event.
- **Search the logs** for "TransactionSynchronization.afterCompletion threw exception".

> [!NOTE] Not measured
> I didn't run Spring Boot, JPA or Hibernate (a Hibernate session flushes at commit, which changes what a listener sees), JTA transactions, event ordering with `@Order`, generic or inherited event types, a multicaster with its own executor, or `@TransactionalEventListener` in reactive code. The `@Async` rows used the default executor and a 200 ms pause that I added to widen the timing window. One machine, one run per case with fixed pauses, so the numbers show the order of events, not capacity.

## The checklist

- [ ] For each listener: is it `@EventListener` (inside the publisher's transaction) or `@TransactionalEventListener` (after it)?
- [ ] Can a plain listener's exception, or its slowness, now cancel or delay the publisher?
- [ ] Does anything publish the same event from a method with no transaction, and is `fallbackExecution` what you want there?
- [ ] Does every after-commit listener that writes data declare `REQUIRES_NEW`?
- [ ] Is a failure in an after-commit listener recorded somewhere other than one log line?
- [ ] Does any `@Async` listener read data written by the publisher, without waiting for the commit?
- [ ] Is there a test that publishes with a transaction, without one, and with a failing order?

Related: the proxy rules behind all of this are in [Transactional surprises](/tech/transactional-surprises/), the connection and lock side is in [Locks held during HTTP calls](/tech/db-locks-during-http-calls/), and the thread pool that an `@Async` listener uses is in [Which thread pool does @Async use](/tech/async-default-executor-lookup/).
