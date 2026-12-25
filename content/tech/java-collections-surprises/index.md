---
title: "Seven Java Collection Surprises, Run and Measured"
date: 2026-12-21T00:01:00Z
draft: false
slug: java-collections-surprises
description: "I ran the collection behaviours that surprise people. Renaming a HashMap key after inserting it made all 10,000 entries impossible to look up. A for-each that removes the second-to-last element doesn't throw. Removing half of a 200,000-element ArrayList in a loop took 880 ms; removeIf took 1.6 ms. A 10-element subList kept a 146 MB list alive; a copy kept 5 MB. And Collectors.toList() and Stream.toList() are not the same."
topics: ["java", "practices"]
tags: ["collections", "arraylist", "hashmap", "sublist", "immutability"]
related: ["jpa-equals-hashcode", "java-bugs-code-review", "thread-safe-collections-arent-thread-safe-code", "bigdecimal-surprises", "java-string-surprises", "java-number-surprises", "java-object-memory-cost", "java-records-surprises"]
tested_with: ["JDK 25"]
results:
  - value: "0 of 10,000"
    label: "entries found after their HashMap keys were renamed"
  - value: "880 ms → 1.6 ms"
    label: "removing half of 200,000 items: loop vs removeIf"
  - value: "146 MB vs 5 MB"
    label: "heap kept by a 10-element subList vs a copy"
---

> **TL;DR:** Seven small experiments on JDK 25. (1) I put **10,000** objects into a `HashMap` and `HashSet`, then changed a field the `hashCode` uses: **0 of 10,000** could be found, though `size()` still said 10,000. (2) Removing an element inside a for-each throws `ConcurrentModificationException`... except for the **second-to-last** one, which silently works. (3) Removing half of a **200,000**-element `ArrayList` with `remove(i)` in a loop took **880 ms**; `removeIf` took **1.6 ms** (and copying the keepers took 0.7 ms). (4) `list.remove(1)` on a `List<Integer>` removes the element at **index** 1, not the number 1. (5) A **10-element `subList`** of a 2,000,000-element list kept **146 MB** of heap alive; a 10-element copy kept **5 MB**. (6) `Arrays.asList` lets you `set` but not `add`, `List.of` rejects `null`, and `Collectors.toList()` is modifiable while `Stream.toList()` isn't. (7) A `subList` throws if its parent changes.

None of these is a bug in Java. Each one is documented behaviour that looks like something else. I wanted to see them happen, with numbers, so I'd remember which ones are dangerous.

## The setup

- **JDK 25**, one local machine, a single Java file with no libraries, run twice. The behaviour was identical both times, and timings differed by less than 3%.
- All data is made up: numbers, and book names like `book-17`.
- Heap numbers are "used heap after three forced garbage collections", with `-Xmx2g`.

## 1. A HashMap key that changed

```java
class Key { String id; /* equals and hashCode use id */ }

map.put(key, "v");     // 10,000 of them
key.id = key.id + "-2"; // "just renaming"
map.containsKey(key);   // ?
```

| After renaming all 10,000 keys | Result |
|---|---|
| `map.containsKey(key)` is true | **0** of 10,000 |
| `set.contains(key)` is true | **0** of 10,000 |
| `map.size()` | **10,000** |
| entries found by calling `map.get` with their own keys, while iterating the map | **0** of 10,000 |

The entries are still in the map. You can iterate over them. You can't find any of them, because each one sits in the slot for its **old** hash, and a lookup now computes the **new** one. Nothing throws. The map just looks full of ghosts.

The rule is old: a key's `equals` and `hashCode` must not change while it's in a hash-based collection. In practice it happens when an entity is used as a key and an ID gets assigned on save (see [JPA equals and hashCode](/tech/jpa-equals-hashcode/)), or when a mutable object is used because it was handy. Use immutable keys: strings, numbers, records, or an ID.

## 2. Removing inside a for-each

```java
for (Integer x : list) if (x == target) list.remove(x);
```

On a 4-element list `[0, 1, 2, 3]`, removing each element in turn:

| Removed element | Result |
|---|---|
| 0 | `ConcurrentModificationException` |
| 1 | `ConcurrentModificationException` |
| **2** (second to last) | **no exception**; the list is left as `[0, 1, 3]` |
| 3 | `ConcurrentModificationException` |

The iterator checks for changes only when it's about to return the next element, and after removing the second-to-last one, the list has shrunk to the point where `hasNext()` says "done" and the check never runs. It's a loophole, not a feature: the loop silently ended before looking at the last element. A test that happens to remove that element will pass, and a real list will throw.

The fix is `list.removeIf(...)`, or an explicit `Iterator` with `iterator.remove()`.

## 3. `remove(i)` in a loop is quadratic

Each `ArrayList.remove(i)` shifts every later element down by one. Removing half of a list this way does that shifting many times. I removed the even half of lists of integers, best of 5 runs:

| List size | `remove(i)` in a loop | `removeIf` | copy the keepers into a new list |
|---|---|---|---|
| 50,000 | **50.6 ms** | 0.1 ms | 0.2 ms |
| 100,000 | **209–212 ms** | 0.2 ms | 0.4 ms |
| 200,000 | **881–887 ms** | **1.6 ms** | **0.7 ms** |

{{< bars title="Removing half of 200,000 elements" unit=" ms" >}}
remove(i) in a loop | 884
removeIf | 1.6
copy the keepers | 0.7
{{< /bars >}}

Doubling the size made the loop about **4 times** slower each time, which is what quadratic means. `removeIf` does one pass. Nothing here is slow at 1,000 elements; the same code at 200,000 takes almost a second.

