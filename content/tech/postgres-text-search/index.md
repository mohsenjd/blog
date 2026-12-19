---
title: "ILIKE, Trigrams or Full-Text Search? Searching Book Descriptions in PostgreSQL, Measured"
date: 2026-12-19T00:13:00Z
draft: false
slug: postgres-text-search
description: "I searched 500,000 book descriptions in PostgreSQL 18 three ways. ILIKE with no index took 70-100 ms and matched 'art' inside 'party' and 'heart' (406,799 rows instead of 62,879). A trigram index made rare words take 1.8 ms but common ones took 45-79 ms. Full-text search was up to twice as fast on common words, understood 'mystery' and 'mysteries' as one word, and built its index in 0.7 s instead of 6.6 s. Its cost is on writes: a generated tsvector column made inserts about 10 times slower."
topics: ["databases", "performance"]
tags: ["postgresql", "full-text-search", "pg_trgm", "gin", "ilike"]
related: ["postgres-ignores-your-index", "jsonb-indexes-and-updates", "index-write-cost"]
tested_with: ["PostgreSQL 18"]
results:
  - value: "406,799 vs 62,879"
    label: "rows matching ILIKE '%art%' vs the word 'art'"
  - value: "100 → 1.8 ms"
    label: "a rare word, without and with a trigram index"
  - value: "0.7 s vs 6.6 s"
    label: "building the full-text GIN index vs the trigram one"
---

> **TL;DR:** I searched **500,000** made-up book descriptions in PostgreSQL 18 with three tools. **`ILIKE '%word%'` with no index** took **70–98 ms** per query, and it matched **substrings**: searching for `art` found **406,799** rows, because it also matches `party`, `heart` and `start`. The real word `art` was in **62,879**. A **trigram index** (`pg_trgm`) made a rare word take **1.8 ms** instead of 101 ms, but common words still took **45–79 ms**, and a two-letter search used no index at all. **Full-text search** (`tsvector` with a GIN index) matched whole words, understood that `mystery` and `mysteries` are the same word (299,757 rows against 190,580 for `ILIKE '%mystery%'`), took **26–45 ms** on the common words, and its index built in **0.7 s** against **6.6 s** and was **16 MB** against **96 MB**. The bill comes at write time: computing the `tsvector` made inserting 100,000 rows about **10 times slower** (0.16 s to 1.55 s), and the trigram index added more than the full-text one did.

A search box is one of the first features that outgrows a plain `where title like ...`. The queries get slower, then people notice that the results are odd: `art` finds `party`, and `garden` doesn't find `gardens`. PostgreSQL has two built-in tools for this, and they solve different problems.

## The setup

- **PostgreSQL 18**, local, `shared_buffers = 512MB`. Nothing else was running.
- A `books` table with **500,000 rows**: an `id` and a `description` of 28 words (204 characters on average) from a vocabulary of 229 English words, picked at random with a bias towards the first ones. The table was **126 MB**.
- The vocabulary was made up for the test and includes word forms (`garden`, `gardens`, `gardening`, `gardener`, `mystery`, `mysteries`) and words that contain other words (`art` in `party`, `heart`, `cart`).
- Because it's a small vocabulary, **every word is common**. `garden` is in 99% of the rows, `mystery` in 60%, `dragon` in 17%, `hospital` in 8%. Real search terms are usually rarer, so I added one rare word, `zeppelin`, to 200 rows (0.04%).
- Each timing is the **median of 5 runs**, with the data in memory.

## 1. No index: `ILIKE` reads everything

```sql
select count(*) from books where description ilike '%dragon%';
```

| Query | Median |
|---|---|
| `ilike '%garden%'` | 70 ms |
| `ilike '%art%'` | 93 ms |
| `ilike '%dragon%'` | 98 ms |
| `ilike '%zeppelin%'` | **101 ms** (a parallel sequential scan) |

About 100 ms for 126 MB of text isn't terrible. It reads every row for every search, whatever the word. With 10 times the data, or a few of these running at once, it gets slow quickly. A normal B-tree index can't help, because the pattern starts with `%`.

Searching for `art` shows the other problem:

| Search | Rows found |
|---|---|
| `description ilike '%art%'` | **406,799** |
| the word `art` (full-text search, or regex `'\mart\M'`) | **62,879** |

