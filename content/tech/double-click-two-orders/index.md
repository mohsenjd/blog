---
title: "One Double Click, Two Orders: Why \"Check First\" Doesn't Stop Duplicates"
date: 2026-12-06T00:01:00Z
draft: false
slug: double-click-two-orders
description: "I sent 100 double clicks to a Spring Boot order API. The plain version created 200 orders. Checking for an existing order first still let 37 to 44 duplicates through, and 82 with two instances. An idempotency key backed by a unique constraint created exactly 100, every time. Here's the experiment and the fix."
topics: ["databases", "practices"]
tags: ["idempotency", "postgresql", "spring", "concurrency", "rest"]
related: ["second-instance-surprises", "optimistic-locking-lost-updates", "apache-httpclient-defaults", "retries-make-outages-worse", "deadlocks-update-order", "postgres-job-queue-skip-locked", "soft-delete-surprises", "write-skew-isolation-levels", "thread-safe-collections-arent-thread-safe-code", "get-or-create-upsert"]
tested_with: ["Spring Boot 3.5", "PostgreSQL 18"]
results:
  - value: "200"
    label: "orders from 100 double clicks"
  - value: "37–44"
    label: "duplicates per 100 with check-first"
  - value: "100"
    label: "orders with an idempotency key, every run"
---

> **TL;DR:** A double click, or a client that retries after a timeout, sends the same "place order" request twice. I measured three versions of an order API. The plain one turned **100 double clicks into 200 orders**. The obvious fix, **checking for an existing order first**, still created **37 to 44 duplicates** per 100, and **82** when the two clicks reached different instances. Retries after a timeout got through it **every time**. What worked was an **idempotency key**: the client sends the same key with every attempt, and a **unique constraint** in the database lets only one order exist per key. That gave **exactly 100 orders** in every run.

Every shop has seen it: a customer clicks "Place order", nothing seems to happen, so they click again. Or the network is slow, the mobile app's HTTP client times out, and it retries. Either way, the server receives the same order **twice**, and unless it's built for that, it creates two.

Disabling the button helps with the first case and does nothing for the second. The server has to handle it. I wanted to see how well the common approaches actually do.

## The setup

- A **Spring Boot 3.5** bookstore API with `POST /orders` and **PostgreSQL 18**.
- Creating an order takes about **150 ms**: a stand-in for the real work, like checking stock and looking up prices.
- **100 customers** each double-click: two identical requests, the second one **0 to 100 ms** after the first.
- Three versions of the endpoint, all inside one `@Transactional` method:

```java
// v1: just insert
work();
insert into orders (customer_email, book_id, qty) values (?, ?, ?)

// v2: check for a recent identical order first
select id from orders
 where customer_email = ? and book_id = ? and created_at > now() - interval '1 minute'
// found one? return it. Otherwise:
work();
insert into orders ...

// v3: an Idempotency-Key header, and a unique constraint on it
insert into orders (..., idempotency_key) values (..., ?)
    on conflict (idempotency_key) do nothing returning id
// inserted? do the work. Otherwise: return the existing order.
```

## The result

```
v1: 100 double clicks -> 200 orders, 100 customers with a duplicate
v2: 100 double clicks -> 137 orders,  37 customers with a duplicate
v3: 100 double clicks -> 100 orders,   0 customers with a duplicate
```

The plain version did what you'd expect: every double click became two orders.

The interesting one is **v2**. It looks correct, and in a unit test it is: send a request, send it again, get the same order back. But under real timing, **more than a third** of the double clicks still produced two orders. I ran it three times: 37, 44 and 40 duplicates.

## Why "check first" fails

Here's the timeline of a double click with a 50 ms gap (a sketch, not a log):

```text
t=0 ms     click 1: select ... -> nothing found
t=0 ms     click 1: starts the work (150 ms)
t=50 ms    click 2: select ... -> nothing found   (click 1 hasn't committed yet)
t=50 ms    click 2: starts the work
t=150 ms   click 1: insert, commit
t=200 ms   click 2: insert, commit                -> a second order
```

The check only sees orders that are already **committed**. Any second click that arrives while the first one is still working finds nothing and goes ahead. The duplicates aren't bad luck: they're every double click faster than the request itself. The only reason v2 caught any at all is that some second clicks came after the first had finished.

### Two instances: worse

With the first click going to one instance and the second to another, as happens behind any proxy that spreads requests across instances:

```
v2, two instances: 182 orders, 82 customers with a duplicate
v3, two instances: 100 orders,  0 customers with a duplicate
```

82 out of 100. Anything held in memory, like a `synchronized` block or a local cache of recent orders, has the same problem: it only works until there's a [second instance](/tech/second-instance-surprises/).

## Retries: check first catches none of them

