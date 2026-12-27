---
title: "InterruptedException: What Happens When You Catch It and Carry On"
date: 2026-12-27T00:02:00Z
draft: false
slug: swallowed-interrupted-exception
description: "I told a pool to shut down while its worker had four different catch blocks for InterruptedException. An empty one never stopped, restoring the flag and carrying on burned a full CPU core (1.5 million loop turns in 2 seconds), and a JVM with an ignoring worker was still running when I killed it after 6 seconds. Four of 11 blocking calls could not be woken by interrupt at all."
topics: ["java", "practices", "performance"]
tags: ["interrupt", "threads", "shutdown", "executor", "concurrency"]
related: ["completablefuture-timeouts", "graceful-shutdown-dropped-requests", "scheduled-jobs-run-late"]
tested_with: ["JDK 25"]
results:
  - value: "1.5 million turns"
    label: "loop turns in 2 s (about 1.8 s of CPU) after a catch block restored the flag and carried on"
  - value: "6 s, still running"
    label: "JVM after shutdownNow() with a worker whose catch block ignores the interrupt"
  - value: "4 of 11"
    label: "blocking calls that interrupt() could not wake (lock(), synchronized, Socket read, accept)"
---

> **TL;DR:** `InterruptedException` is how Java asks a thread to stop. Catching it and carrying on is one of the most common ways a service ends up unable to shut down. On JDK 25 I gave a worker (a loop around `Thread.sleep(50)`) four different catch blocks, then called `shutdownNow()`. (1) **Empty catch:** it **never stopped**. (2) **Restore the flag and keep looping:** it never stopped either, and it **spun at full speed**: **1.5 million turns in 2 seconds** and about **1.8 s of CPU**, because `sleep` throws immediately when the flag is set. (3) **Restore the flag and return:** stopped at once. (4) **Wrap in a `RuntimeException`:** stopped, but the error sat in a `Future` that nobody read. A `main` that returned after `shutdownNow()` on an ignoring worker was **still running after 6 s**, and a try-with-resources `ExecutorService.close()` **never returned**. And **4 of 11** blocking calls (`lock()`, `synchronized`, `java.net.Socket` reads, `accept()`) are **not woken by interrupt** at all.

Interrupt is a polite request: "please stop what you're doing". Nothing forces the thread to comply. If the code that receives the request ignores it, the request is lost, and so is the ability to stop that thread without killing the process.

## The setup

- **JDK 25**, on an 8-core machine, plain Java files, no frameworks.
- The "worker" is a task in a single-thread pool: `while (!stop) { turns++; try { Thread.sleep(50); } catch (InterruptedException e) { ... } }`. I counted loop turns and the thread's CPU time after `shutdownNow()`, which interrupts the running tasks.
- The stop flag in the loop is only for cleaning up my experiment. The point is what the pool could do without it.
- The blocking calls use loopback sockets and a few locks. Nothing touches a real network.

## 1. Four ways to write the catch block

After `shutdownNow()`, watched for 2 seconds (the same result in two runs):

| Catch block | Stopped? | Loop turns after the interrupt | Thread CPU |
|---|---|---|---|
| empty (or "log and continue") | **No** | 38 (a normal 50 ms loop) | 1 ms |
| `Thread.currentThread().interrupt();` and keep looping | **No** | **1.5 to 1.6 million** | **1.8 to 1.9 s** |
| `Thread.currentThread().interrupt(); return;` | **Yes** | 0 | 0 ms |
| `throw new RuntimeException(e)` | Yes | 0 | 0 ms (the error sits in the `Future`, nothing printed it) |

{{< bars title="CPU time used by the worker in the 2 s after shutdownNow()" unit=" ms" >}}
empty catch | 1
restore flag, keep looping | 1850
restore flag, return | 0
{{< /bars >}}

The first row is the plain mistake: the interrupt arrived, was caught, and the worker went back to what it was doing. `shutdownNow()` returned, `awaitTermination` timed out, and the thread is still there.

The second row is the surprising one, because it looks like good practice. Restoring the flag is what the guidelines say. But if the loop goes on, the next `Thread.sleep` sees the flag already set and throws **immediately**, the catch block sets the flag again, and the loop runs without waiting. A worker that was sleeping 50 ms per turn now uses a whole core. This is the retry-loop version of the bug: `while (...) { try { call(); } catch (InterruptedException e) { Thread.currentThread().interrupt(); } }`.

The third row is the right shape: restore the flag **and leave** the loop (or the method). The caller then knows the thread was interrupted, and the code doesn't try to continue the work.

The fourth row stops the loop but throws away the flag, and with `submit(...)` the exception is stored in the `Future` and never shown unless someone calls `get()`.

## 2. The program that doesn't end

Pool threads are non-daemon, so a JVM stays alive while one is running. I tested four small programs, each killed after 6 seconds if it was still running:

| Program | Result |
|---|---|
| worker with the **polite** catch block, then `shutdownNow()` | exited in **0.3 s** |
| worker with an **ignoring** catch block, then `shutdownNow()` and `main` returns | **still running at 6 s** (killed, exit code 124) |
| `try (var pool = Executors.newFixedThreadPool(2)) { ... }`, polite worker, `shutdownNow()` inside | `close()` returned in **0.3 s** |
| the same, with an **ignoring** worker | `close()` **never returned** (killed at 6 s) |

Since JDK 19 an `ExecutorService` can be closed with try-with-resources, and `close()` waits for running tasks to finish. That is a good default, until one task ignores interrupts and there is nothing to make it finish. Services show this as a deployment that "hangs on stop" until the orchestrator kills the process after its timeout.

## 3. Some blocked threads can't be interrupted at all

Even with a perfect catch block, `interrupt()` only helps if the blocking call responds to it. I blocked a thread in each call, interrupted it, and waited 1 second:

| Blocked in | Woke up? |
|---|---|
| `Thread.sleep` | yes, `InterruptedException` |
| `BlockingQueue.take()` | yes |
| `Future.get()` | yes |
| `Object.wait()` | yes |
| `Condition.await()` | yes |
| `ReentrantLock.lockInterruptibly()` | yes |
| `ReentrantLock.lock()` | **no** |
| `synchronized` on a monitor held by another thread | **no** |
| `java.net.Socket` input stream `read()` | **no** |
| `ServerSocket.accept()` | **no** |
| `SocketChannel.read()` (NIO) | yes, but the **channel is closed** by the interrupt |

The four that stayed blocked only ended when I fixed the real cause: the holder released the lock or monitor, or the socket was closed (the read and `accept` then threw `SocketException`). For code that must stop on request:

- use `lockInterruptibly()` or `tryLock(timeout)` instead of `lock()`,
- set a **read timeout** on sockets (`setSoTimeout`) and loop, checking for the stop request between reads (I didn't measure this),
- or have the shutdown code close the socket, which is how classic sockets are stopped.

## The results

| What I ran | Result |
|---|---|
| empty `catch` around `sleep`, `shutdownNow()` | **never stopped** |
| restore flag and keep looping | never stopped, **1.5 to 1.6 million turns**, 1.8 to 1.9 s CPU in 2 s |
| restore flag and `return` | stopped immediately |
| wrap in `RuntimeException` | stopped, error held in the `Future` |
| `shutdownNow()` then `main` returns, ignoring worker | JVM **still running at 6 s** |
| try-with-resources `close()` with an ignoring worker | **never returned** |
| `lock()`, `synchronized`, `Socket` read, `accept()` | **not woken** by interrupt |

## What I'd do

- **Catch `InterruptedException` only where you can act on it.** The best catch block is often none: declare `throws InterruptedException` and let it travel up.
- **If you do catch it, restore the flag and leave**: `Thread.currentThread().interrupt(); return;` (or `break` out of the loop).
- **Never restore the flag and carry on in a loop.** That's a busy loop.
- **Don't wrap it in an unchecked exception** without restoring the flag first, and make sure someone reads the `Future`'s result.
- **Use interruptible versions** (`lockInterruptibly`, `tryLock(timeout)`, timed waits), and give sockets read timeouts.
- **Test shutdown**: a test that starts the service, calls `stop`, and fails if the JVM or the pool isn't finished within a few seconds finds this class of bug.
- **Search the code for `catch (InterruptedException`** and look at what each block does next.

> [!NOTE] Not measured
> I didn't test virtual threads (their blocking calls behave differently), `Future.cancel`, Spring's task executors and their shutdown settings, `Thread.sleep` inside a `synchronized` block, file I/O, or other JDK versions. The CPU numbers come from one 8-core machine with a 2-second window, so read "a whole core" as the point and the exact milliseconds as rough. The socket results are for plain `java.net.Socket` on a platform thread, on loopback.

## The checklist

- [ ] Does every `catch (InterruptedException` block either rethrow, or restore the flag and **exit** the loop or method?
- [ ] Is there any loop that restores the flag and then goes round again?
- [ ] Is there any empty catch block, or one that only logs?
- [ ] Do background workers react to `shutdownNow()` within a few seconds, shown by a test?
- [ ] Is `ExecutorService.close()` (try-with-resources) used with tasks that might ignore interrupts?
- [ ] Are `lock()` and `synchronized` used anywhere the code must be stoppable?
- [ ] Do sockets have read timeouts, and does shutdown close them?
- [ ] Is a `RuntimeException` ever thrown from a `submit`ted task that nobody waits on?

Related: what a cancelled `Future` really interrupts is in [CompletableFuture timeouts](/tech/completablefuture-timeouts/), the other half of a clean stop is in [Graceful shutdown and dropped requests](/tech/graceful-shutdown-dropped-requests/), and the scheduler version is in [Scheduled jobs run late](/tech/scheduled-jobs-run-late/).
