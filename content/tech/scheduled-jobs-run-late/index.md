---
title: "Your @Scheduled Jobs Run Late, Twice, or Never: Spring's One-Thread Scheduler, Measured"
date: 2026-12-12T00:03:00Z
draft: false
slug: scheduled-jobs-run-late
description: "A 25-second report job made a 1-second heartbeat run 24 seconds late, then fire 19 times in a row to catch up, while a cron job skipped its run entirely. All because Spring's default scheduler has one thread. I measured the defaults, a bigger pool, virtual threads (where a job overlapped itself 3 times), a plain ScheduledExecutorService that silently stopped forever, and what happens to a running job at shutdown."
topics: ["java", "practices"]
tags: ["spring", "scheduling", "concurrency", "virtual-threads", "shutdown"]
related: ["second-instance-surprises", "virtual-threads-surprises", "logs-you-never-got", "async-unbounded-queue", "swallowed-interrupted-exception"]
tested_with: ["JDK 25", "Spring Boot 3.5"]
results:
  - value: "24 s"
    label: "late, for a 1-second heartbeat"
  - value: "19"
    label: "catch-up runs back to back"
  - value: "1"
    label: "thread in the default scheduler"
---

> **TL;DR:** Spring Boot's default scheduler for `@Scheduled` has **one thread**. With a 25-second report job on it, a **1-second heartbeat ran 24 seconds late**, then fired **19 times back to back** to catch up; a 5-second cache refresh ran 20 seconds late; a **cron job skipped** its slot entirely. `spring.task.scheduling.pool.size=5` fixed all of it. With **virtual threads** enabled, Spring uses a different scheduler, and a fixed-rate job that took longer than its period **ran 3 copies of itself at once**. A failing job keeps running under `@Scheduled`, but the same job on a plain **`ScheduledExecutorService` stopped after its first exception, forever, without a single log line**. And at shutdown, Spring waits for a running job for up to **30 seconds**, then interrupts it, and may even **start a queued job** just to interrupt it.

Most Spring Boot services have a few `@Scheduled` methods: refresh a cache, clean up expired rows, send a heartbeat, generate a nightly report. They're easy to add, and they mostly work, so nobody looks at **when** they actually run.

I wanted to see what happens when one of them is slow. So I built an app with five ordinary jobs and recorded, for every run, when it **should** have started and when it **did**.

## The setup

- **Spring Boot 3.5**, JDK 25, `@EnableScheduling`, no other scheduling configuration.
- Five jobs:

```java
@Scheduled(fixedRate = 1000)                         void heartbeat()    { ... }   // instant
@Scheduled(fixedRate = 5000)                         void cacheRefresh() { ... }   // 200 ms
@Scheduled(cron = "*/10 * * * * *")                  void cleanup()      { ... }   // 100 ms
@Scheduled(initialDelay = 5000, fixedDelay = 30000)  void report()       { ... }   // 12 s, in 10 steps
@Scheduled(fixedRate = 2000)                         void flaky()        { ... }   // throws on its 3rd run
```

- Each run records its start time and thread. The app runs for 45 to 60 seconds per setup.

## One slow job delays all the others

With the defaults, the report started at 6.0 seconds and finished at 18.1 seconds. Meanwhile:

```
report        6.0 s - 18.1 s on scheduling-1

heartbeat     latest run 11.0 s late | longest gap 12.0 s | 8 runs <100 ms after the previous one
cacheRefresh  latest run  7.2 s late | longest gap 12.2 s
cleanup       one run 3.6 s late
all on thread: scheduling-1
```

Every job ran on **`scheduling-1`**. Spring Boot's auto-configured `ThreadPoolTaskScheduler` has a pool size of **1** by default. While the report ran, nothing else could. The heartbeat, which is supposed to run every second, didn't run for 12 seconds. A cache that should be at most 5 seconds old was 12 seconds old.

