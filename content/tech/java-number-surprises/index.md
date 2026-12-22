---
title: "Java Number Surprises: Overflow, Boxing and Division, Run"
date: 2026-12-22T00:04:00Z
draft: false
slug: java-number-surprises
description: "I ran the integer and double behaviours that surprise people on JDK 25. Boxed Integers compared with == were equal for only 128 of 1,000 values. 100,000 × 100,000 gave 1,410,065,408. Math.abs(Integer.MIN_VALUE) is negative. -7 % 3 is -1. NaN is not equal to itself, except in equals. And adding 70,000 to a short gave 4,474."
topics: ["java", "practices"]
tags: ["integer", "overflow", "boxing", "modulo", "double"]
related: ["java-string-surprises", "bigdecimal-surprises", "java-collections-surprises", "enum-persistence-surprises"]
tested_with: ["JDK 25"]
results:
  - value: "128 of 1,000"
    label: "boxed Integer pairs that were == to each other"
  - value: "1,410,065,408"
    label: "100,000 × 100,000 in int math, stored in a long"
  - value: "-8"
    label: "Math.abs(Integer.MIN_VALUE) % 10, used as an array index"
---

> **TL;DR:** Seven groups of small experiments on JDK 25. (1) Two boxed `Integer`s holding the **same** value were `==` for only **128 of 1,000** values (0 to 127 are cached); `Long` behaves the same. (2) `int` overflows silently: `100_000 * 100_000` stored in a `long` is **1,410,065,408**, and `30 * 24 * 60 * 60 * 1000` (30 days in milliseconds) is **negative**. `Math.abs(Integer.MIN_VALUE)` is **negative** too. (3) `-7 % 3` is **-1**, so `hash % length` can give a **negative array index**; `Math.floorMod` fixes it. (4) `NaN == NaN` is false but `Double.equals` says true, and `0.0 == -0.0` is true but `equals` says false. (5) `(byte) 200` is **-56**. (6) `short s += 70000` gave **4474**, and `k = k++` leaves `k` at **0**. (7) `IntStream.sum()` and `reduce(0, Integer::sum)` wrapped to **-2,147,483,648**.

None of this is a bug in Java. Each one is specified behaviour that looks like something else. I wanted to see them happen.

## The setup

- **JDK 25**, one local machine, a single Java file with no libraries, run once and checked by hand.
- No data beyond small numbers, and nothing was timed.

## 1. `==` on boxed numbers

```java
Integer a = 127, b = 127;   // a == b  -> true
Integer c = 128, d = 128;   // c == d  -> false, c.equals(d) -> true
```

| Check | Result |
|---|---|
| `Integer` 127 `==` 127 | true |
| `Integer` 128 `==` 128 | **false** |
| `Long` 127 `==` 127 / `Long` 1000 `==` 1000 | true / **false** |
| two `Integer` values of 1000 from a `HashMap`, compared with `==` | **false** |
| pairs of equal boxed values from 0 to 999, compared with `==` | **128 of 1,000** are true |

`Integer.valueOf` (what boxing calls) caches the values **-128 to 127**, so those are the same object, and anything bigger is a new object every time. `==` on two references asks "same object?", not "same number?". A test with small numbers passes; production with an id or a count above 127 doesn't. Compare boxed numbers with `equals`, or unbox them (`a.intValue() == b.intValue()`). This is most common with `Long` ids from entities and maps.

## 2. Overflow is silent

```java
Integer.MAX_VALUE + 1                  // -2147483648
long area = 100_000 * 100_000;         // 1410065408   (the multiplication happened in int)
long ms = 30 * 24 * 60 * 60 * 1000;    // -1702967296  (30 days, in ms, as int math)
```

The right answers are 10,000,000,000 and 2,592,000,000. The assignment to a `long` doesn't help, because the multiplication is finished before it: Java works in `int` unless one side is already a `long`. Write `30L * 24 * 60 * 60 * 1000`, or use `Duration.ofDays(30).toMillis()`. Three more from the same family:

| Expression | Result |
|---|---|
| `Math.abs(Integer.MIN_VALUE)` | **-2147483648** (there's no positive counterpart) |
| `Math.abs(Integer.MIN_VALUE) % 10` | **-8** (a "positive" hash turned into a negative index) |
| `(int) 3_000_000_000L` | **-1294967296** (a cast keeps the low 32 bits) |
| `(Integer.MAX_VALUE - 1 + Integer.MAX_VALUE) / 2` | **-1** (the classic "midpoint of two indexes" bug) |

`Math.addExact`, `multiplyExact` and `toIntExact` throw `ArithmeticException: integer overflow` instead. They are the right choice for anything a person would be upset to see wrap. `Integer.parseInt("2147483648")` throws `NumberFormatException`, which is at least loud. For a midpoint, use `lo + (hi - lo) / 2`.

## 3. Division and remainder

| Expression | Result |
|---|---|
| `-7 % 3` | **-1** |
| `Math.floorMod(-7, 3)` | 2 |
| `-7 / 2` | **-3** (rounds toward zero) |
| `Math.floorDiv(-7, 2)` | -4 |
| `1 / 2` | **0** |
| `(double) (1 / 2)` | **0.0** (cast too late) |
| `5 / 0.0` | `Infinity` |
| `0.0 / 0.0` | `NaN` |
| `5 / 0` (int) | `ArithmeticException: / by zero` |

In Java the sign of `%` follows the left side, so `hashCode % array.length` is negative whenever the hash is. That is `ArrayIndexOutOfBoundsException`, but only for about half the keys, so it looks random. Use `Math.floorMod(hash, length)`. Integer division throws on zero; `double` division doesn't, and gives `Infinity` or `NaN` that then flows into the rest of the calculation.

Page counts have their own version: `25 / 10` is **2**, but 25 items need **3** pages. Use `(n + size - 1) / size`, or `Math.ceilDiv(n, size)`.

## 4. `NaN` and negative zero

| Question | Answer |
|---|---|
| `NaN == NaN` | **false** |
| `Double.valueOf(NaN).equals(NaN)` | **true** |
| `NaN < 1`, `NaN > 1` | **false**, **false** |
| `0.0 == -0.0` | **true** |
| `Double.valueOf(0.0).equals(-0.0)` | **false** |
| `Collections.sort` of `[3.0, NaN, 1.0]` | `[1.0, 3.0, NaN]` |

The primitive operators follow the hardware rules; `equals`, `compareTo` and sorting use a different definition, so that `NaN` has a place in a `HashMap` or a sorted list. The result is that `==` and `equals` can disagree about the same two numbers, and a filter such as `if (!(x < limit))` lets `NaN` through. Check `Double.isNaN(x)` where bad values may come from a division or a parse.

Precision also runs out well before you expect:

| Expression | Result |
|---|---|
| `float` 16,777,216 `+ 1` | **16777216** (no change) |
| `(long) (double) 9_007_199_254_740_993L` | **9007199254740992** (off by one) |
| `(long) 1e19` | **9223372036854775807** (clamped to `Long.MAX_VALUE`) |
| `(int) Double.NaN` | **0** |
| `Math.round(-2.5)` / `Math.round(2.5)` | **-2** / **3** (rounds toward positive infinity on ties) |

A 64-bit id passed through a `double` (some JSON parsers and spreadsheets do this) comes back wrong at around 2^53. For decimal values such as prices, see [BigDecimal surprises](/tech/bigdecimal-surprises/).

## 5. `byte`, `char` and the sign

```java
byte b = (byte) 200;     // -56
b & 0xFF                 // 200   (the way to get the unsigned value back)
char c = 'a'; c += 1;    // 'b'
'a' + 1                  // 98    (an int)
"" + 'a' + 1             // "a1"
```

`byte` is signed, so a byte read from a file, a socket or a hash is negative when its top bit is set. Hex-printing it without `& 0xFF` gives `ffffffc8`, and comparing it with `200` is never true. Arithmetic on `char` gives an `int`, which is why `'a' + 1` prints a number.

## 6. Compound assignments hide a cast

```java
short sh = 10; sh += 70000;   // 4474  (no compile error)
int ii = 5;    ii += 3.7;     // 8     (5 + 3.7 = 8.7, cut to 8)
int k = 0;     k = k++;       // 0
```

`x += y` means `x = (T)(x + y)`, with a narrowing cast that the compiler adds silently. `sh = sh + 70000` wouldn't compile; `sh += 70000` does and wraps. And `k = k++` assigns the **old** value back, so `k` never changes. Both compile without a warning.

## 7. Sums wrap in streams too

| Code | Result |
|---|---|
| `IntStream.of(Integer.MAX_VALUE, 1).sum()` | **-2147483648** |
| `list.stream().reduce(0, Integer::sum)` | **-2147483648** |
| `list.stream().mapToLong(Integer::longValue).sum()` | **2147483648** |
| `IntStream.of(MAX, MAX).average()` | **2.147483647E9** (correct: it uses a `long` inside) |

`sum()` on an `IntStream` stays an `int`. Summing counts, sizes or byte lengths over a large list is where that appears. `average()` doesn't have the problem, which makes it easy to assume `sum()` doesn't either. Use `mapToLong` before summing anything that can pass two billion.

## The results

| What I ran | Result |
|---|---|
| Boxed `Integer` pairs, 0 to 999, with `==` | **128 of 1,000** equal |
| `100_000 * 100_000` stored in a `long` | **1,410,065,408** |
| 30 days in milliseconds, `int` math | **-1,702,967,296** |
| `Math.abs(Integer.MIN_VALUE)` | **negative** |
| `-7 % 3` | **-1** |
| `NaN == NaN` / `equals` | **false** / **true** |
| `(byte) 200` | **-56** |
| `short += 70000` | **4474**, no error |
| `IntStream.of(MAX, 1).sum()` | **-2,147,483,648** |

## What I'd do

- **Compare boxed numbers with `equals`**, or unbox them. Prefer `long` over `Long` where null isn't a valid value.
- **Do arithmetic in `long`** when the result might pass two billion, and put the `L` on the first number: `30L * 24 * ...`.
- **Use the `Exact` methods** (`addExact`, `multiplyExact`, `toIntExact`) where a wrapped number would be a bug.
- **Use `Math.floorMod`** for array indexes and buckets, and **`Math.ceilDiv`** for page counts.
- **Check `isNaN`** after a division or a parse that can fail.
- **Mask bytes with `& 0xFF`** when you need the unsigned value.
- **Watch compound assignments** on `short`, `byte` and `char`, and on `int` with a `double`.
- **`mapToLong` before `sum`** on large collections.

> [!NOTE] Not measured
> I didn't test performance of boxing, `BigInteger`, `Math.multiplyHigh`, `Integer.compareUnsigned`, `float` versus `double` in a real calculation, floating-point on other hardware (Java's rules make the results portable), or other JDK versions. Everything here is a single run of small expressions.

## The checklist

- [ ] Is any `Integer` or `Long` compared with `==`?
- [ ] Does any `int` multiplication involve milliseconds, bytes or sizes that can pass two billion?
- [ ] Is `%` used to pick an array index or a bucket from a hash or an id?
- [ ] Does any page-count calculation use plain integer division?
- [ ] Can `NaN` reach a comparison, a sort or a filter?
- [ ] Is `sum()` called on an `IntStream` of sizes or counts?

Related: more Java that compiles and misbehaves is in [Eight Java String surprises](/tech/java-string-surprises/), [BigDecimal surprises](/tech/bigdecimal-surprises/) and [Seven Java collection surprises](/tech/java-collections-surprises/).
