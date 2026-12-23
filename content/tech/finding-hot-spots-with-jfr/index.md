---
title: "Java Flight Recorder Found 3 of My 4 Hot Spots, and Recorded My Secrets"
date: 2026-12-15T00:02:00Z
draft: false
slug: finding-hot-spots-with-jfr
description: "I planted four performance problems in a small Java service and looked for them with Java Flight Recorder and the jfr tool that comes with the JDK. Fixing what it found cut CPU per request from 46 µs to 14 µs. Lock contention only showed up after changing a threshold, the 2 ms 'database' wait never showed up in the CPU profile, the overhead was within run-to-run noise, and every recording contained my environment variables and command-line arguments in plain text."
topics: ["java", "performance"]
tags: ["jfr", "profiling", "jvm", "observability", "security"]
related: ["reading-thread-dumps", "secrets-in-logs", "regex-catastrophic-backtracking", "choosing-a-garbage-collector", "exception-cost", "counters-under-contention", "logging-costs"]
tested_with: ["JDK 25"]
results:
  - value: "46 µs → 14 µs"
    label: "CPU per request after fixing what JFR found"
  - value: "within noise"
    label: "JFR's overhead, default and profile settings"
  - value: "4 of 4"
    label: "fake secrets found in plain text in a recording"
---

> **TL;DR:** I wrote a small order-handling loop with four planted problems: a regex compiled on every call, debug log messages built even though debug logging was off, a shared formatter behind a lock, and exceptions used for control flow. Then I looked for them with **Java Flight Recorder** and the `jfr` command that ships with the JDK. `jfr view hot-methods` showed the symptoms (string building, regex compilation) but not my code; grouping the samples by the **first application frame** pointed at the two biggest problems (68% and 27% of samples). `jfr view exception-count` found **1.3 million exceptions** in 15 seconds. The lock showed **nothing** until I lowered a threshold, and then 20,979 waits. The fixes cut CPU per request from **41–48 µs to 14–16 µs**. The 2 ms "database" call, most of each request's time, **never appeared** in the CPU profile. JFR's overhead was **within run-to-run noise**. And every recording contained my **environment variables, system properties and command-line arguments in plain text**, including four fake secrets I'd planted to check.

When a Java service uses more CPU than it should, the first question is "where?". Java Flight Recorder (JFR) is built into the JVM, free, and meant to run in production. I'd used it through GUIs before, but not much from the command line, and I'd never checked how much of what's wrong it actually shows. So I built something with known problems and looked for them.

## The setup

- **JDK 25** on an 8-core laptop. No framework: a plain Java program, so the profile only contains my code and the JDK.
- 128 threads each run a loop of "requests". Each request handles an order with 20 lines, and for each line:
  1. **Validates an ISBN** with `String.matches(regex)`, which compiles the regex on every call.
  2. **Parses the quantity** with `Integer.parseInt`, and catches `NumberFormatException` for the 10% of lines where it's a word, like `"two"`.
  3. **Logs a debug message**: `log.fine("line " + line + " of order " + order)`, with the logger at `INFO`, so nothing is ever written.
- Then it **formats a timestamp** with a `SimpleDateFormat` shared by all threads, behind `synchronized`, and **waits 2 ms** for "the database" (`Thread.sleep`).
- I measured **CPU time per request** (process CPU time ÷ requests) rather than throughput: with a 2 ms wait in every request, throughput was about 50,000 requests per second with or without the problems.

## 1. Recording

Starting the app with a recording:

```bash
java -XX:StartFlightRecording=filename=orders.jfr,settings=profile -cp classes OrderApp
```

Or on a JVM that's already running, with no restart:

```bash
jcmd <pid> JFR.start name=live duration=5s settings=profile filename=live.jfr
```

Both worked. The 5-second recording from `jcmd` had 308 CPU samples. `settings=default` is the low-overhead configuration meant to run all the time; `settings=profile` collects more detail, such as sampling more often. A 15-second recording took about **3.3–3.8 MB** with either setting.

## 2. `hot-methods`: the symptoms, not the cause

JDK 21 and later can summarize a recording directly with `jfr view`:

```bash
jfr view hot-methods orders.jfr
```

