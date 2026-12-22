---
title: "8 Date and Time Bugs Java Won't Warn You About"
date: 2026-11-30T00:03:00Z
draft: false
slug: date-time-bugs
description: "A date formatter that jumps a year ahead in late December, times that don't exist, times that happen twice, a nightly job that skips a day, and timestamps that shift five hours when the server moves. Eight time bugs, each reproduced in Java, Spring and PostgreSQL."
topics: ["java", "databases"]
tags: ["timezones", "daylight-saving", "spring", "postgresql"]
related: ["foreign-keys-might-not-exist", "exceptions-that-hide-the-real-cause", "jackson-json-surprises", "flaky-tests-in-ci", "thread-safe-collections-arent-thread-safe-code", "bigdecimal-surprises"]
tested_with: ["JDK 25", "Spring Framework 6.2.7", "PostgreSQL 18"]
---

> **TL;DR:** Use `yyyy`, not `YYYY`. A day isn't always 24 hours. Some local times don't exist, and some happen twice. Cron jobs between 1 and 3 AM can skip a day or run twice. `LocalDate.now()` depends on the server's timezone. And a `timestamp` column (without timezone) silently shifts when the server's timezone changes. Store moments as `Instant` / `timestamptz`, pass timezones explicitly, and test the weird dates.

Date and time bugs have a special talent: they pass every test, work fine for months, and then break on one specific night, often the one when nobody's watching.

I collected the ones I find most surprising and reproduced each one, using **JDK 25**, **Spring Framework 6.2.7**, and a throwaway **PostgreSQL 18** with **pgjdbc 42.7.5**. All the examples use daylight-saving changes in **New York** in 2026: clocks go forward on **8 March** and back on **1 November**. The same things happen in any timezone with daylight saving, just on different dates.

## 1. `YYYY` is not the year

This one's timely: with US settings, it starts going wrong **on 27 December 2026**.

```java
DateTimeFormatter.ofPattern("YYYY-MM-dd", Locale.US)
```

```
2026-12-26  yyyy-MM-dd: 2026-12-26   YYYY-MM-dd: 2026-12-26
2026-12-27  yyyy-MM-dd: 2026-12-27   YYYY-MM-dd: 2027-12-27
2026-12-31  yyyy-MM-dd: 2026-12-31   YYYY-MM-dd: 2027-12-31
2027-01-01  yyyy-MM-dd: 2027-01-01   YYYY-MM-dd: 2027-01-01
```

From 27 December, every date is printed **a whole year in the future**. Then on 1 January it's correct again, so by the time anyone investigates, the bug has gone away by itself.

The reason: lowercase `yyyy` is the calendar year. Uppercase **`YYYY` is the "week-based year"**, the year that the *week* belongs to. In the US, weeks start on Sunday, and the week containing 1 January counts as week 1 of the new year. 1 January 2027 is a Friday, so that week starts on **Sunday 27 December**, and those last five days of 2026 "belong" to 2027.

It depends on the locale too. Here's every date between 26 December and 4 January where `YYYY` gives the wrong year:

```
en_US  2026-12-27->2027 2026-12-28->2027 2026-12-29->2027 2026-12-30->2027 2026-12-31->2027
en_GB  2027-01-01->2026 2027-01-02->2026 2027-01-03->2026
de_DE  2027-01-01->2026 2027-01-02->2026 2027-01-03->2026
```

UK and German rules (ISO weeks) go wrong the *other* way: the first days of January are printed as the previous year. The same code on a server with a different default locale breaks on different days. The old `SimpleDateFormat` does exactly the same thing:

```
SimpleDateFormat YYYY on 2026-12-31: 2027-12-31
```

**The rule:** always `yyyy` (or `uuuu`) for the year. Treat `YYYY` in a pattern as a bug unless the code is really about week numbers. It's an easy one to grep for.

## 2. Some times don't exist

On 8 March, New York clocks jump from **01:59 straight to 03:00**. So what happens if you ask for 02:30?

```java
LocalDateTime.of(2026, 3, 8, 2, 30).atZone(ZoneId.of("America/New_York"))
```

```
2026-03-08T02:30 in New York -> 2026-03-08T03:30-04:00[America/New_York]
```

No error. Java quietly moves the time **forward by the length of the gap**, to 03:30. That's a sensible choice, but it means a reminder booked for 02:30 goes out at 03:30, and if your code compares the result with what was asked for, they won't match.

## 3. Some times happen twice

