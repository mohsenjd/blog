---
title: "Both Requests Checked First: Write Skew at Every PostgreSQL Isolation Level, Measured"
date: 2026-12-19T00:12:00Z
draft: false
slug: write-skew-isolation-levels
description: "A rule like 'at most 3 reservations per customer' is checked with a count and then an insert. With two requests at once, READ COMMITTED and REPEATABLE READ both let 1,000 of 1,000 customers go over the limit. SERIALIZABLE stopped every one by failing one request in each pair, and cost no throughput once the retries were in place. Locking the customer row also worked, but was about 37% slower. In a free-running test, 3 to 8 customers per run went over the limit at READ COMMITTED and REPEATABLE READ."
topics: ["databases", "practices"]
tags: ["postgresql", "transactions", "isolation", "concurrency", "jdbc"]
related: ["double-click-two-orders", "optimistic-locking-lost-updates", "transactional-surprises", "get-or-create-upsert"]
tested_with: ["JDK 25", "PostgreSQL 18", "pgjdbc 42.7"]
results:
  - value: "1,000 of 1,000"
    label: "customers over the limit at READ COMMITTED and at REPEATABLE READ"
  - value: "0"
    label: "customers over the limit with SERIALIZABLE or a row lock"
  - value: "-37%"
    label: "throughput with a row lock on every request"
---

> **TL;DR:** The rule: a customer can hold at most **3 reservations**. The code: count the customer's reservations, and insert a new one if the count is under 3. I sent two requests at the same time for each of **1,000 customers** who already had 2. At **READ COMMITTED** (PostgreSQL's default) **all 1,000** customers ended up with 4. At **REPEATABLE READ**, which many people assume is safe, it was **all 1,000** again: both requests saw 2, and neither saw the other's insert. At **SERIALIZABLE**, **0** went over the limit: PostgreSQL failed one request of every pair with error `40001`, and the application has to retry it. Locking the customer's row (`SELECT ... FOR UPDATE`) also gave **0**. In a free-running test with 8 threads, **3 to 8 customers** per run went over the limit at READ COMMITTED and REPEATABLE READ. SERIALIZABLE with retries ran at the same speed as READ COMMITTED (38.9k vs 38.2k requests per second), and the row lock was about **37% slower** (23.9k).

A unique constraint stops two rows with the same value. It can't express "at most 3 of these", "total can't go over the stock" or "at least one person on call". Those rules get checked in code: read something, decide, then write. When two requests do that at once, each one decides based on a state the other is about to change. This is called **write skew**, and it's the one concurrency bug that two of the three isolation levels in common use don't prevent.

## The setup

- **PostgreSQL 18**, local, and a Java program using plain JDBC (**pgjdbc 42.7.11**) on **JDK 25**.
- Two tables: `customer(id, name)` and `reservation(id, customer_id, book_id)`, with the rule **at most 3 reservations per customer**.
- The reservation code, in one transaction:

```java
int n = count("select count(*) from reservation where customer_id = ?");
if (n < 3) insert("insert into reservation(customer_id, book_id) values (?, ?)");
commit();
```

- Four ways to run it:

| Mode | What changes |
|---|---|
| `rc` | `READ COMMITTED`, the PostgreSQL default |
| `rr` | `REPEATABLE READ` |
| `ser` | `SERIALIZABLE`, and the code retries on `40001` |
| `lock` | `READ COMMITTED`, but the first statement is `select id from customer where id = ? for update` |

## 1. Two requests at the same moment

To force the overlap, each of 1,000 customers started with **2** reservations. Two threads then each ran the code above for the same customer, and waited for each other **after the count and before the insert**, so both had read `2` before either wrote.

| Mode | Customers over the limit (of 1,000) | Failed requests |
|---|---|---|
| READ COMMITTED | **1,000** | 0 |
| REPEATABLE READ | **1,000** | 0 |
| SERIALIZABLE | **0** | **1,000** (`40001`, one of each pair) |
| Row lock on the customer | **0** | 0 |

Every customer at READ COMMITTED and at REPEATABLE READ ended with **4 reservations**, and no error was raised anywhere.

**Why REPEATABLE READ doesn't help.** It gives each transaction a **snapshot**: the count sees the same data for the whole transaction, whatever others commit. That prevents a different class of bugs (seeing a row appear halfway through). Here, two snapshots each show 2 reservations, each transaction inserts a *different* row, and PostgreSQL has no reason to see a conflict. Nothing was updated twice, so [optimistic locking](/tech/optimistic-locking-lost-updates/) and first-updater-wins don't apply either. (In the test, the two requests always inserted different rows, which is the normal case.)

**Why SERIALIZABLE does.** At this level, PostgreSQL tracks which rows each transaction **read** as well as wrote. When two transactions each read something the other wrote, so that no one-at-a-time order could explain both results, it cancels one of them:

```text
ERROR: could not serialize access due to read/write dependencies among transactions
SQLSTATE 40001
```

That was exactly **one request per customer**: 1,000 failures for 1,000 pairs. The one that succeeded got the third reservation; the other, retried, would see 3 and be refused.

**Why the row lock does.** Both transactions first ask to lock the same customer row. One gets it; the other **waits** until the first commits, and then runs its count, which now sees the first insert. No failure, no retry, but also no overlap: the requests for one customer run one after another.

