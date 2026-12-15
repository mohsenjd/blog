---
title: "Your Logs Are Leaking Secrets: 5 Ways Passwords and Tokens Get In"
date: 2026-12-02T00:02:00Z
draft: false
slug: secrets-in-logs
description: "A record's toString, a DEBUG switch, a request logging filter, a token in a URL and a database error message: five ordinary ways passwords, tokens and customer data end up in your logs, each reproduced with Spring Boot and PostgreSQL. Plus why regex masking only half-works."
topics: ["java", "practices"]
tags: ["logging", "security", "spring", "postgresql"]
related: ["exceptions-that-hide-the-real-cause", "jackson-json-surprises", "apache-httpclient-defaults", "regex-catastrophic-backtracking", "request-id-lost-in-logs", "logs-you-never-got", "finding-hot-spots-with-jfr"]
tested_with: ["Spring Boot 3.5", "PostgreSQL 18"]
---

> **TL;DR:** Nobody writes `log.info(password)`. Secrets get into logs indirectly: a record's `toString()` prints every field, Spring's DEBUG logging prints request bodies with that same `toString()`, a request logging filter prints raw bodies and `Authorization` headers, tokens in URLs are logged by almost everything, and PostgreSQL's error messages quote the data that caused them. Fix it **at the source**: control `toString()`, don't log bodies or auth headers, keep tokens out of URLs, and turn off server error details in the JDBC driver. Masking with a regex in the log pattern helps, but it leaks too.

Logs feel internal. They're not as private as they seem. They get copied to log platforms, kept for months, pasted into tickets and chat threads, attached to bug reports, and read by far more people than the database itself. A password in a log file is a password in all of those places.

And it almost never happens on purpose. Nobody writes `log.info("password: " + password)`. It happens through code that looks completely innocent.

To find out exactly how, I built a small bookstore signup API with **Spring Boot 3.5.0** and **PostgreSQL 18**, and sent it three kinds of requests: a customer signing up with an email and password, a password reset link with a token, and an API call with a bearer token. Then I read the logs. Every log line below is copied from those runs (I left the timestamps out of the log pattern).

## 1. A record's `toString()` prints every field

The signup request is a record, and the controller logs it. That's a perfectly normal thing to do:

```java
record SignupRequest(String email, String password) {}

@PostMapping("/signup")
String signup(@RequestBody SignupRequest req) {
    log.info("New signup: {}", req);
    ...
}
```

```
INFO  demo.AccountController : New signup: SignupRequest[email=alice@example.com, password=Tr0ub4dor&3]
```

The customer's password, in plain text, at `INFO` level. Records generate a `toString()` that includes **every component**, and the logger calls it. The same happens with Lombok's `@Data` or `@ToString`, and with the `toString()` your IDE generates for you.

The log line looks harmless in code review, because the password isn't visible anywhere in it. It's hidden inside `{}`.

**The fix:** override `toString()` for anything that holds a secret:

```java
record SafeSignupRequest(String email, String password) {
    @Override
    public String toString() {
        return "SafeSignupRequest[email=" + email + ", password=***]";
    }
}
```

```
INFO  demo.AccountController : New signup: SafeSignupRequest[email=bob@example.com, password=***]
```

Even better: don't log whole request objects at all. Log what you actually need, like `log.info("New signup, customer id {}", id)`. That also keeps the email address, which is personal data too, out of the logs.

## 2. DEBUG logging prints request bodies

Something is wrong in production, so someone turns on Spring's web logging for a while:

```properties
logging.level.org.springframework.web=DEBUG
```

Now every request body is logged after it's read, using the same `toString()`:

```
DEBUG o.s.w.s.m.m.a.RequestResponseBodyMethodProcessor : Read "application/json;charset=UTF-8" to [SignupRequest[email=alice@example.com, password=Tr0ub4dor&3]]
```

This one catches people because **their own code doesn't log anything**. Spring does, as soon as the level changes. And "turn on DEBUG for a bit" is exactly what happens during an incident, when nobody is thinking about passwords.

The `toString()` fix from section 1 covers this too:

```
DEBUG o.s.w.s.m.m.a.RequestResponseBodyMethodProcessor : Read "application/json;charset=UTF-8" to [SafeSignupRequest[email=bob@example.com, password=***]]
```

