# ADR-011: Der Ausführungszustand liegt in SQLite, das Backlog gewinnt

- **Status:** akzeptiert
- **Datum:** 2026-12-04
- **Gilt für:** `backstube.md` §2.9.1 bis §2.9.4, §3.14, §3.17
- **Bezug:** ADR-003, ADR-004; `backe.md` §2.20

## Kontext

Die Backstube braucht Wiederaufnahme nach Absturz, ein Journal ihrer Aktionen, Queues und
Budgets. Ihr Zustand steht größtenteils schon im Backlog, ihre Aktionen sind idempotent oder
prüfbar, und die Sessions überleben einen Neustart der Backstube ohnehin. Menschen greifen
zwischen zwei Ticks ins Backlog ein.

## Entscheidung

Eine eingebettete Datenbank `state.db` je Host über `node:sqlite` trägt, was nur die Ausführung
auf diesem Host betrifft: Runs mit ihren Sessions, Journal, Merge-Jobs, Fehler-Fingerprints,
Aufträge. Alles, was ein Mensch
sehen, ändern oder nachvollziehen soll, steht im Backlog, auch `round` und `attempts` je Phase.
Die Fehlerzähler einzelner Schritte (Vorbereitung, frischer Stand, Integration, Merge, Triage,
Freigabe-Commit) liegen nur in der Datenbank. Bei jedem Tick gleicht die Backstube beide Ebenen ab (level-triggered);
widersprechen sie sich, gewinnt das Backlog.

## Alternativen

- **Temporal** — ein zentraler Server plus Datenbank bricht das dezentrale Modell mit Git als
  globaler Wahrheit.
- **Restate** — eine zusätzliche Runtime ohne Gewinn gegenüber einer eingebetteten Datenbank.
- **Eine JSON-Datei als Zustand** — keine atomaren Transaktionen über mehrere Tabellen, kein Journal.
- **Alles im Backlog** — jeder Heartbeat wäre ein signierter Commit.
- **Alles in der Datenbank** — der Mensch sähe nicht, was die Fabrik tut, ein zweiter Host auch nicht.

## Folgen

Keine neue Abhängigkeit und kein eigener Betrieb. Eine verlorene Datenbank kostet Geschichte und
setzt die Fehlerzähler der Schritte zurück, `round` und `attempts` aber nicht; die Backstube
rekonstruiert sie aus Backlog und Runtime. Deterministisches Replay
einer Workflow-Historie gibt es nicht; der Abgleich je Tick ersetzt es und ist tabellengetrieben testbar.
