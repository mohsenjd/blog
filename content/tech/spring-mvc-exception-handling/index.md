---
title: "Spring MVC Exception Handling: A Catch-All That Turns Every 404 into a 500, and Filters It Never Sees"
date: 2026-12-31T00:01:00Z
draft: false
slug: spring-mvc-exception-handling
description: "I ran Spring Boot's exception handling against 13 requests. A catch-all @ExceptionHandler(Exception.class) turned 400, 403, 404, 405 and 410 into 500 and silenced the log, the more specific advice lost to a more general one with a lower order number, and an exception thrown in a filter never reached the advice at all."
topics: ["spring-jpa", "java", "practices"]
tags: ["spring", "spring-mvc", "controlleradvice", "exception-handling", "error-handling", "filters"]
related: ["error-rate-says-zero", "jackson-json-surprises", "spring-proxy-self-invocation"]
tested_with: ["Spring Boot 3.5", "Spring Framework 6.2", "JDK 25"]
results:
  - value: "7 of 12"
    label: "error responses changed to 500 when one catch-all @ExceptionHandler(Exception.class) was added"
  - value: "0 logs"
    label: "logged for the three exceptions the catch-all handled; without it they logged stack traces"
  - value: "1 of 3"
    label: "places an exception can be thrown (filter) that @ControllerAdvice never sees"
---

> **TL;DR:** I started a real Spring Boot app (embedded Tomcat, port picked by the OS) with a controller that fails in a handful of ways, a filter and an interceptor that throw, and sent 13 requests under different `@ControllerAdvice` setups. (1) **A catch-all** `@ExceptionHandler(Exception.class)` also caught Spring's own 4xx exceptions: **7 of the 12 error responses changed to 500**: three 400s, a 403, a 404, a 405 and a 410. (2) **It also hid them from the log:** the three real 500s that the catch-all handled (two in the controller, one in the interceptor) produced **no log line**, while without it each logged an `ERROR` stack trace. (3) **Order beats specificity across advices:** an advice with `@Order(1)` handling `Exception` won over an advice with `@Order(2)` handling the exact `IllegalStateException`. (4) **A filter's exception never reaches `@ControllerAdvice`**; Boot's default JSON error answered instead. Delegating to the `HandlerExceptionResolver` fixed it. (5) **The default body is safe, until you switch on `include-message`**, which put internal messages in the response, including the one from the filter.

Exception handling is where an API's contract with its callers is decided: which status code, which body, what gets logged. Most of it works well by default, and one well-meant class can quietly undo it.

## The setup

- **Spring Boot 3.5.16** (Spring Framework 6.2, embedded Tomcat), **JDK 25**, started from a small `main` with `server.port=0`. The same app sent its own requests with the JDK `HttpClient`, so there was no external server.
- A controller with endpoints that throw: `IllegalStateException` (with a made-up internal message), `IllegalArgumentException`, a bad `int` parameter, a missing header, malformed JSON, `ResponseStatusException(403)`, a custom exception annotated `@ResponseStatus(410)`, an unknown URL (404), and the wrong HTTP method (405).
- A servlet **filter** that throws for one URL, and a Spring **interceptor** that throws for another. A second controller has its own `@ExceptionHandler`.
- Behaviour was the same in 3 fresh JVMs, so there are no ranges. Everything is invented (a stock table, a reader header).

## 1. Without any advice: a safe body, and a log with the stack traces

| Request | Status | Body (timestamp removed) |
|---|---|---|
| `IllegalStateException("secret detail: ...")` | 500 | `{"status":500,"error":"Internal Server Error","path":"/boom"}` |
| `?n=abc` for an `int` | 400 | `{"status":400,"error":"Bad Request",...}` |
| missing required header | 400 | same shape |
| malformed JSON body | 400 | same shape |
| `ResponseStatusException(403, "not allowed ...")` | 403 | `{"status":403,"error":"Forbidden",...}`, the reason **not** shown |
| exception annotated `@ResponseStatus(410)` | 410 | `{"status":410,"error":"Gone",...}` |
| unknown URL / wrong method | 404 / 405 | same shape |

