---
title: "Eight Java String Surprises, Run and Measured"
date: 2026-12-22T00:02:00Z
draft: false
slug: java-string-surprises
description: "I ran the String behaviours that surprise people. \"a,b,,\".split(\",\") returns 2 items, not 4. An emoji has length 2. Under a Turkish default locale, \"FILE\".toLowerCase() is not \"file\". Cutting a string in the middle of an emoji silently turned it into a question mark. And building a string with += took 268 ms for 80,000 characters, against 0.15 ms for a StringBuilder."
topics: ["java", "practices"]
tags: ["string", "unicode", "locale", "split", "regex"]
related: ["regex-catastrophic-backtracking", "java-collections-surprises", "bigdecimal-surprises", "java-number-surprises", "java-allocation-cost"]
tested_with: ["JDK 25"]
results:
  - value: "2 instead of 4"
    label: "items from \"a,b,,\".split(\",\")"
  - value: "\"file\" ≠ \"FILE\".toLowerCase()"
    label: "when the default locale is Turkish"
  - value: "268 ms vs 0.15 ms"
    label: "building 80,000 characters: += vs StringBuilder"
---

> **TL;DR:** Eight small experiments on JDK 25. (1) `"a,b,,".split(",")` returns **2** items, `",,,".split(",")` returns **0**, and `split(",", -1)` keeps all of them. (2) `"a.b".split(".")` returns **0** items and `"a|b".split("|")` splits between every character, because the argument is a **regex**. (3) An emoji has `length()` **2**, and `café` is **4** or **5** characters depending on how it was typed, so `equals` says they differ. (4) Cutting a string in the middle of an emoji and encoding it as UTF-8 gave a **`?`**, with no exception. (5) With a Turkish default locale, `"FILE".toLowerCase()` is **not** `"file"`; with a German one, `String.format("%.2f", 1234.5)` prints **`1234,50`**. (6) `trim()` and `strip()` both leave a non-breaking space. (7) Bytes decoded with the wrong charset give `cafÃ©` or `�`. (8) Building a string with `+=` in a loop took **268 ms** for 80,000 characters; `StringBuilder` took **0.15 ms**.

None of these is a bug in Java. Each one is documented behaviour that looks like something else. I wanted to see them happen.

## The setup

- **JDK 25**, one local machine, a single Java file with no libraries, run once with output checked by hand.
- All data is made up: short strings, and a fake word list. Locale tests set the default locale inside the program.
- Timings are from one run; read them as "quadratic vs linear", not as exact numbers.

## 1. `split` drops what is at the end

```java
"a,b,,".split(",")        // [a, b]               length 2
"a,b,,".split(",", -1)    // [a, b, "", ""]       length 4
",a,b".split(",")         // ["", a, b]           length 3
",,,".split(",")          // []                   length 0
"".split(",")             // [""]                 length 1
```

By default `split` removes **trailing** empty strings but keeps leading ones. A CSV line with two empty columns at the end gives you fewer fields than the header, and a line made only of separators gives you an empty array. An empty string gives an array with one empty item, so `split(...)[0]` works on `""` and fails on `",,,"`. If the number of fields matters, pass `-1` as the limit.

## 2. `split` takes a regex

| Call | Result |
|---|---|
| `"a.b".split(".")` | length **0** (every character is a separator, and all the empty pieces are dropped) |
| `"a.b.c".replaceAll(".", "-")` | `-----` |
| `"a.b.c".replace(".", "-")` | `a-b-c` |

Splitting `"a|b"` on `"|"` (the pipe) is the same trap: it returned `[a, |, b]`, because an empty alternative matches between every character.

