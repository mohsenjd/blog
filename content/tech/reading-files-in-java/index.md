---
title: "Reading a 500 MB File in Java: Nine Ways, Timed, With a Small Heap"
date: 2026-12-23T00:05:00Z
draft: false
slug: reading-files-in-java
description: "I read a made-up 500 MB, 12.5-million-line text file nine ways on JDK 25, with a 256 MB heap. readLine and Files.lines took about 0.4 seconds and never ran out of memory. readAllLines, readAllBytes and readString all threw OutOfMemoryError; readAllLines needed between 1 and 2 GB for a 500 MB file. A single-byte read without a buffer took 7.8 seconds for 20 MB. Scanner took 5 times longer than readLine and allocated 5.5 GB."
topics: ["java", "performance"]
tags: ["files", "io", "bufferedreader", "streams", "memory"]
related: ["reading-big-tables-out-of-memory", "java-object-memory-cost", "java-allocation-cost", "off-heap-memory-java-25"]
tested_with: ["JDK 25"]
results:
  - value: "0.4 s, never OOM"
    label: "readLine and Files.lines on 500 MB with a 256 MB heap"
  - value: "1–2 GB heap"
    label: "needed by Files.readAllLines for a 500 MB file"
  - value: "7.8 s for 20 MB"
    label: "unbuffered single-byte reads, against 0.03 s in blocks"
---

> **TL;DR:** I generated a made-up text file of **500 MB** (12,466,427 lines) and read it nine ways on JDK 25, counting lines and summing line lengths. With a **256 MB heap**: (1) `BufferedReader.readLine` and `Files.lines` each took about **0.4 s** and finished; (2) `Files.readAllLines`, `Files.readAllBytes` and `Files.readString` all threw **`OutOfMemoryError`**; (3) `readAllLines` needed **between 1 GB and 2 GB** for this file (it took 0.75–0.79 s with 2 to 4 GB), about 2.4 times the file size, because each line becomes a `String`; (4) reading blocks of 64 KB took **0.38 s**; (5) reading one byte at a time through a `BufferedInputStream` took **2.4 s**, and with **no buffer** at all, **7.8 s for just 20 MB**; (6) `Scanner.nextLine` took **2.1 s** and allocated **5.5 GB** to read 500 MB.

The bug is usually not in how the file is read; it's that the whole file is held in memory because the method that was easiest to type reads all of it. It works in a test with a 10 KB file and fails in production with a 500 MB one. I wanted to see what each way costs, and where it breaks.

## The setup

- **JDK 25**, one local machine with 16 GB of RAM, a single Java file with no libraries.
- A file of made-up lines, like `book-1000000,Example Author 0,1950,100` (about 40 bytes each). I made a 500 MB file (12,466,427 lines) and a 20 MB file (501,992 lines), and deleted both afterwards.
- Every method did the same work: count the lines and add up their lengths. The numbers are the **median of 3 runs** in one JVM (1 run when noted), with the file already in the operating system's cache, so these are CPU and memory costs and not disk speed.
- The heap was limited with `-Xmx256m` unless noted, to show which methods work with a file bigger than the heap.

## 1. The result table (500 MB, 256 MB heap)

| Way of reading | Time | Garbage allocated | Result |
|---|---|---|---|
| read 64 KB blocks into a `byte[]`, scan for newlines | **378 ms** | 0 | ok |
| `BufferedReader.readLine()` | **396 ms** | 1,042 MB | ok |
| `Files.lines(path)` (a stream) | **402 ms** | 1,042 MB | ok |
| memory-mapped file, read byte by byte | **875 ms** | 0 | ok |
| `BufferedInputStream.read()` one byte at a time | **2,374 ms** | 0 | ok |
| `Scanner.nextLine()` | **2,088 ms** | **5,496 MB** | ok |
| `Files.readAllLines(path)` | | | **OutOfMemoryError** |
| `Files.readAllBytes(path)` | | | **OutOfMemoryError** |
| `Files.readString(path)` | | | **OutOfMemoryError** |

{{< bars title="Time to read 500 MB (methods that fit in a 256 MB heap)" unit=" ms" >}}
64 KB blocks | 378
readLine | 396
Files.lines | 402
memory-mapped, byte by byte | 875
Scanner | 2088
one byte at a time, buffered | 2374
{{< /bars >}}

The "garbage" column is total allocation, not live memory: `readLine` creates a `String` per line (about 1 GB over the whole file, roughly 88 bytes a line), and the collector throws each one away right after it's used, so the heap stays small. That is the whole point of reading line by line: memory use depends on the **longest line**, not the file size.

## 2. The three that read everything

| Method | Heap limit | Result |
|---|---|---|
| `Files.readAllLines` | 256 MB | `OutOfMemoryError` |
| `Files.readAllLines` | 1 GB | **`OutOfMemoryError`** |
| `Files.readAllLines` | 2 GB / 3 GB / 4 GB | **745 / 756 / 789 ms**, 1,200 MB allocated |
| `Files.readAllBytes` | 256 MB | `OutOfMemoryError` |
| `Files.readAllBytes` | 600 MB | 423 ms |
| `Files.readString` | 256 MB | `OutOfMemoryError` |
| `Files.readString` | 1 GB | 211–217 ms |

