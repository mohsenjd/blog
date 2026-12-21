---
title: "WHERE id IN (...) scheitert mit 65.536 IDs: IN-Listen, = ANY und Chunks, gemessen"
date: 2026-12-16T00:03:00Z
draft: false
slug: where-in-thousands-of-ids
description: "Ich habe per JDBC Tausende IDs in einer PostgreSQL-Tabelle mit einer Million Zeilen nachgeschlagen. Eine IN-Liste mit 65.536 Parametern scheiterte, bevor sie die Datenbank erreichte. = ANY mit einem Array verarbeitete 200.000 IDs in 81 ms. Das Aufteilen in Chunks zu 1.000 war bis zu 3,7-mal langsamer und lieferte 18.622 doppelte Zeilen. Und 200 verschiedene Listengrößen hinterließen 200 Prepared Statements und 11 MB Speicher auf der Datenbankverbindung."
topics: ["databases", "performance"]
tags: ["postgresql", "jdbc", "sql", "prepared-statements", "hibernate"]
related: ["hibernate-n-plus-one", "postgres-ignores-your-index", "jpa-bulk-inserts", "uuid-primary-keys", "hibernate-cartesian-product", "not-in-null-trap"]
tested_with: ["JDK 25", "PostgreSQL 18", "pgjdbc 42.7"]
results:
  - value: "65.536"
    label: "IDs in einer IN-Liste: die Abfrage scheitert"
  - value: "81 ms"
    label: "für 200.000 IDs mit = ANY (?)"
  - value: "18.622"
    label: "doppelte Zeilen durch Aufteilen in Chunks"
---

> **TL;DR:** „Lade diese IDs“ beginnt mit 10 IDs, und eines Tages ist es eine Liste mit 70.000 aus einem Import oder Export. Ich habe per JDBC IDs in einer PostgreSQL-Tabelle mit **1.000.000 Zeilen** nachgeschlagen. Eine **IN-Liste** aus `?`-Platzhaltern funktionierte bis **65.535** IDs, und bei **65.536** **weigerte sich der Treiber, sie zu senden**. **`= ANY (?)`** mit einem einzigen Array-Parameter hat diese Grenze nicht: **200.000 IDs in 81 ms**, und es war ab 1.000 IDs **4 bis 21 % schneller** als die IN-Liste. Der übliche Workaround, **Chunks zu 1.000**, war **2,2- bis 3,7-mal langsamer** als ein einziges Array und lieferte **18.622 doppelte Zeilen**, wenn dieselbe ID in verschiedenen Chunks vorkam. Und weil jede Listengröße ein anderes SQL-Statement ist, hinterließen **200 Größen** **200 Prepared Statements** und **11 MB** Speicher auf einer Datenbankverbindung, gegenüber **1,8 MB** mit einem Array.

## Der Aufbau

- **PostgreSQL 18**, **JDK 25**, reines JDBC mit **pgjdbc 42.7**.
- Eine Tabelle `book` mit **1.000.000** Zeilen und `id` als Primärschlüssel.
- Zufällige IDs zwischen 1 und 1.000.000. Jede Messung ist die beste von 10 Läufen, nach 3 Aufwärmläufen.

Drei Wege, die IDs zu senden:

```java
// 1. IN list: one placeholder per id
"select id, title from book where id in (?, ?, ?, ...)"

// 2. One array parameter
var p = c.prepareStatement("select id, title from book where id = any (?)");
p.setArray(1, c.createArrayOf("bigint", ids));

// 3. IN lists of at most 1,000 ids, one query per chunk
```

## 1. Die Grenze: 65.535 Parameter

