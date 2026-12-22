---
title: "A Job Queue in a PostgreSQL Table: 944 Duplicate Runs, 8 Workers Slower Than 1, and SKIP LOCKED"
date: 2026-12-16T00:02:00Z
draft: false
slug: postgres-job-queue-skip-locked
description: "I ran 1,000 jobs through a PostgreSQL table with 8 workers, four ways. Select-then-update ran 944 jobs twice. FOR UPDATE ran each job once, but took 13.6 s, slower than one worker would. FOR UPDATE SKIP LOCKED took 1.6 s with no duplicates. Then a worker died mid-job: holding the lock put the job back automatically, a 'running' status left it stuck, and a sweep for stuck jobs ran a slow job twice."
topics: ["databases", "practices"]
tags: ["postgresql", "skip-locked", "job-queue", "locking", "concurrency"]
related: ["deadlocks-update-order", "long-transactions-block-vacuum", "double-click-two-orders", "postgres-sequence-gaps"]
tested_with: ["JDK 25", "PostgreSQL 18", "pgjdbc 42.7"]
results:
  - value: "944"
    label: "jobs run twice with select, then update"
  - value: "13.6 s"
    label: "for 8 workers with FOR UPDATE, vs 10 s for one"
  - value: "1.6 s"
    label: "with SKIP LOCKED, no duplicates"
---

> **TL;DR:** A table of jobs with a `status` column is one of the most common queues in backend code. I ran **1,000 jobs** of **10 ms** each through PostgreSQL 18 with **8 workers**, four ways. **Select a pending job, then update it** ran **944 jobs twice**. **`SELECT ... FOR UPDATE`** ran each job once but took **13.6 s**, slower than the **10 s** a **single** worker would need, because the workers took turns. **`FOR UPDATE SKIP LOCKED`** took **1.6 s** with **no duplicates**. Then I killed a worker's connection mid-job: if the worker **held the lock while working**, the job went **back to pending** by itself; if it had **marked the job "running" and committed**, the job stayed **stuck**. The usual fix, a sweep that resets old "running" jobs, then **ran a slow job twice**.

Sending emails, generating reports, calling another service after an order: when the work is too slow for the request, it often goes into a table, and a few workers pick it up. No message broker to run, and the job is saved in the same transaction as the order. The tricky part is how a worker takes a job.

## The setup

- **PostgreSQL 18**, **JDK 25**, plain JDBC with **pgjdbc 42.7**, one connection per worker.
- A `jobs` table with `id`, `status` (`pending`, `running`, `done`) and an index on `(status, id)`.
- **1,000 jobs**, **8 workers**, each job takes **10 ms** (a sleep), then records which worker ran it in a log table.
- One worker alone would need **10 s**. Eight, perfectly shared, about 1.25 s.

The four ways to take a job:

| Version | How a worker takes a job |
|---|---|
| **1. Select, then update** | `select id ... where status = 'pending' limit 1`, then `update ... set status = 'running'`, commit, work |
| **2. FOR UPDATE** | `select ... limit 1 for update`, work while holding the lock, mark it done, commit |
| **3. SKIP LOCKED, lock while working** | `select ... limit 1 for update skip locked`, work while holding the lock, mark it done, commit |
| **4. SKIP LOCKED, claim and commit** | one `update ... set status = 'running' where id = (select ... for update skip locked) returning id`, commit, then work outside the transaction |

## The results

| Version | Time | Jobs per second | Runs | **Jobs run twice or more** |
|---|---:|---:|---:|---:|
| 1. Select, then update | 3.3 s | 299 | 1,944 | **944** |
| 2. FOR UPDATE | **13.6 s** | **73** | 1,000 | 0 |
| 3. SKIP LOCKED, lock while working | **1.6 s** | **612** | 1,000 | 0 |
| 4. SKIP LOCKED, claim and commit | **1.6 s** | **613** | 1,000 | 0 |

{{< bars title="Time for 1,000 jobs with 8 workers (one worker alone: 10 s)" unit=" s" >}}
select, then update (944 duplicates) | 3.3
for update | 13.6
skip locked, lock while working | 1.6
skip locked, claim and commit | 1.6
{{< /bars >}}

Every version finished all 1,000 jobs, so a test that only checks "all jobs are done" passes for all four.

## 1. Select, then update: almost every job ran twice

