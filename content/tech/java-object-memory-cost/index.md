---
title: "What Java Objects Really Cost in Memory, Measured"
date: 2026-12-23T00:01:00Z
draft: false
slug: java-object-memory-cost
description: "I measured the heap used by a million of each common Java object on JDK 25. A boxed Integer costs 16 bytes, so a list of a million of them takes 20 bytes per number against 4 for an int[]. A 12-character String costs 56 bytes. A HashMap<Integer,Integer> costs 72 bytes per entry for 8 bytes of data. An empty ArrayList is 24 bytes and a one-entry HashMap is 160. Compact object headers saved 8 bytes on most of them."
topics: ["java", "performance"]
tags: ["memory", "heap", "boxing", "hashmap", "string"]
related: ["java-collections-surprises", "oomkilled-but-the-heap-was-fine", "choosing-a-garbage-collector", "java-allocation-cost", "reading-files-in-java", "compact-object-headers-java-25"]
tested_with: ["JDK 25"]
results:
  - value: "20 vs 4 bytes"
    label: "per number: ArrayList<Integer> vs int[]"
  - value: "72 bytes"
    label: "per entry of a HashMap<Integer,Integer> holding 8 bytes of data"
  - value: "160 bytes"
    label: "a HashMap holding one entry"
---

> **TL;DR:** I built **1,000,000** of each object on JDK 25 and measured the live heap after forced garbage collections. (1) Every object has a **12-byte header**, and sizes round up to a multiple of **8**: `new Object()` is **16 bytes**, a boxed `Integer` **16**, a `Long` or `Double` **24**. (2) A million numbers: `int[]` **4 bytes** each, `ArrayList<Integer>` **20**, `LinkedList<Integer>` **40**, `ArrayList<Long>` **28** against `long[]` at **8**. (3) A `HashMap<Integer,Integer>` costs **72 bytes per entry** for 8 bytes of data; a `HashSet<Integer>` **56**; a `TreeMap` **72**. (4) A 12-character `String` is **56 bytes**, and **72** if it has one non-Latin-1 character. (5) Small containers are expensive: an empty `ArrayList` **24**, after one `add` **80**, an empty `HashMap` **48**, with one entry **160**. (6) `-XX:+UseCompactObjectHeaders` took **8 bytes** off most of these.

"How much memory will this use?" is usually answered by guessing at the data size. Here the guess is off by 3 to 20 times, and the difference is the overhead around the data. I wanted real numbers.

## The setup

- **JDK 25**, one local machine, a single Java file with no libraries. The serial collector with a fixed 3 GB heap, 64-bit with compressed references (the default for heaps under 32 GB).
- For each object type: create 1,000,000 distinct instances, keep them all in an array, force garbage collection a few times, and take **used heap after minus used heap before**, divided by one million. The array itself was allocated before the measurement, so the numbers are the objects.
- Single-object sizes came out as exact multiples of 8, and a second run gave **identical** numbers. These are the sizes on this setup, not guarantees across JVMs and flags.
- All data is made up: `book-1234567` style strings, and numbers over one million so the `Integer` cache can't share them.

## 1. The price of one object

