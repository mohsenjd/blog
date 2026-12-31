---
title: "6 Jackson Defaults That Quietly Change Your JSON"
date: 2026-11-30T00:05:00Z
draft: false
slug: jackson-json-surprises
description: "IDs that change in the browser, a boolean the server silently ignores, typos that vanish, prices printed as 1E+1, time zones that disappear, and one new enum value that breaks a whole request. Six Jackson surprises in Spring Boot, each reproduced, with the one-line fix."
topics: ["java"]
tags: ["jackson", "json", "spring", "javascript"]
related: ["date-time-bugs", "java-bugs-code-review", "exceptions-that-hide-the-real-cause", "secrets-in-logs", "tiny-requests-big-damage", "jpa-equals-hashcode", "jsonb-indexes-and-updates", "bigdecimal-surprises", "enum-persistence-surprises", "java-records-surprises", "java-optional-surprises", "spring-mvc-exception-handling"]
tested_with: ["Spring Boot 3.5", "Jackson 2.19"]
---

> **TL;DR:** Big `long` IDs get rounded by JavaScript: send them as strings. A boolean field called `isActive` becomes `"active"`, and Spring Boot silently ignores `"isActive"` coming in. Spring Boot also silently drops misspelled fields. `BigDecimal` can come out as `1E+1`. Incoming time zones get converted to UTC. And one enum value you don't know yet fails the whole request. Also: Spring Boot's `ObjectMapper` is **not** `new ObjectMapper()`, so tests that use the latter test something else.

Jackson is the library behind almost every JSON request and response in a Spring Boot app. It's so good that most of us never think about it, and that's exactly why its defaults can surprise you. None of these cause a compile error, and most don't even cause a runtime error. The JSON just quietly ends up different from what you meant.

I reproduced each one with **Spring Boot 3.5.0** (which ships **Jackson 2.19.0**), comparing two mappers side by side:

- **Spring Boot's `ObjectMapper`**: the one your `@RestController` actually uses
- **`new ObjectMapper()`**: the one people often create in unit tests

As always, every output below is copied from real runs.

## 1. Large IDs change in the browser

A `long` ID, serialized the normal way:

```java
new Order(1234567890123456789L)
```

```
{"id":1234567890123456789}
```

Perfectly valid JSON. Now here's what a browser (Node.js here, same JavaScript engine rules) does with it:

```
JSON from server  : {"id":1234567890123456789}
order.id in JS    : 1234567890123456800
sent back to API  : {"id":1234567890123456800}
```

**The ID changed.** JavaScript stores every number as a 64-bit floating-point value, which can only represent whole numbers exactly up to 2^53 − 1:

```
Number.MAX_SAFE_INTEGER: 9007199254740991
9007199254740993 parses as 9007199254740992
```

Anything bigger gets rounded to the nearest representable number. The frontend shows the wrong ID, and worse, **sends the wrong ID back**: "cancel order 1234567890123456800" refers to an order that doesn't exist, or to a different one.

This doesn't matter for small auto-increment IDs. It matters a lot for the large generated IDs many systems use, like timestamp-based "snowflake" IDs, which are typically above 2^53.

**The fix:** send large IDs as strings.

```java
@JsonFormat(shape = JsonFormat.Shape.STRING)
private long id;
```

```
{"id":"1234567890123456789"}
```

JavaScript keeps strings exactly as they are, and Jackson reads the string back into a `long` without complaint:

```
read back -> 1234567890123456789
```

## 2. `isActive` becomes `"active"`, and coming back in, it's ignored

A boolean field named `isActive`, with the getter your IDE (or Lombok) generates:

```java
private boolean isActive;

public boolean isActive() { return isActive; }
public void setActive(boolean a) { isActive = a; }
```

Jackson names JSON properties after **getters**, not fields. For a boolean getter, the `is` is a prefix, so `isActive()` means a property called `active`:

```
{"title":"Dune","price":19.99,"active":true}
```

Annoying, but not dangerous yet. The dangerous part is the other direction. A frontend developer looks at the Java class, sees `isActive`, and sends:

```json
{"title":"Dune","isActive":true}
```