Nothing logs this. There's no warning that a job is late; the jobs just run when the thread is free. If your heartbeat feeds a "service is alive" check, it would have looked dead for 12 seconds while the app was perfectly fine.

## How each kind of job catches up

I made the report take 25 seconds, so it would cover more of the other jobs' runs:

```
report        6.0 s - 31.0 s

heartbeat     latest run 24.1 s late | 19 runs <100 ms after the previous one | 60 runs in 60 s
cacheRefresh  latest run 20.3 s late | 13 runs in 60 s
cleanup       5 runs in 6 ten-second slots (one skipped), one run 7.8 s late
```

The three kinds of schedule behaved differently once the thread was free again:

- **`fixedRate`** jobs **catch up**. The heartbeat's schedule is "every 1,000 ms from the first run", and it had missed 24 of them. So it ran them all as fast as it could: **19 runs within 100 ms of each other**, and by the end it had exactly 60 runs in 60 seconds. The cache refresh did the same, back to back.
- **`cron`** jobs **skip**. The next run is calculated from the clock when the previous one ends, so a slot that passed while the job couldn't run is simply gone: 5 runs in 6 slots.
- **`fixedDelay`** jobs (the report) just start the next delay when the run ends, so they drift but never burst.

Catching up sounds harmless for a heartbeat. For a job that calls another service or sends emails every minute, 19 calls in a burst after a delay is exactly the kind of traffic that causes trouble elsewhere.

## The fix: more than one thread

```properties
spring.task.scheduling.pool.size=5
```

```
report        5.7 s - 17.8 s on scheduling-2

heartbeat     latest run 0.0 s late | longest gap 1.0 s
cacheRefresh  latest run 0.0 s late | longest gap 5.0 s
cleanup       5 of 5 slots, 0.0 s late
threads: scheduling-1, scheduling-2, scheduling-3, ...
```

Every job on time. A pool of 5 doesn't make the problem impossible (five slow jobs at once would block it again), but it covers the usual case of one long job among a few short ones. For jobs you know are long, like reports and exports, a separate executor keeps them from competing with the small ones at all.

A pool keeps one important guarantee: a job never runs **concurrently with itself**. I added a job scheduled every 1 second that takes 2.5 seconds:

```
pool.size=5, fixedRate=1000, job takes 2.5 s:   9 runs in 20 s, at most 1 running at a time
```

## Virtual threads: the job runs three times at once

Spring Boot 3.2+ can run everything on virtual threads with `spring.threads.virtual.enabled=true`. For scheduling, that switches to a **different scheduler**: `SimpleAsyncTaskScheduler`, which starts each run on a new virtual thread instead of using a pool.

The good part: no job waits for another one. The report ran, and every other job was on time. But the same slow job:

```
virtual threads, fixedRate=1000, job takes 2.5 s:   21 runs in 20 s, up to 3 running at the same time, on 21 threads
```

With a pool, a run that's still busy delays the next one. With virtual threads, the next run **starts anyway**, on its own thread, while the previous one is still going. A job that takes 2.5 seconds every 1 second had **three copies running at once**.

That's fine for a heartbeat. It's not fine for a job that picks "unprocessed orders" from a table, sends the daily summary email, or assumes that it's the only one touching some state. Turning on virtual threads for better request handling also changes the concurrency of every `@Scheduled` job in the app. If a job must not overlap, guard it explicitly (an `AtomicBoolean`, a lock, or a database row lock if there's more than one instance), or use `fixedDelay`, which waits for the run to finish before scheduling the next one.

## A failing job: Spring keeps going, a plain executor stops forever

The `flaky` job throws an exception on its third run. I also ran the same job on a plain `ScheduledExecutorService`, the way it's often written outside Spring, or in older code:

```java
ses.scheduleAtFixedRate(() -> {
    if (++runs == 3) throw new IllegalStateException("supplier feed unavailable");
}, 0, 2, TimeUnit.SECONDS);
```

