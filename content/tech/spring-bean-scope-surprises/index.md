---
title: "Spring Bean Scope and Startup Surprises, Run and Measured"
date: 2026-12-22T00:06:00Z
draft: false
slug: spring-bean-scope-surprises
description: "I ran the Spring bean behaviours that look random under load. A singleton holding a 'current user' field returned another request's user in 1,996 of 2,000 concurrent calls. A prototype injected into a singleton was created once in 1,000 calls. A field @Value was null in the constructor. A missing ${property} injected the literal text. And @PreDestroy never ran for 100 prototype beans."
topics: ["java", "spring-jpa", "practices"]
tags: ["spring", "scope", "singleton", "prototype", "lifecycle"]
related: ["transactional-surprises", "threadlocal-leaks-in-thread-pools", "cacheable-surprises", "async-default-executor-lookup"]
tested_with: ["JDK 25", "Spring Framework 6.2"]
results:
  - value: "1,996 of 2,000"
    label: "concurrent calls that read another call's data from a singleton field"
  - value: "1 instance in 1,000 calls"
    label: "prototype bean injected into a singleton"
  - value: "0 of 100"
    label: "prototype beans that got their @PreDestroy called"
---

> **TL;DR:** Eight small experiments on Spring Framework 6.2 and JDK 25, using a plain application context with no web server. (1) A **singleton** bean with a mutable field, called from 16 threads, returned **another call's value in 1,996 of 2,000** calls. (2) A **prototype** bean injected into a singleton was created **once**, not once per call: **1 distinct instance in 1,000 calls**; `ObjectProvider` gave **1,000**. (3) A field with `@Value` was **`null` in the constructor** and set in `@PostConstruct`. (4) With no placeholder configurer, `@Value("${cfg.missing}")` injected the **literal text** `${cfg.missing}`; with one, startup failed. (5) The lifecycle order is constructor, `@PostConstruct`, `afterPropertiesSet`, then `initMethod`. (6) A failing `@PostConstruct` stops startup, unless the bean is `@Lazy`, when it fails on **first use**. (7) Spring doesn't destroy prototypes: `@PreDestroy` ran **0 times for 100** prototype beans and once for the singleton. (8) Circular constructor dependencies fail at startup.

Spring's defaults are sensible, and the surprises come from what they leave to you. These ones show up as wrong data or slow memory growth only when there are many requests at once, so I wanted to see them with counts.

## The setup

- **Spring Framework 6.2** (the core container only: no Boot, no web server), **JDK 25**, one local machine, a single Java file.
- Beans are made-up classes. "Requests" are tasks on a 16-thread pool.
- This is a plain `AnnotationConfigApplicationContext`. Spring Boot adds defaults on top (see the notes at the end).

## 1. A singleton with state

Every bean is a singleton unless you say otherwise: one instance, shared by all threads.

```java
class BadHolder {
  String user;
  String set(String u) throws Exception { user = u; Thread.sleep(1); return user; }
}
```

2,000 calls on 16 threads, each setting its own user and reading it back:

| Result | Count |
|---|---|
| read back **its own** user | 4 |
| read back **someone else's** user | **1,996** |

With the 1 ms pause, almost every call is overwritten. Without the pause, it's rarer, and so it passes a test and fails under load. In real code the "pause" is a database call or an HTTP request between setting the field and using it. A bean that stores a user, a tenant, a locale or a builder in a field is the same bug (see [ThreadLocal leaks in thread pools](/tech/threadlocal-leaks-in-thread-pools/) for the other way people try to fix it). Keep singletons stateless: pass data as method parameters, or use request scope in a web app.

## 2. A prototype inside a singleton

`@Scope("prototype")` means a new instance for every injection **point**, not for every use. A singleton is wired once.

| How the singleton gets the prototype | Distinct instances in 1,000 calls |
|---|---|
| constructor injection | **1** |
| `ObjectProvider<Proto>.getObject()` | **1,000** |

The constructor-injected prototype was created once, at startup, and reused forever. It looks like a prototype and acts like a singleton. If it holds per-call state, you're back at section 1. Inject an `ObjectProvider`, use `@Lookup`, or a scoped proxy (`proxyMode = ScopedProxyMode.TARGET_CLASS`) so a new instance is looked up per call.

## 3. `@Value` isn't ready in the constructor

```java
class ValueBean {
  @Value("${cfg.name:fallback}") String name;
  ValueBean() { inCtor = name; }          // name is still null here
  @PostConstruct void init() { inPost = name; }
}
```

| Where it is read | Value |
|---|---|
| in the constructor (field injection) | **`null`** |
| in `@PostConstruct` | `fallback` |
| through a constructor parameter with `@Value` | `fallback` |

Spring has to create the object before it can set fields on it. Anything you do in the constructor with an injected **field** sees `null`. Constructor injection avoids the issue and also lets the field be `final`.

## 4. A missing property can inject the placeholder itself

```java
@Bean String s(@Value("${cfg.missing}") String v) { return v; }
```

