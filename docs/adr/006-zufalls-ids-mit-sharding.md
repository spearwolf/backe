# ADR-006: Issue-IDs sind zufällig, die Ablage ist nach ID geshardet

- **Status:** akzeptiert
- **Datum:** 2026-11-28
- **Gilt für:** `backe.md` §2.5, §3.4
- **Bezug:** `backe.md` §2.2, §2.15.3, §2.16

## Kontext

Mehrere Agents und Menschen legen Issues parallel und auch offline an (`backe.md` §0.2). Bei
großen Backlogs darf `issues/` nicht zu einem Verzeichnis mit zehntausenden Einträgen werden:
Jeder Commit schriebe dessen Git-Tree neu, und Menschen verlören beim Durchblättern den Überblick.

## Entscheidung

IDs sind zufällig (`<präfix>-<5 Zeichen Crockford-Base32>`), erzeugt ohne Koordination; die
Kurzform federt ab, dass sie weniger sprechend sind. Ein Issue liegt unter
`issues/<shard>/<id>/`, `<shard>` sind die ersten zwei Zeichen des Zufallsteils: 1024 Shards,
bei bis zu 50 000 Issues höchstens rund 50 Einträge je Verzeichnis.

## Alternativen

- **Zähler-Datei** — Konflikt bei jedem parallelen Create.
- **Laufnummer beim Sync vergeben** — die ID änderte sich nachträglich, Verweise brächen.
- **Ein Shard-Zeichen** — 32 Shards, bei 50 000 Issues rund 1 500 je Verzeichnis.
- **Zwei Ebenen à ein Zeichen** — gleiche Verteilung, ein Verzeichnis mehr pro Pfad, kein Gewinn.
- **Sharding nach Datum** — ein Issue müsste seinen Pfad aus Metadaten statt aus der ID ableiten.

## Folgen

Die Shard-Regel ist Teil der Formatversion; eine Änderung wäre ein Major-Bump mit
Migrationsbefehl. Bei kleinen Backlogs sind die Shards fast leer.
