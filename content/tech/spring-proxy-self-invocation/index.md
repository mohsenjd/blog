---
title: "When Spring Annotations Do Nothing: Proxies, Self-Invocation and a Final Method That Throws"
date: 2026-12-30T00:04:00Z
draft: false
slug: spring-proxy-self-invocation
description: "I ran @Cacheable, @Async and a custom aspect from inside the same class: six calls loaded the value six times, the async method ran on main, and the advice ran zero times. Then I tried a final method (NullPointerException), a final class (startup failure), a class injected where an interface proxy sits, and measured what a proxy call costs: about 120 ns."
topics: ["spring-jpa", "java", "practices"]
tags: ["spring", "aop", "proxy", "cacheable", "async", "self-invocation"]
related: ["transactional-surprises", "cacheable-surprises", "async-default-executor-lookup", "spring-mvc-exception-handling"]
tested_with: ["Spring Framework 6.2", "JDK 25"]
results:
  - value: "6 loads"
    label: "for 6 calls to a @Cacheable method called from inside its own class (1 load through the proxy)"
  - value: "0 runs"
    label: "of an aspect's advice when two annotated methods were called from the same class"
  - value: "~120 ns"
    label: "per call through a Spring proxy with one aspect, against 0.55 ns for a direct call"
---

> **TL;DR:** `@Cacheable`, `@Async`, `@Transactional`, `@Retryable` and your own aspects all work through a **proxy**: Spring wraps your bean in another object, and the annotation only takes effect when the call goes through that wrapper. I ran each from inside the same class and the annotation did nothing: **6 calls to a `@Cacheable` method loaded the value 6 times** (1 when the call came from outside), an `@Async` method **ran on `main`**, and an aspect's advice ran **0 times** instead of 2. Passing the bean a reference to itself, or using `AopContext.currentProxy()`, fixed all three. Other traps: a **`final` method** on a proxied class threw a **`NullPointerException`** and skipped the advice, a **`final` class** failed at startup, and injecting a bean **by its class** when Spring had made an interface proxy failed with a `BeanNotOfRequiredTypeException`. The proxy is not free either: **about 114 to 130 ns per call** with one aspect, against 0.55 ns for a direct call.

[The `@Transactional` post](/tech/transactional-surprises/) has the self-invocation trap for transactions. It is a trap for every annotation that needs a proxy, and each one fails differently, so this post tests the others.

## How the proxy works, in one paragraph

When a bean has an annotation like `@Cacheable`, Spring doesn't hand out your object. It creates a **subclass** (CGLIB), or a **wrapper that implements your interfaces** (a JDK proxy), and gives that to everyone who asks for the bean. The proxy runs the extra behaviour (look in the cache, switch thread, start a transaction) and then calls your real object. Inside your class, `this` is the real object, not the proxy, so **a call from one method of the class to another goes straight to the real method** and skips all of that.

## The setup

- **Spring Framework 6.2** (context, aop, beans, core) with AspectJ annotations for the custom aspect, **JDK 25**, plain `AnnotationConfigApplicationContext`, no Spring Boot, no database.
- A `PriceService` bean with a `@Cacheable` method (it counts how often it really runs), an `@Async` method (it returns the thread name), and a custom `@Audited` method with an `@Around` aspect that counts its runs.
- I repeated the behaviour runs and the output was identical. The timings are the **median of 7 passes after warm-up**, in 3 fresh JVMs, ranges below.
- All data is invented (book ids).

## 1. Self-invocation: the same class, three annotations

```java
public int twiceDirect(String isbn) { return price(isbn) + price(isbn); }

@Cacheable("prices")
public int price(String isbn) { loads.incrementAndGet(); ... }
```

| Call path | `@Cacheable`: real loads | `@Async`: thread it ran on | Aspect: advice runs |
|---|---|---|---|
| From outside, through the proxy | **1** (for 3 calls) | `async-1` | 1 (for 1 call) |
| From another method of the same class | **6** (for 6 calls) | **`main`** | **0** (for 2 calls) |
| Through an injected reference to itself | 1 (for 6 calls) | `async-2` | 2 (for 2 calls) |
| Through `AopContext.currentProxy()` | 1 (for 6 calls) | not run | not run |

Each annotation failed quietly: no error, no log line. The cache never cached, the "background" method blocked its caller, and the audit trail was empty. A test that calls the method from outside passes, and the bug only shows when production code calls it from a sibling method.

There are three ways out:

1. **Move the method to another bean.** This is the cleanest, and often reveals that it belonged there. This one I didn't need to test: a call between two beans always goes through the proxy.
2. **Inject the bean into itself**, with `@Lazy` to avoid the circular-dependency error (`@Autowired @Lazy PriceService self;`), and call `self.price(...)`. It worked in all three cases above.
3. **`AopContext.currentProxy()`**, which needs `@EnableAspectJAutoProxy(exposeProxy = true)`. It also worked, and it ties the class to Spring in the middle of the business code.

A fourth way, **AspectJ weaving** at compile or load time, changes the bytecode itself so that `this` calls work too. I didn't test it.

## 2. A `final` method: advice skipped, then a NullPointerException

```java
public class FinalMethodSvc {
    private final AtomicInteger hits = new AtomicInteger();
    @Audited public final int ping() { return hits.incrementAndGet(); }
    @Audited public int pong()       { return hits.incrementAndGet(); }
}
```