| IDs | IN (?, ?, ...) | = ANY (?) | IN, Chunks zu 1.000 |
|---:|---:|---:|---:|
| 10 | 0,14 ms | 0,13 ms | 0,11 ms |
| 100 | 0,25 ms | 0,22 ms | 0,24 ms |
| 1.000 | 1,39 ms | 1,10 ms | 1,12 ms |
| 10.000 | 10,9 ms | 8,9 ms | 13,9 ms |
| 32.768 | 22,6 ms | 21,7 ms | 47,6 ms |
| 65.535 | 38,1 ms | 34,5 ms | 94,0 ms |
| **65.536** | **Fehler** | **35,2 ms** | 95,7 ms |
| **200.000** | **Fehler** | **80,9 ms** | **302,6 ms** |

Bei 65.536 IDs warf der Treiber eine Exception, bevor irgendetwas die Datenbank erreichte:

```text
PreparedStatement can have at most 65,535 parameters. Please consider using
arrays, or splitting the query in several ones, or using COPY.
```

Die Anzahl der Parameter ist im Protokoll von PostgreSQL ein 2-Byte-Feld, es ist also eine harte Grenze, und die genaue Zahl, an die Sie stoßen, hängt von Ihrer Treiberversion ab. In jedem Fall ist es ein Fehler, der in Tests mit 10 IDs nie auftaucht und das erste Mal erscheint, wenn eine echte Liste groß genug ist.

## 2. `= ANY` war nie langsamer

Ein Array ist ein einzelner Parameter, egal wie groß, also gibt es keine Grenze für die Anzahl der IDs. Und bei jeder getesteten Größe war es so schnell wie die IN-Liste oder schneller, ab 1.000 IDs um **4 bis 21 %**. PostgreSQL macht aus `id in (1, 2, 3)` intern ohnehin `id = any ('{1,2,3}')`; beim Array sendet der Treiber einen Wert statt Tausender, und der Server parst einen Parameter statt Tausender.

Der Geschwindigkeitsunterschied ist klein, also kein Grund, funktionierenden Code umzuschreiben. Die fehlende Grenze schon.

## 3. Chunks: langsamer, und doppelte Zeilen

Die Liste in Chunks zu 1.000 aufzuteilen umgeht die Grenze ebenfalls und ist eine verbreitete Lösung. Es kostet eine Abfrage pro Chunk: **2,2- bis 3,7-mal langsamer** als ein Array ab 32.768 IDs, weil jeder Chunk ein Roundtrip und ein eigener Index-Scan ist.

Die größere Überraschung zeigte sich bei den Zeilenzahlen. Bei 200.000 zufälligen IDs kommen manche mehr als einmal vor:

| | Zurückgegebene Zeilen |
|---|---:|
| `= ANY (?)` | 181.278 |
| IN, Chunks zu 1.000 | **199.900** |

Innerhalb einer Abfrage gibt PostgreSQL jede passende Zeile einmal zurück, egal wie oft ihre ID in der Liste steht. Über Chunks hinweg entfernt nichts Duplikate: Eine ID in Chunk 3 und in Chunk 150 kommt zweimal zurück. **18.622 zusätzliche Zeilen**, das wären 18.622 zusätzliche Zeilen in einem Export oder doppelt gezählte Posten in einer Summe. Doppelte IDs vor dem Aufteilen zu entfernen behebt es, und man vergisst es leicht.

## 4. Jede Listengröße ist ein anderes Statement

`in (?, ?)` und `in (?, ?, ?)` sind verschiedene SQL-Strings. pgjdbc bereitet ein Statement auf dem Server vor, nachdem es 5-mal auf einer Verbindung verwendet wurde, und behält standardmäßig bis zu 256 pro Verbindung. Ich habe **5.000 Abfragen** mit einer zufälligen Anzahl von IDs ausgeführt, mit je einer neuen Verbindung pro Stil:

| Zufällige Größen | Stil | Zeit pro Abfrage | Prepared Statements auf dem Server | Speicher der Verbindung |
|---|---|---:|---:|---:|
| 1 bis 200 | IN (?, ?, ...) | 0,25 ms | **200** | **11 MB** |
| 1 bis 200 | = ANY (?) | 0,26 ms | **1** | 1,8 MB |
| 1 bis 1.000 | IN (?, ?, ...) | 1,17 ms | 1 | 1,9 MB |
| 1 bis 1.000 | = ANY (?) | 1,05 ms | 1 | 1,8 MB |

Bei bis zu 200 verschiedenen Größen hinterließ die IN-Liste **200** Prepared Statements auf der Verbindung, jedes mit eigenem gecachten Plan: **11 MB** Speicher in diesem Datenbankprozess, gegenüber 1,8 MB für das einzelne Array-Statement. Das gilt pro Verbindung, ein Connection-Pool vervielfacht es also.

Bei bis zu 1.000 verschiedenen Größen gab es mehr Formen, als der Cache des Treibers fasst, sodass Statements verworfen wurden, bevor sie oft genug genutzt wurden, um vorbereitet zu werden: wenig Speicher, aber die meisten IN-Abfragen wurden jedes Mal geparst und geplant, und die IN-Liste war **11 % langsamer** als das Array. Bei bis zu 200 Größen war die Geschwindigkeit gleich; der Unterschied war der Speicher.

Hibernate hat dasselbe Problem mit seinem eigenen Query-Plan-Cache und eine Einstellung dafür, `hibernate.query.in_clause_parameter_padding`, die IN-Listen auf die nächste Zweierpotenz aufrundet (129 bis 256 IDs teilen sich also ein Statement). Ich habe sie hier nicht gemessen. Sie reduziert die Anzahl der Formen, hebt aber die Grenze von 65.535 nicht auf.

> [!NOTE] Nicht gemessen
> Ich habe keine anderen Datenbanken getestet (deren Grenzen sind anders, und manche begrenzen die Zahl der Einträge in einer IN-Liste selbst), keine sehr großen Arrays nahe den Grenzen von PostgreSQL, keinen Join gegen eine temporäre Tabelle oder `unnest` mit `COPY` und kein `NOT IN` (das mit NULL anders umgeht; siehe [NOT IN hat zwei Fallen](/tech/not-in-null-trap/)). Die Zeiten stammen von einer lokalen Datenbank; über ein Netzwerk kommt mit jedem zusätzlichen Chunk ein vollständiger Roundtrip hinzu.

## Die Ergebnisse

| Was | Ergebnis |
|---|---|
| IN-Liste, 65.536 IDs | **Fehler** im Treiber |
| `= ANY (?)`, 200.000 IDs | **80,9 ms** |
| `= ANY` gegen IN-Liste, ab 1.000 IDs | **4–21 % schneller** |
| Chunks zu 1.000 gegen ein Array, ab 32.768 IDs | **2,2- bis 3,7-mal langsamer** |
| Chunks, 200.000 zufällige IDs | **18.622 doppelte Zeilen** |
| 200 Listengrößen, IN-Liste | **200** Prepared Statements, **11 MB** auf einer Verbindung |
| Dasselbe mit `= ANY` | **1** Statement, **1,8 MB** |

## Die Checkliste

- [ ] Listen von IDs aus Benutzereingaben, Dateien oder anderen Abfragen verwenden `= ANY (?)` mit einem Array, nicht eine Liste von Platzhaltern
- [ ] Code, der IN-Listen baut, wird mit mehr als 65.535 IDs getestet oder begrenzt die Größe ausdrücklich
- [ ] Wird die Liste in Chunks aufgeteilt, werden vorher Duplikate entfernt
- [ ] Chunks sind groß (Tausende), nicht eine Abfrage pro paar IDs
- [ ] Hibernate-Abfragen mit variablen IN-Listen nutzen `in_clause_parameter_padding` oder Arrays
- [ ] Sehr große Mengen (Hunderttausende) werden in eine temporäre Tabelle geladen und gejoint, statt als Parameter gesendet
