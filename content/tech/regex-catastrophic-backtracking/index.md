---
title: "33 Characters, 68 Seconds: The Regex That Freezes a CPU"
date: 2026-12-05T00:01:00Z
draft: false
slug: regex-catastrophic-backtracking
description: "Modern Java quietly fixed the textbook regex disasters, but a validation pattern with a simple {1,20} limit brings them back: 33 characters took 68 seconds. In a Spring Boot app, 220 small requests made it unreachable for almost two minutes. Measured on Java 25, with the fixes."
topics: ["java", "practices"]
tags: ["regex", "security", "spring", "validation", "performance"]
related: ["secrets-in-logs", "exceptions-that-hide-the-real-cause", "java-bugs-code-review", "reading-thread-dumps", "tiny-requests-big-damage", "finding-hot-spots-with-jfr", "java-string-surprises"]
tested_with: ["Java 25", "Spring Boot 3.5"]
results:
  - value: "68 s"
    label: "for one 33-character title"
  - value: "220"
    label: "small requests to make the app unreachable"
---

> **TL;DR:** Some regular expressions can try an exponential number of ways to match before they fail. Java 9 and later protect you from the classic examples like `(a+)+`, but not when the repetition has a **limit** like `{1,20}`. A title validation with that pattern took **68 seconds** on a 33-character input. In a Spring Boot app, **220 small requests made it unreachable for almost two minutes**, and `@Size` didn't help, because the pattern still runs. Fix the pattern with a **possessive quantifier** (`\w++`), check the length **before** the pattern, and never let users supply their own regex.

A regular expression looks like the safest code there is: one line, no loops, no I/O, no database. But a regex engine like Java's is a small program that **tries** things. When an input doesn't match, it goes back and tries another way to split it up, and another, and another. For most patterns, there are only a few ways to try. For some, the number of ways **doubles with every character**.

This is called *catastrophic backtracking*, and when an attacker can choose the input, it's a denial of service you can trigger with a few dozen bytes: *ReDoS*.

I measured it on **Java 25**, first with plain `Pattern` calls, then in a **Spring Boot 3.5** bookstore app that validates book titles. Every number below is from those runs.

## 1. The textbook examples are fixed

Every article about catastrophic backtracking uses the same examples. Here they are on Java 25, with growing inputs that can't match (`n` is how many times the repeated part appears):

```
(a+)+$                       n=10:     0 ms n=15:     0 ms n=20:     0 ms n=22:     0 ms n=24:     0 ms n=26:     0 ms
^(\w+\s?)*$                  n=10:     0 ms n=15:     0 ms n=20:     0 ms n=22:     0 ms n=24:     0 ms n=26:     0 ms
^(\w+)*@example\.com$        n=10:     0 ms n=15:     0 ms n=20:     0 ms n=22:     0 ms n=24:     0 ms n=26:     0 ms
^(.*,)*$                     n=10:     0 ms n=15:     0 ms n=20:     0 ms n=22:     0 ms n=24:     0 ms n=26:     0 ms
```

All zero. Since Java 9, the regex engine **remembers** the positions where a repeated group has already failed, and doesn't try them again. The examples that take minutes in older articles, and in older Java versions, finish instantly.

That's good news, and it's also why many people think the problem is gone. It isn't.

## 2. A limit brings it back

A bookstore validates new book titles: "one to twenty words, letters and digits only". A natural way to write that:

```java
@Pattern(regexp = "^(\\w+\\s?){1,20}$")
String title;
```

It's the same shape as the harmless `^(\w+\s?)*$` above, just with a **maximum** instead of `*`. Here's that pattern with a title of letters that ends in a character it doesn't allow:

```
^(\w+\s?){1,20}$   21 chars: 0.063 s | 25 chars: 0.334 s | 27 chars: 1.130 s | 29 chars: 4.701 s | 31 chars: 18.023 s | 32 chars: 35.478 s | 33 chars: 68.198 s |
```

Every two extra characters make it **about four times slower**. 33 characters take more than a minute; at that rate, 40 would take hours.