The body has no exception message and no stack trace, so nothing internal leaks by default. The log is the other half: the four exceptions that were genuine 500s (two controller errors, one from the interceptor and one from the filter) each logged an `ERROR` with the stack trace, and the 400s and 405 logged a one-line `WARN`.

## 2. `include-message=always` puts internals in the response

With `server.error.include-message=always` (people turn it on to debug):

```
GET /boom         -> 500 {"status":500,...,"message":"secret detail: stock table x",...}
GET /rse          -> 403 {...,"message":"not allowed for this reader",...}
GET /filter-boom  -> 500 {...,"message":"secret detail: from a filter",...}
GET /bad-int?n=abc -> 400 {...,"message":"Method parameter 'n': Failed to convert value of type 'java.lang.String' to required type 'int'; ...",...}
```

Exception messages often contain table names, ids or file paths. Leave it off in production. (`spring.mvc.problemdetails.enabled=true` gives the standard `application/problem+json` shape for Spring's own exceptions instead: `type`, `title`, `status`, `detail`, `instance`. It didn't change the answer for the plain 500.)

## 3. The catch-all that catches too much

```java
@RestControllerAdvice
class CatchAll {
    @ExceptionHandler(Exception.class)
    ResponseEntity<String> h(Exception e) { return ResponseEntity.status(500).body("handled by catch-all"); }
}
```

| Request | Without advice | With the catch-all |
|---|---|---|
| `?n=abc` | 400 | **500** |
| missing header | 400 | **500** |
| malformed JSON | 400 | **500** |
| `ResponseStatusException(403)` | 403 | **500** |
| `@ResponseStatus(410)` exception | 410 | **500** |
| unknown URL | 404 | **500** |
| wrong method | 405 | **500** |
| `IllegalArgumentException` | 500 | 500 |
| `IllegalStateException` | 500 | 500 |

Seven of the 12 error responses changed to the wrong status. Spring resolves exceptions with your advice first and its own default handling second, and `Exception.class` matches all of them. A client that sends a wrong parameter gets "internal server error", a dashboard counts the 404s as server failures, and a retry policy that retries 5xx retries requests that can never succeed (compare [the error rate that says zero](/tech/error-rate-says-zero/)).

**Nothing was logged either.** For the whole run only one `ERROR` line appeared, for the filter's exception (section 5). The two controller exceptions and the interceptor's one that the advice handled left no trace, because the advice is where logging has to happen and mine didn't. Without the advice all three logged a stack trace.

The usual fix is to extend `ResponseEntityExceptionHandler`, which already handles Spring's own exceptions with the right statuses:

```java
@RestControllerAdvice
class Fixed extends ResponseEntityExceptionHandler {
    @ExceptionHandler(Exception.class) ... // only the leftovers
}
```

| Request | With the fix |
|---|---|
| `?n=abc`, missing header, malformed JSON | 400, with the problem-detail body |
| `ResponseStatusException(403)` | 403, and now the reason is in the body (`"detail":"not allowed for this reader"`) |
| unknown URL / wrong method | 404 / 405 |
| `@ResponseStatus(410)` exception | **still 500** |

It handles Spring's exceptions and `ResponseStatusException`, but **not** your own exception classes that carry `@ResponseStatus`: the catch-all took the `Gone` exception and answered 500. Handle those explicitly, or have them extend `ResponseStatusException`. And `ResponseStatusException`'s reason now reaches the client in the problem-detail body, so don't put internal text in it.

## 4. Order beats specificity, across advices

Two advices: A has `@Order(1)` and handles `Exception`; B has `@Order(2)` and handles `IllegalStateException`.

| Request | Winner |
|---|---|
| `IllegalStateException` | **advice A**, the general one (500) |
| `IllegalStateException` on a controller that has its own `@ExceptionHandler` | the controller's own handler (409) |