| Method called on the bean | Result |
|---|---|
| `pong()` (not final) | works, advice ran once |
| `ping()` (final) | **`NullPointerException`**, advice ran **0** times |

A CGLIB proxy is a subclass and can't override a `final` method. So the call ran on the proxy object itself, whose own fields were never initialized (Spring creates it without calling your constructor), and `hits` was `null`. The advice never ran. The failure is loud here only because the method touched a field; a final method that touches no field would run and silently skip the advice.

## 3. A `final` class: it fails at startup

A bean whose class is `final` and has an advised method failed while the context started: `BeanCreationException`, with an `IllegalArgumentException` as the root cause (a final class can't be subclassed). That one is a good failure, found on the first run. (Kotlin classes are final by default, which is why Kotlin projects use the "all-open" plugin for Spring.)

## 4. Injecting the class when Spring made an interface proxy

When a bean implements an interface and Spring is told **not** to force class-based proxies (the default for plain `@EnableAspectJAutoProxy` and `@EnableCaching`), it builds a **JDK proxy** that implements only the interface. Asking for the class fails:

```java
public class GreeterImpl implements Greeter { @Audited public String hi() {...} }
@Autowired GreeterImpl impl;     // wants the class
```

The context failed to start: `UnsatisfiedDependencyException`, root cause `BeanNotOfRequiredTypeException`. Spring Boot hides this, because it turns on class-based proxies by default, so the same code works in the app and fails in a plain test context (or the other way round). Inject the interface.

## 5. What a proxy call costs

A method that computes `x * 31 + 7` and is called 3 million times with different arguments (results used, as in [the benchmarks post](/tech/java-benchmarks-that-lie/)). Three JVMs:

| Call | Time per call |
|---|---|
| direct call, no proxy | 0.53 to 0.55 ns |
| CGLIB proxy, one `@Around` aspect | 113.9 to 121.2 ns |
| JDK proxy, one `@Around` aspect | 121.9 to 129.5 ns |
| `@Cacheable` hit (a map lookup, returns a cached value) | 139.3 to 141.3 ns |

{{< bars title="Time per call (first JVM)" unit=" ns" >}}
direct call | 0.55
CGLIB proxy + aspect | 121
JDK proxy + aspect | 122
@Cacheable hit | 141
{{< /bars >}}

That is **about 200 times** a direct call, and still **0.0001 ms**. For a service method that talks to a network, a file or a database, it is invisible. It matters only for a tiny method called millions of times in a loop, and a cache in front of something that fast costs more than it saves. CGLIB was between 1 and 12% faster than the JDK proxy, depending on the JVM, which I wouldn't pick a design on. The direct call at 0.55 ns was probably inlined by the JIT, so a gap that large is partly a measurement of that.

## The results

| What I ran | Result |
|---|---|
| `@Cacheable` called from inside the class, 6 calls | **6 loads** (1 through the proxy) |
| `@Async` called from inside the class | runs on **`main`** |
| aspect advice, 2 calls from inside the class | **0** runs |
| self reference, or `currentProxy()` | all three annotations work again |
| `final` method on a proxied class | **NullPointerException**, no advice |
| `final` class with advice | fails at startup (good) |
| class injected, interface proxy made | fails at startup |
| proxy call with one aspect | **114 to 130 ns** vs 0.55 ns direct |

## What I'd do

- **Treat "called from the same class" as "no annotation applies"**, for every proxy-based annotation. Review any annotated method that is called by a sibling method.
- **Put the annotated method on a different bean** when you can. It is the fix that needs no Spring API.
- **Test through the bean from the container, from a caller outside the class**, and also test the path that production really uses.
- **Don't mark advised methods `final`**, and on Kotlin use the all-open plugin.
- **Inject interfaces**, or switch on class-based proxies consistently in every context, tests included.
- **Don't worry about the 120 ns** unless the annotated method is trivial and hot.
- **Make it visible**: a log line or a counter in the aspect is an easy way to notice that it ran zero times.

> [!NOTE] Not measured
> I tested `@Cacheable`, `@Async` and a custom `@Around` aspect, not `@Transactional` again (see the earlier post) or `@Retryable`, and I didn't use Spring Boot, so its defaults (class-based proxies) are described, not run. I didn't test AspectJ weaving, `@Configuration` class proxies, `private` or package-private methods, proxies of proxies, several aspects on one method, or the startup cost of proxy creation. The 120 ns is for one simple aspect on one machine.

## The checklist

- [ ] Is every annotated method called from outside its own class, through the container's bean?
- [ ] If a sibling method must call it, is it moved to another bean, or called through a self reference?
- [ ] Is anything `final` on a bean that gets advice?
- [ ] Do the production and test contexts use the same proxy mode, and do you inject interfaces?
- [ ] Is there a test, a counter or a log that proves the advice really ran?
- [ ] Is a proxy only put in front of work that costs more than about 120 ns?

Related: the transaction version of the self-invocation trap is in [`@Transactional` doesn't do what you think](/tech/transactional-surprises/), what the cache does with memory is in [`@Cacheable` surprises](/tech/cacheable-surprises/), and which thread runs `@Async` code is in [the executor lookup post](/tech/async-default-executor-lookup/).