On 1 November, clocks go from **01:59 back to 01:00**, so every time between 01:00 and 01:59 happens twice: once in summer time (UTC−4) and once in winter time (UTC−5).

```java
LocalDateTime twice = LocalDateTime.of(2026, 11, 1, 1, 30);
ZonedDateTime first = twice.atZone(ny);
```

```
2026-11-01T01:30 -> 2026-11-01T01:30-04:00[America/New_York]  (default)
2026-11-01T01:30 -> 2026-11-01T01:30-05:00[America/New_York]  (withLaterOffsetAtOverlap)
minutes between the two: 60
```

Java picks the **earlier** one by default. `withLaterOffsetAtOverlap()` gives you the other one, an hour later.

The real problem is what this means for **stored** data: if you store `2026-11-01 01:30` as a local time, **you can't know which of the two moments it was**. That information is simply gone.

## 4. A day isn't always 24 hours

"Add one day" sounds unambiguous. Starting at 9 AM on the Saturday before clocks go forward:

```
start              : 2026-03-07T09:00-05:00[America/New_York]
plusDays(1)        : 2026-03-08T09:00-04:00[America/New_York]
plusHours(24)      : 2026-03-08T10:00-04:00[America/New_York]
plus(Duration 1 day): 2026-03-08T10:00-04:00[America/New_York]
hours between start and plusDays(1): 23
```

- **`plusDays(1)`** means "same wall-clock time tomorrow": 9 AM. That day was only **23 hours** long.
- **`plusHours(24)`** and **`Duration.ofDays(1)`** mean "exactly 24 hours later": 10 AM.

Both are correct. They answer different questions. A daily 9 AM reminder wants `plusDays`. A "your session expires in 24 hours" timer wants a `Duration`. Mixing them up gives you something that's an hour off twice a year.

## 5. Durations from `LocalDateTime` are wrong across a change

`LocalDateTime` has no timezone, so it doesn't know clocks ever change. Measure a delivery that ran from 01:00 to 04:00 on those two nights:

```
LocalDateTime 01:00 -> 04:00 : 3 hours
ZonedDateTime 01:00 -> 04:00 : 2 hours

fall back, LocalDateTime 00:00 -> 03:00 : 3 hours
fall back, ZonedDateTime 00:00 -> 03:00 : 4 hours
```

The `LocalDateTime` answer is wrong both times, by an hour in each direction. Anything that measures elapsed time (parking, rentals, shift hours, SLAs) needs **real moments** (`Instant` or `ZonedDateTime`) at both ends.

## 6. Nightly jobs skip a day, or run twice

Most scheduled jobs run at night, and night is exactly when clocks change. I asked Spring's `CronExpression` (the class behind `@Scheduled(cron = ...)`) when some nightly jobs would run around the change dates:

```
Spring forward (Mar 8): nightly at 02:30  "0 30 2 * * *"
    2026-03-07T02:30-05:00[America/New_York]
    2026-03-09T02:30-04:00[America/New_York]
    2026-03-10T02:30-04:00[America/New_York]
```

There's **no run on 8 March**. 02:30 doesn't exist that day, so the job just doesn't run. If that's the nightly sales report or a stock sync, a day is silently missing.

```
Fall back (Nov 1): nightly at 01:30  "0 30 1 * * *"
    2026-10-31T01:30-04:00[America/New_York]
    2026-11-01T01:30-04:00[America/New_York]
    2026-11-01T01:30-05:00[America/New_York]
```

And on 1 November, the 01:30 job runs **twice**, an hour apart. A job that isn't safe to run twice (sending emails, adding loyalty points, incrementing counters) will happily do its work twice.

**The rules:**

- **Schedule in UTC** where you can: `@Scheduled(cron = "...", zone = "UTC")`. UTC has no daylight saving, so no gaps and no repeats.
- If the job really must follow local time, **avoid the 01:00 to 03:00 window**. That's where most daylight-saving changes happen.
- Make jobs **safe to run twice**, and able to **catch up** on a missed run. That's good practice anyway, for when a server restarts at the wrong moment.

## 7. "Today" depends on where the server is

`LocalDate.now()` means "today *in the JVM's default timezone*". Here's the same instant, 2026-12-01 at 03:30 UTC, on servers configured with different timezones:

```
user.timezone=UTC                LocalDate.now() = 2026-12-01   LocalDateTime.now() = 2026-12-01T03:30
user.timezone=Europe/London      LocalDate.now() = 2026-12-01   LocalDateTime.now() = 2026-12-01T03:30
user.timezone=America/New_York   LocalDate.now() = 2026-11-30   LocalDateTime.now() = 2026-11-30T22:30
user.timezone=America/Los_Angeles LocalDate.now() = 2026-11-30   LocalDateTime.now() = 2026-11-30T19:30
```

