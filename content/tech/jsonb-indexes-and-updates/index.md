---
title: "The GIN Index Was There, the JSONB Query Still Read the Whole Table: JSONB in PostgreSQL, Measured"
date: 2026-12-19T00:02:00Z
draft: false
slug: jsonb-indexes-and-updates
description: "I put one million books' attributes in a PostgreSQL 18 JSONB column and tried four indexes. A GIN index sped up @> queries but did nothing for ->> comparisons or number ranges, which needed expression B-tree indexes. GIN made inserts 3 times slower. Changing one key in an 8 KB document took 46 times longer than changing a normal column, and wrote about 40 times more WAL."
topics: ["databases", "performance"]
tags: ["postgresql", "jsonb", "indexes", "gin", "wal"]
related: ["postgres-ignores-your-index", "count-star-is-slow", "jackson-json-surprises", "postgres-text-search"]
tested_with: ["PostgreSQL 18"]
results:
  - value: "0 of 3"
    label: "->>, number and nested ? queries the GIN index helped"
  - value: "3×"
    label: "slower inserts with a GIN index on the JSONB column"
  - value: "46×"
    label: "slower to change one key in an 8 KB document than a normal column"
---

> **TL;DR:** I stored the attributes of **1 million books** in a PostgreSQL 18 **JSONB** column. A **GIN index** on the column only helped queries written with **`@>`** (containment). It did nothing for `attrs->>'format' = 'audiobook'`, for a number range like `(attrs->>'pages')::int > 1250`, or for `attrs->'tags' ? 'tag7'`. They all still read the whole table. Those needed an **expression B-tree index** on the exact expression, which also took a range query from **42 ms to 11 ms** and fixed a row estimate that was **14 times too high**. The GIN index made inserts **3 times slower**; the smaller `jsonb_path_ops` version made them 2 times slower. And when the document is big, an update is expensive. Changing one number in an **8 KB** document took **1,014 ms** for 10,000 rows. The same change in a normal column took **22 ms** and wrote about **40 times less WAL**.

A JSONB column is a quick way to store attributes that differ between rows, or that you don't want a migration for every time a new one appears. Querying it works right away. Then the table grows, someone adds "an index on the JSON column", and the query that was slow is still slow. Whether an index helps depends on how the query is written, much more than for a normal column.

## The setup

- **PostgreSQL 18**, local, default settings except `shared_buffers = 256MB`. Nothing else was running.
- A `books` table with **1,000,000 rows**: `id`, `title` and an `attrs` JSONB column like this:

```json
{"tags": ["tag1", "tag1"], "pages": 799, "format": "ebook", "language": "en",
 "publisher": {"city": "City 1", "name": "Publisher 1"}}
```

- `format` is `audiobook` for 1% of the books (10,000), `ebook` for 39% and `paperback` for 60%. `pages` goes from 80 to 1,279.
- For comparison, the same data in normal columns (`format text`, `pages int`, `tags text[]`, and so on).
- Each query ran 5 times in a row, timed with `\timing` in psql. I report the **median**. The data was in memory, so these are best-case numbers.

The JSONB table was **211 MB**; the same data in normal columns was **130 MB**. Every row stores the key names again (`"format"`, `"publisher"` and so on), which explains much of the difference.

## 1. No index: everything reads the whole table

| Query (no index) | Rows | Median |
|---|---|---|
| `attrs->>'format' = 'audiobook'` | 10,000 | 38 ms |
| `attrs @> '{"format":"audiobook"}'` | 10,000 | 44 ms |
| `(attrs->>'pages')::int > 1250` | 24,168 | 42 ms |
| `attrs->'tags' ? 'tag7'` | 30,270 | 42 ms |
| `attrs @> '{"tags":["tag7"]}'` | 30,270 | 58 ms |

All five were a parallel sequential scan, as expected. The first query and the second ask the same question in two different ways. Which way you write it decides which indexes it can use.

The planner was also **guessing**. It has no statistics on values inside a JSONB column, so for expressions like these it uses fixed default fractions:

| Query | Planner's estimate | Real rows |
|---|---|---|
| `attrs->>'format' = 'audiobook'` | 5,000 | 10,000 |
| `(attrs->>'pages')::int > 1250` | **333,333** | **24,168** |
| `attrs->'tags' ? 'tag7'` | 10,000 | 30,270 |

5,000 is 0.5% of the table and 333,333 is a third of it, whatever the values are. On a single-table count that doesn't matter, but when the query joins other tables, an estimate 14 times too high can lead the planner to a bad join plan.

## 2. A GIN index on the column

This is the index most people add first:

```sql
create index books_attrs_gin on books using gin (attrs);   -- 2.1 s, 29 MB
```

