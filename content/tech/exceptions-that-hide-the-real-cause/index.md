---
title: "8 Ways Java Code Hides the Real Error"
date: 2026-11-30T00:01:00Z
draft: false
slug: exceptions-that-hide-the-real-cause
description: "Rethrowing without the cause, logging only getMessage(), return in finally, tasks that fail silently, and a JVM optimisation that deletes stack traces. Eight ways the real error disappears, each reproduced with a tiny Java program, plus how to keep it."
topics: ["java"]
tags: ["exceptions", "logging", "slf4j", "debugging"]
related: ["java-bugs-code-review", "code-reviews-people-act-on", "secrets-in-logs", "regex-catastrophic-backtracking", "request-id-lost-in-logs", "exception-cost"]
tested_with: ["JDK 25", "SLF4J 2.0.17", "Logback 1.5.18"]
---

> **TL;DR:** Most hard debugging sessions aren't hard because the bug is clever. They're hard because the error that explained everything was thrown away on its way to the log. Always pass the cause when you rethrow, log the exception object (not its message), never `return` from `finally`, use try-with-resources, check the results of background tasks, and know that the JVM can drop stack traces for exceptions it sees often.

There's a special kind of frustration in reading a log line like this:

```
ERROR Reservation failed: null
```

Something went wrong, somewhere, for some reason. That's all you get.

The original exception almost always *had* the answer: a type, a message, a stack trace pointing at the exact line. Somewhere between where it was thrown and where it was logged, the code threw that information away.

I wanted to understand exactly *how* that happens, so I wrote a small Java program for each case I could think of. They all use a made-up bookstore, and every output below is copied from real runs on **JDK 25**, with **SLF4J 2.0.17** and **Logback 1.5.18** for the logging examples.

## 1. Rethrowing without the cause

This is the most common one. You catch a checked exception and wrap it in a runtime exception with a nicer message:

```java
static String loadPrices(String path) {
    try {
        return readPriceFile(path);
    } catch (IOException e) {
        throw new IllegalStateException("Could not load prices");
    }
}
```

Here's what you get when the file is missing:

```
Exception in thread "main" java.lang.IllegalStateException: Could not load prices
	at PricesBefore.loadPrices(PricesBefore.java:11)
	at PricesBefore.main(PricesBefore.java:14)
```

*Why* couldn't it load the prices? The file is missing? No permission? Bad encoding? The `IOException` knew, but it was dropped on the floor.

The fix is one extra argument:

```java
throw new IllegalStateException("Could not load prices from " + path, e);
```

And now the log tells the whole story (JDK-internal frames trimmed):

```
Exception in thread "main" java.lang.IllegalStateException: Could not load prices from prices.csv
	at PricesAfter.loadPrices(PricesAfter.java:11)
	at PricesAfter.main(PricesAfter.java:14)
Caused by: java.nio.file.NoSuchFileException: prices.csv
	at PricesAfter.readPriceFile(PricesAfter.java:5)
	at PricesAfter.loadPrices(PricesAfter.java:9)
	... 1 more
```

