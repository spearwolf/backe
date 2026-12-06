# ADR-014: Ein Project-Repo ist sein Nick, sein Pfad steht auf dem Host

- **Status:** akzeptiert
- **Datum:** 2026-12-06
- **Gilt für:** `repos.md` §2.4–§2.6, §2.8, §3.1, §3.2
- **Bezug:** ADR-004, `backe.md` §2.11, §2.15.1, `backstube.md` §2.5.3

## Kontext

Ein Repository im Backlog war seine Remote-URL: Pflichtfeld der Entität und Schlüssel des lokalen
Pfads in der User-Config. Ein Clone ohne Remote ließ sich nicht führen, und der Name folgte dem
Hoster statt dem Verzeichnis, in dem gearbeitet wird.

## Entscheidung

Die Identität eines Project-Repos im Backlog ist sein Nick (`repos/<nick>.md`). `url` ist ein
optionales Merkmal, kanonisch eindeutig, und dient dem Wiedererkennen auf einem zweiten Host oder
Clone. Der lokale Pfad steht nicht in der Entität, sondern je Backlog in der User-Config des Hosts
(`backlogs.<name>.repos.<nick>`).

## Alternativen

- **URL als Pflicht** — schließt Projekte ohne Remote aus.
- **Pfad im Frontmatter der Entität** — der Sync verteilt ihn signiert; ab dem zweiten Host
  falsch.
- **Pfade je Host in der Entität** — verteilt fremde Verzeichnisstrukturen und braucht eine
  Host-Identität.
- **Eigene Datei neben der Arbeitskopie** — ein zweiter Ort für Host-Zustand neben der
  User-Config.

## Folgen

Entitäten bleiben unverändert lesbar. Der Key `repos` der User-Config wird einmal in die
Bindungen übertragen. Zwei Hosts, die dasselbe Project-Repo ohne URL unter verschiedenen Nicks
eintragen, erzeugen zwei Einträge; mit URL ist es ein Replay-Konflikt.
