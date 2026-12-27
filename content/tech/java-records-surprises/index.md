---
title: "Java Records as Keys and Data Carriers: What the Generated Methods Do and Don't Do"
date: 2026-12-25T00:02:00Z
draft: false
slug: java-records-surprises
description: "I measured and broke Java records in the places people use them most. A record with a list of 1,000 items as a map key took 3,600 to 5,300 ns per lookup, against 2.7 ns for its title. Adding to that list made the entry unreachable. Two records with equal int arrays were not equal, and toString printed a token."
topics: ["java", "performance", "practices"]
tags: ["records", "equals", "hashcode", "immutability", "jackson"]
related: ["java-collections-surprises", "jackson-json-surprises", "jpa-equals-hashcode", "java-optional-surprises"]
tested_with: ["JDK 25", "Jackson 2.21"]
results:
  - value: "3,600 to 5,300 ns"
    label: "per map lookup with a record key that holds a list of 1,000 strings (2.7 ns by title)"
  - value: "null"
    label: "lookup result after adding one item to the list inside a record key"
  - value: "not equal"
    label: "two records holding int arrays with the same contents"
---

> **TL;DR:** Records write `equals`, `hashCode` and `toString` for you, and for plain values they are as fast as hand-written code. I tested what happens when the components aren't plain values, on JDK 25. (1) A 2-field record as a `HashMap` key looked up in **about 9 to 12 ns**, the same as a hand-written class (10 to 15 ns) and faster than the same class written with `Objects.hash` (21 to 26 ns). (2) A record's `hashCode` is **not cached**: with a list of 1,000 strings inside, each lookup took **3,600 to 5,300 ns**, against **2.7 ns** when keyed by the title string. (3) Records are **shallowly** immutable: adding to a list held by a record key made `map.get(key)` return **`null`** while the entry stayed in the map. (4) Two records with **equal `int[]` contents are not equal**. (5) `NaN` equals `NaN` in a record but `0.0` does not equal `-0.0`. (6) `toString` prints **every component**, including a token. (7) Jackson fills missing record fields with **`0`, `false` and `null`**, without an error.

Records are the easiest way to write a value class in Java, and most of the time they are exactly right. The surprises start when a component is something other than a number or a string: a list, an array, a floating-point number, a secret. These are the cases I ran.

## The setup

- **JDK 25**, on an 8-core machine, one Java file with plain timing loops. Speed numbers are the **median of 7 runs** after 4 warm-up runs, repeated in several fresh JVMs. I show ranges, because single runs vary by a few ns, and a few runs were 2 to 4 times slower than the rest (probably JIT warm-up).
- Fictional library data: ISBNs, titles, shelves, readers.
- **Jackson 2.21.10** for the JSON case, with the default `ObjectMapper`.
- Lookups use **equal but different** key objects, so `equals` really runs and the JIT can't reuse the same instance.

## 1. For plain values, the generated methods are fast

10,000 keys, 4 million lookups per run, keys made of an ISBN string and an edition number:

| Key type | Time per lookup |
|---|---|
| class, `hashCode` written as `31 * isbn.hashCode() + edition` | 10 to 15 ns |
| class, `hashCode` written with `Objects.hash(isbn, edition)` | 21 to 26 ns |
| record, 2 fields | 8 to 12 ns |
| record, 8 fields (strings, ints, a long, a boolean) | 17 to 27 ns |

A record does as well as a careful hand-written class. The usual `Objects.hash(...)` idiom is the slow one here: it builds a varargs array and boxes the `int` on each call (I measured that it is slower, not exactly why). If you are replacing hand-written keys with records, you will not lose speed.

## 2. `hashCode` is computed on every call

A `String` caches its hash. A record doesn't, and it can't: a record cannot declare an extra instance field to hold one. So a component with a big `hashCode` pays for it on every lookup.

I made a record `RecWithList(String title, List<String> chapters)` and looked up 500 of them by an equal copy:

| Key | List size | Time per lookup |
|---|---|---|
| the record | 10 chapters | 48 to 71 ns |
| the title `String` | (not used) | 2.3 to 2.7 ns |
| the record | **1,000 chapters** | **3,648 to 5,275 ns** |
| the title `String` | (not used) | 2.7 to 2.9 ns |

{{< bars title="Time per map lookup, 1,000-chapter books" unit=" ns" >}}
keyed by the title string | 3
keyed by a record with the list | 3648
{{< /bars >}}

Each lookup computes the hash of 1,000 strings (their own hashes are cached, so this is just the walk over the list) and then compares the lists. It is still only microseconds, but that is more than **1,000 times** the cost of a string key, on a hot path. If a record has to be a key, give it small components. Often the better key is the identifier (an ISBN, an id) and the record is the value.

## 3. Shallow immutability: a list inside a key

A record's **fields** are final. What they point to is not. I put a record key with a name and a mutable list of tags in a `HashMap`, then added one tag to the original list:

| Step | Result |
|---|---|
| `map.get(equalKey)` before the change | `"shelf 1"` |
| after `tags.add("jpa")`: `map.get(key)` with the same object | **`null`** |
| `map.containsKey(key)` | **`false`** |
| `map.size()` | 1 (the entry is still there) |
| iterating the keys | the key is found |

The entry sits in the bucket for the old hash, and lookups now usually look in another one. It is in the map and nobody can reach it by key. That's the same bug as a mutable key in a plain class, and the word "record" makes it easy to miss.

The fix is one line in a **compact constructor**:

```java
record SafeShelfKey(String name, List<String> tags) {
  SafeShelfKey { tags = List.copyOf(tags); }
}
```

With it, the same change to the original list left the lookup working (`"shelf 1"`), the record still had 2 tags, and `sk.tags().add(...)` threw `UnsupportedOperationException`.

