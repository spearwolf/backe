# ADR-005: Entitäten sind Markdown mit YAML-Frontmatter, Configs sind JSONC

- **Status:** akzeptiert
- **Datum:** 2026-11-28
- **Gilt für:** `backe.md` §2.3, §2.15, §3.2
- **Bezug:** `backe.md` §2.4, §3.3

## Kontext

Issue-Dateien sollen von Hand editierbar, maschinenlesbar und zeilenweise diffbar sein
(`backe.md` §0.1, §0.4). Configs sollen Kommentare tragen dürfen.

## Entscheidung

Entitäten sind Markdown-Dateien mit YAML-Frontmatter: Der Issue-Text ist Markdown, die Datei
rendert auf jeder Forge, und das Frontmatter ist für Agents trivial zu lesen. Configs sind JSONC,
weil der User es so vorgibt und Kommentare in Configs gewollt sind.

## Alternativen

- **Reines YAML** — die Beschreibung als Block-Scalar ist unangenehm zu editieren.
- **JSON** — nicht menschlich editierbar, Escaping im Text.
- **TOML-Frontmatter** — weniger verbreitet, kein Gewinn.

## Folgen

Die kanonische Serialisierung (`backe.md` §3.3) baut auf diesem Format auf; den Body fasst
`backe` nur an, wenn der User ihn ausdrücklich ändert (`backe.md` §2.4).
