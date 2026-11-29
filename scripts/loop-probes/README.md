# Vorab-Prüfungen der Backstube

Reproduzierbare Prüfungen nach `docs/proposals/backstube.md` §6. Die Ausgabe ist eine Tabelle
`prüfung | ergebnis | beleg`, kein Pass/Fail; das Ergebnis steht in §3.23 und §3.24.

Voraussetzungen: Claude Code ist angemeldet, `npm` liegt auf dem `PATH`. Der Adapter
`@agentclientprotocol/claude-agent-acp` kommt per `npm exec` in den npx-Cache, nichts wird global
installiert. Jeder Lauf startet echte Claude-Sessions in Temp-Verzeichnissen unter `os.tmpdir()`
und kostet einige Turns.

```sh
# (a) Start, Kontext, Skills, MCP-Server und Permission-Anfragen
node scripts/loop-probes/acp-claude.ts                    # Modus aus den Settings des Hosts
node scripts/loop-probes/acp-claude.ts default \
  '{"claudeCode":{"options":{"settings":{"remoteControlAtStartup":false}}}}'

# (b) Vertrauen und Projekt-MCP-Server in einem frischen Worktree
node scripts/loop-probes/trust.ts [modeId]
```