Same moment, two different "todays". "Is this coupon still valid today?", "show today's orders" and "build the daily report" all give different answers depending on how the server or container was set up. And containers often default to UTC while developer laptops don't, which makes this a classic "works on my machine".

**The rules:**

- Decide **whose "today"** you mean, usually the user's or the business's timezone, and pass it explicitly: `LocalDate.now(userZone)`.
- Inject a **`Clock`** instead of calling `now()` directly. It makes the timezone explicit, and it lets tests pin the time to the nasty dates in this post.

## 8. `timestamp` columns shift when the server moves

The last one involves the database. PostgreSQL has two timestamp types:

- **`timestamp`** (without time zone): a wall-clock date and time, with no idea *where*.
- **`timestamptz`** (with time zone): a real moment in time, stored as UTC.

I stored the same moment, an order placed at **2026-12-01 15:00 UTC**, into both columns, from an app running in New York time, using the common `setTimestamp` JDBC call:

```java
Timestamp ts = Timestamp.from(Instant.parse("2026-12-01T15:00:00Z"));
ps.setTimestamp(1, ts);   // placed_local  timestamp
ps.setTimestamp(2, ts);   // placed_at     timestamptz
```

Then I read it back with the JVM set to different timezones, as if the app had moved to a new server or a new container image:

```
read with JVM zone America/New_York timestamp -> 2026-12-01T15:00:00Z   timestamptz -> 2026-12-01T15:00:00Z
read with JVM zone UTC              timestamp -> 2026-12-01T10:00:00Z   timestamptz -> 2026-12-01T15:00:00Z
read with JVM zone Europe/London    timestamp -> 2026-12-01T10:00:00Z   timestamptz -> 2026-12-01T15:00:00Z
```

The `timestamptz` column is right everywhere. The `timestamp` column is **5 hours off** as soon as the app runs anywhere other than New York. Here's what's actually in the database:

```
    placed_local     |       placed_at
---------------------+------------------------
 2026-12-01 10:00:00 | 2026-12-01 15:00:00+00
```

The `timestamp` column stored **New York wall-clock time** (10:00) with no note saying so. Every reader has to *guess* the timezone, and the JDBC driver guesses "whatever this JVM's default is". Nothing fails, no error is logged, and every order placed before the move is now shown 5 hours off.

**The rules:**

- For moments in time ("when was this order placed?"), use **`timestamptz`** in PostgreSQL, and `Instant` or `OffsetDateTime` in Java.
- Keep plain `timestamp` for genuinely local things, like "the shop opens at 09:00", which should stay 09:00 wherever the server is.
- **Fix the JVM's timezone** explicitly (for example `-Duser.timezone=UTC`), and with Hibernate also set `hibernate.jdbc.time_zone=UTC`, so a server move can't change how values are read.

## How to test for all this

The nice thing about time bugs is that they're completely reproducible, once you know which dates to try:

- **Inject a `Clock`** everywhere you'd call `now()`, so tests can choose the date and time.
- Keep a small list of **nasty dates** and run the important time logic on each:
  - the spring-forward day (a missing hour)
  - the fall-back day (a repeated hour)
  - the last days of December and the first days of January (`YYYY`)
  - 29 February
  - midnight UTC, when it's still "yesterday" in the Americas
- Run the test suite with a **different default timezone and locale** once in a while (`-Duser.timezone=America/New_York -Duser.language=en -Duser.country=US`). It catches hidden dependencies on the laptop's settings.

## The checklist

- [ ] Date patterns use **`yyyy`**, never `YYYY`
- [ ] Moments are **`Instant` / `OffsetDateTime`** in Java and **`timestamptz`** in PostgreSQL
- [ ] `LocalDateTime` is only for **genuinely local** times, never for "when did it happen"
- [ ] **`plusDays` vs `Duration`** chosen on purpose
- [ ] Durations are measured between **real moments**, not local times
- [ ] Scheduled jobs run in **UTC**, or outside **01:00 to 03:00**, and are safe to **run twice**
- [ ] "Today" uses an **explicit timezone**, and time comes from an injected **`Clock`**
- [ ] The JVM's **timezone is set explicitly**
- [ ] Tests cover the **nasty dates**

Time zones are one of those topics where the code looks obviously correct, and is, on almost every day of the year.
