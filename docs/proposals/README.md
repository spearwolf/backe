# Proposals

Verbindliche Spezifikation, eine Datei je Domain. Der Status jedes Proposals
steht in seinem Kopf, nicht hier.

| Proposal | Kürzel | Zuständig für — hier gewinnt es |
| --- | --- | --- |
| [`backe.md`](./backe.md) | BK | Das gesamte `backe`-Tool: Datenmodell, Dateiformate, Signaturen, Kontext, Sync, CLI, MCP, Build und CI |
| [`backstube.md`](./backstube.md) | BS | Die Backstube (`backe loop`): Orchestrator, Workflow-Engine und Ausführungsdatenbank, Worker-Vertrag, Harness-Anbindung, Merge-Queue, Rückfragen und Triage |
| [`repos.md`](./repos.md) | RP | Backlog-Repos und Project-Repos: Begriffe, Ort der Backlog-Repos, Project-Repo als Entität und Bindung, Erkennung aus dem Arbeitsverzeichnis, automatische Registrierung |
| [`rueckfragen.md`](./rueckfragen.md) | RF | Rückfragen der Worker: Fragewerkzeug des Harness über ACP-Elicitation, Frage als Issue, Live-Fenster, Parken und Fortsetzen derselben Session, Aufbereitung durch die Triage, Entscheidung als Issue-Typ |
| [`ui.md`](./ui.md) | UI | `backe ui`: lokale Web-Oberfläche, HTTP-API, Live-Updates, Ansichten Backlog, Board, Issue, Settings |

Ein Kürzel ist die einzige Definition und wird nie geändert oder neu vergeben.
Verweise in `docs/` und `ROADMAP.md` dürfen es nutzen (`BK §3.2`); Code, Tests
und Commit-Messages schreiben den Dateinamen.

## Vorrang

BK vor BS. BS ist der Befehl `backe loop` und nutzt den Service-Layer von BK
wie die übrigen Adapter, ohne dessen Prüfungen zu umgehen; was BS von BK
zusätzlich braucht, steht dort als Wunsch (BS §4.2) und wird erst verbindlich,
wenn BK es aufnimmt.

BK vor UI. UI ist ein Adapter über den Service-Layer wie CLI und MCP; was UI
zusätzlich braucht, steht in UI §4.2 und wird erst verbindlich, wenn BK es
aufnimmt.

BS und UI berühren sich nur im Tab Loop (UI §2.18): Was der Zustand der
Backstube bedeutet und welche Felder ihr Lesemodell trägt, regelt BS (§2.14);
wie die UI ihn überträgt und darstellt, regelt UI.

RP vor BK, BS und UI in den Abschnitten aus RP §4.1.

RF vor BS in den Abschnitten aus RF §4.1, auch vor ADR-012. Für den
Entscheidungstyp (RF §2.8, §2.11) RF vor BK, BS und UI; ADR-008 ist durch
ADR-015 abgelöst.

Wird `backe.md` in Domains aufgeteilt (naheliegend: Datenmodell, Signaturen &
Sync, CLI & MCP), legt dieser Abschnitt die Reihenfolge innerhalb von BK fest.
