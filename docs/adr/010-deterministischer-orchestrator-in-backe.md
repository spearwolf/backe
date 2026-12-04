# ADR-010: Die Backstube ist ein deterministischer Orchestrator im Paket backe

- **Status:** akzeptiert
- **Datum:** 2026-12-04
- **Gilt für:** `backstube.md` §2.1, §2.9.3, §2.14, §3.1 bis §3.3
- **Bezug:** ADR-001, ADR-003; `backe.md` §2.19, §3.7

## Kontext

Die Backstube steuert Sessions, Phasen, Merges und Rückfragen über viele Stunden. Ob ein Issue
bereit ist, ob eine Session lebt und ob eine Phase fertig ist, sind Fragen mit eindeutiger
Antwort aus Backlog, Runtime und `backstube.status`. Urteil braucht es nur in den Phasen und in
der Triage.

## Entscheidung

Der Orchestrator ist deterministischer TypeScript-Code ohne Sprachmodell, der Befehl `backe loop`
im Repo und Paket von `backe`. Er ruft die Use-Cases des Service-Layers direkt auf wie CLI, MCP
und UI. Die Worker sprechen mit dem Backlog über `backe mcp`. Sprachmodelle sitzen nur in den
Sessions der Phasen und der Triage.

## Alternativen

- **Orchestrator als langlaufende Claude-Session mit `/loop`** — Tokens bei jedem Tick, nicht
  reproduzierbar, nur mit Prompt-Roulette testbar.
- **Hermes Agent als Runtime** — Scheduler und Always-on leisten systemd und eine Schleife ohne
  Tokens; ein zweites Skill-System neben Superpowers verdoppelt die Fläche fürs Debugging; der
  Orchestrator wäre wieder ein Agent.
- **Eigenes Repo `spearwolf/backstube` mit dem CLI-JSON von `backe` als Vertrag** — zwei Releases,
  zwei CIs und ein Versionsabgleich ohne Gegenwert, solange beide im selben Takt entstehen.

## Folgen

Ein Refactoring im Service-Layer zieht die Backstube im selben Commit mit, beide testen in einer
Suite. Nur `backe loop` und `backe ui` laden dessen Code, alle anderen Befehle nie. Ein
Messaging-Gateway bleibt als Ziel
des Kommandos für Meldungen möglich, nicht als Runtime.