| Object | Bytes |
|---|---|
| `new Object()` | **16** |
| `Integer` (a value that isn't cached) | **16** |
| `Long`, `Double` | **24** |
| `byte[12]` | 32 |
| `long[1]` | 24 |
| record with `long`, `int`, `int`, `boolean` and one reference (empty) | **40** |
| the same fields as a plain class | **40** |
| `UUID` | 32 |
| `LocalDate`, `Instant`, `java.util.Date` | 24 |
| `BigDecimal` (19.99) | 40 |
| `Optional` (holding a shared value) | 16 |
| a lambda capturing one `int` | 16 |
| empty `StringBuilder` | 56 |

Why: a 12-byte object header (type and flags), then the fields, then padding up to a multiple of 8. An `Integer` is 12 + 4 = 16. A `Long` is 12 + 8 = 20, padded to **24**. An array adds a 4-byte length, so `byte[12]` is 12 + 4 + 12 = 28, padded to **32**. The record and the plain class are the same size: a `record` doesn't cost more or less than a class with the same fields. (The `StringBuilder` is large because it allocates a 16-byte buffer on creation.)

## 2. A million numbers

| Structure of 1,000,000 numbers | Bytes per number | vs the array |
|---|---|---|
| `int[]` | **4** | 1× |
| `ArrayList<Integer>` (sized up front) | **20** | 5× |
| `ArrayList<Integer>` (grown by `add`) | 20.9 | 5× |
| `LinkedList<Integer>` | **40** | 10× |
| `long[]` | **8** | 1× |
| `ArrayList<Long>` | **28** | 3.5× |

{{< bars title="Bytes per number, 1,000,000 numbers" unit=" B" >}}
int[] | 4
long[] | 8
ArrayList of Integer | 20
ArrayList of Long | 28
LinkedList of Integer | 40
{{< /bars >}}

An `ArrayList<Integer>` is a 4-byte reference per slot **plus** a 16-byte `Integer` object per number. A `LinkedList` adds a 24-byte node per element on top of the 16-byte `Integer`. For a million numbers that is **4 MB** as an `int[]` and **20 MB** as a list: not a problem once, but a problem when it's a million rows times fifty columns, or when the list is copied per request. (Small values from -128 to 127 are cached and shared, so a list of those costs only 4 bytes per element; I used larger values on purpose.)

## 3. Maps and sets

| 1,000,000 entries | Bytes per entry | Data in it |
|---|---|---|
| `HashMap<Integer,Integer>` | **72** | 8 bytes (two `int`s) |
| `HashSet<Integer>` | **56** | 4 bytes |
| `TreeMap<Integer,Integer>` | **72** | 8 bytes |

A `HashMap` entry is a 32-byte node (hash, key, value, next) plus two 16-byte `Integer` objects, plus a share of the table of slots (about 8 bytes with the table's load factor). The `HashSet` is a `HashMap` underneath, with one `Integer` per element and a shared dummy value. A map from 1,000,000 ids to 1,000,000 counts is about **72 MB**, for 8 MB of information.

## 4. Strings

| String | Bytes |
|---|---|
| `"book-1234567"`, 12 characters (Latin-1) | **56** |
| the same plus one `Ж` (non-Latin-1) | **72** |
| the same 12 bytes in a `byte[12]` | 32 |

A `String` is a 24-byte object pointing to a `byte[]`: 56 bytes, so **4.7 bytes** of memory per character at 12 characters, and the overhead is fixed, so longer strings amortize it better. One character outside Latin-1 makes Java store the **whole** string at two bytes per character: 72 bytes. A table of a million short keys or codes costs a lot more as `String`s than the characters suggest. (Duplicates can be shared with `String.intern()` or a map-based pool, or with `-XX:+UseStringDeduplication` in G1; I didn't test those.)

## 5. Small containers are the costly ones

| Container | Bytes |
|---|---|
| empty `ArrayList` | **24** |
| `ArrayList` after **one** `add` | **80** |
| `List.of(a, b, c)` (immutable) | **56** |
| empty `HashMap` | **48** |
| `HashMap` with **one** entry | **160** |
| `HashSet` with **one** element | **176** |

An `ArrayList` allocates its backing array only on the first `add`, and that array has room for 10: 24 + (16 + 40) = **80**. A `HashMap` allocates a 16-slot table on the first `put` (80 bytes) and a 32-byte node: **160**. So an object that has a `Map<String,String> attributes` field, and one entry in it, costs 160 bytes for the map before counting the keys and values; a million of them is 160 MB. If most instances have zero or one entry, a plain field, a `List.of`/`Map.of` for a fixed set, or creating the collection lazily (leaving it `null` or `List.of()` when empty) saves a great deal.

## 6. Compact object headers

JDK 25 has a flag that shrinks the object header from 12 bytes to 8: `-XX:+UseCompactObjectHeaders`. I ran the same program with it:

| Object | Default | Compact headers |
|---|---|---|
| `new Object()` | 16 | **8** |
| `Long` | 24 | **16** |
| `String` (12 chars) | 56 | **48** |
| record with 5 fields | 40 | **32** |
| `UUID` | 32 | 24 |
| `HashMap` entry, 1,000,000 `Integer`s | 72.4 | **64.4** |
| `ArrayList<Long>` (per element) | 28 | **20** |
| `Integer`, `ArrayList` after 1 add, `StringBuilder`, `Date` | unchanged | unchanged |

It saves up to **8 bytes per object** where padding was involved (it did nothing for the `Integer`, because 8 + 4 = 12 still pads up to 16). A heap with a lot of small objects, which is most Java heaps, typically shrinks by a noticeable amount for free. I only measured the layout and not its effect on speed or garbage collection, so test it on your own application before turning it on.

## The results

| What I measured | Result |
|---|---|
| One `Integer` / `Long` | **16** / **24** bytes |
| A million numbers: `int[]` vs `ArrayList<Integer>` | **4** vs **20** bytes each |
| `HashMap<Integer,Integer>` entry | **72 bytes** for 8 bytes of data |
| 12-character `String` | **56 bytes** (72 if not Latin-1) |
| `HashMap` with one entry | **160 bytes** |
| Compact object headers | up to **8 bytes** less per object |

## What I'd do

- **Estimate with the overhead, not the data size.** A rule of thumb from these numbers: a boxed number is about 16–24 bytes, a short string about 50–70, a map entry about 70, a one-entry map about 160.
- **Use primitive arrays or primitive-specialized structures** for big collections of numbers (`int[]`, `long[]`, or a library with primitive maps).
- **Create small collections lazily**, or share an empty one (`List.of()`, `Collections.emptyMap()`).
- **Don't hold a million tiny objects you could hold as columns.** Two `int[]`s beat a million two-field objects.
- **Look at the real heap** with a class histogram (`jcmd <pid> GC.class_histogram`) when memory is higher than expected.
- **Try `-XX:+UseCompactObjectHeaders`** in a test environment.

> [!NOTE] Not measured
> I didn't measure other garbage collectors' per-object overhead (the object sizes are the same, but the total footprint differs), 32 GB or larger heaps (references double to 8 bytes there), `-XX:-UseCompressedOops`, string deduplication, `record` with many `String` fields, `ConcurrentHashMap`, `HashMap` with a small initial capacity, `Stream` or `Optional` chains, off-heap memory, or other JDK versions. Numbers come from one machine, two runs of the default layout with identical results, and one run with compact headers.

## The checklist

- [ ] Is any list or map of a million or more numbers using boxed types?
- [ ] Is a large table of short strings keyed by `String`?
- [ ] Do many objects each own a collection that usually has 0 or 1 elements?
- [ ] Has anyone looked at a class histogram of the real heap lately?
- [ ] Have compact object headers been tried in a test environment?

Related: another place where something small keeps a large thing alive is in [Seven Java collection surprises](/tech/java-collections-surprises/). A container killed while its heap looked fine is in [OOMKilled, but the heap was fine](/tech/oomkilled-but-the-heap-was-fine/), and how the collector affects the footprint is in [choosing a garbage collector](/tech/choosing-a-garbage-collector/).
