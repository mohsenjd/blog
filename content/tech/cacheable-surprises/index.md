---
title: "@Cacheable: 1 GB for 500,000 Books, and an Evict That Evicted Nothing"
date: 2026-12-15T00:01:00Z
draft: false
slug: cacheable-surprises
description: "Spring's @Cacheable with Spring Boot's defaults kept every entry forever: 1 GB of heap for 500,000 books, with or without Caffeine on the classpath. A bounded cache of 100,000 entries kept 94% of the hits in under a third of the memory. And then the quiet bugs: an @CacheEvict that removed nothing, a cached 'not found' that hid a new book, two methods sharing keys until a ClassCastException, a caller's edit that every other caller saw, and calls that skipped the cache entirely."
topics: ["java", "performance"]
tags: ["spring-boot", "caching", "caffeine", "memory", "spring"]
related: ["async-unbounded-queue", "cache-stampede", "oomkilled-but-the-heap-was-fine", "spring-bean-scope-surprises", "spring-proxy-self-invocation"]
tested_with: ["JDK 25", "Spring Boot 3.5", "Caffeine 3.1"]
results:
  - value: "1,048 MB"
    label: "heap for 500,000 cached books, with Spring Boot's defaults"
  - value: "82.8% → 77.9%"
    label: "hit rate, unbounded vs 100,000 entries (712 → 207 MB)"
  - value: "0"
    label: "entries removed by an @CacheEvict with the default key"
---

> **TL;DR:** I cached a `find(id)` method with `@Cacheable("books")` and Spring Boot 3.5's defaults. Without a cache library, Spring Boot uses a `ConcurrentHashMap`; with **Caffeine** on the classpath, it uses Caffeine, but **with no size limit** unless you configure one. Either way, every book ever read stayed in memory: **1,048 MB for 500,000 books**, and an `OutOfMemoryError` with a 512 MB heap. Bounded to **100,000 entries**, Caffeine kept **77.9%** of requests out of the database (against 82.8% unbounded) in **207 MB** instead of 712. Then the bugs that don't show up as errors: an **`@CacheEvict` on `rename(id, title)` evicted nothing**, because the default key includes every parameter; a cached **`null`** hid a book added later, forever; a second method using the same cache name got the first method's objects and failed with a **`ClassCastException`**; a caller that changed a cached object changed it **for everyone**; and a method calling a cached method **in the same class** skipped the cache every time.

Adding a cache in Spring is one annotation:

```java
@Cacheable("books")
public Book find(long id) {
    return bookRepository.findById(id).orElse(null);
}
```

It works on the first try, the database load drops, and it's easy to forget the questions a cache brings: how big can it get, how long does an entry live, what's the key, and what happens to the objects it hands out. With Spring's defaults, each of those has an answer you might not expect.

## The setup

- **JDK 25**, **Spring Boot 3.5** with `@EnableCaching`, and **Caffeine 3.1** on the classpath for the tests that use it (forced with `spring.cache.type=simple` or `caffeine`).
- A `Book` with an id, a title and a 2,000-character description, about 2 KB in memory.
- A fake "database" that builds a new `Book` for each call and **counts every read**, so each test can show exactly how often the cache was skipped.
- Heap numbers are measured after a full GC, above what was in use before the test started.

## 1. No size limit, by default

I called `find(id)` for 500,000 different books, with each setup:

| Cache | 100,000 books | 300,000 | 500,000 |
|---|---:|---:|---:|
| No cache library (`ConcurrentMapCacheManager`) | +210 MB | +629 MB | **+1,048 MB** |
| Caffeine on the classpath, no spec | +210 MB | +630 MB | **+1,048 MB** |
| Caffeine, `maximumSize=10000` | +21 MB | +21 MB | **+21 MB** |

{{< bars title="Heap used by the cache after 500,000 different books" unit=" MB" >}}
default (ConcurrentHashMap) | 1048 | 1,048 MB
Caffeine, no spec | 1048 | 1,048 MB
*Caffeine, maximumSize=10000 | 21
{{< /bars >}}

