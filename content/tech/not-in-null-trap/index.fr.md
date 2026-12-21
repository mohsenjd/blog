---
title: "NOT IN a deux pièges : un seul NULL vide le résultat, et une falaise de plan le rend 6 000 fois plus lent"
date: 2026-12-21T00:03:00Z
draft: false
slug: not-in-null-trap
description: "J'ai cherché les 100 000 membres d'une bibliothèque sans aucun emprunt avec NOT IN, NOT EXISTS et LEFT JOIN dans PostgreSQL 18. NOT EXISTS a pris 31 ms. NOT IN a pris 3 minutes 26 secondes sur une sous-requête de 275 000 lignes, et n'a jamais fini en 100 s à partir de 300 000 lignes, parce qu'avec work_mem par défaut le planificateur a cessé de hacher la sous-requête. Ensuite, un seul NULL dans la table des emprunts a fait renvoyer à NOT IN 0 ligne au lieu de 10 002, sans aucune erreur."
topics: ["databases", "performance"]
tags: ["postgresql", "not-in", "not-exists", "null", "work-mem", "anti-join"]
related: ["postgres-ignores-your-index", "where-in-thousands-of-ids", "soft-delete-surprises"]
tested_with: ["PostgreSQL 18"]
results:
  - value: "31 ms contre 206 s"
    label: "NOT EXISTS contre NOT IN sur une sous-requête de 275 000 lignes"
  - value: "10 002 → 0"
    label: "lignes renvoyées par NOT IN après l'ajout d'un NULL"
  - value: "250k → 275k"
    label: "lignes de la sous-requête où NOT IN a cessé d'utiliser un hash"
---

> **TL;DR :** « Les membres qui n'ont jamais emprunté de livre » tient en une requête d'une ligne, et je l'ai écrite de trois façons sur PostgreSQL 18 avec **100 000 membres** et **1 000 000 d'emprunts**. **`NOT EXISTS`** a pris **31 ms**. **`LEFT JOIN ... IS NULL`** a pris **32 ms**. **`NOT IN (select member_id from loans)`** est la version qui se lit le mieux, et elle a deux pièges. **Piège 1, la vitesse :** avec le `work_mem` par défaut (4 Mo), PostgreSQL a haché la sous-requête jusqu'à **250 000** lignes (environ 44 ms), mais à **275 000** lignes il a cessé, et la requête a pris **3 minutes 26 secondes** (206 s) contre **35 ms** pour `NOT EXISTS`, soit environ **5 900 fois plus lent**. À **300 000, 400 000, 600 000 et 1 000 000** de lignes, je l'ai annulée à 100 s. **Piège 2, la justesse :** j'ai ajouté **un seul** emprunt avec un `member_id` à `NULL`, et `NOT IN` a renvoyé **0 ligne** au lieu de **10 002**. Aucune erreur, aucun avertissement. `NOT EXISTS` et `LEFT JOIN` renvoyaient toujours 10 002.

J'ai vu `NOT IN (sous-requête)` passer une revue de code, fonctionner dans des tests de 50 lignes, et partir en production. Elle n'est pas fausse tant que les données sont petites et sans NULL. C'est une requête avec deux conditions qui cessent discrètement d'être vraies.

## Le montage

- **PostgreSQL 18**, en local, `work_mem` par défaut (4 Mo) sauf indication contraire. L'autovacuum n'a pas été touché, et j'ai lancé `VACUUM ANALYZE` après le chargement, pour que le planificateur dispose de statistiques fraîches.
- `members(id primary key, email)` : **100 000** lignes, avec des adresses inventées en `example.com`.
- `loans(id, member_id, book_id)` : **1 000 000** de lignes avec un index sur `member_id`. `member_id` est **nullable** (pas de `NOT NULL`), comme beaucoup de vraies colonnes. Les emprunts ont été attribués à des membres tirés au hasard parmi les 90 000 premiers, donc **10 002** membres n'avaient aucun emprunt.
- Les durées sont la médiane de 3 exécutions, sauf indication contraire.

## 1. Trois façons de dire la même chose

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

Les trois ont renvoyé **10 002** sur les données telles que chargées.