That's the real benefit of fixing `toString()`: it protects the object **everywhere** it gets printed, including places you don't control. Section 3 is where that stops working.

## 3. A request logging filter logs raw bodies and auth headers

To see every request in the logs, Spring has a ready-made filter, `CommonsRequestLoggingFilter`. It's a popular snippet to copy:

```java
@Bean
CommonsRequestLoggingFilter requestLoggingFilter() {
    CommonsRequestLoggingFilter f = new CommonsRequestLoggingFilter();
    f.setIncludeQueryString(true);
    f.setIncludeHeaders(true);
    f.setIncludePayload(true);
    f.setMaxPayloadLength(1000);
    return f;
}
```

```
DEBUG o.s.w.f.CommonsRequestLoggingFilter : After request [POST /signup, headers=[host:"localhost:18091", user-agent:"curl/8.7.1", accept:"*/*", content-length:"54", Content-Type:"application/json;charset=UTF-8"], payload={"email":"alice@example.com","password":"Tr0ub4dor&3"}]
DEBUG o.s.w.f.CommonsRequestLoggingFilter : After request [POST /signup-safe, headers=[host:"localhost:18091", user-agent:"curl/8.7.1", accept:"*/*", content-length:"62", Content-Type:"application/json;charset=UTF-8"], payload={"email":"bob@example.com","password":"correct horse battery"}]
DEBUG o.s.w.f.CommonsRequestLoggingFilter : After request [GET /orders, headers=[host:"localhost:18091", user-agent:"curl/8.7.1", accept:"*/*", authorization:"Bearer eyJhbGciOiJIUzI1NiJ9.c2VjcmV0.sig"]]
```

Look at the second line. That's the request with the **safe** record from section 1, and its password is logged anyway. The filter logs the **raw request body**, before it's turned into an object, so no `toString()` can help.

And the third line has the complete bearer token. Anyone who can read this log can call the API as that user until the token expires.

**The fix:** don't log bodies, and mask the headers that carry credentials:

```java
f.setIncludePayload(false);
f.setHeaderPredicate(name -> !name.equalsIgnoreCase("authorization")
                          && !name.equalsIgnoreCase("cookie"));
```

```
DEBUG o.s.w.f.CommonsRequestLoggingFilter : After request [POST /signup, headers=[host:"localhost:18091", user-agent:"curl/8.7.1", accept:"*/*", content-length:"54", Content-Type:"application/json;charset=UTF-8"]]
DEBUG o.s.w.f.CommonsRequestLoggingFilter : After request [GET /orders, headers=[host:"localhost:18091", user-agent:"curl/8.7.1", accept:"*/*", authorization:"masked"]]
```

Headers that don't pass the predicate are still listed, but their value is replaced with `masked`. You can still see *that* a request was authenticated, just not with what.

## 4. A token in the URL ends up everywhere

The password reset email contains a link like `/password-reset?token=7f3a9c1e5b2d4f60`. Whoever has that token can set a new password for the account.

Spring tries to protect request parameters. With DEBUG logging on, this is what it prints:

```
DEBUG o.s.web.servlet.DispatcherServlet : GET "/password-reset?token=7f3a9c1e5b2d4f60", parameters={masked}
```

`parameters={masked}`, but the token is right there in the URL on the same line. The request logging filter from section 3 logs it too:

```
DEBUG o.s.w.f.CommonsRequestLoggingFilter : After request [GET /password-reset?token=7f3a9c1e5b2d4f60, headers=[host:"localhost:18091", user-agent:"curl/8.7.1", accept:"*/*"]]
```

And so does the Tomcat access log, because its default pattern includes the full request line (I shortened the pattern to keep the lines readable):

```
0:0:0:0:0:0:0:1 "GET /password-reset?token=7f3a9c1e5b2d4f60 HTTP/1.1" 200
```

Compare that with the signup, whose password was in the request **body**:

```
0:0:0:0:0:0:0:1 "POST /signup HTTP/1.1" 200
```

URLs are logged by almost every layer a request passes through: load balancers, proxies, CDNs, access logs, and the browser's own history. You can't mask all of them, because most of them aren't your code.

**The fix:** keep secrets out of URLs.