## 4. `remove(1)`: an index or a value?

```java
List<Integer> list = new ArrayList<>(List.of(10, 20, 30, 1, 2));
list.remove(1);                    // [10, 30, 1, 2]  (removed the element at index 1, which was 20)
list.remove(Integer.valueOf(1));   // [10, 20, 30, 2] (removed the value 1)
```

On a `List<Integer>`, a literal `1` picks the `remove(int index)` overload. No error and no warning, and the list ends up with different contents than you meant. When a method takes `Integer` values, name the intent: `remove(Integer.valueOf(1))`, or work with `Long` ids, where `remove(1L)` is the object version.

## 5. A small `subList` that holds a large list

`subList(from, to)` doesn't copy. It's a **view** of the original list. So it keeps the original alive.

```java
List<String> big = /* 2,000,000 strings */;
List<String> first10 = big.subList(0, 10);
big = null;                         // "I only need ten of them now"
```

| Heap in use after a full GC | Size |
|---|---|
| nothing loaded | 5 MB |
| the 2,000,000-element list | 146 MB |
| only the 10-element **`subList`** still referenced | **146 MB** |
| only a 10-element **copy** (`new ArrayList<>(view)`) referenced | **5 MB** |

Setting `big = null` freed nothing, because the view holds a reference to it. If you keep a slice of a big result in a cache, a field or a long-lived object, copy it: `List.copyOf(big.subList(0, 10))` or `new ArrayList<>(...)`.

## 6. Which lists can you change?

| Call | Result |
|---|---|
| `Arrays.asList(1, 2, 3).add(4)` | `UnsupportedOperationException` |
| `Arrays.asList(1, 2, 3).set(0, 9)` | **works** |
| `List.of(1, 2, 3).add(4)` | `UnsupportedOperationException` |
| `List.of(1, null)` | **`NullPointerException`** |
| `stream.toList().add(3)` | `UnsupportedOperationException` |
| `stream.collect(Collectors.toList()).add(3)` | **works** |

`Arrays.asList` is a fixed-size list backed by the array: you can replace elements (and that writes through to the array), but not change its size. `List.of` is fully immutable and doesn't allow nulls. `Stream.toList()` (Java 16+) is unmodifiable; `Collectors.toList()` returns a normal modifiable list, though the documentation doesn't promise that. Replacing one with the other can break code that adds to the result, or make code that added to the result stop working.

Related: **a copy is not a view.** After `List.copyOf(source)` and then `source.add("z")`, the copy still had **2** elements. A `Collections.unmodifiableList(source)` is only a read-only **view**, and it showed **3**. If you need a snapshot, make a copy.

## 7. A `subList` after its parent changed

```java
List<String> view = parent.subList(1, 3);
parent.add("e");
view.size();           // ConcurrentModificationException
```

After the parent list changes size, the view is dead, and using it throws. It's the same idea as section 5 from the other side: a view is only valid while its source is untouched.

## The results

| What I ran | Result |
|---|---|
| HashMap/HashSet keys renamed after insertion | **0 of 10,000** found, `size()` still 10,000 |
| Remove the second-to-last element in a for-each | **no exception**, last element skipped |
| Remove half of 200,000 elements: loop / `removeIf` / copy | **881–887 ms** / **1.6 ms** / **0.7 ms** |
| `List<Integer>.remove(1)` | removes the element at **index** 1 |
| 10-element `subList` of a 2,000,000-element list | **146 MB** kept alive, vs **5 MB** for a copy |
| `Collectors.toList()` vs `Stream.toList()` | modifiable vs **unmodifiable** |

## What I'd do

- **Use immutable keys** (strings, numbers, records, IDs) in maps and sets. If an object must be a key, don't change its key fields.
- **Use `removeIf`** for removing by condition. For lists that large, a copy of the keepers is even better.
- **Never remove from a collection inside its own for-each.**
- **Copy a slice you intend to keep.** `new ArrayList<>(list.subList(a, b))` or `List.copyOf(...)`.
- **Say what you mean with `Integer`:** `remove(Integer.valueOf(x))`.
- **Know what a method returns:** `Arrays.asList`, `List.of`, `Stream.toList()` and `Collections.unmodifiableList` each have different rules. If you return a list from a method, document whether callers may change it, or return a copy.
- **Get a test that covers the second-to-last element**, if you ever touch loop-and-remove code.

> [!NOTE] Not measured
> I didn't test `LinkedList`, `HashMap` resizing, `TreeMap` with a changing comparator key, `ConcurrentModificationException` between threads, `Arrays.asList` write-through to the array (it's documented, and I only tested that `set` works), the time cost of `subList` itself, or other JDK versions. The timings come from one local machine, best of 5 runs, with a warm JIT; treat them as a guide to "quadratic vs linear" and not as exact numbers.

## The checklist

- [ ] Are any map keys or set elements mutable objects whose `hashCode` can change?
- [ ] Is there a loop that calls `remove` on the list it iterates?
- [ ] Do any `List<Integer>` or `List<Long>` calls to `remove(...)` pass a plain number?
- [ ] Does any long-lived object keep a `subList` of a larger list?
- [ ] Do callers assume a returned list is modifiable (or unmodifiable) without checking?

Related: the equality rules behind section 1, for entities, are in [JPA equals and hashCode](/tech/jpa-equals-hashcode/). More Java code that compiles and misbehaves is in [Java bugs worth looking for in code review](/tech/java-bugs-code-review/).