| Requête | Durée (1 000 000 d'emprunts) |
|---|---|
| A : `NOT EXISTS` | **31,0 ms** (30,3–40,1) |
| B : `LEFT JOIN ... IS NULL` | **32,4 ms** (31,9–32,8) |
| C : `NOT IN`, `work_mem = 256MB` | **127,7 ms** (119,7–197,7) |
| C : `NOT IN`, `work_mem` par défaut (4 Mo) | **jamais terminée** (annulée à 100 s) |

La dernière ligne est le premier piège.

## 2. Piège 1 : le plan qui tombe d'une falaise

PostgreSQL peut exécuter `NOT IN (sous-requête)` de deux façons. Si toute la liste des valeurs de la sous-requête **tient dans `work_mem`**, il construit une table de hachage une fois (`hashed SubPlan`) et y compare chaque membre. Si elle ne tient pas, il **relit la liste pour chaque membre**.

`EXPLAIN` pour le cas à 1 000 000 de lignes avec le réglage par défaut a montré la seconde variante, avec une indication de ce qu'il attendait :

```text
Parallel Index Only Scan using members_pkey on members  (cost=0.29..558606291.79 ...)
  Filter: (NOT (ANY (id = (SubPlan 1).col1)))
  SubPlan 1
    ->  Materialize  (cost=0.00..24313.00 rows=1000000 width=4)
          ->  Seq Scan on loans
```

Le coût estimé, **558 millions**, était un indice. Avec 256 Mo de `work_mem`, la même requête affichait `hashed SubPlan 1` et prenait 128 ms.

Pour trouver où le plan change, j'ai fait des copies de la table des emprunts avec un nombre limité de lignes et j'ai exécuté le même `NOT IN`, avec les 4 Mo par défaut :

| Lignes dans la sous-requête | Plan | Durée |
|---|---|---|
| 25 000 | haché | 10 ms |
| 50 000 | haché | 13 ms |
| 100 000 | haché | 19 ms |
| 200 000 | haché | 28 ms |
| 225 000 | haché | 51 ms |
| 250 000 | haché | 44 ms |
| **275 000** | **non haché** | **206 353 ms (3 min 26 s)** |
| 300 000 / 400 000 / 600 000 / 1 000 000 | non haché | **annulée à 100 s** |

{{< bars title="NOT IN contre NOT EXISTS, sous-requête de 275 000 lignes" unit=" ms" >}}
NOT EXISTS | 35
NOT IN, haché (250 000 lignes) | 44
NOT IN, non haché | 206353
{{< /bars >}}

(Chaque durée du tableau est une exécution unique, sauf les 35 ms de `NOT EXISTS`, qui sont la médiane de 3 exécutions sur la même table de 275 000 lignes : 22,6–38,0 ms.)

**De 25 000 à 250 000 lignes : quelques millisecondes. À 275 000 lignes : 206 secondes.** Les données ont grossi de 10 %, et la requête est devenue environ **5 900 fois** plus lente que le `NOT EXISTS` équivalent. Rien n'a changé dans le SQL. Aucun avertissement en route : la requête était rapide en préproduction, encore rapide avec le volume du mois précédent, puis plus du tout.

Le nombre de lignes exact de la falaise dépend de `work_mem`, de la largeur des valeurs et de la version de PostgreSQL. C'est la forme qui compte : un hash qui tient est rapide, et un hash qui ne tient pas relit la liste pour chacun des 100 000 membres.

## 3. Piège 2 : un seul NULL, et la réponse est vide

En SQL, `x NOT IN (1, 2, NULL)` signifie `x <> 1 AND x <> 2 AND x <> NULL`. Comparer quoi que ce soit à `NULL` donne « inconnu », et `true AND unknown` est inconnu, qu'un `WHERE` traite comme faux.

```sql
select 3 not in (1, 2, null);   -- NULL  (pas vrai)
select 1 not in (1, 2, null);   -- false
```

| Requête | Lignes renvoyées |
|---|---|
| `members where id not in (1, 2, 3)` | **99 997** |
| `members where id not in (1, 2, null)` | **0** |

Avec une sous-requête, c'est pareil. J'ai inséré **un seul** emprunt avec `member_id = NULL` (1 000 001 lignes en tout) et relancé les trois requêtes :

| Requête | Lignes renvoyées (avant : 10 002) |
|---|---|
| `NOT EXISTS` | **10 002** |
| `LEFT JOIN ... IS NULL` | **10 002** |
| `NOT IN` | **0** |

Aucune erreur, aucun avertissement, un résultat vide parfaitement normal en apparence. Le rapport qui liste les membres inactifs n'en montre aucun, une tâche de nettoyage ne supprime rien, un e-mail de rappel ne part à personne, et personne ne voit d'échec.

Tout commence souvent par un changement d'apparence anodine : un nouveau chemin d'import qui ne renseigne pas le membre, une colonne rendue nullable, une ligne historique, un enregistrement supprimé logiquement. La requête fonctionnait hier.

Si vous tenez à `NOT IN`, filtrez les NULL dans la sous-requête. Avec `where member_id is not null`, elle a de nouveau renvoyé les **10 002** attendus (avec 256 Mo de `work_mem`, pour qu'elle s'exécute aussi en un temps raisonnable). Cela corrige la justesse, pas le piège 1.

(`IN` n'a pas ce problème : `id in (select member_id from loans)` a renvoyé 89 998 membres, c'est-à-dire 100 000 moins 10 002, avec l'emprunt à NULL présent.)

## Les résultats

| Ce que j'ai mesuré | Résultat |
|---|---|
| `NOT EXISTS` / `LEFT JOIN`, 1 000 000 d'emprunts | **31 ms** / **32 ms** |
| `NOT IN` avec `work_mem = 256MB` | **128 ms**, haché |
| `NOT IN`, `work_mem` par défaut, jusqu'à 250 000 lignes | haché, **10–51 ms** |
| `NOT IN`, `work_mem` par défaut, 275 000 lignes | **206 s** contre **35 ms** pour `NOT EXISTS` |
| `NOT IN`, 300 000 lignes et plus | **annulée à 100 s** |
| Un NULL dans `loans.member_id` : `NOT IN` / `NOT EXISTS` | **0** / **10 002** lignes |

## Ce que je ferais

- **Écrire « les lignes sans correspondance » avec `NOT EXISTS`.** Il est sûr face aux NULL, il n'a jamais été le lent dans ces tests, et le planificateur peut le transformer en anti-jointure en s'appuyant sur un index.
- **Ne pas utiliser `NOT IN (sous-requête)`** sauf si la colonne de la sous-requête est `NOT NULL` par définition et que la liste est petite. Même alors, je choisirais `NOT EXISTS` pour ne pas avoir à y penser.
- **Regarder le plan de tout `NOT IN`** que vous avez déjà : `hashed SubPlan` est bon, un simple `SubPlan` avec un `Materialize` dessous ne l'est pas.
- **Déclarer `NOT NULL` les colonnes qui le sont.** Une clé étrangère nullable qui n'est jamais nulle en pratique est un piège qui attend le premier import.
- **Tester avec une ligne NULL** dans les données pour chaque requête « not in » et « not exists ». Un test de 50 lignes sans NULL passe pour les deux.
- **Augmenter `work_mem`** masque le piège 1 pour un temps, et coûte de la mémoire à chaque requête du serveur qui l'utilise. Ce n'est pas une correction de la requête.

> [!NOTE] Non mesuré
> Je n'ai pas testé `NOT IN` avec une liste littérale de milliers d'identifiants (voir [les listes IN avec des milliers d'identifiants](/tech/where-in-thousands-of-ids/)), la forme `<> ALL` (elle se comporte comme `NOT IN` ; ma seule tentative a duré bien plus longtemps que je ne voulais attendre), d'autres versions de PostgreSQL, des clés composites, ni les mêmes requêtes sur d'autres bases. La falaise entre 250 000 et 275 000 lignes vaut pour cette table, ce `work_mem` et cette machine ; je ne l'ai pas affinée davantage, et les tailles supérieures à 275 000 lignes ont été annulées à 100 s sans aller au bout, donc je sais seulement qu'elles prennent plus longtemps. Les durées autres que les 206 s sont courtes et varient de quelques millisecondes.

## La checklist

- [ ] Y a-t-il un `NOT IN (select ...)` dans le code, un rapport ou une migration ?
- [ ] La colonne de cette sous-requête peut-elle un jour être NULL ?
- [ ] Le plan indique-t-il `hashed SubPlan`, et que se passe-t-il quand la sous-requête grossit ?
- [ ] Existe-t-il un test avec une ligne NULL dans les données ?
- [ ] La requête pourrait-elle être un `NOT EXISTS` ?

À lire aussi : d'autres façons dont une requête qui marche en test devient lente avec de vraies données sont dans [pourquoi PostgreSQL ignore votre index](/tech/postgres-ignores-your-index/). Les longues listes `IN` sont dans [les listes IN avec des milliers d'identifiants](/tech/where-in-thousands-of-ids/).
