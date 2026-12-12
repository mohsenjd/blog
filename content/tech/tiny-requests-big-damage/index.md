---
title: "A 35-Byte Request That Takes Down a Java Service: 6 Tiny Inputs, Measured"
date: 2026-12-12T00:01:00Z
draft: false
slug: tiny-requests-big-damage
description: "A 35-byte JSON number kept a Spring Boot app busy for 44 seconds and ended in OutOfMemoryError. A 56-byte one passed @DecimalMin/@DecimalMax validation and took 57 seconds. A 956 KB upload expanded to 960 MB. I measured six small inputs against a Spring Boot 3.5 app, which defaults protected it, and which didn't."
topics: ["java", "performance"]
tags: ["security", "spring-boot", "jackson", "tomcat", "bigdecimal"]
related: ["regex-catastrophic-backtracking", "jackson-json-surprises", "oomkilled-but-the-heap-was-fine"]
tested_with: ["JDK 25", "Spring Boot 3.5", "Jackson 2.21", "Tomcat 10.1"]
results:
  - value: "35 bytes"
    label: "kept a thread busy for 44 s"
  - value: "57 s"
    label: "for a value that passed validation"
  - value: "956 KB → 960 MB"
    label: "an upload under the size limit"
---

> **TL;DR:** I sent six kinds of small, valid-looking requests to a Spring Boot 3.5 bookstore API with a 512 MB heap. A **35-byte** order with `"quantity": 1e100000000` kept a thread busy for **44 seconds**, used **84 seconds of CPU**, and ended in `OutOfMemoryError`; **4 at once** kept 5 cores busy for over 2 minutes. Worse, a **56-byte** discount of `1e-100000000` **passed** `@DecimalMin("0") @DecimalMax("100")` validation and took **57 seconds**; `@Digits` fixed it. A **956 KB** zip, under Spring's 1 MB upload limit, expanded to **960 MB** and ran out of memory in half a second. `?size=1000000` on a hand-built `PageRequest` returned **83 MB**; 16 at once caused 12 `OutOfMemoryError`s and left the app returning 500s. **400 connections** sending a request body at **one byte per second** blocked every normal request; **virtual threads** fixed that one. The good news: **Jackson's limits** stopped deeply nested JSON and huge strings, and **JDK 25's XML parser** stopped the billion laughs attack, both by default.

When people think of taking a service down, they think of floods: millions of requests. But some requests are expensive by themselves. A few bytes in, minutes of CPU or gigabytes of memory out. You don't need a botnet for those; a single script will do.

I wanted to see which of the classic "small input, big cost" tricks still work against a current Spring Boot app, and which are already handled by the defaults.

## The setup

- **JDK 25**, **Spring Boot 3.5** (Jackson 2.21, Tomcat 10.1, Hibernate Validator 8), with a **512 MB heap**, on an 8-core laptop.
- A small bookstore API, written the way such code usually looks: a quote endpoint with `BigDecimal` math, a generic JSON "metadata" endpoint, a CSV-in-a-zip import, an XML catalog upload, and a paginated book list over **300,000 books** (H2, in memory).
- Every test against my own local app, measuring request size, response time, server CPU time and memory.

## 1. A number with a big exponent

The quote endpoint does what you'd expect: price times quantity, minus a discount, rounded to cents.

```java
record QuoteRequest(Long bookId, BigDecimal quantity, BigDecimal discountPercent) {}

BigDecimal total(BigDecimal price, BigDecimal qty, BigDecimal discount) {
    BigDecimal t = price.multiply(qty);
    if (discount != null) t = t.subtract(t.multiply(discount).divide(BigDecimal.valueOf(100)));
    return t.setScale(2, RoundingMode.HALF_UP);
}
```

JSON allows exponents, and Jackson reads them into `BigDecimal` without complaint. `1e100000000` is a perfectly valid JSON number, and it's 11 characters:

```
{"bookId":1,"quantity":1e10}            28 B     0.09 s   CPU   0.2 s   200
{"bookId":1,"quantity":1e1000000}       33 B     0.36 s   CPU   1.3 s   200
{"bookId":1,"quantity":1e10000000}      34 B     5.8 s    CPU  13.1 s   200  (response: 10 MB)
{"bookId":1,"quantity":1e100000000}     35 B    44.4 s    CPU  83.8 s   500  OutOfMemoryError
{"bookId":1,"quantity":1e1000000000}    36 B     0.02 s                 500  ArithmeticException
```

