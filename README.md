# Coffee Coded

**Java backend notes: the surprises behind the defaults.**
Read it at **[blog.coffeecoded.dev](https://blog.coffeecoded.dev/)**.

Write-ups about the things that pass code review and compile fine, then break in production:
library defaults, database behaviour under load, and the edge cases between them.

## Posts

- [Hibernate N+1: A Page of 20 Books, 21 Queries, and Fixes That Backfire](https://blog.coffeecoded.dev/tech/hibernate-n-plus-one/)
- [Don't Hold a Database Lock While You Make an HTTP Call](https://blog.coffeecoded.dev/tech/db-locks-during-http-calls/)
- [Your Foreign Keys Might Not Exist](https://blog.coffeecoded.dev/tech/foreign-keys-might-not-exist/)
- [Virtual Threads: 5 Surprises Before You Flip the Switch](https://blog.coffeecoded.dev/tech/virtual-threads-surprises/)
- [Apache HttpClient Defaults That Will Hurt You](https://blog.coffeecoded.dev/tech/apache-httpclient-defaults/)
- [6 Jackson Defaults That Quietly Change Your JSON](https://blog.coffeecoded.dev/tech/jackson-json-surprises/)
- [8 Date and Time Bugs Java Won't Warn You About](https://blog.coffeecoded.dev/tech/date-time-bugs/)
- [8 Ways Java Code Hides the Real Error](https://blog.coffeecoded.dev/tech/exceptions-that-hide-the-real-cause/)
- [5 Sneaky Java Bugs That Compile Fine and Still Break](https://blog.coffeecoded.dev/tech/java-bugs-code-review/)
- [Load Testing: 4 Ways Your Results Can Fool You](https://blog.coffeecoded.dev/tech/load-testing-pitfalls/)
- [How to Write Code Reviews People Actually Act On](https://blog.coffeecoded.dev/tech/code-reviews-people-act-on/)

## How it's built

- [Hugo](https://gohugo.io/) with a small hand-rolled theme, designed reading-first: typography,
  line length and readable code blocks over visual effects.
- Deployed by Cloudflare Pages on every push to `main`.
- Design decisions are recorded as ADRs in [`docs/adr`](docs/adr).

Run it locally:

```bash
hugo server        # http://localhost:1313, with live reload
```

New post:

```bash
hugo new content tech/<slug>/index.md
```
