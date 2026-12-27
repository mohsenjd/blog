---
title: "Java Optional: orElse Runs Its Argument Anyway, and Other Things Optional Doesn't Do"
date: 2026-12-27T00:01:00Z
draft: false
slug: java-optional-surprises
description: "I ran Optional in the places it is used wrongly. orElse built its default in 1,000 of 1,000 calls even though the value was present, and a default that throws failed the call. map() turned a null into empty, an Optional field broke Java serialization and Jackson, and an Optional could itself be null. Its own cost was about a nanosecond."
topics: ["java", "practices", "performance"]
tags: ["optional", "null", "orelse", "jackson", "serialization"]
related: ["java-bugs-code-review", "jackson-json-surprises", "java-records-surprises"]
tested_with: ["JDK 25", "Jackson 2.21"]
results:
  - value: "1,000 of 1,000"
    label: "orElse calls that built the default although the value was present (orElseGet: 0)"
  - value: "threw"
    label: "orElse(defaultThatFails()) on a present value: the default ran anyway"
  - value: "about 1 ns"
    label: "extra cost of Optional.ofNullable(...).map(...).orElse(...) on a hot path"
---

> **TL;DR:** `Optional` is a good return type for "might not be there", and most advice about it is about style. I ran the parts that behave differently from what people expect, on JDK 25 and Jackson 2.21. (1) **`orElse(x)` evaluates `x` every time**, even when the value is present: the default was built in **1,000 of 1,000** calls, at **42 to 141 ns** each, against none with `orElseGet`. A default that throws made `orElse` throw on a **present** value. (2) The **cost of `Optional` itself** was about **1 ns** on a hot path, so performance is not a reason to avoid it. (3) **`map` turns a `null` result into empty** and hides it. (4) An `Optional` variable **can be `null`**. (5) As a **field**, it fails **Java serialization**, fails **Jackson** without an extra module, and with the module a missing JSON field leaves **`null`**, not `Optional.empty()`. (6) `toString` prints the value, which matters for secrets.

The usual advice is "use `Optional` for return values, not for fields and parameters". These are the experiments behind that advice, and a few things the advice doesn't mention.

## The setup

- **JDK 25**, on an 8-core machine, one Java file with plain timing loops. Speed numbers are the **median of 7 runs** after 4 warm-up runs, in 3 fresh JVMs, so I show ranges.
- **Jackson 2.21.10** and its `jackson-datatype-jdk8` module for the JSON cases.
- Made-up data: book titles, a nickname, a lookup of titles by id.

## 1. `orElse` evaluates its argument, `orElseGet` doesn't

```java
String title = maybeTitle.orElse(loadDefaultTitle());        // runs loadDefaultTitle() always
String title = maybeTitle.orElseGet(() -> loadDefaultTitle()); // only when empty
```

Java evaluates method arguments before the call, so `loadDefaultTitle()` runs before `orElse` even looks at the value. With a **present** value and a default built by `String.format`:

| Call | Time per call (3 JVMs) | Times the default was built in 1,000 calls |
|---|---|---|
| `orElse(expensiveDefault())` | **42, 56 and 141 ns** | **1,000** |
| `orElseGet(Opt::expensiveDefault)` | about 0 (the JIT removed the work) | **0** |

The time is the small part. If the default does something real, like a lookup, a log line, a counter, or creating a record, `orElse` does it on every call, whether or not the value was there. The worst case is a default that can fail:

```java
Optional.of("present").orElse(failingDefault());
// IllegalStateException: default config could not be loaded
Optional.of("present").orElseGet(Opt::failingDefault);
// "present"
```

With `orElse` the call threw although the value **was present** and the default was never needed. A fallback that is only meant for the rare empty case can take down the common case. For constants and variables, `orElse` is fine. For anything that calls a method, use `orElseGet`.

## 2. The cost of `Optional` itself is small

I looked up a title in a map and used its length, 20 million times per run (5 million for the array version):

| Version | Time per call (3 JVMs) |
|---|---|
| `null` check | 2.9 to 3.9 ns |
| `Optional.ofNullable(...).map(String::length).orElse(0)` | 3.6 to 3.8 ns |
| Optional stored in an array so it can't be optimised away (also stores and reads a slot) | 3.8 to 4.8 ns |

{{< bars title="Time per lookup-and-use, JDK 25" unit=" ns" >}}
null check | 3.1
Optional chain | 3.7
Optional that escapes to an array | 4.4
{{< /bars >}}

The JIT usually removes the allocation, and even when it can't, the cost is about a nanosecond per call. That is a simple loop on one machine, so for a hot path inside an inner loop, measure your own code. For a service that does anything with a network or a database, `Optional` is not the thing that makes it slow.

## 3. `map` quietly turns `null` into empty

| Call | Result |
|---|---|
| `Optional.of("Dune").map(t -> null)` | an **empty** Optional (`isPresent()` is `false`) |
| `Optional.of("Dune").flatMap(t -> null)` | `NullPointerException` |
| `Optional.of(null)` | `NullPointerException` |

A mapping function that unexpectedly returns `null` doesn't fail. It makes the Optional empty, and then `orElse` supplies a default. A bug in the mapping looks like "no value", which is a hard thing to notice. `flatMap` is stricter than `map`, which is easy to forget.

