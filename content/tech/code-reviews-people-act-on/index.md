---
title: "How to Write Code Reviews People Actually Act On"
date: 2026-11-28T00:02:00Z
draft: false
slug: code-reviews-people-act-on
description: "A code review is only useful if the author knows what to do next. Practical habits for clear, kind, prioritised review comments, with before-and-after examples and a template you can copy."
topics: ["practices"]
tags: ["code-review", "pull-requests"]
related: ["java-bugs-code-review"]
---

> **TL;DR:** Label every comment by priority, describe what actually breaks (not just "this looks wrong"), offer a fix, ask when you're unsure, keep unrelated problems out of the way, and say what's good. Put a short summary at the top. There's a template you can copy at the end.

I've written plenty of review comments that went nowhere. They weren't wrong, they just didn't lead to anything. The author read them, wasn't sure which ones mattered, fixed the easy ones, and merged.

Over time I've collected a few habits, from reading good reviews, getting good reviews, and noticing what makes *me* act on feedback. None of this is new or clever. It's just the stuff that makes the difference between a review that gets ignored and one that gets acted on.

All the examples use a made-up change: adding a **discount code** feature to a small bookstore app.

## Why reviews get ignored

Before the habits, here's what usually goes wrong:

- **Everything looks equally important.** Twenty comments, and a typo sits right next to a bug that loses money. The author can't tell which is which.
- **The problem is vague.** "This doesn't look right" tells the author you're worried but not *why*, so they have to guess.
- **There's no way forward.** The comment points at a problem but gives no hint of a fix, so it turns into a long back-and-forth.
- **It reads like an attack.** People get defensive, and defensive people argue instead of fixing.
- **It mixes old and new problems.** The author gets blamed (or feels blamed) for code they didn't touch.

Every habit below fixes one of these.

## 1. Label every comment by priority

This is the single biggest improvement I know of. Start each comment with a label so the author instantly knows how much it matters:

| Label | Meaning |
|---|---|
| **Must fix** | Blocks the merge: a bug, data loss, a security problem, a broken contract |
| **Should fix** | Real problem, but could go in a follow-up if there's a good reason |
| **Question** | I don't understand something, or I might be wrong |
| **Nit** | Small style or naming thing. Take it or leave it |

That's enough to change how a review is read. The author can sort by label, fix the must-fixes first, and not lose sleep over the nits.

There's a well-known format called [Conventional Comments](https://conventionalcomments.org/) built on the same idea, with labels like `issue:`, `suggestion:`, `question:` and `nitpick:`, plus optional `(blocking)` / `(non-blocking)` markers. Use whichever vocabulary your team likes. What matters is that everyone uses the same one.

## 2. Describe what breaks, not just that it's wrong

Compare these two comments on the same line:

> ❌ This comparison looks wrong.

> ✅ **Must fix:** `Objects.equals(order.getStoreId(), PARTNER_STORE_ID)` is always `false`, because `storeId` is a `Long` and the constant is an `int` (it gets boxed to `Integer`, and `Long.equals(Integer)` is false). So partner-store orders never get the discount. Easy to see with a test: an order with `storeId = 7L` should get 10% off, but currently gets 0%.

The second one is longer, but it saves a round trip. It says:

- **what** is wrong (the comparison),
- **why** (boxed types don't match),
- **the impact** (partner orders never get the discount),
- **how to see it** (a concrete input and the expected result).

A good test I use on my own comments: *could the author reproduce the problem from my comment alone?* If not, I add the scenario.

## 3. Offer a fix, and leave room for a better one

A problem with a suggested fix gets fixed much faster than a problem on its own:

> **Must fix:** ...partner orders never get the discount.
> **Possible fix:** declare the constant as `long PARTNER_STORE_ID = 7L`, so both sides are `Long`.

Two things make this work well:

- **Show, don't lecture.** A short code snippet is often clearer than a paragraph.
- **Hold it loosely.** "Possible fix" or "one option" invites the author to find something better. They know the code at least as well as you do.

When there's a real trade-off, give options:

> **Should fix:** the discount is calculated with `double`, so 20% off a `19.99` book gives `19.99 * 0.8 = 15.991999999999999`.
> **Option A:** use `BigDecimal` with explicit rounding (more code, exact).
> **Option B:** store prices as cents in a `long` (simpler maths, needs a migration).
> I lean towards A for this change. B feels like a separate piece of work.

## 4. Ask when you're not sure

Reviews aren't exams, and you're allowed to be unsure. Saying so helps everyone:

> ❌ This will break when the code is used twice.

> ✅ **Question:** what happens if the same discount code is applied twice to one order? I couldn't find a check for that. Is it handled somewhere else, or is it worth adding a test?

A question:

- doesn't put the author on the defensive,
- leaves room for "it's handled in `CartService`" (sometimes you just missed it),
- and if it *is* a bug, the author usually spots it while answering.

If you turn out to be right, great. If you turn out to be wrong, nobody had to back down from a confident claim.

## 5. Keep old problems out of the way

While reviewing, you'll often notice problems in code the change didn't touch. Mention them, but keep them separate:

> **Not from this change (follow-up):** `findCodeByName` returns the first match ignoring case, so `SPRING10` and `spring10` collide. That's older than this branch. Worth a separate ticket?

This is fair to the author, who isn't on the hook for everything nearby, and it keeps the merge decision about *this* change. A short "follow-ups" section at the end of the review works well for these.

## 6. Say what's good, and be specific

"LGTM 👍" is nice. Specific praise is better, because it tells people what to *keep doing*:

> ✅ **Looks good:** the tests for expired and not-yet-active codes are exactly the edge cases I would have asked for. And moving the validation into `DiscountPolicy` makes the controller much easier to read.

It also makes the critical comments easier to take. The author can see you read the whole thing carefully, not just hunted for mistakes.

## 7. Put a short summary at the top

For anything beyond a tiny change, start the review with three or four lines:

> **Summary:** nice change overall, and the policy class is a clear improvement.
> **2 must-fix** (Long/int comparison, double rounding), **1 question** (applying a code twice), a couple of nits.
> Happy to approve once the must-fixes are in.

Now the author knows the verdict and the size of the work before reading a single inline comment. If they only have five minutes, they know exactly where to spend them.

## 8. Make re-reviews easy to follow

When the author pushes fixes, don't start from scratch:

- **Mark what's resolved**, briefly: "✅ comparison fixed, ✅ BigDecimal added."
- **Only raise new things if they matter.** A second round full of fresh nits feels like the goalposts moved.
- **Say clearly when you're done:** "All must-fixes resolved, approving."

A review that ends clearly is worth a lot. A pull request stuck in "maybe one more thing" is frustrating for everyone.

## 9. Review the tests and the description too

Some of the most useful comments aren't about code at all:

- **"How was this tested?"** If the description doesn't say, ask. It often turns up a case nobody tried.
- **Missing tests for the risky path.** "There's a test for a valid code, but not for an expired one. Could you add one?"
- **The description doesn't match the diff.** If the PR says "add discount codes" but also changes how prices are rounded, ask for that to be mentioned. Future readers of the history will thank you.

## 10. Watch the tone

Small wording changes make a big difference to how a comment lands:

| Instead of | Try |
|---|---|
| "Why did you do it this way?" | "What led to this approach? I was expecting X." |
| "This is wrong." | "I think this breaks when..." |
| "Just use a map." | "Would a map work here? It might simplify the lookup." |
| "Obviously this needs a test." | "Could we add a test for this case?" |
| "You forgot to..." | "This seems to be missing..." |

A few small rules that help:

- Comment on **the code**, not the person.
- Drop words like **"just"**, **"simply"** and **"obviously"**. They make the reader feel slow for not seeing it.
- **"We"** is often better than **"you"**: "we should handle the empty case".
- If a thread goes back and forth more than twice, **talk instead**. A five-minute call fixes what ten comments can't.

## 11. Make reviews easy to begin with

Some of the best review habits happen before anyone writes a comment:

- **Small pull requests get better reviews.** It's hard to review 2,000 lines carefully, and easy to review 200. If a change is big, it's fair to ask whether it can be split.
- **Review reasonably soon.** A review three days later costs the author a context switch. Even a quick "I'll look properly this afternoon" helps.
- **Read the description first**, then the tests, then the code. Knowing the intent makes the code much easier to judge.

## A template you can copy

Here's the structure I use for anything larger than a one-line change:

```markdown
**Summary:** <one line on the overall impression>
<N> must-fix, <N> should-fix, <N> questions, a few nits.
<Verdict: approve / approve after must-fixes / let's talk>

### Must fix
1. <file:line> <what breaks, for which input> → possible fix: <...>

### Should fix
2. <...>

### Questions
3. <...>

### Nits
- <...>

### Looks good
- <specific things worth keeping>

### Follow-ups (not from this change)
- <older issues, suggested as separate tickets>
```

Not every review needs every section. Delete the empty ones.

## And when you're the one being reviewed

The same ideas work in reverse:

- Write a clear description: **what** changed, **why**, and **how you tested it**.
- Point reviewers at the risky part: "the interesting bit is `DiscountPolicy`, the rest is wiring."
- Reply to each comment, even if it's just "done" or "good point, ticket created."
- Remember that comments are about the code. Someone caring enough to dig into your change is a compliment.

## The checklist

- [ ] Every comment has a **priority label**
- [ ] Problems describe **what breaks**, ideally with an input and an expected result
- [ ] Must-fix comments include **a possible fix** (or options)
- [ ] Unsure? It's a **question**, not a claim
- [ ] Older problems go in **follow-ups**, not in the merge decision
- [ ] At least one **specific** "looks good"
- [ ] A short **summary** at the top
- [ ] Re-reviews mark what's **resolved** and end with a clear verdict
- [ ] Tests and description get reviewed too
- [ ] Tone check: about the code, no "just" or "obviously"

The goal of a review isn't to show how much you noticed. It's to help the author ship something better, and to make the next review easier for both of you.
