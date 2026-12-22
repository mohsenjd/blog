---
title: "BigDecimal Surprises, Run and Measured"
date: 2026-12-22T00:01:00Z
draft: false
slug: bigdecimal-surprises
description: "I ran the decimal-number behaviours that surprise people. Adding 0.10 a million times with a double gave 100000.00000133; BigDecimal gave exactly 100000.00. new BigDecimal(0.1) has 55 digits. 2.0 and 2.00 are not equal, so 0 of 1,000 HashMap lookups succeeded. Dividing 1 by 3 throws. And splitting 100.00 three ways loses a cent."
topics: ["java", "practices"]
tags: ["bigdecimal", "double", "rounding", "numeric", "hashmap"]
related: ["java-collections-surprises", "jackson-json-surprises", "date-time-bugs", "java-string-surprises", "java-number-surprises"]
tested_with: ["JDK 25", "PostgreSQL 18"]
results:
  - value: "100000.00000133"
    label: "a million additions of 0.10 as a double"
  - value: "0 of 1,000"
    label: "HashMap lookups that found 2.0 when asked for 2.00"
  - value: "99.99"
    label: "what three shares of 33.33 add up to, from 100.00"
---

> **TL;DR:** Eight small experiments on JDK 25 and PostgreSQL 18, with book prices as the data. (1) Adding `0.10` **one million** times in a `double` gave **100000.00000133**; `BigDecimal` gave exactly **100000.00**. (2) `new BigDecimal(0.1)` has **55 digits**, because it copies the double; `BigDecimal.valueOf(0.1)` and `new BigDecimal("0.1")` give `0.1`. (3) `2.0` and `2.00` are **not `equals`**: a `HashSet` said no, a `TreeSet` said yes, and **0 of 1,000** `HashMap` lookups succeeded. (4) `1 / 3` throws `ArithmeticException` unless you give a scale. (5) Splitting **100.00** into three shares of **33.33** adds up to **99.99**. (6) `1.005` rounds to **1.00** or **1.01** depending on how you ask. (7) `stripTrailingZeros()` turned `100.00` into **`1E+2`**. (8) PostgreSQL `float8` has the same drift as Java's `double`, and `numeric` doesn't.

None of this is a bug. Each one is documented behaviour that looks like something else. I wanted to see them happen, with numbers.

## The setup

- **JDK 25** and **PostgreSQL 18**, one local machine. The Java part is a single file with no libraries, run twice with identical output.
- All data is made up: prices such as `19.99` and `0.10`.
- Timings are from three runs of one loop; treat them as "same order of magnitude", not as exact numbers.

## 1. Doubles drift

```java
double s = 0;
for (int i = 0; i < 10; i++) s += 0.10;     // 0.9999999999999999, and s == 1.0 is false
```

| What I added up | `double` | `BigDecimal` |
|---|---|---|
| `0.1 + 0.2` | `0.30000000000000004` | `0.3` |
| `0.10` ten times | `0.9999999999999999` | `1.00` |
| `0.10` one million times | **`100000.00000133288`** | **`100000.00`** |

The error after a million additions is only about 0.0000013, which looks harmless. But `total == 100000.00` is false, and a comparison, a "does it match the expected total" check, or a `GROUP BY` on a computed value will all see a different number than a person does. The cause is that `0.1` can't be stored exactly in binary, so every addition carries a tiny error.

## 2. The constructor that copies the double

```java
new BigDecimal(0.1)
// 0.1000000000000000055511151231257827021181583404541015625

BigDecimal.valueOf(0.1)       // 0.1
new BigDecimal("0.1")         // 0.1
new BigDecimal(19.99)         // 19.989999999999998436805981327779591083526611328125
```

`new BigDecimal(double)` is exact: it faithfully copies the **already wrong** binary value. Using it defeats the point of using `BigDecimal`. `BigDecimal.valueOf(double)` goes through the double's shortest text (`"0.1"`), which is almost always what you meant. The safest is to start from a `String` (or from integers: `BigDecimal.valueOf(1999, 2)` is `19.99`).

## 3. `2.0` is not equal to `2.00`