(The `... 1 more` just means "the remaining frames are the same as in the exception above", so Java doesn't print them twice.)

Two small habits make this work every time:

- **Always pass `e` as the cause** when you throw a new exception from a `catch` block. Every standard exception has a constructor for it, and your own exception classes should too.
- **Add the context you have.** The low-level exception knows *what* failed (`prices.csv` doesn't exist). The code catching it knows *why it mattered* (we were loading prices). Together they're much more useful than either alone.

> [!TIP] Reading a long chain
> When a stack trace has several `Caused by:` sections, the **last one** is usually the root cause. The ones above it are layers of code saying "and that's why *I* failed too".

## 2. Logging only `getMessage()`

This looks harmless:

```java
} catch (Exception e) {
    log.error("Reservation failed: " + e.getMessage());
}
```

It has two problems. The first is that it throws away the type and the stack trace. The second is that **a lot of exceptions don't have a message at all.** I checked some common ones on JDK 25:

```
unboxing null           -> NullPointerException             | getMessage() = Cannot invoke "java.lang.Integer.intValue()" because ...
Optional.get            -> NoSuchElementException           | getMessage() = No value present
iterator.next           -> NoSuchElementException           | getMessage() = null
ConcurrentModification  -> ConcurrentModificationException  | getMessage() = null
unmodifiable add        -> UnsupportedOperationException    | getMessage() = null
timeout                 -> TimeoutException                 | getMessage() = null
```

Calling `.next()` on an empty iterator, modifying a list while looping over it, adding to `List.of(...)`, a timed-out `Future`: all real, everyday failures, and all of them log as `Reservation failed: null`. That's exactly the log line from the top of this post.

## 3. Logging the exception the wrong way

The fix for #2 is to give the logger **the exception object itself**. With SLF4J, that means passing it as the **last argument, with no `{}` for it**:

```java
log.error("Reservation failed for {}", isbn, e);
```

```
ERROR Reservation failed for 978-0441013593
java.util.NoSuchElementException: null
	at java.base/java.util.ArrayList$Itr.next(ArrayList.java:1053)
	at Logs.reserveCopy(Logs.java:6)
	at Logs.main(Logs.java:10)
```

Now you have the type, and the stack trace points straight at the line, even though the message is `null`.

Two near-misses are worth knowing about:

```java
log.error("Reservation failed for {}: {}", isbn, e.toString());
```

```
ERROR Reservation failed for 978-0441013593: java.util.NoSuchElementException
```

Better than `null`, but there's no stack trace, so you still don't know *where*.

```java
log.error("Reservation failed: {}", e);
```

```
ERROR Reservation failed: {}
java.util.NoSuchElementException: null
	at java.base/java.util.ArrayList$Itr.next(ArrayList.java:1053)
	...
```

SLF4J sees that the last argument is an exception and treats it as one, so you *do* get the stack trace. But the `{}` is printed literally. Not a disaster, just confusing to read. Drop the `{}`.

**The rule:** values go in `{}`, and the exception goes last, without a `{}`.

## 4. `finally` that eats the exception

A `finally` block runs no matter what, which makes it a great place to clean up. It's also a place where exceptions can quietly vanish.

**A `return` in `finally` cancels any exception in flight:**

```java
static int countBooks() {
    try {
        throw new IllegalStateException("database is down");
    } finally {
        return 0;
    }
}
```

```
countBooks() returned 0
```

The database is down, and the method reports zero books without any error. Nothing in the log, nothing in the caller. The compiler does notice, but only as a warning, and only if you ask for it with `-Xlint:finally` (or `-Xlint:all`):

```
Finally.java:7: warning: [finally] finally clause cannot complete normally
```

**An exception thrown in `finally` replaces the original one:**

```java
static void saveOrder() {
    StringBuilder out = null;
    try {
        throw new IllegalStateException("stock update failed");
    } finally {
        out.append("audit");
    }
}
```

```
Exception in thread "main" java.lang.NullPointerException: Cannot invoke "java.lang.StringBuilder.append(String)" because "out" is null
	at Finally.saveOrder(Finally.java:14)
	at Finally.main(Finally.java:19)
```

"Stock update failed" is gone completely. You'd spend your time fixing a `NullPointerException` in some audit code, and the real problem would still be there.

**The rule:** never `return` from `finally`, and keep `finally` blocks small and boring, so they can't throw.

## 5. `close()` hiding the real failure

A special case of #4 that comes up constantly: closing a resource. Here's a writer where both writing *and* closing fail:

```java
ReportWriter w = new ReportWriter();
try {
    w.write("sales.csv");      // throws: disk full
} finally {
    w.close();                 // throws: could not flush
}
```

```
java.lang.IllegalStateException: could not flush report
	at Close$ReportWriter.close(Close.java:4)
	at Close.manual(Close.java:9)
	at Close.main(Close.java:15)
```

The error that *caused* everything ("disk full") is lost. Only the follow-up failure survives.

Now the same thing with **try-with-resources**:

```java
try (ReportWriter w = new ReportWriter()) {
    w.write("sales.csv");
}
```

```
java.lang.IllegalStateException: disk full while writing sales.csv
	at Close$ReportWriter.write(Close.java:3)
	at Close.tryWithResources(Close.java:12)
	at Close.main(Close.java:16)
	Suppressed: java.lang.IllegalStateException: could not flush report
		at Close$ReportWriter.close(Close.java:4)
		... 2 more
```

The **original** exception is the one that's thrown, and the `close()` failure is attached to it as **suppressed**. Nothing is lost, and the order makes sense. This alone is a great reason to use try-with-resources for anything that implements `AutoCloseable`.

## 6. Background tasks that fail silently

Exceptions in other threads have nowhere obvious to go, and the standard library handles that very differently depending on *how* you start the task. I ran the same failing task (`sendReceipt` throwing "mail server rejected receipt") in several ways:

```
--- execute()
Exception in thread "pool-1-thread-1" java.lang.IllegalStateException: mail server rejected receipt for order A-1
	at Async.sendReceipt(Async.java:4)
	...
--- submit(), result never read
--- submit(), then get()
get() threw ExecutionException: java.lang.IllegalStateException: mail server rejected receipt for order A-3
--- CompletableFuture.runAsync, never joined
--- CompletableFuture, join()
join() threw CompletionException | getMessage() = java.lang.IllegalStateException: mail server rejected receipt for order A-5
--- CompletableFuture, exceptionally(ex -> null)
result = null (no log, no trace)
```

Look at the empty sections:

- **`executor.execute(task)`**: the exception reaches the thread's uncaught-exception handler, which prints it. At least you see it.
- **`executor.submit(task)`**: the exception is **stored inside the returned `Future`**. If nobody ever calls `get()`, nobody ever finds out. No output at all.
- **`CompletableFuture.runAsync(task)`**: same story. The failure lives in the future, and if nobody joins it, it's silent.
- **`.exceptionally(ex -> null)`**: the failure is turned into a perfectly normal-looking `null` result.

And when you *do* get the exception back, it's wrapped: `ExecutionException` from `get()`, `CompletionException` from `join()`. Their message is just the inner exception's `toString()`, so remember to log the wrapper (or its `getCause()`) as an exception, not as a string.

Scheduled tasks have an extra twist. I scheduled a stock sync every 100 ms and made the third run throw:

```
syncing stock, run 1
syncing stock, run 2
syncing stock, run 3
after 1 second: 3 runs, executor shut down? false
```

After one failure, **the task never ran again**, with no error printed, while the executor still looked healthy. The `scheduleAtFixedRate` docs do say this: if a run throws, later runs are suppressed. It's just very easy to miss.

**The rules:**

- If you `submit()` something, **something must read its result**, or the task must catch and log its own exceptions.
- In `CompletableFuture` chains, use `whenComplete` or `exceptionally` to **log first**, then decide on a fallback.
- **Wrap the body of scheduled tasks in a try/catch that logs**, so one bad run doesn't silently stop all future runs.

## 7. Catch, return a default, move on

This one doesn't lose any information in a stack trace. It just makes sure there's never a stack trace at all:

```java
Optional<Book> findBook(String isbn) {
    try {
        return Optional.of(catalog.fetch(isbn));
    } catch (Exception e) {
        return Optional.empty();
    }
}
```

When the catalog is unreachable, every book looks like it doesn't exist. The user sees "not found", support sees "not found", and nobody sees "the catalog is down". The real error turns into a believable but wrong answer, which is worse than a crash, because a crash at least gets investigated.

Sometimes a fallback really is the right behaviour. But then:

- **Catch only what you expect**: a specific "not found" exception, not `Exception`.
- **Log anything unexpected** before you fall back, with the exception object.
- **Keep "doesn't exist" and "couldn't check" different.** They need different handling, and often different HTTP status codes.

## 8. The JVM itself drops the stack trace

This one surprised me the most. HotSpot has an optimisation, on by default, for exceptions the JVM throws *itself*, like `NullPointerException`: if the same spot in compiled code throws them often enough, it switches to a **pre-made exception with no stack trace and no message**.

I called a method that throws a `NullPointerException` in a loop and checked each exception:

```
call 0: stack trace length 2, message = Cannot invoke "String.length()" because "FastThrow.titles[i]" is null
call 5209: stack trace length 0, message = null
```

Across five runs, it switched somewhere between call **5,192 and 5,217**. After that, this is all the log shows:

```
java.lang.NullPointerException
```

No message, no line number, nothing. The worst part is the timing: the early, detailed exceptions are often far back in old logs. When an error keeps happening, which is exactly when you're looking at it, you only get the bare version.

The optimisation can be switched off with a JVM flag:

```shell
java -XX:-OmitStackTraceInFastThrow ...
```

```
call 0: stack trace length 2, message = Cannot invoke "String.length()" because "FastThrow.titles[i]" is null
stack traces kept for all 200,000 calls
```

If you ever see a bare `java.lang.NullPointerException` with no stack trace in a busy service, this is almost certainly why. Search further back in the logs for the first occurrence, which still has the full details, or run with the flag while you investigate.

## How to spot these in a code review

These are easy to catch once you know the patterns:

- `throw new XxxException("...")` inside a `catch` block, **without `e`** at the end.
- `e.getMessage()` or `e.toString()` **inside a log call**.
- `return` inside `finally`, or anything in `finally` that can throw.
- Manual `try/finally { x.close(); }` instead of try-with-resources.
- `submit(...)` or `runAsync(...)` whose result is **never used**.
- `catch (Exception e)` that returns `null`, `Optional.empty()`, `false` or an empty list **without logging**.

Most IDEs and static-analysis tools flag some of these, and `-Xlint:all` catches the `finally` one at compile time.

## The checklist

- [ ] Every rethrow passes the **original exception as the cause**
- [ ] New exceptions add **context** (which file, which order, which ID)
- [ ] Logs get **the exception object**, last argument, no `{}` for it
- [ ] **No `return`** and nothing that can throw inside `finally`
- [ ] Resources use **try-with-resources**
- [ ] Every `submit()` / `runAsync()` result is **read**, or the task logs its own errors
- [ ] Scheduled tasks **catch and log** inside the task
- [ ] Fallbacks catch **specific** exceptions and **log** the unexpected ones
- [ ] You know about **`-XX:-OmitStackTraceInFastThrow`** for when stack traces vanish

None of these are hard to fix. Each one is a small habit, and each one is the difference between a two-minute fix and an afternoon of guessing.