```
Spring Boot ObjectMapper   -> title=Dune, active=false
new ObjectMapper()         -> UnrecognizedPropertyException: Unrecognized field "isActive" (class demo.App$Book), not marked as ignorable (3 known properties: "title", "price", "active"])
```

In the real app, Spring Boot's mapper **accepts the request and silently ignores `isActive`**. The book is saved as inactive, with no error anywhere. (Section 3 explains why Spring Boot doesn't complain.)

Interestingly, a **record** behaves differently, because Jackson uses the record's component names:

```java
public record BookRecord(String title, boolean isActive) {}
```

```
{"title":"Dune","isActive":true}
```

So the same field name gives different JSON depending on whether it's a class or a record. That's an unpleasant surprise during a refactoring.

**The fix:** name boolean fields without the `is` (`active`), or pin the JSON name explicitly:

```java
@JsonProperty("isActive") public boolean isActive() { return isActive; }
@JsonProperty("isActive") public void setActive(boolean a) { isActive = a; }
```

```
{"title":"Dune","price":19.99,"isActive":true}
read {"title":"Dune","isActive":true} -> active=true
```

## 3. Spring Boot silently drops fields it doesn't know

A client sends a typo:

```json
{"title":"Dune","pirce":19.99}
```

```
Spring Boot ObjectMapper   -> title=Dune, price=null
new ObjectMapper()         -> UnrecognizedPropertyException: Unrecognized field "pirce" (class demo.App$Book), not marked as ignorable (3 known properties: "title", "price", "active"])
```

Plain Jackson fails on unknown fields. **Spring Boot turns that check off**, so unknown fields are silently ignored. The request succeeds, and the price is just `null`.

There's a good reason for the default: it lets clients and servers evolve separately. A newer client can send a field an older server doesn't know yet without breaking anything. That's the right choice when you're *reading* someone else's API. But for requests coming *into* your own API, it means typos and wrong names (like `isActive` in section 2) never produce an error.

**The fix**, if you want strictness for your own API:

```properties
spring.jackson.deserialization.fail-on-unknown-properties=true
```

```
read {"title":"Dune","pirce":19.99} -> UnrecognizedPropertyException: Unrecognized field "pirce" (class demo.Fixes$Book), not marked as ignorable (3 known properties: "title", "price", "isActive"])
```

This setting applies to the whole app, including any HTTP clients that use the same `ObjectMapper` to read *other* services' responses. If you turn it on, those clients will break when the other service adds a field. A common middle ground: keep Spring Boot's lenient default, and validate incoming requests properly (for example with Bean Validation, so a missing `price` is rejected with a clear message instead of becoming `null`).

## 4. `BigDecimal` can come out as `1E+1`

`stripTrailingZeros()` is a popular way to clean up prices. Here's what it does to `10.00`:

```
10.00.stripTrailingZeros() -> {"price":1E+1}
10.50.stripTrailingZeros() -> {"price":10.5}
```

`1E+1` is valid JSON. It means 10. But it's a strange thing to find in an API response. Clients that display the raw value show "1E+1", some strict parsers and spreadsheet imports handle it badly, and anyone comparing JSON as text sees a change that isn't really one.

It happens because `stripTrailingZeros()` turns `10.00` into a `BigDecimal` with a **negative scale** (1 × 10¹), and Jackson writes `BigDecimal`s using their scientific form by default. Both mappers do the same thing.

**The fix:** tell Jackson to always write plain numbers:

```properties
spring.jackson.generator.write-bigdecimal-as-plain=true
```

```
{"price":10}
```

(If precision matters to the client too, for example for money in JavaScript, sending amounts as **strings** has the same benefits as the IDs in section 1.)

## 5. Time zones quietly turn into UTC

A delivery promised at 9 AM New York time arrives in a request:

```json
{"orderId":"A-1","promisedAt":"2026-12-01T09:00:00-05:00"}
```

```java
public record Delivery(String orderId, OffsetDateTime promisedAt) {}
```