Parsing is cheap: `BigDecimal` stores `1e100000000` as "1 with a scale of −100,000,000", a few bytes. The cost comes later, in `setScale(2)`. Rounding to cents means writing the number out with two decimals, so the JVM has to build the actual integer: 1299 followed by about 100 million zeros. That's where the time and memory went. (It used more CPU time than wall time, so more than one core was busy; I didn't profile how much of that was garbage collection.) At `1e10000000` it succeeded, and the app **sent back** a 10 MB number. At `1e1000000000` the number was too big to even try (`BigInteger would overflow supported range`), so it failed fast.

Jackson does have a limit on number length (1,000 characters by default), but these numbers are 11 to 13 characters long. The limit is on how the number is **written**, not how big it **is**.

One of these requests occupies one thread. I sent **four at the same time**: they took **112 to 135 seconds** each, and kept about **5 of the 8 cores** busy the whole time. Normal requests still got through on this laptop, but only because there were cores left over. A few more, and there wouldn't be.

### Validation that doesn't validate

The obvious fix is Bean Validation, so I made a second endpoint with limits on both fields:

```java
record CheckedQuoteRequest(
    @NotNull Long bookId,
    @NotNull @DecimalMin("1") @DecimalMax("100") @Digits(integer = 3, fraction = 0) BigDecimal quantity,
    @DecimalMin("0") @DecimalMax("100") BigDecimal discountPercent) {}
```

Huge quantities were now rejected in milliseconds: `1e100000000` is more than 100. But look at the discount: between 0 and 100. What about a **tiny** number?

```
{"bookId":1,"quantity":2,"discountPercent":1e-100000000}     56 B    56.7 s    CPU 101.5 s    200 {"total":25.98}
```

`1e-100000000` is 0.000…0001, with 100 million zeros. It's greater than 0 and less than 100, so it **passed validation**. Then `t.multiply(discount)` produced a number with 100 million decimal places, and the subtraction and division kept every one of them until the final rounding. 57 seconds later, the customer got a perfectly correct total of 25.98.

Range checks don't limit how **precise** a number is. `@Digits` does:

```java
@DecimalMin("0") @DecimalMax("100") @Digits(integer = 3, fraction = 2) BigDecimal discountPercent
```

```
discountPercent 1e-100000000   ->  400 in 0.11 s
discountPercent 1e100000000    ->  400 in 0.02 s
discountPercent 12.5           ->  200 {"total":22.73}
```

The same applies to any `BigDecimal` from the outside: money, quantities, coordinates, percentages. Limit the digits, not just the range. Or don't use `BigDecimal` for things that are really integers, like a quantity: a `long` or `int` field would have rejected all of these when parsing.

## 2. JSON bombs: Jackson's defaults worked

The classic JSON attacks are deep nesting (to blow the stack) and huge strings. I sent them to an endpoint that accepts any JSON as a `Map<String, Object>`:

```
nesting depth 999           2 KB     200
nesting depth 1,001         2 KB     400  "Document nesting depth (1001) exceeds the maximum allowed (1000)"
nesting depth 100,000     200 KB     400  (same)
string of 19 million chars  19 MB    200
string of 25 million chars  25 MB    rejected: "String value length (20051112) exceeds the maximum allowed (20000000)"
2 million keys              25 MB    200 in 1.2 s, peak memory +176 MB
300 MB of whitespace       300 MB    200 in 0.3 s
```

Since Jackson 2.15, `StreamReadConstraints` sets default limits on nesting depth (1,000), string length (20 million characters) and number length (1,000 characters). Spring Boot uses them as they are, and they stopped the nesting and long-string attacks.

What they don't limit is **total size**. The app happily read a 300 MB request body (whitespace is cheap to parse) and a 25 MB object with 2 million keys. Spring Boot doesn't set a maximum JSON body size by default. If an endpoint expects a 2 KB order, a limit in front of the app (a proxy) or a check on `Content-Length` keeps 300 MB from reaching the parser at all.

