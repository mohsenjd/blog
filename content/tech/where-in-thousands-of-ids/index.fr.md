---
title: "WHERE id IN (...) échoue avec 65 536 identifiants : listes IN, = ANY et lots, mesurés"
date: 2026-12-16T00:03:00Z
draft: false
slug: where-in-thousands-of-ids
description: "J'ai cherché des milliers d'identifiants dans une table PostgreSQL d'un million de lignes depuis JDBC. Une liste IN de 65 536 paramètres a échoué avant même d'atteindre la base. = ANY avec un tableau a traité 200 000 identifiants en 81 ms. Découper en lots de 1 000 était jusqu'à 3,7 fois plus lent et a renvoyé 18 622 lignes en double. Et 200 tailles de liste différentes ont laissé 200 requêtes préparées et 11 Mo de mémoire sur la connexion à la base."
topics: ["databases", "performance"]
tags: ["postgresql", "jdbc", "sql", "prepared-statements", "hibernate"]
related: ["hibernate-n-plus-one", "postgres-ignores-your-index", "jpa-bulk-inserts", "uuid-primary-keys", "hibernate-cartesian-product", "not-in-null-trap"]
tested_with: ["JDK 25", "PostgreSQL 18", "pgjdbc 42.7"]
results:
  - value: "65 536"
    label: "identifiants dans une liste IN : la requête échoue"
  - value: "81 ms"
    label: "pour 200 000 identifiants avec = ANY (?)"
  - value: "18 622"
    label: "lignes en double après découpage en lots"
---

> **TL;DR :** « Charger ces identifiants » commence avec 10 identifiants, et un jour c'est une liste de 70 000 venue d'un import ou d'un export. J'ai cherché des identifiants dans une table PostgreSQL de **1 000 000 de lignes** depuis JDBC. Une **liste IN** de placeholders `?` a fonctionné jusqu'à **65 535** identifiants, et avec **65 536** le pilote **a refusé de l'envoyer**. **`= ANY (?)`** avec un seul paramètre tableau n'a pas cette limite : **200 000 identifiants en 81 ms**, et c'était **4 à 21 % plus rapide** que la liste IN à partir de 1 000 identifiants. Le contournement habituel, des **lots de 1 000**, était **2,2 à 3,7 fois plus lent** qu'un seul tableau, et a renvoyé **18 622 lignes en double** quand le même identifiant apparaissait dans des lots différents. Et comme chaque taille de liste est une requête SQL différente, **200 tailles** ont laissé **200 requêtes préparées** et **11 Mo** de mémoire sur une seule connexion à la base, contre **1,8 Mo** avec un tableau.

## Le montage

- **PostgreSQL 18**, **JDK 25**, JDBC pur avec **pgjdbc 42.7**.
- Une table `book` de **1 000 000** de lignes avec `id` comme clé primaire.
- Des identifiants aléatoires entre 1 et 1 000 000. Chaque mesure est la meilleure de 10 exécutions, après 3 exécutions d'échauffement.

Trois façons d'envoyer les identifiants :

```java
// 1. IN list: one placeholder per id
"select id, title from book where id in (?, ?, ?, ...)"

// 2. One array parameter
var p = c.prepareStatement("select id, title from book where id = any (?)");
p.setArray(1, c.createArrayOf("bigint", ids));

// 3. IN lists of at most 1,000 ids, one query per chunk
```

## 1. La limite : 65 535 paramètres

| Identifiants | IN (?, ?, ...) | = ANY (?) | IN, lots de 1 000 |
|---:|---:|---:|---:|
| 10 | 0,14 ms | 0,13 ms | 0,11 ms |
| 100 | 0,25 ms | 0,22 ms | 0,24 ms |
| 1 000 | 1,39 ms | 1,10 ms | 1,12 ms |
| 10 000 | 10,9 ms | 8,9 ms | 13,9 ms |
| 32 768 | 22,6 ms | 21,7 ms | 47,6 ms |
| 65 535 | 38,1 ms | 34,5 ms | 94,0 ms |
| **65 536** | **échec** | **35,2 ms** | 95,7 ms |
| **200 000** | **échec** | **80,9 ms** | **302,6 ms** |

À 65 536 identifiants, le pilote a levé une exception avant que quoi que ce soit n'atteigne la base :

```text
PreparedStatement can have at most 65,535 parameters. Please consider using
arrays, or splitting the query in several ones, or using COPY.
```

Le nombre de paramètres dans le protocole de PostgreSQL est un champ de 2 octets, c'est donc une limite stricte, et le nombre exact que vous atteignez dépend de la version de votre pilote. Dans tous les cas, c'est une erreur qui n'apparaît jamais dans des tests à 10 identifiants, et qui apparaît la première fois qu'une vraie liste est assez grande.

## 2. `= ANY` n'a jamais été plus lent

Un tableau est un seul paramètre, quelle que soit sa taille, donc il n'y a pas de limite au nombre d'identifiants. Et à chaque taille testée, il était aussi rapide que la liste IN, ou plus, de **4 à 21 %** à partir de 1 000 identifiants. PostgreSQL transforme de toute façon `id in (1, 2, 3)` en `id = any ('{1,2,3}')` en interne ; avec le tableau, le pilote envoie une valeur au lieu de milliers, et le serveur analyse un paramètre au lieu de milliers.

La différence de vitesse est faible, ce n'est donc pas une raison de réécrire du code qui fonctionne. L'absence de limite, si.

