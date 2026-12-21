---
title: "NOT IN hat zwei Fallen: Ein einziges NULL leert das Ergebnis, und eine Plan-Klippe macht es 6.000-mal langsamer"
date: 2026-12-21T00:03:00Z
draft: false
slug: not-in-null-trap
description: "Ich habe die 100.000 Mitglieder einer Bibliothek ohne Ausleihe mit NOT IN, NOT EXISTS und LEFT JOIN in PostgreSQL 18 gesucht. NOT EXISTS brauchte 31 ms. NOT IN brauchte bei einer Unterabfrage mit 275.000 Zeilen 3 Minuten 26 Sekunden und wurde ab 300.000 Zeilen in 100 s nie fertig, weil der Planer mit dem Standard-work_mem aufhörte, die Unterabfrage zu hashen. Dann ließ ein einziges NULL in der Ausleih-Tabelle NOT IN 0 statt 10.002 Zeilen zurückgeben, ohne Fehler."
topics: ["databases", "performance"]
tags: ["postgresql", "not-in", "not-exists", "null", "work-mem", "anti-join"]
related: ["postgres-ignores-your-index", "where-in-thousands-of-ids", "soft-delete-surprises"]
tested_with: ["PostgreSQL 18"]
results:
  - value: "31 ms vs. 206 s"
    label: "NOT EXISTS gegen NOT IN bei einer Unterabfrage mit 275.000 Zeilen"
  - value: "10.002 → 0"
    label: "von NOT IN zurückgegebene Zeilen, nachdem ein NULL hinzukam"
  - value: "250k → 275k"
    label: "Zeilen der Unterabfrage, ab denen NOT IN keinen Hash mehr nutzte"
---

> **TL;DR:** „Mitglieder, die noch nie ein Buch ausgeliehen haben“ ist eine einzeilige Abfrage, und ich habe sie auf PostgreSQL 18 mit **100.000 Mitgliedern** und **1.000.000 Ausleihen** auf drei Arten geschrieben. **`NOT EXISTS`** brauchte **31 ms**. **`LEFT JOIN ... IS NULL`** brauchte **32 ms**. **`NOT IN (select member_id from loans)`** liest sich am besten, und es hat zwei Fallen. **Falle 1, Geschwindigkeit:** Mit dem Standard-`work_mem` (4 MB) hashte PostgreSQL die Unterabfrage bis **250.000** Zeilen (etwa 44 ms), bei **275.000** Zeilen hörte es auf, und die Abfrage brauchte **3 Minuten 26 Sekunden** (206 s) gegenüber **35 ms** für `NOT EXISTS`, also etwa **5.900-mal langsamer**. Bei **300.000, 400.000, 600.000 und 1.000.000** Zeilen habe ich bei 100 s abgebrochen. **Falle 2, Korrektheit:** Ich habe **eine** Ausleihe mit `NULL` als `member_id` hinzugefügt, und `NOT IN` gab **0 Zeilen** statt **10.002** zurück. Kein Fehler, keine Warnung. `NOT EXISTS` und `LEFT JOIN` gaben weiterhin 10.002 zurück.

Ich habe `NOT IN (Unterabfrage)` durch ein Code-Review gehen sehen, in Tests mit 50 Zeilen funktionieren und in Produktion gehen. Sie ist nicht falsch, solange die Daten klein sind und kein NULL enthalten. Es ist eine Abfrage mit zwei Bedingungen, die stillschweigend aufhören zu gelten.

## Der Aufbau

- **PostgreSQL 18**, lokal, Standard-`work_mem` (4 MB), sofern nicht anders angegeben. Autovacuum blieb unberührt, und nach dem Laden habe ich `VACUUM ANALYZE` ausgeführt, damit der Planer frische Statistiken hatte.
- `members(id primary key, email)`: **100.000** Zeilen, mit erfundenen Adressen bei `example.com`.
- `loans(id, member_id, book_id)`: **1.000.000** Zeilen mit einem Index auf `member_id`. `member_id` ist **nullable** (kein `NOT NULL`), so wie viele echte Spalten deklariert sind. Die Ausleihen wurden zufällig Mitgliedern aus den ersten 90.000 zugeordnet, daher hatten **10.002** Mitglieder keine Ausleihe.
- Die Zeiten sind der Median aus 3 Läufen, sofern nicht anders angegeben.

## 1. Drei Arten, dasselbe zu sagen

```sql
-- A
select count(*) from members
where not exists (select 1 from loans l where l.member_id = members.id);

-- B
select count(*) from members m
left join loans l on l.member_id = m.id
where l.id is null;

-- C
select count(*) from members
where id not in (select member_id from loans);
```

Alle drei gaben bei den Daten, wie sie geladen wurden, **10.002** zurück.

