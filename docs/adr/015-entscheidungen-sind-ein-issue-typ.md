# ADR-015: Entscheidungen sind ein eingebauter Issue-Typ

- **Status:** akzeptiert
- **Datum:** 2026-12-08
- **Löst ab:** ADR-008
- **Gilt für:** `backe.md` §2.4, §2.6, §2.13, §2.25, §3.11; `rueckfragen.md` §2.11; `backstube.md` §2.10.3, §3.7
- **Bezug:** `backe.md` §2.15.3, §2.22

## Kontext

ADR-008 machte offene Entscheidungen zu Issues mit `props.kind: decision`, ohne Konzept im Kern.
Mit Rückfragen über das Fragewerkzeug des Harness, Triage-Antworten, Mehrfachauswahl und Veto
hängen Regeln an Skill, Triage, UI und Mensch, die der Kern nicht prüft: `done` ohne Antwort,
Entscheidungen in `in_progress`, wer entschieden hat nur in der Signatur, Regelstatus über `kind`.

## Entscheidung

Entscheidungen bleiben Issues; `depends_on`, `blocked_by` und `next` tragen sie wie bisher. Neu
sind das eingebaute Feld `type: decision` mit `decision` (Optionen, Vorschlag, Mehrfachauswahl,
eigene Antwort) und `answer` (Wahl, wer, warum, wann), ein eigener Lebenszyklus (`done` nur über
`issue.decide`) und Formatversion 2 mit `backe backlog migrate`. Eine Antwort ist keine Regel;
was im Projekt gilt, steht in Proposals und ADRs.

## Alternativen

- **Konvention schärfen** (`by`/`reason` als Properties) — kein Lebenszyklus, `done` ohne Antwort bleibt möglich.
- **Typ als Regel an `props.kind`** — reservierte Property-Namen gegen `backe.md` §2.24; ältere Clients schrieben ohne die Regel, ihre Writes wären im Replay Verletzungen.
- **Mehrere Fragen in einem Issue** — Teilantworten und Teil-Veto im Kern.

## Folgen

Major-Bump der Formatversion, ältere Clients lesen nur. Die Entscheidungsvorlage bleibt die
Schnittstelle zwischen `backe` und Backstube, als Felder statt Properties. `verify` prüft
`answer.by` gegen den Signierer, mit einer nachrechenbaren Ausnahme für die Umstellung.
