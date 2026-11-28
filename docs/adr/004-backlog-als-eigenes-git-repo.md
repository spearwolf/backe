# ADR-004: Ein Backlog ist ein eigenes Git-Repository

- **Status:** akzeptiert
- **Datum:** 2026-11-28
- **Gilt für:** `backe.md` §2.2, §2.16, §3.1, §3.9
- **Bezug:** `backe.md` §2.11, §2.15.2, §4.2

## Kontext

Issues sollen versioniert, verteilt, signiert und bei parallelen Änderungen konfliktarm
zusammengeführt werden (`backe.md` §0.1). Ein Backlog bedient im Normalfall mehrere Code-Repos
(Projekthierarchie und Repo-Registry, `backe.md` §2.9, §2.11).

## Entscheidung

Git ist Pflicht. Ein Backlog ist ein eigenes Repository; ein Code-Repo verweist über eine
eingecheckte `.backlog.jsonc` mit `"backlog": "<git-url>"` darauf, und `backe` verwaltet den
Clone unter `~/.backe/backlogs/`.

## Alternativen

- **Modus ohne Git** — Versionierung, Verteilung, Signaturen und Konfliktbehandlung müssten ein
  zweites Mal gebaut werden.
- **Backlog als Verzeichnis im Code-Repo** — koppelt das Backlog an genau ein Repo, und
  Backlog-Commits verrauschen die Code-Historie.
- **Backlog als Orphan-Branch im Code-Repo** — für Ein-Repo-Projekte denkbar, bleibt späterer
  Ausbau (`backe.md` §4.2).
- **Backlog als Git-Submodule** — technisch möglich, weil ein Submodule für `backe` nur ein
  Verzeichnis mit `.git` ist, aber:
  - Das Superprojekt pinnt einen Commit des Backlogs. Jeder `backe`-Write, bei mehreren Agents
    dutzende pro Stunde, erzeugt im Code-Repo `modified: backlog (new commits)`. Entweder wird
    ständig gebumpt (Rauschen, Konflikte in PRs), oder der Pin wird ignoriert (`ignore = all`),
    dann hat das Submodule keinen Zweck mehr.
  - Submodule-Checkouts stehen detached auf dem gepinnten Commit. `git submodule update` setzt
    sie dorthin zurück und versteckt lokal geschriebene Backlog-Commits; Hintergrund-Sync und
    Superprojekt-Operationen laufen sich gegenseitig in die Quere.
  - Bei einem Backlog für mehrere Code-Repos ist offen, in welches das Submodule gehört.

## Folgen

Wer ein Backlog trotzdem als Submodule einbindet, bekommt einen Abbruch statt eines stillen
Writes auf einen losen Commit (`backe.md` §2.16.1, Schritt 2). Ein Submodule-Modus wird nicht
weiterverfolgt.