| Abfrage | Zeit (1.000.000 Ausleihen) |
|---|---|
| A: `NOT EXISTS` | **31,0 ms** (30,3–40,1) |
| B: `LEFT JOIN ... IS NULL` | **32,4 ms** (31,9–32,8) |
| C: `NOT IN`, `work_mem = 256MB` | **127,7 ms** (119,7–197,7) |
| C: `NOT IN`, Standard-`work_mem` (4 MB) | **nie fertig** (bei 100 s abgebrochen) |

Die letzte Zeile ist die erste Falle.

## 2. Falle 1: der Plan, der von einer Klippe fällt

PostgreSQL kann `NOT IN (Unterabfrage)` auf zwei Arten ausführen. Passt die ganze Liste der Werte der Unterabfrage **in `work_mem`**, baut es einmal eine Hash-Tabelle (`hashed SubPlan`) und prüft jedes Mitglied dagegen. Passt sie nicht, **liest es die Liste für jedes Mitglied neu**.

`EXPLAIN` für den Fall mit 1.000.000 Zeilen und der Standardeinstellung zeigte die zweite Art, mit einem Hinweis darauf, was es erwartete:

```text
Parallel Index Only Scan using members_pkey on members  (cost=0.29..558606291.79 ...)
  Filter: (NOT (ANY (id = (SubPlan 1).col1)))
  SubPlan 1
    ->  Materialize  (cost=0.00..24313.00 rows=1000000 width=4)
          ->  Seq Scan on loans
```

Die geschätzten Kosten von **558 Millionen** waren ein Hinweis. Mit 256 MB `work_mem` zeigte dieselbe Abfrage `hashed SubPlan 1` und brauchte 128 ms.

Um zu finden, wo der Plan wechselt, habe ich Kopien der Ausleih-Tabelle mit begrenzter Zeilenzahl angelegt und dasselbe `NOT IN` mit den Standard-4 MB ausgeführt:

| Zeilen in der Unterabfrage | Plan | Zeit |
|---|---|---|
| 25.000 | gehasht | 10 ms |
| 50.000 | gehasht | 13 ms |
| 100.000 | gehasht | 19 ms |
| 200.000 | gehasht | 28 ms |
| 225.000 | gehasht | 51 ms |
| 250.000 | gehasht | 44 ms |
| **275.000** | **nicht gehasht** | **206.353 ms (3 Min. 26 s)** |
| 300.000 / 400.000 / 600.000 / 1.000.000 | nicht gehasht | **bei 100 s abgebrochen** |

{{< bars title="NOT IN gegen NOT EXISTS, Unterabfrage mit 275.000 Zeilen" unit=" ms" >}}
NOT EXISTS | 35
NOT IN, gehasht (250.000 Zeilen) | 44
NOT IN, nicht gehasht | 206353
{{< /bars >}}

(Jede Zeit in der Tabelle ist ein einzelner Lauf, außer den 35 ms für `NOT EXISTS`, dem Median aus 3 Läufen auf derselben Tabelle mit 275.000 Zeilen: 22,6–38,0 ms.)

**25.000 bis 250.000 Zeilen: ein paar Millisekunden. 275.000 Zeilen: 206 Sekunden.** Die Daten wuchsen um 10 %, und die Abfrage wurde etwa **5.900-mal** langsamer als das gleichwertige `NOT EXISTS`. Am SQL hat sich nichts geändert. Auf dem Weg dorthin gab es keine Warnung: Die Abfrage war im Staging schnell, mit der Datenmenge des Vormonats immer noch schnell, und dann nicht mehr.

Die genaue Zeilenzahl der Klippe hängt von `work_mem`, der Breite der Werte und der PostgreSQL-Version ab. Es geht um die Form: Ein Hash, der passt, ist schnell, und einer, der nicht passt, liest die Liste für jedes der 100.000 Mitglieder neu.

## 3. Falle 2: ein NULL, und die Antwort ist leer

In SQL bedeutet `x NOT IN (1, 2, NULL)` dasselbe wie `x <> 1 AND x <> 2 AND x <> NULL`. Der Vergleich von irgendetwas mit `NULL` ergibt „unbekannt“, und `true AND unknown` ist unbekannt, was ein `WHERE` als falsch behandelt.

```sql
select 3 not in (1, 2, null);   -- NULL  (nicht wahr)
select 1 not in (1, 2, null);   -- false
```

| Abfrage | Zurückgegebene Zeilen |
|---|---|
| `members where id not in (1, 2, 3)` | **99.997** |
| `members where id not in (1, 2, null)` | **0** |

Mit einer Unterabfrage ist es dasselbe. Ich habe **eine** Ausleihe mit `member_id = NULL` eingefügt (insgesamt 1.000.001 Zeilen) und die drei Abfragen erneut ausgeführt:

| Abfrage | Zurückgegebene Zeilen (vorher: 10.002) |
|---|---|
| `NOT EXISTS` | **10.002** |
| `LEFT JOIN ... IS NULL` | **10.002** |
| `NOT IN` | **0** |

