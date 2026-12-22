---
title: "Adding One Enum Value: What Breaks in the Database, JSON and Old Code"
date: 2026-12-22T00:05:00Z
draft: false
slug: enum-persistence-surprises
description: "I added one constant to a Java enum in the middle and checked what happens to stored data, JSON and old code. 600 of 900 rows stored by ordinal silently read back as a different status. Renaming one constant made 300 rows unreadable. Jackson rejects an unknown value by default, and accepts the number 1 and the string \"1\" as an index. A Postgres enum value can't be used in the transaction that adds it, and can't be dropped."
topics: ["java", "databases", "practices"]
tags: ["enum", "jpa", "jackson", "postgresql", "deployment"]
related: ["jackson-json-surprises", "migrations-that-lock-production", "java-number-surprises"]
tested_with: ["JDK 25", "PostgreSQL 18", "Jackson 2.21"]
results:
  - value: "600 of 900"
    label: "rows that read back as the wrong status after one insert in the enum"
  - value: "300 of 900"
    label: "rows that failed to load after renaming one constant"
  - value: "0 branches"
    label: "ran for the new value in an old-style switch statement"
---

> **TL;DR:** I stored 900 rows with a 3-value enum, then changed the enum and read the rows back. (1) Storing the **ordinal** (what JPA's `EnumType.ORDINAL` does) and then adding `RESERVED` in the **middle** made **600 of 900** rows read back as a different status, with no error. (2) Storing the **name** is safer, but renaming one constant made **300 of 900** rows throw on load. (3) Old code reading a value written by new code throws `No enum constant ...` or an `ArrayIndexOutOfBoundsException`, which is what a rolling deployment sees. (4) Jackson rejects an unknown or lower-case value by default, **accepts the number `1` and the string `"1"` as an ordinal**, and has two switches to be lenient. (5) A Postgres enum value **can't be used in the transaction that adds it**, and **can't be dropped**. (6) An old-style `switch` statement does **nothing** for a new constant; a switch expression refuses to compile.

Adding a value to an enum is a one-line change in Java. It is also a change to a stored format, a JSON contract and a set of other programs. I wanted to see which of those fail loudly and which don't.

## The setup

- **JDK 25**, **PostgreSQL 18** (a throwaway instance, deleted afterwards), **Jackson 2.21**, one local machine.
- A made-up library table: `AVAILABLE`, `BORROWED`, `LOST`, and later a new `RESERVED`. 900 rows, 300 of each status.
- I didn't run Hibernate. The ordinal and name columns are written with plain JDBC: that is exactly what `EnumType.ORDINAL` (the default for an enum field in JPA when you do not choose) and `EnumType.STRING` store.

## 1. The ordinal moves when you insert in the middle

```java
enum V1 { AVAILABLE, BORROWED, LOST }                   // stored: 0, 1, 2
enum V2 { AVAILABLE, RESERVED, BORROWED, LOST }         // RESERVED added in the middle
```

I stored the ordinals of 900 rows with `V1`, then read them back with `V2`:

| Stored (V1) | Reads back (V2) | Rows |
|---|---|---|
| `AVAILABLE` (0) | `AVAILABLE` | 300 |
| `BORROWED` (1) | **`RESERVED`** | **300** |
| `LOST` (2) | **`BORROWED`** | **300** |

**600 of 900** rows changed meaning. Every borrowed book became "reserved", every lost book became "borrowed". There was no error, no log line and no failing test; the numbers are all valid. This is the worst case here because the data is wrong **and** looks right. Adding the new constant at the **end** avoids it, but that depends on every future developer knowing and remembering to do so.

## 2. Names are safer, until you rename

I stored the names instead, then renamed `BORROWED` to `ON_LOAN` in the enum:

| Result | Rows |
|---|---|
| loaded fine | 600 |
| threw `IllegalArgumentException: No enum constant ... BORROWED` | **300** |

That is loud, which is better than section 1, but it fails at runtime, on those rows, when someone reads them. The enum compiled and the unit tests, which use new values, passed. A rename needs a data migration in the same release (and in a rolling deployment, a step before it; see below).

## 3. Old code meets a new value

During a rolling deployment, or with two services sharing a table, the old version reads rows the new version wrote:

| Stored as | Old code does | Result |
|---|---|---|
| name `RESERVED` | `V1.valueOf("RESERVED")` | `IllegalArgumentException: No enum constant` |
| ordinal 3 | `V1.values()[3]` | `ArrayIndexOutOfBoundsException: Index 3 out of bounds for length 3` |

The old version fails on exactly the rows the new version created, and only on those, so the problem begins when the first one is written and often looks like data corruption. The order that works: **first** deploy code that can read the new value (and does something sensible with it), **then** deploy the code or data that writes it. Two releases, not one.

## 4. Jackson and enums

Jackson reads and writes the **name** by default. I tried a few inputs for a field of type `V1`:

| JSON | Default result |
|---|---|
| `"BORROWED"` | `BORROWED` |
| `"RESERVED"` (not in this enum) | **`InvalidFormatException`** |
| `"borrowed"` | **`InvalidFormatException`** |
| `1` | **`BORROWED`** (the ordinal) |
| `"1"` | **`BORROWED`** (the ordinal, from a string) |
| `""` | **`InvalidFormatException`** |
| `null` | `null` |

So an API that adds a value breaks every **client** that deserializes strictly, and a client that sends a number gets the ordinal, so section 1 is in the JSON contract too. The switches:

| Setting | `"RESERVED"` becomes |
|---|---|
| `READ_UNKNOWN_ENUM_VALUES_AS_NULL` | `null` |
| `READ_UNKNOWN_ENUM_VALUES_USING_DEFAULT_VALUE` with `@JsonEnumDefaultValue` on one constant | that constant (here `UNKNOWN`) |
| `FAIL_ON_NUMBERS_FOR_ENUMS` | numbers are rejected |

I prefer an explicit `UNKNOWN` constant plus `USING_DEFAULT_VALUE` on consumers, since `null` tends to turn into a `NullPointerException` further away. And enable `FAIL_ON_NUMBERS_FOR_ENUMS` so ordinals can't enter through the API.

## 5. Postgres enum types

A native `CREATE TYPE ... AS ENUM` has its own rules:

| What I tried | Result |
|---|---|
| `ALTER TYPE status ADD VALUE 'reserved' BEFORE 'borrowed'`, then insert it **in the same transaction** | **`unsafe use of new value "reserved" of enum type status`**: "New enum values must be committed before they can be used." |
| the same, committed first | works |
| `ALTER TYPE status DROP VALUE 'lost'` | **`dropping an enum value is not implemented`** |
| `ALTER TYPE status RENAME VALUE 'borrowed' TO 'on_loan'` | works, and the existing row now reads `on_loan` |
| `ORDER BY` an enum column | follows **declaration order** (`available, reserved, borrowed, lost`), not alphabetical |

The first one matters for migration tools that wrap each migration in a transaction and then insert a row using the new value: it fails, and it can be a surprise because the `ALTER` itself succeeded. Split it into two migrations, so that the `ALTER` commits first. You can never remove a value; you'd have to create a new type and move the column.

A `text` column with a `CHECK` constraint is more flexible: with `check (s in (...))`, an insert of `reserved` failed (`violates check constraint`), and after replacing the constraint it worked. Changing the constraint takes a brief lock and a table scan to validate on a large table, so see [migrations that lock production](/tech/migrations-that-lock-production/) for how to do that safely.

## 6. A `switch` that does nothing

```java
switch (status) {                                   // old-style statement
  case AVAILABLE: label = "can borrow"; break;
  case BORROWED:  label = "due back";   break;
  case LOST:      label = "lost";       break;
}
```

| Status | Old-style `switch` statement | `switch` expression |
|---|---|---|
| `AVAILABLE` | `can borrow` | `can borrow` |
| **`RESERVED`** (new) | **(nothing ran)**, `label` kept its old value | `held` |
| `BORROWED` | `due back` | `due back` |
| `LOST` | `lost` | `lost` |

The statement form has no branch for the new constant and **silently skips it**. A switch **expression** without a `default` must cover every constant, so adding `RESERVED` to the enum makes every such switch fail to **compile** until it's handled. That compile error is the feature. Avoid `default` in switches over enums that you own, so the compiler keeps finding the places that need updating.

## The results

| What I ran | Result |
|---|---|
| Ordinal storage, constant inserted in the middle | **600 of 900** rows read back as the wrong status |
| Name storage, one constant renamed | **300 of 900** rows threw on load |
| Old code reads a new name / new ordinal | `IllegalArgumentException` / `ArrayIndexOutOfBoundsException` |
| Jackson, unknown or lower-case value | `InvalidFormatException` |
| Jackson, `1` and `"1"` | **accepted** as an ordinal |
| Postgres: use a new enum value in the same transaction | **error** |
| Postgres: drop an enum value | **not implemented** |
| Old-style `switch` with a new constant | **nothing ran**, no error |

## What I'd do

- **Store the name** (`EnumType.STRING`), or better, a **stable code** you control (`@Convert` with an explicit mapping), and never the ordinal.
- **Add new values at the end**, and never reorder or rename without a migration.
- **Release in two steps**: first the code that can read the new value, then the code that writes it.
- **Give API enums an `UNKNOWN`** value for old consumers, and turn on `FAIL_ON_NUMBERS_FOR_ENUMS`.
- **Use a switch expression** with no `default` over enums you own.
- **In Postgres**, put `ADD VALUE` in its own migration that commits before anything uses it, and consider `text` plus a `CHECK` constraint if values change often.
- **Count rows by value** after a release that touches an enum: the sums should not move.

> [!NOTE] Not measured
> I didn't run Hibernate or Spring Data (the storage formats are the point, and I wrote them with JDBC), `@Enumerated` with a custom `AttributeConverter`, Postgres enums through Hibernate's `@JdbcType`, Protocol Buffers or Avro enums (they have their own unknown-value rules), `EnumSet` and `EnumMap` storage, or other Jackson versions. Row counts are from a made-up table with a clean 300/300/300 split.

## The checklist

- [ ] Does any enum column or field store an ordinal?
- [ ] Is there an unreleased rename or reorder of an enum that is stored somewhere?
- [ ] Does the code that reads a new value ship before the code that writes it?
- [ ] Can an API consumer receive a value it doesn't know, and what does it do then?
- [ ] Is `FAIL_ON_NUMBERS_FOR_ENUMS` on?
- [ ] Does any `switch` over an enum have a `default` that hides new constants?
- [ ] Is any migration using a new Postgres enum value in the transaction that adds it?

Related: number handling in JSON is in [Jackson JSON surprises](/tech/jackson-json-surprises/), the locking side of schema changes is in [migrations that lock production](/tech/migrations-that-lock-production/), and more Java that compiles and misbehaves is in [Java number surprises](/tech/java-number-surprises/).