{{< bars title="Same 5 queries, before and after a GIN index on attrs" unit=" ms" >}}
->> 'format' = 'audiobook', no index | 38
->> 'format' = 'audiobook', GIN | 55
@> format audiobook, no index | 44
@> format audiobook, GIN | 21
@> tags tag7, no index | 58
@> tags tag7, GIN | 38
{{< /bars >}}

| Query | Plan with the GIN index | Median |
|---|---|---|
| `attrs @> '{"format":"audiobook"}'` | **Bitmap Index Scan** | **21 ms** (was 44) |
| `attrs @> '{"tags":["tag7"]}'` | **Bitmap Index Scan** | **38 ms** (was 58) |
| `attrs @> '{"publisher":{"city":"City 7"}}'` | **Bitmap Index Scan** | 33 ms |
| `attrs->>'format' = 'audiobook'` | Seq Scan | 55 ms |
| `(attrs->>'pages')::int > 1250` | Seq Scan | 51 ms |
| `attrs->'tags' ? 'tag7'` | Seq Scan | 48 ms |

(The Seq Scan timings were noisier in this round than in the first one. The plan didn't change, and that's the point.)

A GIN index on `attrs` supports a few operators **applied to `attrs` itself**: `@>`, `?`, `?|`, `?&` and the JSON path operators. It can't help with:

- **`->>` followed by `=`**: that compares a text value pulled out of the document, and the GIN index doesn't store anything that answers "text equals".
- **Number ranges**: GIN has no notion of order, so `> 1250` can't use it.
- **`?` on a nested value**: `attrs->'tags' ? 'tag7'` applies `?` to `attrs->'tags'`, not to `attrs`, so the index on `attrs` doesn't apply. The same question written as `attrs @> '{"tags":["tag7"]}'` did use it.

Even for `@>`, the index made the query only about twice as fast. `EXPLAIN ANALYZE` shows why. The index part took **4.3 ms**. The rest went into the **Bitmap Heap Scan**, which read **10,000 table pages** out of 27,028, because every audiobook was on a different page. An index can only skip the rows you don't need. When the matching rows are spread across a third of the table, PostgreSQL still has to read that third.

For `@> '{"format":"paperback"}'`, 60% of the table, the planner ignored the index and chose a sequential scan. That was the right call.

## 3. `jsonb_path_ops`: smaller, faster, fewer operators

GIN has a second operator class for JSONB:

```sql
create index books_attrs_path on books using gin (attrs jsonb_path_ops);   -- 0.57 s, 22 MB
```

| Query | `jsonb_ops` (default) | `jsonb_path_ops` |
|---|---|---|
| Build time | 2.1 s | **0.57 s** |
| Size | 29 MB | **22 MB** |
| `@>` format audiobook | 21 ms | **14 ms** |
| `@>` tags tag7 | 38 ms | **28 ms** |
| `@>` publisher city | 33 ms | **26 ms** |

The index part of the audiobook query dropped from 4.3 ms to **0.7 ms**. The default class stores keys and values as separate entries, so it has to combine the entries for `"format"` and for `"audiobook"`. `jsonb_path_ops` stores one hash for each **path plus value**, so `format = audiobook` is a single entry.

The cost, according to the PostgreSQL documentation, is that `jsonb_path_ops` only supports `@>` and the JSON path operators (`@?`, `@@`), not the key-exists operators `?`, `?|` and `?&`. If your queries are all `@>`, it's the better choice.

## 4. Expression B-tree indexes: index the exact expression

For the `->>` and number queries, index the expression exactly as the query writes it:

```sql
create index books_format on books ((attrs->>'format'));           -- 0.27 s, 6.9 MB
create index books_pages  on books (((attrs->>'pages')::int));     -- 0.24 s, 7.2 MB
analyze books;
```

| Query | Before | With expression index |
|---|---|---|
| `attrs->>'format' = 'audiobook'` | 38 ms | **12.5 ms** |
| `(attrs->>'pages')::int > 1250` | 42 ms | **10.9 ms** |
| `attrs @> '{"format":"audiobook"}'` | 44 ms | 45 ms (Seq Scan) |

Each B-tree is about **a quarter of the size** of the GIN index, and it handles ranges. But it only matches that expression, written the same way. `attrs @> '{"format":"audiobook"}'` asks the same question and still read the whole table.

There's a second benefit: **ANALYZE collects statistics on indexed expressions**. After it ran, the estimates became 8,967 (real: 10,000) and 25,187 (real: 24,168), instead of 5,000 and 333,333.

## 5. What the indexes cost on insert

Inserting 200,000 rows into an empty copy of the table, with no other indexes (not even a primary key), 5 runs each:

{{< bars title="Inserting 200,000 rows, by index on attrs" unit=" ms" >}}
no index | 1155
2 expression B-trees | 1654
GIN jsonb_path_ops | 2258
GIN jsonb_ops | 3514
{{< /bars >}}