## 4. An `Optional` can itself be `null`

```java
void greet(Optional<String> nick) { if (nick.isPresent()) ... }
greet(null);   // compiles; NullPointerException on first use
```

The type tells the caller "this may be absent", and nothing stops them from passing `null` instead of `Optional.empty()`. That's one of the reasons the usual advice is to avoid `Optional` parameters: a second overloaded method, or a plain nullable value, is simpler.

## 5. `Optional` as a field: serialization and JSON

| Case | Result |
|---|---|
| Java serialization of a class with an `Optional<String>` field | **`NotSerializableException: java.util.Optional`** |
| the same class with a `String` field | works |
| Jackson, default `ObjectMapper`, writing a bean with an `Optional` field | **`InvalidDefinitionException`**: "Java 8 optional type ... not supported by default: add Module ..." |
| Jackson with `Jdk8Module`, writing | `{"nick":"sam","name":"Sam"}` (the value, not a wrapper) |
| Jackson with `Jdk8Module`, reading `{"name":"Sam"}` into a field that defaults to `Optional.of("sam")` | the default stays: `Optional[sam]` |
| Jackson with `Jdk8Module`, reading `{"nick":null}` | `Optional.empty` |
| Jackson with `Jdk8Module`, reading `{}` into a bean whose field has no default | **`null`**, not `Optional.empty()` |

So a field of type `Optional` can still be `null`, which is exactly what it was supposed to prevent, and calling `.isPresent()` on it fails. The module also has to be registered everywhere you create a mapper. Spring Boot registers it for its own mapper, but a plain `new ObjectMapper()` in a test or a library does not (I didn't test Boot here).

## 6. Smaller things

| What I ran | Result |
|---|---|
| `Optional.of(1).equals(Optional.of(1L))` | **`false`** (an `Integer` is not a `Long`) |
| `Optional.of("abc123").toString()` | `Optional[abc123]`: **the value is printed** |
| `Optional.empty().get()` | `NoSuchElementException: No value present` |
| `Optional.empty().orElseThrow()` | the same message |
| `orElseThrow(() -> new NoSuchElementException("no book with id 7"))` | a message that says what was missing |

Logging an `Optional` prints its content, so an `Optional<String>` holding a secret ends up in the logs just like a plain string. `get()` without a check is covered in [another post](/tech/java-bugs-code-review/); `orElseThrow` with a supplier is the same call with a useful error message.

## The results

| What I ran | Result |
|---|---|
| `orElse(expensiveDefault())` on a present value | default built **1,000 / 1,000** times, 42 to 141 ns each |
| `orElseGet(...)` on a present value | default built **0** times |
| `orElse(failingDefault())` on a present value | **threw** `IllegalStateException` |
| `Optional` chain on a hot path | about **1 ns** more than a `null` check |
| `map(t -> null)` | empty Optional, no error |
| `Optional` parameter given `null` | `NullPointerException` on first use |
| Java serialization, `Optional` field | `NotSerializableException` |
| Jackson without the jdk8 module | `InvalidDefinitionException` |
| Jackson with the module, JSON field missing, no default | field is **`null`** |
| `toString` of `Optional.of(secret)` | prints the secret |

## What I'd do

- **Use `orElseGet` whenever the default is a method call**, and `orElse` only for constants and variables.
- **Use `Optional` as a return type**, where it says "might be empty". Don't use it for fields, parameters or collection elements.
- **Return an empty collection**, not `Optional<List<...>>`.
- **Prefer `orElseThrow(() -> new ...("what was missing"))`** over `get()` and the bare `orElseThrow()`.
- **Be careful with `map`** when the function can return `null`: use `flatMap` with an explicit `Optional`, or check the result.
- **If you must put it in a bean that goes to JSON**, register `Jdk8Module` on every mapper and give the field a default.
- **Don't log Optionals that hold secrets.**

> [!NOTE] Not measured
> I didn't test Spring Data repositories returning `Optional`, `Optional` fields in JPA entities, `Optional.stream()` and `or()`, `OptionalInt` and friends, Spring Boot's Jackson setup, or other JDK and Jackson versions. The speed numbers come from one machine and a very simple loop (the "about 1 ns" is a difference between 3 and 4 ns that varies by run), so use them for the order of magnitude only.

## The checklist

- [ ] Is every `orElse(...)` argument a constant or a variable, and not a method call?
- [ ] Does any default in `orElse` or `orElseGet` do something with side effects, or can it fail?
- [ ] Are there `Optional` parameters, fields or `Optional<List<...>>` return types?
- [ ] Does any `map` call use a function that can return `null`?
- [ ] Is `Jdk8Module` registered on every `ObjectMapper` that sees an `Optional`?
- [ ] Are bare `get()` and `orElseThrow()` replaced with a message that says what was missing?
- [ ] Is any `Optional` that holds secret data ever logged?

Related: the `get()` problem and other review findings are in [Java bugs I'd stop in code review](/tech/java-bugs-code-review/), the JSON side is in [Jackson JSON surprises](/tech/jackson-json-surprises/), and another type that looks simple is in [Java records surprises](/tech/java-records-surprises/).