`split` and `replaceAll` take a regular expression, and `.` and `|` mean something in it. `replace` takes plain text. For a literal separator use `Pattern.quote(".")` or `"\\."`. A related trap: in the **replacement** text of `replaceAll`, `$` and `\` are special, so `"x".replaceAll("x", "$")` throws `IllegalArgumentException: Illegal group reference`. Use `Matcher.quoteReplacement(...)`, or just `replace`.

(Regexes also have a performance side; see [regex catastrophic backtracking](/tech/regex-catastrophic-backtracking/).)

## 3. Length is not what people see

| String | `length()` | What a person counts |
|---|---|---|
| one emoji (😀) | **2** | 1 |
| `café`, one `é` character | 4 | 4 |
| `café`, `e` followed by a combining accent | **5** | 4 |

```java
composed.equals(decomposed)                              // false
Normalizer.normalize(decomposed, Form.NFC).equals(composed)   // true
```

Java strings are sequences of UTF-16 units, not of letters. An emoji takes two of them (`codePointCount` says 1; UTF-8 needs **4 bytes**). The two `café` strings look the same on screen, and a search, a unique constraint or a map lookup treats them as different. They come from different keyboards, operating systems and file systems. If you compare or index user text, normalize it first (`Normalizer.normalize(s, Form.NFC)`). For a length limit that users see, count code points, and know that even that doesn't equal "characters" for accents and some emoji.

For the record, `StringBuilder.reverse()` handled the emoji correctly: it knows about surrogate pairs. The same can't be said for `substring`.

## 4. Cutting a string in the middle of an emoji

```java
String cut = "ab😀".substring(0, 3);     // 3 chars: a, b, and the first half of the emoji
cut.getBytes(StandardCharsets.UTF_8);    // [97, 98, 63]
```

The last char is a lone high surrogate. Encoding it doesn't throw: it writes **63**, which is the character `?`, and the data is gone for good. Truncating to "the first N characters" for a preview, a column limit or a log line, on text that can contain emoji, produces this. If you truncate, do it at a code point boundary (`s.offsetByCodePoints(0, n)`), or check `Character.isHighSurrogate` on the last char you keep.

## 5. The default locale changes what the same code does

| Default locale | Code | Result |
|---|---|---|
| Turkish | `"TITLE".toLowerCase()` | **`tıtle`** (a dotless ı) |
| Turkish | `"title".toUpperCase()` | **`TİTLE`** (a dotted İ) |
| Turkish | `"FILE".toLowerCase().equals("file")` | **false** |
| Turkish | `"TITLE".equalsIgnoreCase("title")` | true |
| German | `String.format("%.2f", 1234.5)` | **`1234,50`** |
| German | `String.format("%,d", 1234567)` | **`1.234.567`** |
| any | `String.format(Locale.ROOT, "%.2f", 1234.5)` | `1234.50` |

`toLowerCase()`, `toUpperCase()` and `String.format` with no locale use the machine's default locale. On a developer laptop and in CI the default is probably English, and the code works. On a server or container with another default, a check like `role.toLowerCase().equals("admin")` or a number written to a file or JSON stops working, and the failure appears nowhere in the code. `equalsIgnoreCase` isn't affected. `Double.parseDouble` isn't either; it always expects a dot.

For anything a program reads (keys, header names, file formats, numbers in text), pass **`Locale.ROOT`** explicitly: `s.toLowerCase(Locale.ROOT)`. Reserve the default locale for text shown to a person.

## 6. `trim()` doesn't trim a non-breaking space

```java
String nb = "\u00a0hi\u00a0";       // non-breaking spaces, common in text pasted from web pages or documents
nb.trim().length()                  // 4
nb.strip().length()                 // 4
"\u00a0".isBlank()                  // false
```

Neither `trim()` nor `strip()` removes U+00A0. `trim` removes anything up to the ASCII space; `strip` removes characters Java calls whitespace, and that definition excludes the no-break space on purpose. A form field that looks empty or equal to another one, and isn't, is usually this. If you accept text pasted from outside, replace `\u00a0` with a normal space (or remove it) before you compare or validate.

## 7. The wrong charset gives wrong text, silently

| Bytes of `café` | Decoded as | Result |
|---|---|---|
| UTF-8 (5 bytes) | ISO-8859-1 | **`cafÃ©`**, length 5 |
| ISO-8859-1 (4 bytes) | UTF-8 | **`caf\uFFFD`** (a replacement character) |

Neither throws. The first is the classic "Ã©" in a database or a web page; the second loses the character completely, and no later step can bring it back. JDK 18 and later default to UTF-8 (`Charset.defaultCharset()` was UTF-8 here), which removed one source of this, but code that reads a stream, a file or a database column with an explicit but wrong charset still gets it. Name the charset in each `new String(bytes, ...)`, `getBytes(...)` and `InputStreamReader`, so that you don't depend on a default.

## 8. `+=` in a loop is quadratic

```java
String s = "";
for (int i = 0; i < n; i++) s += "x";
```

| Characters | `s += "x"` | `StringBuilder.append` |
|---|---|---|
| 20,000 | **21 ms** | 0.33 ms |
| 40,000 | **92 ms** | 0.24 ms |
| 80,000 | **268 ms** | **0.15 ms** |

{{< bars title="Building 80,000 characters" unit=" ms" >}}
s += "x" in a loop | 268
StringBuilder | 0.15
{{< /bars >}}

Each `+=` creates a new string and copies the old one into it, so doubling the size made it about **3–4 times slower**. Nothing is wrong at 100 characters. The same code building a large report, a CSV export or a big SQL string is where it starts to hurt. Concatenating a few values in one expression (`a + b + c`) is fine; the problem is a loop. Use `StringBuilder`, `String.join`, or `Collectors.joining`.

## The results

| What I ran | Result |
|---|---|
| `"a,b,,".split(",")` / `",,,".split(",")` | **2** items / **0** items |
| `"a.b".split(".")` | **0** items |
| emoji `length()`; `café` typed two ways | **2**; **4 vs 5**, `equals` false |
| `substring` through an emoji, then UTF-8 | **`?`**, no exception |
| `"FILE".toLowerCase()` with a Turkish locale | **not** `"file"` |
| `String.format("%.2f", 1234.5)`, German locale | **`1234,50`** |
| `trim()` / `strip()` on non-breaking spaces | **nothing removed** |
| UTF-8 bytes read as ISO-8859-1 | **`cafÃ©`** |
| 80,000 characters: `+=` vs `StringBuilder` | **268 ms** vs **0.15 ms** |

## What I'd do

- **Pass `-1` to `split`** when the number of fields matters, and **quote** separators (`Pattern.quote`) unless you mean a regex.
- **Use `replace`** for plain text, and `Matcher.quoteReplacement` when the replacement comes from data.
- **Normalize user text** (`Normalizer` NFC) before comparing, indexing or adding a unique constraint.
- **Truncate on code points**, not `char` indexes, for text that may contain emoji.
- **Pass `Locale.ROOT`** to `toLowerCase`, `toUpperCase` and `String.format` for anything a program reads. Test once with a Turkish default locale (`-Duser.language=tr -Duser.country=TR`).
- **Name the charset** wherever bytes become text and the other way around.
- **Clean non-breaking spaces** from pasted input.
- **Build strings in loops with `StringBuilder`** or `joining`.

> [!NOTE] Not measured
> I didn't test regular-expression performance (see the backtracking post), `String.format` speed, `text blocks`, `switch` on strings, `String.hashCode` collisions, `intern()` costs, grapheme clusters that need more than code points (flags, skin tones), `Collator` and locale-aware sorting, or other JDK versions. The locale results come from setting the default locale in the program, not from running under a different operating system setting. The timings are from a single run on one machine.

## The checklist

- [ ] Does any `split` result depend on trailing empty fields?
- [ ] Is a plain-text separator passed to `split` or `replaceAll` without quoting?
- [ ] Is user text compared, indexed or made unique without normalization?
- [ ] Is any text cut by `substring` or a `char` count where emoji are possible?
- [ ] Does any `toLowerCase`, `toUpperCase` or `String.format` for machine-read text lack `Locale.ROOT`?
- [ ] Does every conversion between bytes and text name its charset?
- [ ] Is any string built with `+=` inside a loop?

Related: another way a short string can go wrong is in [regex catastrophic backtracking](/tech/regex-catastrophic-backtracking/). More Java behaviour that compiles and surprises: [Seven Java collection surprises](/tech/java-collections-surprises/) and [BigDecimal surprises](/tech/bigdecimal-surprises/).