```text
                          Java Methods that Execute the Most

Method                                                                     Samples Percent
-------------------------------------------------------------------------- ------- -------
java.lang.String.valueOf(Object)                                               179  18.68%
jdk.internal.misc.Unsafe.allocateUninitializedArray(Class, int)                127  13.26%
java.lang.AbstractStringBuilder.append(String)                                  81   8.46%
java.util.AbstractCollection.toString()                                         69   7.20%
java.lang.AbstractStringBuilder.needsNewBuffer(byte[], byte, int, byte)         61   6.37%
java.util.regex.Pattern$BmpCharProperty.match(Matcher, int, CharSequence)       50   5.22%
java.util.regex.Pattern.sequence(Pattern$Node)                                  49   5.11%
OrderApp.handle(OrderApp$Order)                                                 38   3.97%
...
java.util.regex.Pattern.compile()                                               21   2.19%
```

This lists the method **at the top of the stack** in each sample. It's a strong hint: over half the samples were building strings (`valueOf`, `append`, `toString`, new arrays), and several more were compiling regexes (`Pattern.compile`, `sequence`, `closure`). But my own code only appears once, at 4%. In a real app with frameworks, the top frames would be even further from anything you wrote.

What I wanted was "which of **my** methods is this CPU spent in?". `jfr print --json` gives every sample with its stack, and a short script can group them by the **first frame from my own code**:

```bash
jfr print --json --events jdk.ExecutionSample --stack-depth 20 orders.jfr > samples.json
```

```text
samples 958
  647  67.5%  handle       <- building the debug log messages
  258  26.9%  validIsbn    <- String.matches compiling the regex
   31   3.2%  stamp
   18   1.9%  quantity
```

That pointed straight at the two biggest problems. Two thirds of the CPU went into **log messages that were never written**: `"line " + line + " of order " + order` runs before `log.fine` is even called, including `toString()` on the whole order and its 20 lines, for every line. A quarter went into `String.matches`, which compiles the pattern every time.

## 3. Exceptions: one counter, one sampled view

```bash
jfr view exception-count orders.jfr
```

```text
Exceptions Thrown: 1,332,253
```

**1.3 million exceptions in 15 seconds**, about 89,000 per second, all of them caught and never logged. That counter is collected cheaply in every recording. The per-site view had far fewer events (4,383 `NumberFormatException`s from `Integer.parseInt`) because individual exception events are recorded at a much lower rate, but it was enough to find where they came from.

## 4. The lock: invisible by default

```bash
jfr view contention-by-site orders.jfr
```

```text
No events found for 'Contention by Site'.
```

128 threads shared one `synchronized` formatter, and JFR said there was no contention. The reason is a **threshold**: JFR only records a wait for a lock (`jdk.JavaMonitorEnter`) if it lasts longer than 20 ms with the default settings, or 10 ms with `profile`. Most waits here were shorter than that. Lowering the threshold for one recording:

```bash
java "-XX:StartFlightRecording=filename=orders.jfr,settings=profile,jdk.JavaMonitorEnter#threshold=0ms" ...
```

```text
                         Contention by Site

StackTrace              Count      Avg.     Max.
---------------------- ------ --------- --------
OrderApp.stamp()       20,979  0.620 ms  43.2 ms
```

21,000 waits in 15 seconds, up to 43 ms each. Many short waits can add up to a real problem without a single one crossing the threshold. The same thresholds apply to other "wait" events, like file and socket reads.

## 5. What a CPU profile can't show

Each request spent about **2 ms** in the simulated database call and about **0.05 ms** on the CPU. In a CPU profile, the 2 ms doesn't exist: execution samples only record threads that are running Java code, and a thread waiting for the database isn't. If this were a real service and the question were "why are requests slow?", the hot methods would point at the wrong 2% of the time.

For waiting, JFR has other events (socket reads, file reads, lock waits, sleeps), each with its own threshold, and `jfr view latencies-by-type` summarizes them. But they only cover waits longer than the threshold, and only waits the JVM can see.

## 6. Fixing what it found

| Problem JFR pointed at | Fix |
|---|---|
| Debug messages built while debug was off | `if (log.isLoggable(Level.FINE))` around it (or a logger with `{}` placeholders, given the line and order themselves, not a string built from them) |
| `String.matches` compiling the regex each time | A `static final Pattern`, compiled once |
| `NumberFormatException` for non-numeric quantities | Check the characters before parsing |
| `synchronized` `SimpleDateFormat` | The thread-safe `DateTimeFormatter`, no lock |

| | CPU per request | JFR samples in Java code | Exceptions in 15 s | Lock waits from my code |
|---|---:|---:|---:|---:|
| Before | **41–48 µs** | 958 | 1,332,253 | 20,979 |
| After | **14–16 µs** | 59 | **0** | **0** |

{{< bars title="CPU time per request" unit=" µs" note="Same throughput, about 50,000 requests/s, limited by the 2 ms wait in each request." >}}
before | 46
*after the fixes | 14
{{< /bars >}}