Why? The `\s?` makes the space optional, so `aaaa` can be **one** word, or `a` + `aaa`, or `aa` + `aa`, or `a` + `a` + `aa`, and so on: every way of cutting the text into pieces. When the `!` at the end makes the match fail, the engine tries every one of those splits before giving up, and their number doubles with each character. Java's memory of failed positions protected the unbounded `*` version, but in my tests it never kicked in for a counted repetition like `{1,20}`: the engine tried every split, every time.

I tested other limited patterns too. Each one grew exponentially:

```
^(a+){1,30}$                 n=16:     3 ms n=20:    49 ms n=24:   227 ms n=28:  2882 ms
^([a-z0-9]+[.-]?){1,10}@     n=16:     6 ms n=20:    14 ms n=24:    72 ms n=28:   380 ms
```

The second one is the start of a typical email validation.

## 3. In a real app: unreachable for two minutes

The Spring Boot app validates titles with that pattern:

```java
record NewBook(
    @NotBlank
    @Size(max = 200)
    @Pattern(regexp = "^(\\w+\\s?){1,20}$", message = "must be 1 to 20 words")
    String title) {}

@PostMapping("/books")
String add(@Valid @RequestBody NewBook book) { ... }
```

First, 16 requests with a 32-character title, from a client that gives up after 5 seconds, like most HTTP clients would:

```
t=3s   app CPU 732.0%
t=7s   all 16 attacking clients gave up (no response)
t=12s  app CPU 693.0%
t=123s app CPU back to 0.0%
```

All 8 CPU cores of my laptop, busy for **two minutes**. The clients had given up after 5 seconds, but that doesn't stop anything on the server: the request thread keeps matching until the regex finishes. Java's regex engine has no timeout, and it doesn't check whether the thread was interrupted.

Interestingly, other requests stayed fast in that run. The operating system shares the CPU fairly, and a normal request needs very little of it. What a busy regex really takes away is **threads**. Tomcat has 200 of them by default. So I sent 220 requests with a 28-character title, under 10 KB of data in total, and checked a normal page every few seconds:

```
t=0: 220 requests, title of 28 characters, client timeout 5 s
  t=9s    GET /books -> no answer within 5 s
  t=17s   GET /books -> no answer within 5 s
  t=25s   GET /books -> no answer within 5 s
  ...
  t=98s   GET /books -> no answer within 5 s
  t=106s  GET /books -> no answer within 5 s
  t=112s  GET /books -> 200 in 2.8 s
```

For almost **two minutes**, the bookstore didn't answer at all. Not the title validation: **every** page. All 200 threads were busy proving that a string of `a`s isn't a valid title.

## 4. `@Size` doesn't protect the pattern

The record above has `@Size(max = 200)`. Surely an absurdly long title gets rejected before the pattern runs?

```
/books, 250-char title (fails @Size):   no answer within 15 s
```

No. Bean Validation checks **all** the constraints on a field; it doesn't stop at the first one that fails. The 250-character title failed `@Size` and then went into the pattern anyway, where it would have run practically forever.

You can force an order with a **group sequence**: constraints in the second group only run if everything in the first group passed:

```java
interface ThenPattern {}

@GroupSequence({OrderedBook.class, ThenPattern.class})
record OrderedBook(
    @NotBlank
    @Size(max = 30)
    @Pattern(regexp = "^(\\w+\\s?){1,20}$", groups = ThenPattern.class)
    String title) {}
```

```
ordered, 250 chars:   400 in 0.061 s
ordered, 31 chars:    400 in 0.003 s
ordered, 28 chars:    400 in 2.061 s
```

Long titles are now rejected quickly. But look at the last line: a 28-character title fits under the limit and still costs **2 seconds** of CPU. A length limit **caps** the damage; it doesn't remove it. With an exponential pattern, even a short limit leaves plenty of room.

## 5. Even the "safe" patterns are slow on long input

Back to the patterns Java protects. They're not exponential any more, but they're not free either. With much longer inputs:

```
^(\w+\s?)*$     10001 chars: 0.515 s | 30001 chars: 4.104 s | 100001 chars: 43.000 s |
(a+)+$          10001 chars: 0.355 s | 30001 chars: 3.118 s | 100001 chars: 34.862 s |
```