## 3. A zip bomb under the upload limit

The import endpoint takes a zip of CSV files and counts lines, reading each entry into memory:

```java
try (var zin = new ZipInputStream(file.getInputStream())) {
    ZipEntry e;
    while ((e = zin.getNextEntry()) != null) {
        byte[] content = zin.readAllBytes();
        for (byte b : content) if (b == '\n') lines++;
    }
}
```

Spring Boot limits uploads to **1 MB** per file by default. A realistic CSV only compresses about 500:1, so 900 MB of CSV came to 1.8 MB, and Spring rejected it with 413. But zeros compress about 1,000:1:

```
one.zip    956 KB   1 entry  of 960 MB     500  OutOfMemoryError after 0.55 s
many.zip   957 KB   3 entries of 320 MB    500  OutOfMemoryError after 0.44 s
```

Under the upload limit, and **out of memory in half a second**. Even 320 MB entries, each smaller than the 512 MB heap, were enough: `readAllBytes()` grows its buffer by doubling, and the copies don't fit.

The upload limit checks the **compressed** size. What matters is the **uncompressed** size, and you can't trust the size written in the zip's headers either (the attacker writes those). The fix is to count bytes as you read them and stop at a limit:

```java
long total = 0;
while ((n = zin.read(buf)) > 0) {
    total += n;
    if (total > MAX_UNZIPPED) throw new IllegalArgumentException("zip expands beyond 50 MB");
    ...
}
```

Both bombs were stopped in under 0.1 seconds. (Also limit the number of entries, and map that exception to a 400; in my demo it came back as a 500.)

The same goes for anything compressed: gzip request bodies, images (a small PNG can declare enormous dimensions), and PDFs.

## 4. XML bombs: JDK 25 stopped them

The catalog endpoint parses XML with the JDK's standard `DocumentBuilderFactory`, no special configuration:

```xml
<!DOCTYPE catalog [
  <!ENTITY lol0 "lol">
  <!ENTITY lol1 "&lol0;&lol0;&lol0;&lol0;&lol0;&lol0;&lol0;&lol0;&lol0;&lol0;">
  ...
  <!ENTITY lol9 "&lol8;&lol8;...">
]>
<catalog><book>&lol9;</book></catalog>
```

The "billion laughs": 795 bytes that expand to a billion "lol"s. And a "quadratic blowup": one 50 KB entity referenced 50,000 times.

```
billion laughs   795 B     0.02 s   rejected: more than "2500" entity expansions (jdk.xml.entityExpansionLimit)
quadratic       300 KB     0.02 s   rejected: accumulated size of entities "100,064" exceeds "100,000" (jdk.xml.totalEntitySizeLimit)
3-level entity   263 B     0.04 s   200 (1,000 expansions, under the limit)
```

