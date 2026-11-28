# ADR-007: Writes sind über git-native SSH-Commit-Signaturen zurechenbar

- **Status:** akzeptiert
- **Datum:** 2026-11-28
- **Gilt für:** `backe.md` §2.13, §2.16.1, §3.5
- **Bezug:** `backe.md` §2.12, §2.16.2, §3.10

## Kontext

Jede schreibende Operation muss einer registrierten Identität zweifelsfrei zuzuordnen sein
(`backe.md` §0.2), ohne dass Issue-Dateien für Menschen unlesbar werden (`backe.md` §0.4).

## Entscheidung

Signiert wird der Commit, mit Gits eigenem SSH-Signing. Keine eigene Kryptographie, keine
Kanonisierungsprobleme, keine Signaturfelder in Dateien; die Prüfung ist mit
Standardwerkzeugen nachvollziehbar.

## Alternativen

- **Signatur pro Datei im Frontmatter** — bläht jede Datei auf, jeder Hand-Edit invalidiert sie,
  braucht eigene Kanonisierung.
- **Signiertes Append-only-Operationslog als Wahrheit**, Issue-Dateien nur als Projektion —
  maximal merge-fest, aber die Datei, die Menschen editieren, wäre nicht mehr die Wahrheit.

## Folgen

Signaturen hängen an Commits; Workflows, die Commits umschreiben (Squash, Web-Edits), sind
ausgeschlossen. Das Replay beim Sync erzeugt neue Commits mit der Identität der Arbeitskopie
(`backe.md` §2.16.1, §2.16.2) und ist deshalb unkritisch.