```
after 45 seconds:
  @Scheduled(fixedRate = 2000)            23 runs   1 ERROR logged ("Unexpected error occurred in scheduled task")
  ScheduledExecutorService, every 2 s      3 runs   0 log lines
```

Spring's scheduler wraps each run in an error handler that logs the exception, and the next run happens as usual.

The plain executor did what its Javadoc says, which almost nobody remembers: when a run throws, **"Subsequent executions are suppressed."** The exception is stored in a `Future` that nobody reads. So the job ran three times, failed once, and then **never ran again**, with nothing in the logs. The app looked healthy; the feed just stopped updating.

The fix is a `try`/`catch` around the whole body of any task given to `scheduleAtFixedRate` or `scheduleWithFixedDelay`. Or use Spring's scheduler, which does it for you.

## Shutdown: wait, interrupt, and a surprise

What happens to the report if the app is stopped (SIGTERM, a normal deploy) while it's running? I stopped it during step 3 of 10:

```
defaults, 12 s report:     stop took 8.4 s   report: steps 1-10, end   (finished)
                           then: cleanup started during shutdown, and was interrupted
defaults, 60 s report:     stop took 30.1 s  report: steps 1-6         (interrupted)
await-termination-period=3s:  stop took 3.1 s   report: steps 1-5      (cut off)
virtual threads, 12 s report: stop took 8.4 s   report: steps 1-10, end (finished)
```

With the defaults, Spring **waited** for the running report, which surprised me. The scheduler takes part in the application context's shutdown, and the context waits for it, up to the default per-phase timeout of **30 seconds**. With a 60-second report, the log said so, and then the job was interrupted:

```
Shutdown phase 1073741823 ends with 1 bean still running after timeout of 30000ms: [taskScheduler]
java.lang.RuntimeException: interrupted
Caused by: java.lang.InterruptedException: sleep interrupted
```

The surprise was in the first run. The cleanup job's 10-second slot had passed while the report was running, so it was **waiting in the queue** for the single thread. The moment the report finished, during shutdown, the cleanup job **started**, and was **interrupted** a few milliseconds later. A job started during shutdown, only to be killed halfway through.

Setting `spring.task.scheduling.shutdown.await-termination-period=3s` made it worse for the report: the app stopped after 3 seconds and the report stopped at step 5 of 10, with only a WARN: `Timed out while waiting for executor 'taskScheduler' to terminate`. No error from the job itself.

Two practical points:

- **Kubernetes** gives a pod 30 seconds by default between SIGTERM and killing it. Spring's 30-second wait fits in that exactly, with nothing to spare. A job that needs longer will be cut off one way or the other.
- So any job longer than a few seconds should be able to **stop halfway and start again**: process in batches, commit as it goes, and record its progress, rather than doing 10 minutes of work in one transaction that's lost if the pod is replaced.

## Summary

```
                               default (1 thread)       pool.size=5         virtual threads
one slow job                   delays all others        others on time      others on time
fixedRate after a delay        bursts to catch up       on time             on time
cron after a delay             skips the slot           on time             on time
job longer than its period     never overlaps           never overlaps      overlaps (3 at once)
running job at shutdown        waits up to 30 s         (not tested)        waited (12 s job)
```

## The checklist

- [ ] `spring.task.scheduling.pool.size` is set above 1 if there's more than one `@Scheduled` job
- [ ] Long jobs (reports, exports, backfills) run on their own executor, not the shared scheduler
- [ ] You know which jobs are `fixedRate` (they catch up in bursts) and which are `cron` (they skip)
- [ ] With `spring.threads.virtual.enabled=true`, jobs that must not overlap are guarded explicitly
- [ ] Every task on a plain `ScheduledExecutorService` has a `try`/`catch` around its whole body
- [ ] Each important job records when it last **succeeded**, with an alert if that's too long ago
- [ ] Long jobs can be interrupted and resumed; they fit in the shutdown grace period, or don't need to