Three times the input takes about **eight or nine times** as long: that's quadratic. 100 KB is not a big request body, and it keeps a thread busy for over 40 seconds. For these patterns, a length limit that runs **first** really does protect you.

## The fixes

**Make the pattern unambiguous.** The real problem is that the same text can be split up in many ways. A **possessive quantifier** (`++`, `*+`, `?+`) takes as much as it can and never gives anything back, so a run of letters can only ever be **one** word:

```java
@Pattern(regexp = "^(\\w++\\s?){1,20}$")
```

```
^(\w++\s?){1,20}$          33 chars: 0.000 s | 1001 chars: 0.000 s | 100001 chars: 0.003 s |
```

From 68 seconds to nothing, and still fast on 100,000 characters. I checked it accepts and rejects exactly the same titles as the original:

```
                                 original  possessive
"Dune"                           true      true
"The Left Hand of Darkness"      true      true
"Dune "                          true      true
"Dune  Messiah"                  false     false
"Dune!"                          false     false
21 words                         false     false
```

An **atomic group**, `^(?>\w+\s?){1,20}$`, has the same effect and was just as fast. Rewriting the rule so that words are separated by required spaces, `^\w+(\s\w+){0,19}$`, is fast too, but it's a slightly different rule: it no longer accepts the trailing space in `"Dune "`. Rewrites like that are easy to get subtly wrong, so test them against real examples.

In the app, the possessive pattern turned every attack input into an ordinary `400` in a few milliseconds:

```
/safe-books, 32-char title:    400 in 0.017 s
/safe-books, 250-char title:   400 in 0.008 s
/safe-books, valid title:      200 in 0.002 s
```

**Check the length first,** with a group sequence or in code. It's not a fix for an exponential pattern, but it's essential for the quadratic ones, and it's cheap.

**Add a timeout when you can't change the pattern.** Java's regex engine has no timeout, but it reads its input through `CharSequence.charAt()`, so you can give it an input that checks the clock:

```java
final class DeadlineInput implements CharSequence {
    private final CharSequence s; private final long deadline; private int calls;

    DeadlineInput(CharSequence s, long millis) {
        this.s = s; this.deadline = System.nanoTime() + millis * 1_000_000;
    }
    private DeadlineInput(CharSequence s, long deadline, boolean sub) { this.s = s; this.deadline = deadline; }

    public char charAt(int i) {
        if ((++calls & 0xFFF) == 0 && System.nanoTime() > deadline)
            throw new IllegalStateException("regex took too long");
        return s.charAt(i);
    }
    public int length() { return s.length(); }
    public CharSequence subSequence(int a, int b) { return new DeadlineInput(s.subSequence(a, b), deadline, true); }
    public String toString() { return s.toString(); }
}

pattern.matcher(new DeadlineInput(input, 100)).matches();
```

```
"The Left Hand of Darkness"          matches=true after 0.1 ms
"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa!"  regex took too long after 100.0 ms
```

It's a safety net for patterns you don't control, like ones from configuration or a library.

**Never compile a regex from user input.** A search box that does `Pattern.compile(query)` lets anyone send a catastrophic pattern **and** the input for it. If users search for text, `Pattern.quote(query)` turns it into a literal, or skip regex and use `contains`.

**Test with the worst input, not a typical one.** A unit test with a valid title and an obviously invalid one passes in milliseconds. The dangerous input is the one that **almost** matches: a long run of characters the pattern accepts, followed by one it doesn't. Add that test, with a time limit.

## The checklist

- [ ] No **nested or repeated groups** that can match the same text in several ways, especially with a **`{min,max}`** limit
- [ ] Repeated parts use **possessive** quantifiers or **atomic** groups where backtracking isn't needed
- [ ] Input **length is checked before** the pattern runs, not just next to it
- [ ] No `Pattern.compile()` on **user input**; literal searches use `Pattern.quote()`
- [ ] Patterns from configuration or libraries run with a **timeout**
- [ ] Validation tests include an **almost-matching** input, with a time limit
- [ ] Someone has searched the codebase for `@Pattern`, `matches(`, `split(` and `replaceAll(` with a critical eye