The second source of duplicates is retries. I sent 20 orders from a client that gives up after **100 ms** and tries once more. The server doesn't know the client gave up: it finishes the first request anyway.

```
v1 (same key):            first attempt timed out 20 times, retry 200 -> 40 orders for 20 customers
v2 (same key):            first attempt timed out 20 times, retry 200 -> 40 orders for 20 customers
v3 (same key):            first attempt timed out 20 times, retry 200 -> 20 orders for 20 customers
v3 (new key per attempt): first attempt timed out 20 times, retry 201 -> 40 orders for 20 customers
```

Check first caught **zero** of the 20 retries: each one arrived while the first attempt was still working. And from the client's side, the retry looked like a perfect success: a `200` every time.

The last line matters too. An idempotency key only works if the client **generates it once per order** and sends the same key with every attempt. A key generated per HTTP request is just a random header.

## The fix: an idempotency key and a unique constraint

The idea: the client creates a unique key when the customer starts the order (a UUID is fine) and sends it in a header with every attempt. The server stores the key **in the same row** as the order, with a unique constraint:

```sql
alter table orders add column idempotency_key text unique;
alter table orders add column request_hash text;
```

```java
@Transactional
public Result create(String key, NewOrder o) {
    String hash = sha256(o.customerEmail() + "|" + o.bookId() + "|" + o.qty());
    List<Long> inserted = jdbc.queryForList("""
        insert into orders (customer_email, book_id, qty, idempotency_key, request_hash)
        values (?, ?, ?, ?, ?)
        on conflict (idempotency_key) do nothing
        returning id""",
        Long.class, o.customerEmail(), o.bookId(), o.qty(), key, hash);

    if (!inserted.isEmpty()) {
        work();                                   // the real work, in the same transaction
        return new Result(inserted.get(0), false);
    }
    var existing = jdbc.queryForMap(
        "select id, request_hash from orders where idempotency_key = ?", key);
    if (!hash.equals(existing.get("request_hash"))) throw new KeyReused();
    return new Result((Long) existing.get("id"), true);
}
```

The key point is that the database, not the application, decides who's first. Two transactions can both run a `select` and see nothing, but they can't both insert the same value into a unique column. Here's what two clicks with the same key, 20 ms apart, got back:

```
click 1: order 1 [201, 0.157s] Idempotent-Replayed: false
click 2: order 1 [200, 0.131s] Idempotent-Replayed: true
orders in database: 1
```

Click 2's insert hit the key that click 1 had just inserted but not yet committed. PostgreSQL made it **wait** until click 1 committed, then `on conflict do nothing` skipped the insert, and click 2 returned the **same order**. Same result in three out of three runs. If click 1 had failed and rolled back, click 2's insert would have gone through instead, and the customer would still get exactly one order.

Two more cases worth handling:

```
the same request again:              order 1 [200, 0.002s] Idempotent-Replayed: true
same key, different order (qty 3):   this Idempotency-Key was already used for a different order [422]
```

A repeated request gets the original result, quickly. A key reused for a **different** request is rejected instead of silently returning the wrong order: that's what the `request_hash` is for. It catches client bugs that reuse one key for everything.

### Details that matter

- **Do the work in the same transaction as the insert.** If the work fails, the key disappears with the rollback and the customer can try again. If the key is saved in a separate transaction first, a failure leaves a key with no order behind it, and every retry gets "already done".
- **Return what the first request returned.** My example only returns the order id. A real API should store the response (status and body) with the key, so a retry gets exactly what the first attempt would have returned.
- **Keys don't have to live forever.** Keep them as long as a client could reasonably retry; a day is common. If the key lives on the order row, as here, that's free.
- **Use a natural key when you have one.** If the client already has something unique per order, like a cart or checkout id, a unique constraint on that does the same job without a new header.
- **Retries in your own code count too.** If one service calls another and retries on a timeout, the same rules apply. HTTP clients sometimes [retry on their own](/tech/apache-httpclient-defaults/), so check whether yours does, and only retry `POST`s when the other side accepts an idempotency key.

This isn't the same problem as two users changing the same data: that's [lost updates](/tech/optimistic-locking-lost-updates/), and it needs a different fix. Here it's the **same** user sending the **same** request twice, and the server has to recognize it.

## The checklist

- [ ] Every endpoint that **creates** something (orders, bookings, sign-ups, emails) is safe to call twice
- [ ] Duplicates are prevented by a **unique constraint**, not by a `select` before the insert
- [ ] Clients generate an **idempotency key once per action** and send the same one on every retry
- [ ] A key reused with a **different request** is rejected, not answered with the old result
- [ ] The key is saved in the **same transaction** as the work, so a failure doesn't leave a key with nothing behind it
- [ ] Retries return the **original response**, not an error or a new resource
- [ ] Duplicate requests are tested **concurrently**, not one after the other, and with **two instances**
