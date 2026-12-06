# ADR-013: Backlog-Repos liegen ausschließlich unter BACKE_HOME

- **Status:** akzeptiert
- **Datum:** 2026-12-06
- **Gilt für:** `repos.md` §2.2, §2.3, §3.3
- **Bezug:** ADR-004, `backe.md` §2.16.1, `backstube.md` §2.9.1, `ui.md` §2.1

## Kontext

Ein Backlog durfte überall liegen: an einem gebundenen Pfad, als Pfad-Wert von `--backlog`, im
aktuellen Verzeichnis. Jede Stelle, die eine Arbeitskopie braucht (Schreibpfad, Sync, Backstube,
UI), musste verwaltete und gebundene Kopien kennen, und ein Backlog-Repo im Arbeitsbereich war
von einem Project-Repo nur am Inhalt zu unterscheiden.

## Entscheidung

Die Arbeitskopie eines Backlogs liegt unter `<BACKE_HOME>/backlogs/<name>/clone/`, physisch
geprüft, ohne Ausnahme. Ein Backlog-Wert ist ein Name oder eine Remote-URL, nie ein Pfad. Ein
vorhandenes Backlog-Repo kommt nur über `backe backlog import` dorthin.

## Alternativen

- **Gebundene Pfade behalten** — zwei Fälle an jeder Stelle; die Verwechslung bleibt möglich.
- **Symlink nach außen erlauben** — dieselbe Ausnahme in anderer Form.

## Folgen

»Eine Arbeitskopie je Backlog und Host« ist eine Eigenschaft des Layouts. Wer das Backlog neben
dem Code haben will, bekommt es nicht. Hosts mit `backlogs.<name>.path` müssen einmal
importieren.