```java
BigDecimal a = new BigDecimal("2.0"), b = new BigDecimal("2.00");
a.equals(b)        // false
a.compareTo(b)     // 0
```

`equals` compares the value **and the scale** (the number of decimal places). `compareTo` compares only the value. The hash codes differ too (621 against 6202), so:

| Question | Answer |
|---|---|
| `HashSet` containing `2.0`: `contains(2.00)` | **false** |
| `TreeSet` containing `2.0`: `contains(2.00)` | **true** |
| `HashMap` with 1,000 keys like `7.0`, looked up with `7.00` | **0 of 1,000** found |

Nothing throws. A cache or map keyed by `BigDecimal` just misses whenever one side came from a database column with two decimals and the other from a parsed string with one. The same applies to `Objects.equals` and to `assertEquals` in a test (a test that compares `2.5` with `2.50` fails for this reason).

To compare, use `compareTo(...) == 0`. For map keys, normalize first with `setScale(2)` (not `stripTrailingZeros`, see section 7), or use a `TreeMap`, or key by integer cents.

## 4. Dividing needs a scale

```java
BigDecimal.ONE.divide(new BigDecimal("3"));
// ArithmeticException: Non-terminating decimal expansion; no exact representable decimal result.

new BigDecimal("10").divide(new BigDecimal("4"))                     // 2.5 (it terminates)
BigDecimal.ONE.divide(new BigDecimal("3"), 2, RoundingMode.HALF_UP)  // 0.33
```

`divide` with no scale works only when the result terminates. `10 / 4` is fine, so the code passes its tests, and `1 / 3` throws later in production with unlucky inputs. Always pass a scale and a rounding mode (or a `MathContext`). The same is true of `setScale(0)` on `2.5`: with no rounding mode it throws `Rounding necessary`.

## 5. Splitting loses a cent

```java
BigDecimal share = new BigDecimal("100.00").divide(new BigDecimal(3), 2, RoundingMode.HALF_UP);
// 33.33, and share x 3 = 99.99
```

Rounding each share is correct and the total is still wrong by 0.01. No rounding mode fixes it, because 100.00 can't be divided by three exactly in cents. The usual answer is to **allocate the remainder**: give 33.34 to the first share, or compute all but the last share and make the last one `total - sum(others)`. Decide which share takes the extra cent, and write it down, so it is a rule and not an accident.

## 6. Rounding depends on how you ask

| Value | `HALF_UP` | `HALF_EVEN` | `Math.round` (a double) |
|---|---|---|---|
| 0.5 | 1 | **0** | 1 |
| 1.5 | 2 | 2 | 2 |
| 2.5 | 3 | **2** | 3 |
| 3.5 | 4 | 4 | 4 |

