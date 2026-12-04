# ADR-012: Coding-Agents werden über ACP angebunden

- **Status:** akzeptiert
- **Datum:** 2026-12-04
- **Gilt für:** `backstube.md` §2.11.2, §3.15, §3.23, §3.25
- **Bezug:** `backe.md` §2.20

## Kontext

Die Backstube startet Sessions in einem Arbeitsverzeichnis mit MCP-Servern, schickt Prompts,
empfängt Lebenszeichen, beantwortet Permission-Anfragen und bricht ab. Harnesses wie Claude Code,
Codex CLI oder Gemini CLI haben dafür je eigene Flags und Ausgabeformate, die sich mit jedem
Release ändern.

## Entscheidung

Die Runtime `acp` spricht das Agent Client Protocol über einen eigenen JSON-RPC-2.0-Peer auf
NDJSON. Claude Code läuft über den Adapter `@agentclientprotocol/claude-agent-acp` in einer
festen, geprüften Version; ein neues Release greift erst nach erneuter Prüfung.

## Alternativen

- **Ein Adapter je Harness über dessen CLI-Flags** — für jeden Harness neu zu bauen, bricht mit
  jedem Release.
- **Claude Code headless (`claude -p`) als einzige Runtime** — bindet die Fabrik an einen Hersteller.
- **Ein eigenes Adapter-Protokoll** — erfindet ACP neu.
- **Das ACP-SDK** — eine Runtime-Abhängigkeit für eine Handvoll Methoden.

## Folgen

Modell und Harness sind je Phase wählbar; ein weiterer Harness braucht nur ein ACP-Kommando und
eine Prüfung (`backstube.md` §4.2). Was ein Harness über ACP nicht trägt, etwa Remote Control,
bleibt außerhalb der Runtime `acp`.