## 3. Les lots : plus lents, et des lignes en double

Découper la liste en lots de 1 000 évite aussi la limite, et c'est une correction courante. Cela coûte une requête par lot : **2,2 à 3,7 fois plus lent** qu'un seul tableau à partir de 32 768 identifiants, parce que chaque lot est un aller-retour et un parcours d'index distinct.

La plus grosse surprise était dans le nombre de lignes. Avec 200 000 identifiants aléatoires, certains apparaissent plus d'une fois :

| | Lignes renvoyées |
|---|---:|
| `= ANY (?)` | 181 278 |
| IN, lots de 1 000 | **199 900** |

Au sein d'une même requête, PostgreSQL renvoie chaque ligne correspondante une seule fois, quel que soit le nombre de fois où son identifiant figure dans la liste. D'un lot à l'autre, rien ne supprime les doublons : un identifiant présent dans le lot 3 et dans le lot 150 revient deux fois. **18 622 lignes en trop**, ce qui ferait 18 622 lignes de plus dans un export, ou des éléments comptés deux fois dans un total. Supprimer les doublons des identifiants avant de les découper règle le problème, et c'est facile à oublier.

## 4. Chaque taille de liste est une requête différente

`in (?, ?)` et `in (?, ?, ?)` sont des chaînes SQL différentes. pgjdbc prépare une requête sur le serveur après qu'elle a été utilisée 5 fois sur une connexion, et en garde jusqu'à 256 par connexion par défaut. J'ai exécuté **5 000 requêtes** avec un nombre aléatoire d'identifiants, sur une nouvelle connexion pour chaque style :

| Tailles aléatoires | Style | Durée par requête | Requêtes préparées sur le serveur | Mémoire de la connexion |
|---|---|---:|---:|---:|
| 1 à 200 | IN (?, ?, ...) | 0,25 ms | **200** | **11 Mo** |
| 1 à 200 | = ANY (?) | 0,26 ms | **1** | 1,8 Mo |
| 1 à 1 000 | IN (?, ?, ...) | 1,17 ms | 1 | 1,9 Mo |
| 1 à 1 000 | = ANY (?) | 1,05 ms | 1 | 1,8 Mo |

Avec jusqu'à 200 tailles différentes, la liste IN a laissé **200** requêtes préparées sur la connexion, chacune avec son plan en cache : **11 Mo** de mémoire dans ce processus de la base, contre 1,8 Mo pour la requête unique avec tableau. C'est par connexion, donc un pool de connexions multiplie le total.

Avec jusqu'à 1 000 tailles différentes, il y avait plus de formes que ce que le cache du pilote peut contenir, donc les requêtes étaient évincées avant d'être assez utilisées pour être préparées : peu de mémoire, mais la plupart des requêtes IN étaient analysées et planifiées à chaque fois, et la liste IN était **11 % plus lente** que le tableau. Avec jusqu'à 200 tailles, la vitesse était la même ; la différence était la mémoire.

Hibernate a le même problème avec son propre cache de plans de requêtes, et un réglage pour y répondre, `hibernate.query.in_clause_parameter_padding`, qui arrondit les listes IN à la puissance de 2 supérieure (donc 129 à 256 identifiants partagent une seule requête). Je ne l'ai pas mesuré ici. Il réduit le nombre de formes, mais ne supprime pas la limite de 65 535.

> [!NOTE] Non mesuré
> Je n'ai pas testé d'autres bases de données (leurs limites sont différentes, et certaines limitent le nombre d'éléments d'une liste IN elle-même), de très grands tableaux proches des limites de PostgreSQL, une jointure avec une table temporaire ou `unnest` avec `COPY`, ni `NOT IN` (qui se comporte différemment avec les NULL ; voir [NOT IN a deux pièges](/tech/not-in-null-trap/)). Les durées sont celles d'une base locale ; sur un réseau, chaque lot supplémentaire ajoute un aller-retour complet.

## Les résultats

| Quoi | Résultat |
|---|---|
| Liste IN, 65 536 identifiants | **échec** dans le pilote |
| `= ANY (?)`, 200 000 identifiants | **80,9 ms** |
| `= ANY` contre liste IN, à partir de 1 000 identifiants | **4 à 21 % plus rapide** |
| Lots de 1 000 contre un tableau, à partir de 32 768 identifiants | **2,2 à 3,7 fois plus lent** |
| Lots, 200 000 identifiants aléatoires | **18 622 lignes en double** |
| 200 tailles de liste, liste IN | **200** requêtes préparées, **11 Mo** sur une connexion |
| Idem avec `= ANY` | **1** requête, **1,8 Mo** |

## La checklist

- [ ] Les listes d'identifiants venant d'utilisateurs, de fichiers ou d'autres requêtes utilisent `= ANY (?)` avec un tableau, pas une liste de placeholders
- [ ] Le code qui construit des listes IN est testé avec plus de 65 535 identifiants, ou limite explicitement la taille
- [ ] Si la liste est découpée en lots, les doublons sont supprimés d'abord
- [ ] Les lots sont grands (des milliers), pas une requête pour quelques identifiants
- [ ] Les requêtes Hibernate avec des listes IN variables utilisent `in_clause_parameter_padding`, ou des tableaux
- [ ] Les très grands ensembles (des centaines de milliers) sont chargés dans une table temporaire et joints, au lieu d'être envoyés en paramètre