Without a cache library, Spring Boot uses a `ConcurrentMapCacheManager`: a `ConcurrentHashMap` per cache name, with no size limit and no expiry. Adding Caffeine changes the class, not the behavior: Spring Boot detects it and creates a `CaffeineCacheManager`, but without a `spring.cache.caffeine.spec` the Caffeine cache has **no limit either**. Both grew by about **2.1 KB per book**, in a straight line, and never shrank. With a 512 MB heap, the default cache failed with an `OutOfMemoryError` somewhere after 200,000 books.

A cache of "all books" sounds fine until you remember what it's keyed on. Anything with many distinct values (user ids, search terms, a date with a time in it) grows the cache with every new value, for as long as the app runs.

One line fixes the size:

```properties
spring.cache.caffeine.spec=maximumSize=10000,expireAfterWrite=10m
```

## 2. How big is big enough?

A limit means evicting entries, and that costs hits. To see how much, I sent **2,000,000 lookups** over **1,000,000 books**, with a realistic skew: a few books are requested very often, most are rarely requested (a Zipf distribution, the usual shape for product pages and similar data).

| Cache | Hit rate | Database reads | Heap |
|---|---:|---:|---:|
| Unbounded | **82.8%** | 343,059 | **712 MB** |
| Caffeine, 100,000 entries | 77.9% | 442,007 | 207 MB |
| Caffeine, 10,000 entries | 65.3% | 693,373 | 13 MB |
| Caffeine, 1,000 entries | 49.1% | 1,018,049 | < 1 MB |

The unbounded cache had the best hit rate, as it must: it only misses the first time it sees each book. A cache with a tenth of the entries kept **94%** of those hits (77.9% against 82.8%) in **29%** of the memory, because Caffeine keeps the popular entries and evicts the rest. Even 10,000 entries, 1% of the books, served almost two thirds of all requests from memory.

The right size depends on your data and your traffic, and it's easy to measure: Caffeine records hit and miss counts if you add `recordStats` to the spec, and with Actuator, Spring Boot publishes them as `cache.gets` metrics with `result=hit` or `miss`.

## 3. `@CacheEvict` evicted nothing

When a book changes, its entry has to go:

```java
@CacheEvict("books")
public void rename(long id, String title) {
    bookRepository.rename(id, title);
}
```

```text
before:       Book(11, Book 11)
after rename: Book(11, Book 11)    <- still the old title
cache keys after rename: [11]
```

The book was renamed in the "database", and the cache kept returning the old title. The entry for `11` was still there.

Spring's default key is built from **all the method's parameters**. `find(11)` stored its result under the key `11`. `rename(11, "Renamed")` tried to evict the key `(11, "Renamed")`, which didn't exist, and that's not an error. With the default caches, which never expire, the old title would have stayed until the app restarted.

The fix is to say which parameter is the key:

```java
@CacheEvict(cacheNames = "books", key = "#id")
public void rename(long id, String title) { ... }
```

```text
before:            Book(12, Book 12)
after renameFixed: Book(12, Renamed)
```

The same applies to every `@CacheEvict` and `@CachePut` whose method doesn't have exactly the same parameters as the `@Cacheable` method. An `expireAfterWrite` on the cache limits how long a missed eviction can last.

## 4. A cached "not found"

What happens when the book doesn't exist yet?

```text
find(1000000001)                     -> null     (1 database read)
...the book is added to the database...
find(1000000001)                     -> null     (still 1 database read)
```

Both default caches store `null` results (Spring wraps them so they can be stored), so "not found" was cached like any other answer. The book had been added, and the cache kept saying it didn't exist: with no expiry, for as long as the app ran.

`unless = "#result == null"` stops `null` from being cached:

```java
@Cacheable(cacheNames = "books", unless = "#result == null")
public Book findSkipNull(long id) { ... }
```

The new book then appeared immediately. The trade-off: every lookup of a book that doesn't exist now goes to the database, **1,000 database reads for 1,000 lookups** of the same missing id. If missing ids are common, or someone can request random ids on purpose, a short expiry for "not found" is safer than either extreme.

## 5. Exceptions are never cached

With the database "down", 1,000 calls to `find(7)` made **1,000 database calls**, and all of them failed. Spring doesn't cache exceptions, which is usually right, but it means a cache does nothing to protect a struggling database from requests for entries that aren't cached yet. Entries that were already cached kept being served, until they expired. (I wrote about a related problem, [many requests missing the same entry at once](/tech/cache-stampede/), separately.)