Inside one advice, the closest exception type wins. Across advices, **the advice with the lower order is asked first**, and if it can handle the exception at all, it handles it. The more specific handler in advice B was never reached. A handler in the controller itself came first of all. Two advices with no `@Order` that both handle the same exception: in all three runs the one whose class name sorted first answered (`advice A`, although I declared `Z` first). That order is not something to rely on, so give every advice an explicit `@Order`.

## 5. Exceptions in a filter skip the advice

| Where the exception is thrown | With the catch-all advice |
|---|---|
| controller method | advice answers |
| interceptor `preHandle` | **advice answers** (it runs inside Spring MVC) |
| servlet filter | **not the advice**: Boot's default `{"status":500,...}` and an `ERROR` log |

`@ControllerAdvice` is part of Spring MVC's dispatcher. A servlet filter runs before it, so an exception there goes to the container's error handling, which Boot turns into the default JSON. For authentication and rate-limit filters this means **your carefully designed error body is not what clients see**.

To send filter exceptions through the same advice, inject the `HandlerExceptionResolver` bean into the filter, catch the exception and delegate to it:

```java
resolver.resolveException(request, response, null, ex);   // then return from the filter
```

With that, the same request answered `handled by catch-all`, just as a controller exception does.

## The results

| What I ran | Result |
|---|---|
| no advice, 12 error requests | right statuses, safe bodies, 4 `ERROR` stack traces |
| `include-message=always` | internal messages in the body |
| one catch-all `@ExceptionHandler(Exception.class)` | **7 of 12** changed to 500, handled 500s **not logged** |
| extend `ResponseEntityExceptionHandler` | 400/403/404/405 right, **410 custom exception still 500** |
| `@Order(1)` general vs `@Order(2)` specific | the **general** one won |
| filter throws | advice **skipped**; fixed by `HandlerExceptionResolver` |

## What I'd do

- **Don't write `@ExceptionHandler(Exception.class)` on its own.** Extend `ResponseEntityExceptionHandler`, and handle only your own types and the true "unexpected" case.
- **Log in the advice**, with the stack trace, for everything that becomes a 500. A handled exception is a silent one.
- **Check the status for 400, 403, 404, 405 with a test**, not just for the happy 500.
- **Give every `@ControllerAdvice` an explicit `@Order`**, and remember the lower number is asked first, whatever the exception type.
- **Make your own exceptions extend `ResponseStatusException`** (or handle them), so a `@ResponseStatus` isn't swallowed.
- **Delegate filter exceptions to the `HandlerExceptionResolver`** if you want one error format.
- **Leave `include-message` and `include-stacktrace` off**, and keep internal text out of `ResponseStatusException` reasons.

> [!NOTE] Not measured
> I used Spring Boot's Tomcat setup only; WebFlux, `@ExceptionHandler` for async or streaming responses, errors after the response has started, `@ResponseBody` converters failing mid-write, validation errors (the validation starter wasn't available offline), custom `ErrorController`s and `ErrorAttributes`, and Spring Security's own exception handling were not tested. The behaviour is for Boot 3.5 and Spring 6.2 and may differ in other versions. The unordered-advice result comes from one class naming pattern, so treat it as an example.

## The checklist

- [ ] Does a wrong parameter, a missing header and an unknown URL still return 400 and 404 with your advice in place?
- [ ] Does every exception that becomes a 500 get logged, with its stack trace?
- [ ] Does every `@ControllerAdvice` have an explicit `@Order`, and is the general one last?
- [ ] Do your own exception classes with `@ResponseStatus` get the status you meant?
- [ ] Do exceptions from filters (authentication, limits) produce the same error format?
- [ ] Are `include-message` and `include-stacktrace` off in production?
- [ ] Is "5xx" in your dashboards and retry rules only real server errors?

Related: why error counts can look healthy is in [the error rate that says zero](/tech/error-rate-says-zero/), more silent JSON defaults are in [Jackson surprises](/tech/jackson-json-surprises/), and another annotation that quietly does nothing is in [Spring proxies and self-invocation](/tech/spring-proxy-self-invocation/).