The default GIN index made inserts **3 times slower**. A GIN index adds one entry for every key and value in the document, while each B-tree adds one entry per row. For a table that gets a lot of writes, that's a reason to index only the expressions you actually query.

## 6. Updating one key rewrites the whole document

JSONB values are stored as a whole. `jsonb_set` doesn't change the stored value in place: it builds a new document, and PostgreSQL writes all of it again. For small documents, that barely matters. For big ones, it does.

I made three tables with 10,000 rows each, and incremented `pages` in every row:

- **Small JSONB**: `{"format", "pages", "language"}`, 68 bytes per document.
- **Big JSONB**: the same plus an 8,000-character `description`, **8,087 bytes** per document. Values this big are moved out of the row into PostgreSQL's TOAST storage.
- **Columns**: `pages int` plus the same description in a `text` column.

```sql
update upd_big  set attrs = jsonb_set(attrs, '{pages}', to_jsonb((attrs->>'pages')::int + 1));
update upd_cols set pages = pages + 1;
```

| Table | WAL written (3 runs) | Time (3 runs) |
|---|---|---|
| Small JSONB | 2.8–3.1 MB | (not timed) |
| Columns, with an 8 KB text column | **2.3–4.0 MB** | **21–23 ms** |
| Big JSONB, 8 KB document | **93–131 MB** | **1,014–1,026 ms** |

Changing one number in the 8 KB document took about **46 times longer** and wrote around **40 times more WAL** than changing the column. That WAL goes to replicas and backups too. With normal columns, PostgreSQL left the unchanged description in TOAST and only wrote the new row. With JSONB, the description was part of the value that changed, so all 8 KB was written again.

The old versions stay on disk until VACUUM removes them. After six full updates of each table, the big JSONB table had grown from **82 MB to 568 MB**, and the columns table from 81 MB to 85 MB.

> [!NOTE] Size matters more than the type
> The small JSONB documents wrote about as much WAL as the column update. The problem isn't JSONB itself. It's a big value that changes often, like a document holding both a description that rarely changes and a counter that changes all the time. Keep the parts that change often in their own columns.

## The results

| What I measured | Result |
|---|---|
| Table size, JSONB vs normal columns | **211 MB** vs **130 MB** |
| GIN on `attrs`: `->>`, number range, nested `?` | **still Seq Scan** |
| GIN on `attrs`: `@>` audiobook | 44 → **21 ms** |
| `jsonb_path_ops`: same query, index size | **14 ms**, 22 MB (vs 29 MB) |
| Expression B-tree: `pages > 1250` | 42 → **10.9 ms** |
| Estimate for `pages > 1250`, before and after expression index | **333,333 → 25,187** (real 24,168) |
| Insert 200k rows: no index / GIN default | **1,155 ms / 3,514 ms** |
| Update one key, 8 KB JSONB vs column | **1,014 ms** vs **22 ms**, ~40× the WAL |

## What I'd do

- **Look at how the query is written before choosing the index.** `->>` with `=`, `<` or `>` needs an expression B-tree on that exact expression. `@>` needs GIN.
- **Pick one style for the code and stick to it.** If half the queries use `->>` and half use `@>`, you need both kinds of index.
- **Use `jsonb_path_ops` if all you need is `@>`**. It's smaller, faster to build, faster to query and cheaper on insert than the default.
- **Don't add a GIN index "just in case"** on a table with many writes. It tripled insert time here.
- **Move fields you filter or sort on into real columns** once they turn out to matter. You get statistics, normal indexes, smaller rows and simpler queries.
- **Keep big, rarely changing data apart from small, often changing data.** Don't put a counter or a status in the same JSONB document as a long description.

> [!NOTE] Not measured
> I didn't test the JSON path operators (`@?`, `@@`), a partial GIN index, `fastupdate` and `gin_pending_list_limit` settings, compressed TOAST values, Hibernate's JSON mapping, or a table that doesn't fit in memory. The 8 KB description was made of MD5 hex strings, which PostgreSQL didn't compress; text that compresses well would make the big-document numbers smaller.

## The checklist

- [ ] For each JSONB query, does an index exist for the **exact** operator and expression it uses?
- [ ] Does `EXPLAIN` show an index, or still a `Seq Scan`?
- [ ] Are fields used in ranges or `ORDER BY` covered by an expression B-tree (with a cast for numbers)?
- [ ] Would `jsonb_path_ops` be enough instead of the default GIN class?
- [ ] Do frequently updated values live in big JSONB documents?

Related: the other ways an index gets skipped are in [why PostgreSQL ignores your index](/tech/postgres-ignores-your-index/). And for the JSON on the Java side, see [Jackson surprises](/tech/jackson-json-surprises/).