```
Spring Boot ObjectMapper   -> 2026-12-01T14:00Z
new ObjectMapper()         -> InvalidDefinitionException: Java 8 date/time type `java.time.OffsetDateTime` not supported by default: add Module "com.fasterxml.jackson.datatype:jackson-datatype-jsr310" to enable handling (or disable `MapperFeature.REQUIRE_HANDLERS_FOR_JAVA8_TIMES`)
```

Two surprises in one:

- **Spring Boot converts the value to UTC.** It's the same *moment*, so nothing is wrong exactly, but the information "this was New York time" is gone. If you wanted to show "9 AM" back to the customer, or store the customer's offset, you can't anymore. The field type is called `OffsetDateTime`, and the offset is exactly the part that disappeared.
- **Plain Jackson can't handle `java.time` at all** without the extra module, which Spring Boot registers for you. So a unit test with `new ObjectMapper()` fails on a type the real app handles fine.

**The fix**, if you want to keep the offset that was sent:

```properties
spring.jackson.deserialization.adjust-dates-to-context-time-zone=false
```

```
read 2026-12-01T09:00:00-05:00 -> 2026-12-01T09:00-05:00
```

For more on why offsets and time zones matter, see [8 Date and Time Bugs Java Won't Warn You About](/tech/date-time-bugs/).

## 6. One unknown enum value fails the whole request

Order statuses as an enum:

```java
public enum Status { NEW, SHIPPED, DELIVERED }
```

Then a shipping partner adds a new status, `RETURNED`, and sends it:

```json
{"orderId":"A-1","status":"RETURNED"}
```

```
Spring Boot ObjectMapper   -> InvalidFormatException: Cannot deserialize value of type `demo.App$Status` from String "RETURNED": not one of the values accepted for Enum class: [NEW, SHIPPED, DELIVERED]
new ObjectMapper()         -> (same)
```

Notice that Spring Boot's leniency from section 3 **doesn't apply here**: unknown *fields* are ignored, but an unknown enum *value* is an error. One new value anywhere in the payload, and **none of it** can be read, not even the fields you understand.

**The fix:** add a fallback value and tell Jackson to use it:

```java
public enum Status { NEW, SHIPPED, DELIVERED, @JsonEnumDefaultValue UNKNOWN }
```

```properties
spring.jackson.deserialization.read-unknown-enum-values-using-default-value=true
```

```
read status RETURNED -> Shipment[orderId=A-1, status=UNKNOWN]
```

Now the rest of the data still arrives, and your code can decide what an `UNKNOWN` status means (and log it, so you find out about the new value).

## Bonus: test with the same `ObjectMapper` your app uses

Look at the two columns again. In three of the six sections, `new ObjectMapper()` behaved **differently** from the one Spring Boot configures:

| | Spring Boot's mapper | `new ObjectMapper()` |
|---|---|---|
| Unknown field | silently ignored | exception |
| `Instant`, `OffsetDateTime` | ISO strings | exception (no module) |
| Incoming offsets | converted to UTC | (not supported at all) |
| `isActive` sent by client | silently ignored | exception |

So a unit test that builds its own `new ObjectMapper()` can fail on things that work in the app, or worse, **pass on things that fail in the app**. Use the real one instead: inject Spring Boot's `ObjectMapper` in tests, or use `@JsonTest`, which sets up just the JSON part of the app with the same configuration.

## The checklist

- [ ] Large `long` IDs are sent as **strings** (`@JsonFormat(shape = STRING)`)
- [ ] Boolean fields aren't named `isX`, or their JSON name is pinned with **`@JsonProperty`**
- [ ] A deliberate choice about **unknown fields**: lenient (Spring Boot's default) plus validation, or strict
- [ ] **`write-bigdecimal-as-plain`** is on, or amounts are sent as strings
- [ ] Incoming offsets are kept if you need them (**`adjust-dates-to-context-time-zone=false`**)
- [ ] Enums read from other systems have an **`UNKNOWN`** fallback
- [ ] Tests use **Spring Boot's `ObjectMapper`** (or `@JsonTest`), not `new ObjectMapper()`

JSON looks like the simplest part of an API. But the default settings decide what actually goes over the wire, and it's worth deciding them on purpose.