## 6. Two methods, one cache name, one `ClassCastException`

A second service, written later by someone else, also used the cache name `books`, for a different type:

```java
@Cacheable("books")
public BookSummary summary(long id) { ... }
```

After `find(5)` had cached a `Book`, `summary(5)` found the key `5` in the same cache and returned it:

```text
java.lang.ClassCastException: class demo.Book cannot be cast to class demo.BookSummary
```

The default key is the parameters only, not the method name, so any two methods with the same cache name and the same parameters share entries. This one failed loudly. Two methods that return the **same type** with different contents (a book with and without its reviews, a price in two currencies) would share entries silently, and each would sometimes return the other's result.

One cache name per method (or per return type) avoids it; so does a custom `KeyGenerator` that includes the method name.

## 7. Callers share the cached object

A controller took a cached book and changed its title for one response:

```java
Book b = bookService.find(9);
b.setTitle(b.getTitle().toUpperCase() + " (edited for one response)");
```

The next caller, anywhere in the app:

```text
Book(9, BOOK 9 (edited for one response))
```

Both caches store a **reference** to the object, not a copy, so `find` returns the same instance to every caller, and a change by one is seen by all of them. In a real app, that's a value formatted for one user, a list sorted or filtered in place, or a field cleared before serialization, leaking into every later response, with no way to see it in the code that reads the cache.

Immutable objects (records, or classes without setters) make this impossible. `ConcurrentMapCacheManager` also has a `storeByValue` option that stores serialized copies, at the cost of serializing on every read and write.

## 8. Calls from the same class skip the cache

The last one is the same trap as `@Async` and `@Transactional`:

```java
public List<Book> findAll(List<Long> ids) {
    return ids.stream().map(this::find).toList();   // calls find() on "this", not the proxy
}
```

| Calling `find` for books 1, 2, 3, twice | Database reads |
|---|---:|
| From another bean (through the proxy) | **3** |
| From `findAll` in the same class | **6** |

Caching is done by a proxy around the bean. A call from inside the same object never goes through the proxy, so `findAll` read every book from the database every time, and nothing in the log says so.

> [!NOTE] Not measured
> I tested Spring's local caches only, in one JVM. Distributed caches like Redis copy objects when they store them (so section 7 doesn't apply to them, but serialization costs do), and with several instances, evicting an entry in one instance's local cache leaves the others stale. I also didn't measure `expireAfterWrite` against real update patterns, or `@Cacheable(sync = true)`.

## The results

| What | Result |
|---|---|
| 500,000 books, default cache or Caffeine without a spec | **+1,048 MB**, no limit, OOM at 512 MB |
| Caffeine `maximumSize=10000` | +21 MB, flat |
| Skewed traffic: unbounded / 100k / 10k / 1k entries | 82.8% / 77.9% / 65.3% / 49.1% hits, 712 / 207 / 13 / < 1 MB |
| `@CacheEvict` on `rename(id, title)` | **evicted nothing**; fixed with `key = "#id"` |
| Book added after a cached `null` | **never visible** until restart |
| `unless = "#result == null"`, 1,000 lookups of a missing book | 1,000 database reads |
| Database down, 1,000 calls | 1,000 database calls, exceptions not cached |
| Two methods, same cache name, different types | `ClassCastException` |
| A caller changed a cached object | every caller saw the change |
| Cached method called from the same class | cache skipped: 6 reads instead of 3 |

## The checklist

- [ ] Every cache has a size limit (`spring.cache.caffeine.spec=maximumSize=...`), including when Caffeine is on the classpath
- [ ] Every cache has an expiry (`expireAfterWrite`), so a missed eviction or a cached "not found" doesn't last forever
- [ ] Hit rates are monitored (`recordStats`, `cache.gets` metrics), and the size is chosen from them
- [ ] `@CacheEvict` and `@CachePut` set `key` explicitly when their parameters differ from the `@Cacheable` method's
- [ ] Caching `null` is a deliberate choice, with `unless = "#result == null"` or a short expiry for "not found"
- [ ] Each cache name is used by one method or one return type, or the key includes the method
- [ ] Cached objects are immutable, or never modified by callers
- [ ] Cached methods are called from other beans, not from inside the same class