Between one worker's `select` and its `update`, the other workers ran the same `select` and saw the same pending job. Nothing stops them: a plain `select` takes no lock, and the `update ... where id = ?` succeeds for each of them. **944 of 1,000 jobs ran at least twice**: 944 customers would get the same email twice.

Adding `and status = 'pending'` to the update and checking the row count would catch most of it, but then the losing workers have to try again, and it's easy to forget. This is the same "check first, then act" problem I measured [with a double-clicked order button](/tech/double-click-two-orders/).

## 2. FOR UPDATE: correct, and slower than one worker

`FOR UPDATE` locks the row it returns, so no job ran twice. But all 8 workers ask for the same row: the first pending one. Seven of them wait for the first worker's lock. When it commits, that row is no longer pending, so PostgreSQL moves the waiting workers on to the next row, where one wins and the others wait again.

The workers take turns, one job at a time, plus the cost of waking up and checking again: **13.6 s**, **36% slower** than one worker on its own. Adding workers to make it faster makes it slower.

## 3 and 4. SKIP LOCKED: every worker gets a different job

`SKIP LOCKED` tells PostgreSQL to skip rows another transaction has locked, instead of waiting for them. Each worker gets the first pending job **nobody else is working on**:

```sql
select id from jobs
where status = 'pending'
order by id
limit 1
for update skip locked;
```

**1.6 s**, close to the 1.25 s that perfect sharing would give, with each job run exactly once. Both versions using it were equally fast. The difference between them only shows up when something goes wrong.

One consequence: jobs no longer run in strict order. Job 9 can finish before job 8. That's fine for emails, and not for anything where order matters.

## When a worker dies mid-job

I took a job, then killed the worker's connection with `pg_terminate_backend`, the way a crashed or restarted worker would disappear:

| Version | What happened to the job |
|---|---|
| **3. Lock while working** | Transaction rolled back, the job is **pending again**, and the next worker picks it up |
| **4. Claim and commit** | Status stays **`running`**, **forever**: no worker will ever take it again |

Holding the lock while working is self-healing: the database knows the connection is gone and releases everything. Once version 4 commits "running", the database has no idea whether anyone is still working on it.

The usual fix for version 4 is a sweep: every so often, reset jobs that have been "running" for too long. I set it to **2 seconds** and ran a job that takes **3 seconds**:

| Step | Result |
|---|---|
| Worker A claims job 1 and starts working | `running` |
| After 2.1 s, the sweep resets old "running" jobs | **1 job reset** |
| Worker B takes the next job | **job 1**, still running in worker A |
| Both finish | **job 1 ran 2 times** |

A sweep can't tell a dead worker from a slow one. The timeout has to be longer than the slowest job, which means a crashed worker's jobs wait that long, and the job itself has to be safe to run twice.

## So which one?

Both SKIP LOCKED versions are good, with different costs:

| | Lock while working | Claim and commit |
|---|---|---|
| Worker crashes | Job goes back by itself | Stuck until a sweep resets it |
| Slow job | Fine | A sweep with a short timeout runs it twice |
| Database connections | One per running job, for the whole job | Only while claiming and finishing |
| Transaction length | As long as the job | Milliseconds |

Holding the lock is simplest for short jobs. For long ones (minutes), it means a database connection and an open transaction per running job: the connection pool has to be big enough, and long open transactions stop vacuum from cleaning up, as I measured [with one idle transaction growing a table to 166 MB](/tech/long-transactions-block-vacuum/). For those, claim and commit, with a sweep timeout well above the slowest job and work that's safe to repeat, fits better.

> [!NOTE] Not measured
> I used one connection per worker and a fixed 10 ms of work. I didn't measure how the table and its index grow from all the status updates, workers polling an empty table, `LISTEN/NOTIFY` to wake workers instead of polling, or retries and failed jobs. Queue libraries for PostgreSQL handle many of these; it's worth checking which way of taking a job they use.

## The checklist

- [ ] Taking a job is one locked step (`FOR UPDATE SKIP LOCKED`), not a select followed by an update
- [ ] Not plain `FOR UPDATE`: workers end up taking turns
- [ ] A test runs several workers at once and checks that **no job ran twice**, not just that all are done
- [ ] Jobs that must run in order aren't processed by several workers this way
- [ ] If the lock is held while working: jobs are short, and the pool has a connection for each worker
- [ ] If jobs are claimed and committed: a sweep resets stuck jobs, with a timeout longer than the slowest job
- [ ] Jobs are safe to run twice, because a sweep or a retry will eventually do it