| Setup | Result |
|---|---|
| no `PropertySourcesPlaceholderConfigurer` bean | the bean value is the literal **`${cfg.missing}`**, with no error |
| with a `PropertySourcesPlaceholderConfigurer` | startup fails: **`Could not resolve placeholder 'cfg.missing'`** |

In a plain Spring context a missing property can be injected as text, and a URL or a timeout becomes `${...}` at runtime, in the first request that uses it. Spring Boot registers the configurer for you, so there it fails at startup, but any plain-Spring module, test context or library setup can hit this. The habit that avoids it: give properties a default only when you mean to (`${name:default}`), and let missing required ones fail at startup.

## 5. Lifecycle order

For a bean with all three kinds of init callback and a `@PreDestroy`, and a second bean that depends on it:

```
A ctor
A @PostConstruct
A afterPropertiesSet
A initMethod
B ctor (A already built)
B @PostConstruct
A @PreDestroy          (at context close)
```

Each bean is fully initialized (all callbacks) **before** a bean that depends on it is constructed. So a dependency's `@PostConstruct` has already run when your constructor gets it. Work done in `@PostConstruct` (calling another service, loading a cache) runs while the rest of the context is still starting, so keep it short and don't assume that unrelated beans are ready.

## 6. Fail at startup, or at the first request

A bean whose `@PostConstruct` throws (here, "cannot reach config"):

| Bean | What happened |
|---|---|
| default (eager singleton) | **context failed at startup** with `BeanCreationException` |
| `@Lazy` | context **started fine**; the **first call** failed with `BeanCreationException` |

Eager startup failures are annoying and exactly what you want: the deployment fails, the old version keeps running. `@Lazy` (or `spring.main.lazy-initialization=true` in Boot) turns a startup failure into a failure for the first user who touches the bean, possibly hours later. Use it deliberately for expensive optional beans and not as a way to make startup faster for everything.

## 7. Prototypes are never destroyed

I created 100 prototype beans and one singleton, both with `@PreDestroy`, then closed the context:

| Bean | `@PreDestroy` calls |
|---|---|
| singleton | **1** |
| prototype (100 instances) | **0** |

Spring creates a prototype, hands it over, and forgets it. Destroy callbacks are the caller's job. A prototype that opens a file, a connection or a thread, and relies on `@PreDestroy` to clean up, leaks one per instance. Close those resources yourself (try-with-resources), or don't use a prototype for them.

## 8. Circular dependencies

Two beans whose constructors need each other failed at startup with `UnsatisfiedDependencyException` (a circular reference). That is the good outcome. Field or setter injection can resolve some cycles by creating a half-built object first, which is why a cycle can seem to work and then break the day someone changes an injection style.

## The results

| What I ran | Result |
|---|---|
| Singleton with a mutable field, 2,000 calls on 16 threads | **1,996** read another call's value |
| Prototype constructor-injected into a singleton | **1** instance in 1,000 calls |
| Same, via `ObjectProvider` | **1,000** instances |
| Field `@Value` read in the constructor | **`null`** |
| `@Value("${cfg.missing}")` without a placeholder configurer | **literal `${cfg.missing}`** |
| Failing `@PostConstruct`: eager / `@Lazy` | fails at **startup** / fails at **first use** |
| `@PreDestroy` on 100 prototypes | **0** calls |

## What I'd do

- **Keep singleton beans stateless.** Pass per-request data as arguments. If a bean needs state per call, don't give it a field.
- **Use constructor injection** with `final` fields. It avoids section 3 and makes cycles fail at startup.
- **Don't inject prototypes into singletons directly.** Use `ObjectProvider`, `@Lookup` or a scoped proxy.
- **Make sure required properties fail at startup**: a placeholder configurer in every context, and no defaults for values that must be set.
- **Use `@Lazy` on purpose**, per bean, not globally.
- **Clean up prototype resources yourself.**
- **Add a test that runs the same bean from many threads**, with a short sleep inside to widen the window.

> [!NOTE] Not measured
> I didn't test Spring Boot's defaults (it registers the placeholder configurer, and disallows circular references by default since 2.6), `@RequestScope` and `@SessionScope` (they need a web application), scoped proxies in detail, `@Async` and `@Scheduled` interaction with scope, `@DependsOn`, `SmartLifecycle` ordering, bean overriding, or other Spring versions. The 1,996 count depends on the 1 ms pause and the thread count; without a pause the share of wrong reads would be lower and varies from run to run.

## The checklist

- [ ] Does any singleton bean have a non-final field that changes after startup?
- [ ] Is any prototype or request-scoped bean injected straight into a singleton?
- [ ] Is anything read from a field-injected value inside a constructor?
- [ ] Is a placeholder configurer active in every context, including tests and libraries?
- [ ] Is `@Lazy` hiding a startup failure that should stop a deployment?
- [ ] Does any prototype bean hold a resource that needs closing?
- [ ] Is there a concurrent test for each bean that keeps state?

Related: scope problems often start with proxies, which are in [Transactional surprises](/tech/transactional-surprises/) and [Cacheable surprises](/tech/cacheable-surprises/). The thread side of section 1 is in [ThreadLocal leaks in thread pools](/tech/threadlocal-leaks-in-thread-pools/).