## 4. An array inside a record

```java
record Reading(String reader, int[] pages) {}
var a = new Reading("Sam", new int[]{10, 20});
var b = new Reading("Sam", new int[]{10, 20});
```

| Check | Result |
|---|---|
| `a.equals(b)` | **`false`** |
| size of a `HashSet` holding both | **2** |
| `toString()` | `Reading[reader=Sam, pages=[I@<hex>]` |
| the same record with `List<Integer>` instead | `equals` is **`true`** |

The generated `equals` compares components with `equals`, and an array's `equals` is identity. Use a `List`, or write `equals`, `hashCode` and `toString` yourself with `Arrays.equals`, `Arrays.hashCode` and `Arrays.toString`. Then you've lost most of what the record gave you, so a `List` is usually the better choice.

## 5. `double` components compare by bits, not with `==`

| Check | Result | Plain `==` says |
|---|---|---|
| `Price(NaN).equals(Price(NaN))` | **`true`** | `false` |
| `Price(0.0).equals(Price(-0.0))` | **`false`** | `true` |
| `Price(0.1 + 0.2).equals(Price(0.3))` | `false` | `false` |

The generated `equals` uses `Double.compare` rules for `double` and `float`. That is consistent, and it is a good fit for map keys, but it is not what `a == b` does. If you've written tests that expect `0.0` and `-0.0` to match, they won't.

## 6. `toString` prints every component

```java
record Login(String user, String token) {}
System.out.println(new Login("sam@example.com", "abc123"));
```

```text
Login[user=sam@example.com, token=abc123]
```

Any log line that prints the record, a failed assertion, or an exception message that includes it, now carries the secret. Overriding `toString` in the record fixes it (my version printed `token=***`). The same applies to personal data like email addresses. Records make "log the whole object" very tempting.

## 7. Jackson and missing fields

Reading JSON into `record Edition(String title, int year, boolean inPrint, List<String> tags)` with the default mapper:

| JSON | Result |
|---|---|
| `{"title":"Dune"}` | `Edition[title=Dune, year=0, inPrint=false, tags=null]`, **no error** |
| `{"title":"Dune","yeer":1965}` (a typo) | `UnrecognizedPropertyException` (plain Jackson rejects unknown properties; many frameworks turn that off) |
| `{"year":1965}` into a record whose compact constructor calls `requireNonNull(title)` | `ValueInstantiationException` ("problem: title") |
| `{"title":"Dune"}` with `FAIL_ON_MISSING_CREATOR_PROPERTIES` | `MismatchedInputException` |
| `{"title":"Dune"}` with `FAIL_ON_NULL_FOR_PRIMITIVES` | `MismatchedInputException` |

A missing `year` becomes `0` and a missing flag becomes `false`, and the record looks completely valid. Validation in the compact constructor does run during deserialization, so that's the place to say what is required.

## The results

| What I ran | Result |
|---|---|
| 2-field record as `HashMap` key | **8 to 12 ns** per lookup (class with `Objects.hash`: 21 to 26 ns) |
| 8-field record as key | 17 to 27 ns |
| record with a 1,000-item list as key | **3,648 to 5,275 ns** (the title string: 2.7 ns) |
| `tags.add(...)` on the list inside a record key | `get` returns **`null`**, `containsKey` **`false`**, `size` still 1 |
| `List.copyOf` in the compact constructor | lookup still works, list is read-only |
| records with equal `int[]` contents | **not equal**, `HashSet` size 2 |
| `NaN` and `0.0` / `-0.0` components | `NaN` equals `NaN`, `0.0` not equal to `-0.0` |
| `toString` with a `token` component | **prints the token** |
| Jackson, JSON missing three fields | `year=0`, `inPrint=false`, `tags=null`, no error |

## What I'd do

- **Copy mutable components in the compact constructor**: `List.copyOf`, `Set.copyOf`, `Map.copyOf`. It costs a little per construction and removes a class of bugs.
- **Don't put arrays in records.** Use a `List`, or accept writing the three methods yourself.
- **Keep keys small.** If a record needs a big component, use its id as the map key.
- **Override `toString`** on any record that carries secrets or personal data, or keep those out of records that get logged.
- **Say what is required** in the compact constructor (`requireNonNull`, range checks), because Jackson will happily fill in zeros.
- **Test equality on the types you use**, including a mutated-after-insert case. It takes five lines and covers sections 3 to 5.

> [!NOTE] Not measured
> I didn't test records as JPA embeddables or in Hibernate, records in Spring MVC request binding, Java serialization of records, pattern matching with records, or other Jackson versions and settings (Spring Boot changes some Jackson defaults). The timings come from one machine with simple loops, and the 8-field case in particular varied from 17 to 84 ns between runs, so read them as rough sizes, not exact figures.

## The checklist

- [ ] Does any record hold a `List`, `Set`, `Map` or array that something else can still modify?
- [ ] Is every mutable component copied in a compact constructor?
- [ ] Is any record with a large component used as a `HashMap` or `HashSet` key on a hot path?
- [ ] Are there records with array components and an expectation that `equals` compares contents?
- [ ] Does any record that gets logged carry a secret or personal data in its `toString`?
- [ ] Do records read from JSON validate what is required, rather than accept `0`, `false` and `null`?
- [ ] Is there a test that mutates a component after inserting the record into a map?

Related: the same key problems with ordinary classes are in [Java collections surprises](/tech/java-collections-surprises/), the JSON side is in [Jackson JSON surprises](/tech/jackson-json-surprises/), and the entity version of equality is in [JPA equals and hashCode](/tech/jpa-equals-hashcode/).
