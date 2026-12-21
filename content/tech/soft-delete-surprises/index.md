---
title: "Soft Delete Looks Like One Column: What deleted_at Breaks in PostgreSQL and Hibernate, Measured"
date: 2026-12-19T00:03:00Z
draft: false
slug: soft-delete-surprises
description: "I added soft delete to a bookstore schema and tested what breaks. Only 1 of 4 unique-constraint setups both let a deleted customer sign up again and blocked duplicates. With 94% of rows deleted, a partial index made 20,000 lookups 24 times faster and was 7 times smaller. In Hibernate 6.6, @SQLRestriction hid deleted rows from find and JPQL but not from native SQL, a lazy link to a deleted customer threw ObjectNotFoundException, and an eager one quietly became null."
topics: ["databases", "spring-jpa"]
tags: ["postgresql", "hibernate", "soft-delete", "indexes", "constraints"]
related: ["foreign-keys-might-not-exist", "double-click-two-orders", "postgres-ignores-your-index", "get-or-create-upsert", "not-in-null-trap"]
tested_with: ["JDK 25", "Hibernate 6.6", "PostgreSQL 18", "pgjdbc 42.7"]
results:
  - value: "1 of 4"
    label: "unique-constraint setups that worked with soft delete"
  - value: "24×"
    label: "faster lookups of active rows with a partial index"
  - value: "Exception vs null"
    label: "a lazy vs an eager link to a soft-deleted customer"
---

> **TL;DR:** Soft delete means marking a row as deleted (`deleted_at = now()`) instead of removing it. I tested what that breaks on PostgreSQL 18 and Hibernate 6.6. **Unique constraints**: a plain `unique (email)` stopped a deleted customer from signing up again. `unique (email, deleted_at)` let **two active customers share one email**. `NULLS NOT DISTINCT` failed when the same email was deleted twice in one transaction. Only a **partial unique index** (`where deleted_at is null`) did both jobs. **Performance**: with 94% of the rows deleted, each lookup of a customer's cart read 50 rows to return 3. A **partial index** made 20,000 lookups **24 times faster** (1,746 → 74 ms) and was **7 times smaller**. **Hibernate**: `@SQLRestriction` hid deleted rows from `find` and JPQL, but **native SQL still returned them**. A **lazy** link to a deleted customer threw **`ObjectNotFoundException`**, and an **eager** one quietly turned into **`null`**. `@SoftDelete` hides deleted rows the same way, and the unique constraint it generated still blocked the email.

Soft delete is usually added for a good reason: being able to undo a mistake, keeping history, or keeping old orders pointing at a customer who closed their account. The change looks small: one nullable column and a `where deleted_at is null` on the queries. But every part of the database that assumed "a row exists" or "a row is gone" now sees deleted rows that are still there.

## The setup

- **PostgreSQL 18**, local, default settings except `shared_buffers = 256MB`.
- **Hibernate 6.6** (the version Spring Boot 3.5 brings in), **pgjdbc 42.7**, **JDK 25**, with SQL logging on.
- Fictional bookstore data: customers with `example.com` emails, and a `cart_items` table.
- Timings are the median of 5 runs, with the data in memory.

## 1. Unique constraints: four setups, one that works

A customer signs up with `ana@example.com`, closes the account (soft delete), and later signs up again. What should happen: the second sign-up works, and there's never more than one **active** customer with the same email.

**Setup 1: `unique (email)`**, the constraint the table had before soft delete:

```sql
update customers set deleted_at = now() where email = 'ana@example.com';
insert into customers(email, name) values ('ana@example.com', 'Ana');
-- ERROR:  duplicate key value violates unique constraint "customers_email_key"
```

The deleted row still holds the email, so she can't sign up again.

**Setup 2: `unique (email, deleted_at)`**. The idea: the deleted row has a timestamp, the new one has `NULL`, so they differ. That part worked. But in PostgreSQL, **two NULLs are not equal**, so two active rows with the same email don't conflict either:

```sql
insert into customers(email, name) values ('ana@example.com', 'Ana');
insert into customers(email, name) values ('ana@example.com', 'Ana again');
select count(*) from customers where email = 'ana@example.com' and deleted_at is null;
-- 2
```

Two active customers with the same email, and no error. This setup protects nothing.

**Setup 3: `unique (email, deleted_at) nulls not distinct`** (PostgreSQL 15+). Now NULLs count as equal, so a second active row is rejected. But two **deleted** rows with the same email and the same `deleted_at` also conflict, and `now()` returns the **start time of the transaction**. So deleting, recreating and deleting again in one transaction fails:

```sql
begin;
insert into c2(email) values ('ben@example.com');
update c2 set deleted_at = now() where email = 'ben@example.com' and deleted_at is null;
insert into c2(email) values ('ben@example.com');
update c2 set deleted_at = now() where email = 'ben@example.com' and deleted_at is null;
-- ERROR:  duplicate key value violates unique constraint "c2_nnd"
```

That's rare in normal use, but it does happen in tests, imports and batch jobs that run in a single transaction.

**Setup 4: a partial unique index**, which only covers active rows:

```sql
create unique index customers_email_active on customers(email) where deleted_at is null;
```

A second active `ana@example.com` was rejected. After soft-deleting her, signing up again worked. At the end there were **4 rows** with her email and **1 active**. That's the behaviour soft delete needs.

| Setup | Sign up again after delete | Blocks two active rows |
|---|---|---|
| `unique (email)` | **no** | yes |
| `unique (email, deleted_at)` | yes | **no** |
| `... nulls not distinct` | yes, except twice in one transaction | yes |
| partial unique index | **yes** | **yes** |

## 2. Deleted rows are still in every index

Deleted rows pile up. A cart is a good example: items get removed or bought, but they stay in the table. I loaded **5,000,000 cart items** for 100,000 customers, with **94% soft-deleted**: each customer had 50 rows, 3 of them active. The table was 323 MB.

The query behind "show my cart":

```sql
select id, book_id, qty from cart_items where customer_id = 4242 and deleted_at is null;
```

With a normal index on `customer_id` (**34 MB**):

```text
Bitmap Heap Scan on cart_items  (rows=3)
  Filter: (deleted_at IS NULL)
  Rows Removed by Filter: 47
  Buffers: shared hit=53
  ->  Bitmap Index Scan on cart_cust  (rows=50)
```

The index found all **50** rows. PostgreSQL then visited the table for each one, and threw away **47** after checking `deleted_at`: **53 pages** read to return 3 rows. The index can't skip deleted rows, because it doesn't know about them.

A **partial index** only contains the active rows:

```sql
create index cart_cust_active on cart_items(customer_id) where deleted_at is null;   -- 0.22 s, 4.8 MB
```

```text
Index Scan using cart_cust_active on cart_items  (rows=3)
  Buffers: shared hit=2 read=4
```

To measure it at scale, I ran 20,000 lookups for different customers in a loop inside the database:

{{< bars title="20,000 cart lookups, 94% of rows soft-deleted" unit=" ms" >}}
normal index on customer_id | 1746
partial index, active rows only | 74
{{< /bars >}}

**24 times faster**, with an index **7 times smaller** (4.8 MB instead of 34 MB). The partial index is only used when the query includes the same condition, `deleted_at is null`, which a soft-delete query should have anyway.

> [!NOTE] Why each customer's rows were far apart
> In this table, one customer's 50 rows were spread across 50 different table pages, as they would be when items are added over months. If a customer's rows sit close together, the normal index should read fewer pages and the gap should be smaller; I only tested the spread-out case. The 47 rows filtered out of every lookup stay the same either way.

## 3. Hibernate's `@SQLRestriction`: hidden, until it isn't

The common way to hide deleted rows in Hibernate 6 is `@SQLRestriction` (it replaced `@Where`):

```java
@Entity
@SQLRestriction("deleted_at is null")
class Customer {
  @Id Long id;
  String email;
  String name;
  @Column(name = "deleted_at") Instant deletedAt;
}

@Entity
class CartItem {
  @Id Long id;
  @ManyToOne(fetch = FetchType.LAZY) Customer customer;
}
```

Two customers, Ana (active) and Ben (deleted), each with one cart item. What each way of reading them returned:

| What the code does | Result |
|---|---|
| `em.find(Customer.class, ben)` | `null` |
| JPQL `select count(c) from Customer c` | **1** |
| Native SQL `select count(*) from customer` | **2** |
| JPQL `select count(i) from CartItem i` | **2** |
| JPQL `select count(i) from CartItem i join i.customer c` | **1** |
| Ben's cart item, **lazy** `customer`, call `getName()` | **`ObjectNotFoundException`** |
| Ben's cart item, **eager** `customer` | item loads, `customer` is **`null`** |

What happened in each case:

- **Native SQL ignores it.** Hibernate adds `(c1_0.deleted_at is null)` to the SQL it generates. It doesn't touch SQL you write yourself, so every report or native query needs the condition added by hand.
- **Joins drop rows.** Joining to `customer` adds the restriction to the `on` clause, so Ben's cart item disappeared from the joined count but not from the plain one. The same question gave two different answers depending on whether the query joined.
- **Lazy links throw.** Ben's cart item loaded fine, with a customer proxy that wasn't `null`. Calling `getName()` ran `select ... where c1_0.id=? and (c1_0.deleted_at is null)`, found nothing, and threw `ObjectNotFoundException: No row with the given identifier exists`. The foreign key says the row exists; the restriction says it doesn't.
- **Eager links become `null`.** With `FetchType.EAGER`, Hibernate used a `left join ... and (c1_0.deleted_at is null)`. The item loaded and `customer` was simply `null`, with no error. Code that assumes every cart item has a customer gets a `NullPointerException` somewhere else, later.

Neither is wrong from Hibernate's point of view. The entity is configured to pretend deleted rows don't exist, while the database still has foreign keys pointing at them. Decide for each relationship what it should show: probably the deleted customer for an old order, and nothing for a cart.

## 4. `@SoftDelete` does the same thing, with less code

Hibernate 6.4 added `@SoftDelete`, which turns `remove()` into an update:

```java
@Entity
@SoftDelete
class Author { @Id Long id; @Column(unique = true) String email; }
```

The SQL it ran:

```text
insert into author (email,deleted,id) values (?,false,?)
-- em.remove(author):
update author set deleted=true where id=? and deleted=false
-- em.find(Author.class, 1):
select a1_0.id,a1_0.email from author a1_0 where a1_0.deleted=false and a1_0.id=?   -- null
```

It added a `deleted boolean` column (by default), and a native query still showed the row with `deleted=true`. Inserting a new author with the same email failed with `duplicate key value violates unique constraint "author_email_key"`. The `unique = true` became a plain unique constraint, which is setup 1 from section 1. `@SoftDelete` saves you writing the update and the restriction. It doesn't change any of the database problems above.

## The results

| What I measured | Result |
|---|---|
| Unique setups that allowed sign-up again **and** blocked duplicates | **1 of 4** (partial unique index) |
| `unique (email, deleted_at)` | **2 active rows** with the same email |
| Cart lookup, normal index | 50 rows read, **47 filtered**, 53 pages |
| 20,000 lookups, normal vs partial index | **1,746 ms** vs **74 ms** |
| Index size, normal vs partial | **34 MB** vs **4.8 MB** |
| `@SQLRestriction`, JPQL vs native count | **1** vs **2** |
| Lazy / eager link to a deleted customer | **`ObjectNotFoundException`** / **`null`** |
| `@SoftDelete` + `@Column(unique = true)`, same email again | **constraint violation** |

## What I'd do

- **Decide whether you need soft delete at all.** If the goal is history or undo, a separate archive table, or an audit table filled when rows are deleted, keeps the main table and its constraints simple.
- **Replace unique constraints with partial unique indexes** (`where deleted_at is null`) when adding soft delete, and write them in the migration yourself. Hibernate's `unique = true` won't do it.
- **Index for active rows**: partial indexes with `where deleted_at is null` on the columns you look rows up by.
- **Search the code for native queries and reports** and add the condition to each. `@SQLRestriction` won't reach them.
- **Decide what each relationship should do with a deleted row**, and test it: a lazy link throws, an eager one becomes `null`.
- **Clean up eventually.** If deleted rows are kept only for undo, delete them for real after a while, so the table doesn't become mostly dead rows.

> [!NOTE] Not measured
> I didn't test Hibernate filters (`@Filter`), which can be switched on and off per session, Spring Data's derived queries, cascading a soft delete to child rows, foreign keys with `ON DELETE` actions (they never fire, because nothing is deleted), or row-level security as a way to hide rows. The lookup timings come from one local machine with the data in memory.

## The checklist

- [ ] Does every unique constraint on a soft-deleted table only cover active rows?
- [ ] Is there a test that deletes something and creates it again with the same unique value?
- [ ] Do indexes for active-row lookups have `where deleted_at is null`?
- [ ] Do native queries, reports and exports filter out deleted rows?
- [ ] What should a link to a deleted row show, and is there a test for it?
- [ ] Is there a plan for when deleted rows are really removed?

Related: unique constraints are also what stop [a double click creating two orders](/tech/double-click-two-orders/), and [foreign keys that might not exist](/tech/foreign-keys-might-not-exist/) covers the other side of keeping references valid.