About **a third of the CPU** for the same work. Throughput didn't change, because the 2 ms wait was the limit. In production, the difference would show up as fewer cores needed, or as headroom when traffic grows.

## 7. What it costs to leave it on

Three 15-second runs of each, CPU per request:

| JFR | Run 1 | Run 2 | Run 3 |
|---|---:|---:|---:|
| Off | 45.9 µs | 46.0 µs | 48.4 µs |
| `settings=default` | 42.3 µs | 42.4 µs | 43.3 µs |
| `settings=profile` | 42.6 µs | 46.4 µs | 47.2 µs |

No measurable difference: the variation between runs was larger than any effect of JFR, and the default settings even had the lowest numbers. That's consistent with JFR being designed to run in production all the time. It's not proof that it's free for every app: event-heavy settings (like the lock threshold at 0 ms) record far more events, and I didn't measure those runs separately.

## 8. The recording contains your secrets

`jfr summary` lists every event type in a recording. Besides the samples, mine had **53 environment variables**, **19 system properties**, and **694 operating system process** events. To see what that means, I started the app with four **fake** secrets:

```bash
FAKE_DB_PASSWORD=not-a-real-secret-111 FAKE_API_TOKEN=not-a-real-secret-222 \
java -Dfake.db.password=not-a-real-secret-333 -XX:StartFlightRecording=filename=secrets.jfr \
     -cp classes OrderApp --api-key=not-a-real-secret-444
```

| Where the fake secret was | In the recording? |
|---|---|
| Environment variable `FAKE_DB_PASSWORD` | **Yes**, plain text (`jdk.InitialEnvironmentVariable`) |
| Environment variable `FAKE_API_TOKEN` | **Yes**, plain text |
| System property `-Dfake.db.password=...` | **Yes**, plain text (`jdk.InitialSystemProperty`, and in the JVM arguments) |
| Program argument `--api-key=...` | **Yes**, plain text (`jdk.JVMInformation`) |

All four, with the default settings, no redaction. A `.jfr` file is something people attach to tickets, copy to laptops, and share with vendors. In a container, the environment is often exactly where database passwords and API tokens live.

The two "initial" event types can be turned off per recording:

```bash
-XX:StartFlightRecording=filename=orders.jfr,jdk.InitialEnvironmentVariable#enabled=false,jdk.InitialSystemProperty#enabled=false
```

With those off, both event counts were 0, but the `-D` secret was **still there**, in the JVM's argument list (`jdk.JVMInformation`). The safer habit is not to pass secrets on the command line at all, and to treat every recording as sensitive.

> [!NOTE] Not measured
> I didn't use JDK Mission Control (the GUI for JFR), a real framework, or a real network or database, and the sample counts here are small. A real Spring app would have many more frames between the top of the stack and your code, which makes grouping by your own package even more useful. I also didn't measure the overhead of the 0 ms lock threshold, or of the allocation and exception events in a busy production app.

## The results

| What | Result |
|---|---|
| `hot-methods` | Showed string building and regex compilation, my code at 4% |
| Samples grouped by first app frame | `handle` (debug logs) **67.5%**, `validIsbn` (regex) **26.9%** |
| `exception-count` | **1,332,253** in 15 s |
| `contention-by-site`, default thresholds | **nothing** |
| Same, `JavaMonitorEnter#threshold=0ms` | **20,979** waits, avg 0.62 ms, max 43 ms |
| The 2 ms database wait | not in the CPU profile at all |
| After the fixes | CPU per request **46 → 14 µs**, 0 exceptions, 0 lock waits |
| JFR overhead, default or profile | within run-to-run noise |
| Fake secrets in env vars, system properties, arguments | **4 of 4** in plain text |

## The checklist

- [ ] Production JVMs can start a recording on demand (`jcmd <pid> JFR.start`), or run one continuously with `settings=default` and a size limit
- [ ] Hot methods are read together with the samples grouped by your own package, not just the top frames
- [ ] `jfr view exception-count` is checked: large numbers of caught exceptions cost CPU and never show up in logs
- [ ] When looking for lock contention, the `jdk.JavaMonitorEnter` threshold is lowered for that recording
- [ ] Slow requests are investigated with wait and latency data (or tracing), not only a CPU profile
- [ ] Debug log messages aren't built when debug logging is off (placeholders, or an `isDebugEnabled` check for expensive arguments)
- [ ] Regexes are compiled once into a `static final Pattern`
- [ ] No secrets are passed as command-line arguments or `-D` properties
- [ ] Recordings are treated as sensitive files, and the environment and system property events are disabled where secrets live in the environment