Kein Fehler, keine Warnung, ein völlig normal aussehendes leeres Ergebnis. Der Bericht über inaktive Mitglieder zeigt keine an, ein Aufräumjob löscht nichts, eine Erinnerungs-E-Mail geht an niemanden, und niemand sieht einen Fehler.

Oft beginnt es mit einer harmlos aussehenden Änderung: ein neuer Importweg, der das Mitglied nicht setzt, eine Spalte, die nullable gemacht wurde, eine Altlast-Zeile, ein soft-gelöschter Datensatz. Gestern lief die Abfrage noch.

Wenn Sie trotzdem `NOT IN` wollen, filtern Sie die NULLs in der Unterabfrage heraus. Mit `where member_id is not null` kamen wieder die richtigen **10.002** zurück (bei 256 MB `work_mem`, damit sie auch in vernünftiger Zeit lief). Das behebt die Korrektheit, nicht Falle 1.

(`IN` hat dieses Problem nicht: `id in (select member_id from loans)` gab 89.998 Mitglieder zurück, also 100.000 minus 10.002, obwohl die NULL-Ausleihe vorhanden war.)

## Die Ergebnisse

| Was ich gemessen habe | Ergebnis |
|---|---|
| `NOT EXISTS` / `LEFT JOIN`, 1.000.000 Ausleihen | **31 ms** / **32 ms** |
| `NOT IN` mit `work_mem = 256MB` | **128 ms**, gehasht |
| `NOT IN`, Standard-`work_mem`, bis 250.000 Zeilen | gehasht, **10–51 ms** |
| `NOT IN`, Standard-`work_mem`, 275.000 Zeilen | **206 s** gegenüber **35 ms** für `NOT EXISTS` |
| `NOT IN`, ab 300.000 Zeilen | **bei 100 s abgebrochen** |
| Ein NULL in `loans.member_id`: `NOT IN` / `NOT EXISTS` | **0** / **10.002** Zeilen |

## Was ich tun würde

- **„Zeilen ohne Treffer“ als `NOT EXISTS` schreiben.** Es ist NULL-sicher, war in diesen Tests nie das langsame, und der Planer kann es mit einem Index in einen Anti-Join verwandeln.
- **`NOT IN (Unterabfrage)` nicht verwenden**, außer die Spalte der Unterabfrage ist per Definition `NOT NULL` und die Liste klein. Selbst dann würde ich `NOT EXISTS` wählen, um nicht darüber nachdenken zu müssen.
- **Den Plan jedes vorhandenen `NOT IN` ansehen:** `hashed SubPlan` ist in Ordnung, ein einfacher `SubPlan` mit einem `Materialize` darunter nicht.
- **Spalten als `NOT NULL` deklarieren, wenn sie es sind.** Ein nullable Foreign Key, der in der Praxis nie null ist, ist eine Falle, die auf den ersten Import wartet.
- **Mit einer NULL-Zeile testen** für jede „not in“- und „not exists“-Abfrage. Ein Test mit 50 Zeilen ohne NULL besteht bei beiden.
- **`work_mem` zu erhöhen** versteckt Falle 1 eine Weile und kostet Speicher bei jeder Abfrage des Servers, die ihn nutzt. Es ist keine Korrektur der Abfrage.

> [!NOTE] Nicht gemessen
> Ich habe `NOT IN` mit einer Literal-Liste aus Tausenden IDs nicht getestet (siehe [IN-Listen mit Tausenden IDs](/tech/where-in-thousands-of-ids/)), ebenso wenig die Form `<> ALL` (sie verhält sich wie `NOT IN`; mein einziger Versuch lief weit länger, als ich warten wollte), andere PostgreSQL-Versionen, zusammengesetzte Schlüssel oder dieselben Abfragen auf anderen Datenbanken. Die Klippe zwischen 250.000 und 275.000 Zeilen gilt für diese Tabelle, dieses `work_mem` und diese Maschine; ich habe sie nicht feiner eingegrenzt, und Größen über 275.000 Zeilen habe ich bei 100 s abgebrochen, ohne sie zu Ende laufen zu lassen, ich weiß also nur, dass sie länger dauern. Zeiten außer den 206 s sind kurz und schwanken um einige Millisekunden.

## Die Checkliste

- [ ] Gibt es ein `NOT IN (select ...)` im Code, in einem Bericht oder in einer Migration?
- [ ] Kann die Spalte in dieser Unterabfrage jemals NULL sein?
- [ ] Zeigt der Plan `hashed SubPlan`, und was passiert, wenn die Unterabfrage größer wird?
- [ ] Gibt es einen Test mit einer NULL-Zeile in den Daten?
- [ ] Könnte die Abfrage ein `NOT EXISTS` sein?

Siehe auch: Weitere Wege, wie eine Abfrage, die im Test funktioniert, mit echten Daten langsam wird, stehen in [warum PostgreSQL Ihren Index ignoriert](/tech/postgres-ignores-your-index/). Lange `IN`-Listen behandelt [IN-Listen mit Tausenden IDs](/tech/where-in-thousands-of-ids/).