`HALF_EVEN` (banker's rounding) rounds a tie to the nearest even digit, so errors cancel over many values. `HALF_UP` is what most people learned in school. They differ on exactly the cases that are halves, so pick one on purpose.

Then there's `1.005`, rounded to 2 places:

| How | Result |
|---|---|
| `new BigDecimal("1.005").setScale(2, HALF_UP)` | **1.01** |
| `new BigDecimal(1.005).setScale(2, HALF_UP)` (from a double) | **1.00** |
| `Math.round(1.005 * 100) / 100.0` | **1.0** |
| `String.format("%.2f", 1.005)` | **1.01** |

The double `1.005` is really `1.00499999999999989...`, so anything that works on its true value gives 1.00. `String.format` gives 1.01 because Java's formatter works from the shortest text of the double (`"1.005"`) and not from its exact value. So the same `double` can print as 1.01 and round to 1.00 in the same program, depending on which method you call. Start from a string and the question never comes up.

## 7. `stripTrailingZeros` and `1E+2`

```java
new BigDecimal("100.00").stripTrailingZeros()   // prints 1E+2, scale -2
.toPlainString()                                 // "100"
```

`stripTrailingZeros` also strips zeros **before** the decimal point, so `100.00` becomes `1E+2` and `toString()` switches to scientific notation. That string then lands in a JSON field, a log line or a file name, and a reader or parser that expects `100` gets `1E+2`. `1E+2` is also not `equals` to `100` (it's equal by `compareTo`), so section 3 applies again.

Use `toPlainString()` for text, and `setScale(2, RoundingMode...)` when you want a fixed number of decimals. Multiplication also grows the scale: `2.50 × 0.10` is `0.2500`, so set the scale again after multiplying.

## 8. PostgreSQL: `float8` vs `numeric`

I put 1,000,000 rows of `0.10` in a table, once as `float8` and once as `numeric(10,2)`:

| Query | `float8` | `numeric(10,2)` |
|---|---|---|
| `sum(amount)` | **99999.99999938629** | **100000.00** |
| `sum(amount) = 100000` | **false** | true |
| `0.1 + 0.2 = 0.3` | **false** | true |

`numeric` also behaves like `compareTo`: `2.5 = 2.50` is true, and `count(distinct ...)` over `2.0` and `2.00` is **1**. So the equality surprise from section 3 exists only on the Java side. And `round(2.5)` returned **3** for `numeric` but **2** for `float8` (PostgreSQL rounds a `float8` tie to even). Same function name, different rule per type.

The practical lesson: if the column is `numeric`, read it as `BigDecimal` (`getBigDecimal`), not `getDouble`, or the first step of your calculation reintroduces section 1.

## The results

| What I ran | Result |
|---|---|
| Add `0.10` one million times, `double` vs `BigDecimal` | **100000.00000133** vs **100000.00** |
| `new BigDecimal(0.1)` | **55 digits** (`valueOf` and `String`: `0.1`) |
| `2.0` vs `2.00`: `equals`, `HashSet`, `HashMap` | **false**, **false**, **0 of 1,000** found |
| `BigDecimal.ONE.divide(3)` | `ArithmeticException` |
| 100.00 split in three, rounded each | **99.99** |
| `1.005` to 2 places: from string / from double | **1.01** / **1.00** |
| `100.00.stripTrailingZeros()` | **`1E+2`** |
| Sum of a million `0.10`: `float8` vs `numeric` | **99999.99999938629** vs **100000.00** |

And the cost: 10 million `BigDecimal.add` calls took **32–59 ms**, against **7–36 ms** for a `double` loop. That is a few nanoseconds per addition for either. The speed argument against `BigDecimal` rarely matters for ordinary application code.

## What I'd do

- **Don't use `double` or `float`** for values where the digits matter (prices, quantities with decimals, anything compared with `==`). Use `BigDecimal`, or integers in the smallest unit (cents).
- **Create `BigDecimal` from a `String` or from integers.** Avoid `new BigDecimal(double)`. If you only have a double, use `BigDecimal.valueOf`.
- **Compare with `compareTo`, not `equals`.** Don't use `BigDecimal` as a `HashMap` key unless you set the scale first.
- **Always give `divide` a scale and a rounding mode**, and `setScale` too.
- **Decide on a rounding mode and a remainder rule** for splits, and write it down.
- **Use `toPlainString()`** when a number becomes text, and avoid `stripTrailingZeros` for display.
- **Use `numeric` in the database**, and read it with `getBigDecimal`.

> [!NOTE] Not measured
> I didn't test `BigDecimal` in JSON serialization (see the Jackson post for number handling), `MathContext` precision limits, `BigDecimal.sqrt` or `pow`, `DecimalFormat`, JPA mapping of `numeric` columns, currency-specific rules, or other JDK versions. The timing is one small loop on one machine, and I left out an integer-cents loop because the JIT compiled it into a constant.

## The checklist

- [ ] Is any `double` or `float` used for a value that people read digit by digit?
- [ ] Does any code call `new BigDecimal(someDouble)`?
- [ ] Do any `equals`, `HashMap`, `HashSet` or `assertEquals` calls involve a `BigDecimal`?
- [ ] Does every `divide` have a scale and a rounding mode?
- [ ] When an amount is split, who gets the leftover cent?
- [ ] Does a `numeric` column get read with `getDouble` anywhere?

Related: more Java behaviour that compiles and surprises is in [Seven Java collection surprises](/tech/java-collections-surprises/) and [Jackson JSON surprises](/tech/jackson-json-surprises/). Time values have their own traps in [Date and time bugs](/tech/date-time-bugs/).