- For APIs, send tokens in a header (`Authorization`) or in the request body, never as a query parameter.
- For links that must contain a token, like password resets, make the token **single-use and short-lived**. Then a copy in a log is useless by the time anyone reads it. A common pattern is to let the link open a page, and have that page send the token in a `POST`.

## 5. Database errors quote your data

Alice tries to sign up a second time with the same email. The `email` column is unique, so the insert fails and the error is logged:

```
ERROR o.a.c.c.C.[.[.[.[dispatcherServlet] : Servlet.service() for servlet [dispatcherServlet] in context with path [] threw exception [Request processing failed: org.springframework.dao.DuplicateKeyException: PreparedStatementCallback; SQL [insert into customers(email, password_hash) values (?, ?)]; ERROR: duplicate key value violates unique constraint "customers_email_key"
  Detail: Key (email)=(alice@example.com) already exists.] with root cause
org.postgresql.util.PSQLException: ERROR: duplicate key value violates unique constraint "customers_email_key"
  Detail: Key (email)=(alice@example.com) already exists.
```

The SQL itself is safe, with `?` placeholders. But PostgreSQL adds a helpful **detail** line that quotes the value that caused the problem, and it's logged twice. Here it's an email address. With a unique constraint on a phone number, it would be that.

Other errors are worse. A failed `check` or `not null` constraint quotes the **whole row**, password hash included:

```
ERROR:  new row for relation "customers" violates check constraint "customers_phone_check"
DETAIL:  Failing row contains (11, carol@example.com, {bcrypt}x1, +1 555 0100 0199 77).
```

**The fix:** the PostgreSQL JDBC driver can leave the server's detail out, with one URL parameter:

```properties
spring.datasource.url=jdbc:postgresql://localhost:5432/shop?logServerErrorDetail=false
```

```
ERROR o.a.c.c.C.[.[.[.[dispatcherServlet] : Servlet.service() for servlet [dispatcherServlet] in context with path [] threw exception [Request processing failed: org.springframework.dao.DuplicateKeyException: PreparedStatementCallback; SQL [insert into customers(email, password_hash) values (?, ?)]; ERROR: duplicate key value violates unique constraint "customers_email_key"] with root cause
org.postgresql.util.PSQLException: ERROR: duplicate key value violates unique constraint "customers_email_key"
```

You still know which constraint failed, which is usually all you need. And a duplicate email shouldn't be an unhandled 500 in the first place: check for it, or catch `DuplicateKeyException` and return a proper "this email is already registered" response.

## Bonus: masking with a regex only half-works

A common safety net is to mask secrets in the log pattern itself, so that every log line passes through a regex. With Logback's `%replace`:

```properties
logging.pattern.console=%-5level %logger{36} : %replace(%msg){"(password|token)=[^,&\]\s]+", "$1=***"}%n
```

```
INFO  demo.AccountController : New signup: SignupRequest[email=alice@example.com, password=***&3]
DEBUG o.s.web.servlet.DispatcherServlet : GET "/password-reset?token=***, parameters={masked}
```

It mostly works, but look closely:

- The password was `Tr0ub4dor&3`. The regex stops at `&`, so **`&3` leaked**. A password with a space or a comma leaks too: the regex can't know where an arbitrary password ends.
- It only catches the formats it was written for. The raw JSON body from section 3 (`"password":"..."`) and the database detail from section 5 pass straight through.
- It also ate the closing quote after the token, so the log line itself is now slightly wrong.

Masking is worth having as a **last line of defence**. But it's guessing, after the fact, what a secret looks like. The fixes in sections 1 to 5 stop the secret from being logged in the first place.

## The checklist

- [ ] Classes and records that hold secrets **override `toString()`**, or aren't logged at all
- [ ] Code logs **IDs**, not whole request objects or entities
- [ ] Request logging doesn't include **bodies**, and masks `Authorization` and `Cookie` headers
- [ ] Turning on **DEBUG** in production is treated as a temporary risk, not a free switch
- [ ] No secrets in **URLs**; tokens in links are single-use and short-lived
- [ ] The PostgreSQL JDBC URL has **`logServerErrorDetail=false`**
- [ ] Log masking exists as a **safety net**, not as the main protection
- [ ] Someone has actually **read** a day of production logs, looking for secrets
