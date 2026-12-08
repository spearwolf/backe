# ADR-008: Offene Entscheidungen sind eigene Issues

- **Status:** abgelöst durch ADR-015
- **Datum:** 2026-11-28
- **Gilt für:** `backe.md` §2.25, §3.11; `backstube.md` §2.10.2, §3.7
- **Bezug:** `backe.md` §2.6, §2.22, §2.24

## Kontext

Agents stoßen auf Fragen, die ein Mensch entscheiden muss, vor der Arbeit (aus einem Audit) wie
mitten darin (Rückfragen eines Runners oder Workers). Was davon abhängt, darf nicht weiterlaufen,
und beantwortete Entscheidungen sollen als Regeln für spätere Läufe abfragbar bleiben. Die
Backstube baut ihre Rückfragen darauf auf.

## Entscheidung

Eine offene Entscheidung wird ein Issue mit `props.kind: decision`, zugewiesen einem Menschen.
Das Betroffene hängt per `depends_on` daran (vor Arbeitsbeginn) oder geht auf `blocked` mit
`blocked_by` (mitten in der Arbeit). So braucht der Kern kein Entscheidungskonzept, `next`
überspringt Unentschiedenes von selbst, und beantwortete Entscheidungen sind per
`issue list --prop kind=decision --state done` abfragbar.

## Alternativen

- **Eingebautes Feld `decision` mit eigenem State** — größerer Kern.
- **Entscheidung nur als Property am Betroffenen** — für `next` unsichtbar.

## Folgen

Die Form der Entscheidungsvorlage (`backe.md` §2.25) ist die gemeinsame Schnittstelle zwischen
`backe` und der Backstube. Dass `kind: decision` nur menschliche Entscheidungen trägt, regelt die
Backstube (`backstube.md` §3.7).
