---
title: "The Request You Can't Follow: Where Your Request ID Disappears"
date: 2026-12-06T00:02:00Z
draft: false
slug: request-id-lost-in-logs
description: "I followed 40 orders through a Spring Boot app and a second service. A request id in the logs survived only the controller: it disappeared in @Async, CompletableFuture, virtual threads and the HTTP call, and half the anonymous orders were logged with another customer's email. Micrometer Tracing fixed some of it, not all. Measured, with the fixes."
topics: ["java", "practices"]
tags: ["logging", "observability", "tracing", "spring", "mdc"]
related: ["secrets-in-logs", "virtual-threads-surprises", "exceptions-that-hide-the-real-cause", "metrics-tags-crash-the-app", "logs-you-never-got", "parallel-stream-common-pool", "threadlocal-leaks-in-thread-pools"]
tested_with: ["Java 25", "Spring Boot 3.5", "Micrometer Tracing"]
results:
  - value: "40"
    label: "orders followed through two services"
  - value: "Half"
    label: "of anonymous orders logged with someone else's email"
---

> **TL;DR:** A request id in the logs is the cheapest way to follow one request through a system, and it breaks in more places than you'd think. I sent 40 orders through a Spring Boot app that calls a second service. With the usual MDC filter, the id was in the controller's logs and **nowhere else**: it was missing in **every** `@Async` method, `CompletableFuture` and virtual thread, and the second service made up its own. Worse, **half the anonymous orders were logged with another customer's email**, left behind on a reused thread. **Micrometer Tracing** fixed `@Async` and the HTTP call, but **not** `CompletableFuture` or virtual threads, and not your own MDC fields. Every step needs to be handled on purpose, and tested.

A customer says their order failed at 14:02. You search the logs for their order and find the controller's line. Then the trail goes cold: the confirmation email, the price lookup and the stock reservation all happened somewhere, on some thread, in some service, and nothing connects them to that request.

The standard fix is a **request id**: generate one per request, put it in SLF4J's **MDC** (Mapped Diagnostic Context), and print it on every log line. It's ten lines of code, and it works perfectly in the controller. I wanted to see where it stops working.

## The setup

A **Spring Boot 3.5** bookstore on Java 25, as two services: **orders** and **stock**. Placing an order does what real code does:

```java
@PostMapping("/orders/{n}")
String place(@PathVariable int n, @RequestHeader(value = "X-Customer", required = false) String customer) {
    if (customer != null) MDC.put("customer", customer);
    log.info("order {} received", n);
    mailer.confirmation(n);                                   // @Async method
    CompletableFuture.supplyAsync(() -> lookUpPrices(n)).join();
    fraudChecks.submit(() -> fraudCheck(n)).get();            // virtual thread executor
    stock.post().uri("/stock/reserve/{n}", n).retrieve().toBodilessEntity();   // HTTP call to the stock service
    log.info("order {} done", n);
    return "ok";
}
```

And the usual filter that puts a request id into the MDC:

```java
public void doFilter(ServletRequest req, ServletResponse res, FilterChain chain) {
    MDC.put("requestId", UUID.randomUUID().toString().substring(0, 8));
    try { chain.doFilter(req, res); }
    finally { MDC.remove("requestId"); }
}
```

The log pattern prints `rid=%X{requestId}` and `cust=%X{customer}` on every line. I sent **40 orders**, 8 at a time; the odd ones came from logged-in customers, the even ones were anonymous. Then a script checked every log line in both services: did it carry the right request id?

## The result: the id lives only in the controller

```
                     correct  missing  different id
controller             40        0          0
@Async email            0       40          0
CompletableFuture       0       40          0
virtual thread          0       40          0
stock service           0        0         40
```

Here's one order, as it actually appeared:

```
http-nio-18091-exec-8    rid=78a0d3c9 cust=customer9@example.com Orders: order 18 received
Pool.commonPool-worker-5 rid=-        cust=-                     Orders: looking up prices for order 18
task-3                   rid=-        cust=-                     Mailer: sending confirmation email for order 18
virtual-106              rid=-        cust=-                     Orders: fraud check for order 18
http-nio-18091-exec-8    rid=78a0d3c9 cust=customer9@example.com Orders: order 18 done
http-nio-18092-exec-9    rid=615529e2 cust=-                     Stock: reserving stock for order 18
```

Three lines without an id, and one in the stock service with a **different** id. If the email had failed, the error would have had no request id. Search by request id and you'd see "received" and "done", and conclude everything worked.

The reason is the same everywhere: **MDC is stored per thread**. It's a `ThreadLocal`. The moment work moves to another thread (the `@Async` pool, the common fork-join pool, a new virtual thread), it starts with an empty MDC. And an HTTP call is a new request in another process: the stock service's filter did its job and generated a brand new id.

## The worse problem: the wrong customer

Look at order 18 again. It was an **anonymous** order: no `X-Customer` header. But it was logged as `customer9@example.com`.

```
anonymous orders: 20, of which 10 were logged with another customer's email
```

Across runs, between 10 and 15 of the 20 anonymous orders carried a customer that wasn't theirs. The controller put `customer` into the MDC, and nobody ever removed it. The filter cleaned up only the key **it** had added. Tomcat reuses its threads, so the next request on that thread inherited the previous customer.

A missing id makes logs less useful. A **wrong** one makes them lie. Someone investigating a complaint from customer 9 would find orders that were never theirs. And since the field is an email address, it's personal data copied into log lines that have nothing to do with that person, which is its own problem (more on that in [secrets in logs](/tech/secrets-in-logs/)). A customer id would have been a better choice.

The fix is one word in the filter: clear **everything** at the end of the request, not just your own key.

```java
finally { MDC.clear(); }
```

## The quick fix that makes it worse

The common advice for `@Async` is a `TaskDecorator` that copies the MDC to the worker thread. A version that shows up a lot:

```java
@Bean
TaskDecorator mdcDecorator() {
    return task -> {
        Map<String, String> context = MDC.getCopyOfContextMap();
        return () -> {
            if (context != null) MDC.setContextMap(context);
            task.run();
        };
    };
}
```

It works for the email: **40 of 40** correct. But it never cleans up, and it does nothing when the caller has no MDC. A scheduled job that runs every 250 ms and calls an `@Async` method has no MDC, so its task kept whatever the last request left on that thread:

```
task-1  rid=7761d22a cust=customer25@example.com  Mailer: cleanup job: removing expired carts
```

That id belonged to an order placed a moment earlier. **13 of 29** job runs were logged with some order's request id, and with a customer who had nothing to do with it. The job now shows up when you search for that order.

A correct decorator sets the caller's context, **or clears it**, and restores the thread's own afterwards:

```java
static Runnable withMdc(Runnable task) {
    Map<String, String> context = MDC.getCopyOfContextMap();
    return () -> {
        Map<String, String> previous = MDC.getCopyOfContextMap();
        if (context == null) MDC.clear(); else MDC.setContextMap(context);
        try { task.run(); }
        finally { if (previous == null) MDC.clear(); else MDC.setContextMap(previous); }
    };
}
```

## Fixing it by hand, everywhere

With that wrapper, the fix for each place looks like this:

- **`@Async`**: register `withMdc` as the `TaskDecorator` bean. Spring Boot applies it to its own task executor.
- **`CompletableFuture`**: always pass an executor, and wrap it: `supplyAsync(task, r -> pool.execute(withMdc(r)))`. (In the test I wrapped the common pool; for real request work, a pool of your own is better.)
- **Executors you create**, including `Executors.newVirtualThreadPerTaskExecutor()`: wrap each task, or the executor.
- **HTTP calls**: an interceptor that sends the id along, and a filter on the other side that **reads** it instead of always making a new one:

```java
RestClient stock = builder
    .requestInterceptor((request, body, execution) -> {
        String id = MDC.get("requestId");
        if (id != null) request.getHeaders().set("X-Request-Id", id);
        return execution.execute(request, body);
    })
    .baseUrl(stockUrl).build();
```

The same 40 orders with all of that in place:

```
                     correct  missing  different id
controller             40        0          0
@Async email           40        0          0
CompletableFuture      40        0          0
virtual thread         40        0          0
stock service          40        0          0

cleanup job: 28 runs, 0 with an order's request id
anonymous orders: 20, 0 with another customer's email
```

Everything connected, nothing leaked. But look at how many separate places needed code, and imagine the next developer adding a `parallelStream()` or a new executor.

## Micrometer Tracing: better, not complete

Spring Boot's real answer is **Micrometer Tracing**: add `micrometer-tracing-bridge-brave` (or the OpenTelemetry bridge) and every request gets a **trace id**, put into the MDC as `traceId` and sent to other services in a `traceparent` header. Spring Boot also handles a lot of the propagation for you. Here's what it handled, with nothing else changed and a `ContextPropagatingTaskDecorator` bean for `@Async`:

```
                     correct  missing  different id
controller             40        0          0
@Async email           40        0          0
CompletableFuture       0       40          0
virtual thread          0       40          0
stock service          40        0          0
```

`@Async` and the HTTP call just worked. `CompletableFuture` and the virtual thread executor did **not**: tracing can only follow work through executors it knows about, and an executor you create yourself, or the common pool, isn't one of them.

The fix is to wrap them, and context-propagation (which comes with Micrometer Tracing) has a helper for that:

```java
var snapshots = ContextSnapshotFactory.builder().build();
ExecutorService fraudChecks = ContextExecutorService.wrap(
        Executors.newVirtualThreadPerTaskExecutor(), snapshots::captureAll);
ExecutorService prices = ContextExecutorService.wrap(
        ForkJoinPool.commonPool(), snapshots::captureAll);
```

With those two wrapped, all five steps were **40 of 40**.

Three more things I found:

- **The HTTP client has to come from Spring.** The stock service got the trace id only because the client was built from the `RestClient.Builder` that Spring **injects**. The same code with `RestClient.builder()`, the static method, sent no `traceparent` header: the stock service started **40 new traces**, and the trail broke again. For `RestTemplate` and `WebClient`, the rule is the same: build them from the builders Spring provides.
- **Trace ids are logged even when traces aren't sampled.** By default only 10% of traces are sampled for export. The captured header ended in `-00`, "not sampled", but all 40 requests still had a trace id in their logs, in both services. So you get correlated logs even without a tracing backend.
- **Your own MDC fields are still your problem.** Tracing propagated `traceId`, not my `customer` field: the email task logged `cust=-`. And it doesn't clean up what you put in yourself: the anonymous orders were **still** logged with someone else's email, 9 to 14 of 20 in every tracing run. The `MDC.clear()` in a filter is still needed.

## How to know it works

The bugs above were invisible in normal use. Every log line looked fine on its own: it had a timestamp, a thread and a message, and the `rid=-` was easy to miss. What found them was a test that sent concurrent requests and then checked, **for every log line**, that it carried the id of the request that caused it. I'd keep a test like that: send a few concurrent requests through each async path, collect the log output, and fail if any line has no id or the wrong one.

## The checklist

- [ ] Every log line has a **request or trace id**, including lines from other threads and other services
- [ ] The filter that fills the MDC **clears all of it** at the end of the request, not just its own key
- [ ] `@Async` executors have a `TaskDecorator` that **copies and restores** the context, and clears it when there's none
- [ ] `CompletableFuture` and `parallelStream()` don't use the **common pool** for request work; custom executors are **wrapped**
- [ ] HTTP clients come from Spring's **injected builders**, so trace headers are sent, and other services **read** the incoming id instead of making a new one
- [ ] MDC fields hold **ids, not personal data** like email addresses
- [ ] A test sends **concurrent** requests through every async path and checks every log line has the **right** id
