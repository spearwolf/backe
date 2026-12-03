# ADR-009: Backlog-Repos liest und schreibt backe im eigenen Prozess

- **Status:** akzeptiert
- **Datum:** 2026-12-02
- **Gilt für:** `backe.md` §2.13 (Lesen der Historie), §2.16.1 Schritt 4, §2.20 (Git-Anbindung), §2.26
- **Bezug:** ADR-004, ADR-007, `backstube.md` §2.9.3

## Kontext

Das Backlog-Repo ist die Datenbank von backe, angesprochen bisher nur über die git-CLI: Jede
Grundoperation — Ref lesen, Branch prüfen, Abstammung, Objekt lesen, Baum bauen, Ref setzen —
ist ein eigener Prozess. Gemessen am 2026-12-02 (Linux, git 2.56): `new` 30 git-Prozesse,
`issue claim` 33, `sync` ohne Neues 31, `verify` über 33 Commits 84; ein Backstube-Szenario mit
einem Issue 4458, nach einem prozessweiten Cache für Objekt-IDs 2758. Ein git-Prozess kostet
lokal 1,2 ms, das Lesen einer Ref-Datei 0,004 ms; auf macOS-Runnern liefen die Loop-Tests über
ihr Zeitbudget. Die Kosten wachsen mit Rollen × Ticks (`backstube.md` §2.9.3), nicht mit der
Größe des Backlogs.

backe hat zwei git-Welten: Backlog-Repos legt es selbst an, nutzt sie häufig und braucht dort nur
Refs, Objekte, signierte Commits, Fetch und Push. Code-Repos der Backstube gehören dem Nutzer,
werden selten berührt und brauchen worktree, merge, rebase, Hooks und LFS.

## Entscheidung

Für Backlog-Repos liest backe Refs und Objekte im eigenen Prozess (Node `fs`, `zlib`, `crypto`),
rechnet Abstammung, Commit-Listen und Baum-Diffs darüber und baut Bäume und Commits selbst. Über
die git-CLI laufen weiter: Fetch und Push, das Signieren mit `ssh-keygen -Y sign`, die
Signaturprüfung (ADR-007), Ref-Updates mit Vorwert und Reflog, der Index der Arbeitskopie, LFS
und alles an Code-Repos.

Der Store bedient nur Repos mit bekanntem Profil: Ref-Format `files`, Objektformat SHA-1 oder
SHA-256, Objekte lose, in Packs oder über Alternates, kein Partial Clone, kein Shallow. Jedes
andere Repo läuft vollständig über die CLI. Prozessbudgets je Operation sind Spec (`backe.md`
§2.26) und durch Tests gesichert; jede Primitive des Stores ist differentiell gegen die CLI
getestet.

## Alternativen

- **CLI behalten, nur Budgets** — wenig Risiko, keine neue Technik, aber vermutlich nicht unter
  8–10 Prozesse je Write; die Kosten bleiben proportional zu Rollen × Ticks. Bleibt als erste
  Stufe Teil der Entscheidung.
- **Dauerhafter `git cat-file --batch-command` je Repo** — spart Starts beim Objektlesen, meldet
  nach `repack` und `prune` aber vorhandene Objekte als fehlend (geprüft 2026-12-02) und löst
  Refs, Bäume und Abstammung nicht.
- **isomorphic-git** — reines JS, aber ohne SSH-Transport und Worktrees; Signieren nur über einen
  Callback.
- **libgit2 (es-git, NodeGit)** — vollständig im Prozess, aber ein nativer Binärteil je
  Plattform, Version 0.x bzw. veraltet, und eine zweite git-Implementierung mit eigenem
  Verhalten bei Config, Hooks und SSH-Auth neben der CLI, die Code-Repos ohnehin brauchen.

## Folgen

- Keine neue Runtime-Abhängigkeit; `git` ≥ 2.38 und `ssh-keygen` bleiben Systemvoraussetzungen.
- backe trägt Code, der git-Formate liest und schreibt (Packs mit Deltas, Alternates,
  packed-refs). Fehler dort träfen Verify; darum Differential-Tests über erzeugte Historien samt
  gc- und repack-Zuständen und CLI-Fallback für jedes unbekannte Profil.
- `init` und `backlog clone` legen Backlog-Repos mit Ref-Format `files` an, bis der Store
  reftable liest.
- Der Schreibpfad baut den Commit ohne temporären Index; Signatur, Ref-Update und Index-Abgleich
  bleiben je ein Prozess.
- Dass die Backstube mehrere Klone desselben Backlogs je Tick prüft, ändert diese ADR nicht; die
  Arbeit wird billiger, nicht weniger.