`ILIKE '%art%'` matches `art`, but also `party`, `heart`, `start`, `cart` and `partner`: 6.5 times as many rows as there are books that contain the word. Nothing is broken; that's what "contains this text" means.

## 2. A trigram index: fast for rare words

`pg_trgm` splits text into every three-letter piece (`gar`, `ard`, `rde`, `den`...) and indexes those in a GIN index:

```sql
create extension pg_trgm;
create index books_trgm on books using gin (description gin_trgm_ops);   -- 6.6 s, 96 MB
```

The same `ILIKE` queries now use the index, but how much it helps depends on how many rows match:

| Search | Rows matching | With trigram index |
|---|---|---|
| `zeppelin` | 200 (0.04%) | **1.8 ms** (101 ms without) |
| `hospital` | 8% | 45 ms |
| `dragon` | 17% | 76 ms |
| `mystery` | 60% | 70 ms |
| `garden` | 99% | 79 ms |

For a **rare** word, the index is worth it: 56 times faster. For common words, PostgreSQL has to look at a large share of the table anyway, and the index only saves a little. For `garden`, it was no faster than having no index (79 ms against 70 ms). The planner used a sequential scan for `garden` and a bitmap scan on the index for `hospital`.

Two more limits:

- A search term with **fewer than three letters** has no trigrams to look up. `ilike '%ar%'` used a sequential scan and took **91 ms**, index or not.
- It still matches **substrings**. The index makes `'%art%'` faster, not more precise.

## 3. Full-text search: words, not text

Full-text search splits text into **words**, reduces each to a root (**stemming**), and removes filler words like `the` and `of`. The result is a `tsvector`:

```sql
select to_tsvector('english', 'gardens gardening gardener mysteries mystery parties party hearts');
-- 'garden':1,2,3  'heart':8  'mysteri':4,5  'parti':6,7
```

`gardens`, `gardening` and `gardener` all became `garden`, and `mystery` and `mysteries` both became `mysteri`. A search is converted the same way:

```sql
select websearch_to_tsquery('english', 'the mysteries of gardening');
-- 'mysteri' & 'garden'
```

To use it, store the `tsvector` in a column PostgreSQL keeps up to date, and index it with GIN:

```sql
alter table books add column tsv tsvector
  generated always as (to_tsvector('english', description)) stored;
create index books_tsv on books using gin (tsv);        -- 0.7 s, 16 MB

select id from books where tsv @@ websearch_to_tsquery('english', 'dragon');
```

**The results are different, usually in the direction users expect:**

| Search | `ILIKE` | Full-text |
|---|---|---|
| `art` | 406,799 | **62,879** |
| `mystery` / `mysteries` | 190,580 for `'%mystery%'`, 174,210 for `'%mysteries%'` | **299,757** for either word |

The 299,757 is exactly the number of rows that have `mystery` **or** `mysteries`, which is what someone searching for either would want. For `art`, the full-text count was the same as the count from an exact-word regex.

**It's also faster**, especially on common words:

{{< bars title="Counting matches for 'dragon' (17% of rows)" unit=" ms" >}}
ILIKE, no index | 98
ILIKE + trigram index | 76
full-text + GIN | 34
{{< /bars >}}

| Search | Rows matching | Trigram `ILIKE` | Full-text count |
|---|---|---|---|
| `zeppelin` | 0.04% | 1.8 ms | **1.5 ms** |
| `hospital` | 8% | 45 ms | **26 ms** |
| `dragon` | 17% | 76 ms | **34 ms** |
| `mystery` | 60% | 70 ms | **40 ms** |
| `garden` | 99% | 79 ms | **45 ms** |

And it's built for more than one word. With two words, `hospital` and `pirate` (5,426 rows contain both), full-text took **10.2 ms** against **16.5 ms** for two `ILIKE` conditions. For an exact phrase ("hospital pirate", 207 rows in both), **10.5 ms** against **18.9 ms**.

**Two warnings.** Without the stored column and the index, computing `to_tsvector` for every row on the fly took **2,473 ms** for one query: the index is mandatory, not an optimization. And a query that counts every match, like these, reads a lot of index entries. A search page doesn't need that:

| Full-text, `dragon` | Median |
|---|---|
| any 20 matches (`limit 20`, no order) | **1.2 ms** |
| the 20 **best** matches (`order by ts_rank(...) desc limit 20`) | **50 ms** |

Ranking has to score **every** matching row before it can say which are best. 17% of the table is 83,000 rows. For `hospital` it was 33 ms, for `garden` (99% of the rows) 54 ms. With real data, where most searches match far fewer rows, ranking costs much less, but a very common word will always be the slow case.

## 4. What it costs to write

The indexes are cheap to read and cost something to maintain. I inserted **100,000** descriptions into an empty table 5 times for each setup and took the median:

{{< bars title="Inserting 100,000 rows" unit=" s" >}}
plain table | 0.16
+ tsvector column | 1.55
+ tsvector column and GIN | 2.13
plain table + trigram GIN | 3.86
tsvector + GIN + trigram GIN | 5.45
{{< /bars >}}

- **Computing the `tsvector` is the biggest part** of the full-text cost: **1.4 s** for 100,000 rows, before any index. It runs the parser and the stemmer on every description. The GIN index added another **0.6 s**.
- **The trigram index cost 3.7 s** on a plain table, because every description produces about 200 trigrams. That's why it also takes 6.6 s to build.
- Both together, **5.45 s**, were about 35 times the plain table.

The stored `tsvector` also takes space: the table grew from **126 MB to 280 MB** (table plus out-of-line storage), on top of 16 MB or 96 MB for the index.

## The results

| What I measured | Result |
|---|---|
| `ILIKE '%word%'`, no index, 500k rows | **70–101 ms** |
| `ILIKE '%art%'` vs the word `art` | **406,799** vs **62,879** rows |
| Trigram index, rare word | **1.8 ms** (101 ms without) |
| Trigram index, words in 8–99% of rows | **45–79 ms** |
| Full-text, same common words | **26–45 ms** |
| Full-text, first 20 matches / best 20 | **1.2 ms** / **33–54 ms** |
| Index build time and size, full-text vs trigram | **0.7 s, 16 MB** vs **6.6 s, 96 MB** |
| Insert 100,000 rows: plain / full-text / trigram | **0.16 s / 2.13 s / 3.86 s** |

## What I'd do

- **Use full-text search for "find books about X"**: whole words, stemming, several words, phrases and ranking. It's the better default for descriptions, titles and anything people read.
- **Use a trigram index for "contains this text"**: partial matches, codes, ISBNs, names with typos (`pg_trgm` can also rank by similarity), and `ILIKE` queries you can't change.
- **Don't rely on either for very short terms or very common words.** They're slow in both, and not worth the index.
- **Search pages almost never need an exact total.** Show the first page and "more", not a count of everything (see [why COUNT(*) is slow](/tech/count-star-is-slow/)).
- **Check the language configuration.** I used `'english'`. Stemming for the wrong language gives bad matches, and the `'simple'` configuration only lowercases and splits (it kept `gardens`, `gardening` and `mysteries` as they were).
- **Budget for the writes.** If the table takes many inserts and updates, the stored `tsvector` and a GIN index are a cost on every one. See [every index has a price](/tech/index-write-cost/).

> [!NOTE] Not measured
> I didn't test a real vocabulary (my 229 words are all common, which makes both indexes look worse than on real text), documents with different lengths, weights for title vs description, typo-tolerant search with `similarity()`, `unaccent`, other languages, `GiST` indexes, updates, or `pg_trgm`'s word-similarity operators. I didn't compare with a search engine like Elasticsearch, which does more (relevance tuning, typo tolerance, facets) and has its own costs. Every number comes from one local machine with the data in memory.

## The checklist

- [ ] Do users search for words or for pieces of text, and does the query say which?
- [ ] Does the `ILIKE '%...%'` search have a trigram index, and do short terms still scan the whole table?
- [ ] Does full-text search use a stored `tsvector` column with a GIN index, not `to_tsvector` computed per row?
- [ ] Is the text search configuration the right language?
- [ ] Does the search page rank or count every match, when it only needs the first page?

Related: indexes that exist but aren't used, including `LIKE` with leading wildcards, are in [why PostgreSQL ignores your index](/tech/postgres-ignores-your-index/). The other GIN index, for JSON documents, is in [JSONB indexes and updates](/tech/jsonb-indexes-and-updates/).