On JDK 25, the built-in parser stopped both on its own. That's a good reason to stay on a current JDK, but it only covers the JDK's own parser: other XML libraries have their own settings. (XML has other classic problems, like external entities reading local files, that I didn't test here.)

## 5. `?size=1000000`

```java
@GetMapping("/books")
Page<Book> list(@RequestParam(defaultValue = "0") int page, @RequestParam(defaultValue = "20") int size) {
    return books.findAll(PageRequest.of(page, size));
}
```

A common way to write paging, and it trusts `size`:

```
/books?size=20                  200    5 KB     0.07 s
/books?size=1000000             200   83 MB     0.45 s    (all 300,000 books)
/books-pageable?size=1000000    200  544 KB     0.01 s    (2,000 books)
```

The second endpoint takes Spring's `Pageable` as the parameter instead, and Spring Data caps its size at **2,000** by default (`spring.data.web.pageable.max-page-size`). The hand-built `PageRequest` has no cap at all.

One huge page is fine. Here's 16 at once:

```
16 parallel /books?size=1000000:   4 OK, 12 x 500 (OutOfMemoryError), slowest 15.4 s
then a normal GET /books/1:        500  "The database has been closed"
```

The `OutOfMemoryError`s also hit the in-memory H2 database, which closed itself. From then on, **every** request that touched the database failed, while the app kept running and its endpoints that didn't need the database still answered 200. A real database server wouldn't close like that, so this part is specific to my demo. But it shows the general problem: after an `OutOfMemoryError`, any part of the JVM may be left in a broken state, and it doesn't necessarily crash. That's why `-XX:+ExitOnOutOfMemoryError` (crash and let the platform restart it) is usually safer than limping on.

## 6. One byte per second

The last one needs no big numbers at all. Open a connection, send the headers of a normal `POST /reviews` with `Content-Length: 1000`, and then send the body **one byte at a time**, slowly.

Tomcat reads headers without holding a thread, but once a request reaches Spring, reading the `@RequestBody` **blocks a thread** until the body is complete. At one byte every 5 seconds, a 1,000-byte body takes 83 minutes. Tomcat has 200 threads by default:

```
190 slow uploads (1 byte / 5 s)        normal requests: 18 of 18 OK
250 slow uploads (1 byte / 5 s)        normal requests during the attack: all timed out
400 slow uploads (1 byte / 5 s)        normal requests during the attack: all timed out (6 in a row, 24 s)
1,000 slow headers (1 line / 5 s)      normal requests: 18 of 18 OK
```

At 250 connections, every normal request timed out for as long as the slow ones kept going, and everything recovered the moment they stopped. No CPU, no memory, nothing in the error rate; just 200 threads, each waiting for the next byte. Slow **headers** did nothing: Tomcat doesn't give a request a thread until its headers are complete.

What helped:

```
connection-timeout=2s, 1 byte / 5 s     all slow connections closed by the server
connection-timeout=2s, 1 byte / 1 s     normal requests: 0 of 4 OK
virtual threads, 386 slow uploads       normal requests: 10 of 10 OK
virtual threads, 1,333 slow uploads     normal requests: 10 of 10 OK
```

A shorter `server.tomcat.connection-timeout` closes connections that go quiet, but it's a timeout **between** bytes: send one byte per second and it never fires. **Virtual threads** (`spring.threads.virtual.enabled=true`) made the attack pointless here: a virtual thread waiting for a byte costs almost nothing, so 1,333 of them didn't get in the way of normal requests. (The connection limit, 8,192 by default, still exists.) The usual production answer is a proxy in front of the app that buffers the whole request body before passing it on; I didn't test that here.

## What the defaults covered, and what they didn't

```
input                              protected by default?          fix
huge exponent in a BigDecimal      no                             @Digits, or integer types where it's an integer
tiny exponent in a BigDecimal      no, passes @DecimalMin/Max     @Digits(fraction = ...)
deeply nested JSON                 yes (Jackson, depth 1,000)
huge JSON strings                  yes (Jackson, 20M chars)
huge JSON body                     no                             size limit in front of the app
zip bomb                           no (upload limit is compressed) count uncompressed bytes while reading
XML entity bombs                   yes (JDK 25 parser)
?size=1000000                      only with Pageable (2,000)     use Pageable, or clamp size yourself
slow request bodies                no (200 platform threads)      virtual threads, or a buffering proxy
```

The pattern: libraries protect against the attacks that have names. Jackson limits nesting because "JSON nesting attacks" are known; the JDK limits entities because "billion laughs" is famous. What they can't know is what **your** code does with the input next: `setScale` on a user's number, `readAllBytes` on an archive, a page size passed straight to the database. Those limits have to come from the code that knows what a reasonable value is.

## The checklist

- [ ] Every `BigDecimal` from a request has `@Digits` (integer **and** fraction), not just `@DecimalMin` / `@DecimalMax`
- [ ] Quantities and counts are `int` / `long`, not `BigDecimal`
- [ ] Request bodies have a **size limit** that matches what the endpoint expects
- [ ] Archives and compressed bodies are read with a limit on **uncompressed** bytes and entry count
- [ ] Page sizes are capped: `Pageable` (2,000 by default, ideally lower) or an explicit clamp
- [ ] Slow clients can't tie up all request threads: virtual threads, or a proxy that buffers bodies
- [ ] The JVM runs with `-XX:+ExitOnOutOfMemoryError`, so an `OutOfMemoryError` means a restart, not a half-broken app
- [ ] The JDK and Jackson are kept current, so their default limits keep improving