`readAllLines` needs **more heap than the file**: for 12.5 million lines it created 12.5 million `String` objects and a list to hold them, about **1.2 GB for a 500 MB file**, so a 1 GB heap wasn't enough (see [what Java objects really cost](/tech/java-object-memory-cost/) for the per-`String` overhead). `readAllBytes` needs the file size, as one array (and an array that big needs one contiguous block). `readString` needs the file size too, **if the text is plain ASCII/Latin-1**; a file with other characters uses two bytes per character in memory, so a 500 MB file with one non-Latin-1 character could need around 1 GB (I didn't run that case).

These three are fast, and the right choice for a small file (a config file, a test fixture). They're a bug for a file whose size you don't control: an upload, a log, an export, a file written by another system.

## 3. Unbuffered reads

On the **20 MB** file, same work, 3 runs:

| Way of reading | Time | Garbage allocated |
|---|---|---|
| `FileInputStream.read()` one byte at a time, **no buffer** | **7,795 ms** | **1,600 MB** |
| `BufferedInputStream.read()` one byte at a time | 89 ms | 0 |
| 64 KB blocks | 35 ms | 0 |
| `BufferedReader.readLine()` | 28 ms | 41 MB |

Every unbuffered `read()` is a call to the operating system, so 20 million bytes meant 20 million calls: **7.8 seconds** for 20 MB, which would be **about 3 minutes for the 500 MB file** if the rate stayed the same (I didn't run it). It also allocated **1.6 GB** of garbage doing it. Wrap any `InputStream` or `Reader` that you read in small pieces in a `Buffered...`. The fix is a single line, and it made the same loop **88 times faster**.

## 4. `Scanner`

`Scanner.nextLine()` took **2.1 s** and allocated **5.5 GB** to read 500 MB, against **0.4 s** and **1.0 GB** for `readLine`. `Scanner` is built for parsing tokens with patterns, and uses regular expressions inside; for reading lines it does work you don't need. Use it for small, formatted input, and `BufferedReader` or `Files.lines` for volume.

## 5. Memory-mapped files aren't automatically faster

The memory-mapped version used no heap and read at about **570 MB/s**, but was **2.3 times slower** than reading blocks, because I read it one `get()` at a time. Mapping helps when you jump around in a big file (random access, an index), or share it between processes. For a front-to-back read, plain block reads are as fast and simpler. (It also has caveats I didn't measure: mapped memory is released only when the buffer is garbage collected, and a map is limited to 2 GB each, so I mapped in pieces.)

## The results

| What I ran | Result |
|---|---|
| 500 MB with a 256 MB heap: `readLine` / `Files.lines` | **0.40 s** / **0.40 s**, finished |
| `readAllLines` / `readAllBytes` / `readString` | all **`OutOfMemoryError`** |
| `readAllLines` heap needed | more than **1 GB**, less than 2 GB |
| `FileInputStream.read()`, no buffer, 20 MB | **7.8 s** (vs **0.089 s** buffered) |
| `Scanner.nextLine`, 500 MB | **2.1 s**, **5.5 GB** allocated |

## What I'd do

- **Read line by line** (`BufferedReader.readLine` or `Files.lines`) for any file whose size you don't control, and process each line as it comes instead of collecting them.
- **Close `Files.lines`** (use try-with-resources): it holds the file open until you close it.
- **Use `readAllLines`, `readAllBytes` and `readString`** only for small files with a known upper size, and check `Files.size()` first if you're not sure.
- **Never read single bytes or chars from an unbuffered stream.**
- **Avoid `Scanner` for volume.**
- **Know your longest line.** A file with no newline is a 500 MB `String` for `readLine`. Limit it if the input can be hostile.
- **Test with a file bigger than the heap**, and a small `-Xmx`, once.

> [!NOTE] Not measured
> I didn't test a cold disk cache (these are warm-cache numbers; real disks and network file systems will be slower, and the differences between methods shrink when the disk is the limit), compressed files, non-ASCII text (`UTF-8` decoding costs more, and `readString` needs more heap), files with one very long line, `Files.newBufferedReader` with a larger buffer, `RandomAccessFile`, asynchronous channels, parsing the fields in each line, writing files, or other JDK versions. The unbuffered 500 MB time is an estimate from the 20 MB result, and not a run.

## The checklist

- [ ] Does any code call `readAllLines`, `readAllBytes`, `readString` or `Files.readAllLines` on a file or upload of unknown size?
- [ ] Is every `Files.lines` and `Files.list` in a try-with-resources?
- [ ] Is every `FileInputStream`/`FileReader` read in small pieces wrapped in a buffer?
- [ ] Is `Scanner` used on large input?
- [ ] Has it been run once with a heap smaller than the biggest file?

Related: the same "read it all" problem with query results is in [reading big tables without running out of memory](/tech/reading-big-tables-out-of-memory/). The cost of each `String` is in [what Java objects really cost in memory](/tech/java-object-memory-cost/), and the garbage the readers made is in [how much garbage common Java code makes](/tech/java-allocation-cost/).