> [!NOTE] A timing artifact in the lock test
> In the row-lock version, the second request can't reach my "wait for each other" barrier, because it's blocked on the lock. My barrier gave up after 300 ms, which made that one test take 306 s for 1,000 pairs. The 0 customers over the limit is valid; that time isn't a cost of locking. The next section measures the real cost.

## 2. A free-running load

The forced overlap proves it can happen. How often does it happen without help? **8 threads**, each in a loop for **6 seconds**: pick a random customer, run the reservation code, and count a request that fails with `40001` as a retry. There was no waiting for each other. Afterwards, count the customers with more than 3 reservations.

With **20,000** customers (so two threads rarely pick the same one):

| Mode | Requests per second | Reservations made | Retries | Customers over the limit |
|---|---|---|---|---|
| READ COMMITTED | 38,158 | 59,985 | 0 | **7** |
| REPEATABLE READ | 37,675 | 59,978 | 0 | **3** |
| SERIALIZABLE (retry on `40001`) | **38,860** | 59,991 | 2,467 | **0** |
| Row lock | **23,941** | 59,394 | 0 | **0** |

{{< bars title="Requests per second, 8 threads, 20,000 customers" unit="" >}}
READ COMMITTED | 38158
REPEATABLE READ | 37675
SERIALIZABLE + retries | 38860
row lock | 23941
{{< /bars >}}

I ran the same test with only **200** customers, so collisions were more likely, and in two full runs the numbers of customers over the limit were **8 and 4** (READ COMMITTED) and **6 and 4** (REPEATABLE READ). SERIALIZABLE and the row lock gave **0** in every run I did. Throughput of the first three modes was in the same range in every run (**38–49k** per second), and the row lock was **24–29k**.

A few things about these numbers:

- **About 7 in 20,000 customers** broke the rule in one 6-second run, with 8 threads, on one machine. That's a small share, and it's the kind of bug that goes unnoticed for months. It doesn't mean the rate is low in production: it grows with the number of concurrent requests per customer, and every one of those customers was a real violation.
- **Most requests were refused** ("full"), because customers fill up quickly: 3 reservations each, and many more requests than that. So most of the time, the transaction is a read followed by a rollback or an empty commit.
- **SERIALIZABLE cost nothing here**, apart from 2,467 retries (about 1% of requests). That depends on the workload: it fails more when many transactions read and write the same rows, and it needs the application to retry.
- **The row lock was slower** because every request locked the customer row, including the ones that were going to be refused. I didn't measure exactly why it was 37% slower; taking a row lock in PostgreSQL writes to the row, which is a plausible part of it.

## The results

| What I measured | Result |
|---|---|
| Two requests for the same customer: READ COMMITTED / REPEATABLE READ | **1,000 of 1,000** customers over the limit |
| SERIALIZABLE / row lock | **0** over; 1,000 `40001` failures / no failures |
| Free-running, 8 threads: customers over the limit at READ COMMITTED and REPEATABLE READ | **3 to 8** per run |
| SERIALIZABLE with retries vs READ COMMITTED | **38.9k vs 38.2k** requests/s, 2,467 retries |
| Row lock on every request | **23.9k** requests/s (**-37%**) |

## What I'd do

- **Treat "read, decide, write" as a concurrency bug until proven otherwise**, any time the decision depends on rows other than the one being written: limits, quotas, stock, "no overlapping bookings", "at least one admin left".
- **If the rule can be a constraint, make it one.** A unique index covers "one per ...". A partial unique index covers "one active ...". A `CHECK` on a single row covers "stock ≥ 0" with an atomic `update ... set stock = stock - 1 where stock > 0`. Constraints work at every isolation level.
- **If it can't, either use SERIALIZABLE and retry**, or lock a row that all competing requests share (the customer, the book, an "account" row), and keep that transaction short.
- **With SERIALIZABLE, retries are part of the design.** `40001` isn't an error to show to the user; it means "run it again". Spring's `@Transactional(isolation = SERIALIZABLE)` doesn't retry for you. Keep transactions short and retry a limited number of times.
- **Don't count on REPEATABLE READ to prevent this.** It prevents other things, and the default is fine for most reads.
- **Write a test that runs the check twice at the same time**, with a barrier between the read and the write, as above. A test that calls the method twice in a row will always pass.

> [!NOTE] Not measured
> I didn't test Spring's `@Transactional` with these settings, Hibernate, advisory locks (`pg_advisory_xact_lock`), `SELECT ... FOR UPDATE` on the reservation rows themselves (which doesn't help when there are none yet), other databases, or workloads with long transactions, where SERIALIZABLE fails far more often. Everything ran on one local machine. The over-the-limit counts changed from run to run (3 to 8); the 0s did not.

## The checklist

- [ ] Which rules in the code are checked with a read, and then enforced with a write?
- [ ] Could any of them be a unique index, a partial unique index or a single-row condition instead?
- [ ] Is there a test with two simultaneous requests and a barrier between the read and the write?
- [ ] If SERIALIZABLE is used: does the code retry `40001`, and with a limit?
- [ ] If a row lock is used: is every competing path locking the same row, in the same order?

Related: the simplest case, two identical requests creating two orders, is in [double clicks and duplicate orders](/tech/double-click-two-orders/). When the two writers touch the same row, see [optimistic locking and lost updates](/tech/optimistic-locking-lost-updates/).
