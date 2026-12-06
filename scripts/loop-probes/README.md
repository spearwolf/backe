# Vorab-Prüfungen der Backstube

Reproduzierbare Prüfungen nach `docs/proposals/backstube.md` §5. Die Ausgabe ist eine Tabelle
`prüfung | ergebnis | beleg`, kein Pass/Fail; das Ergebnis steht in §3.23, §3.24, §3.31, §3.32 und §3.33.
(f) prüft für `docs/proposals/rueckfragen.md` §4.2, ihr Ergebnis steht dort.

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

# (d) Modus auto, Skills und MCP-Server des Hosts, Hook aus _meta
node scripts/loop-probes/host-tools.ts [modeId]          # Default auto, `-` lässt den Modus des Hosts

# (e) OpenCode für die Triage: Modus und Modell als Config-Option, Skill-Verzeichnis, Lesen
#     außerhalb von cwd, Permission-Config der Triage
node scripts/loop-probes/acp-opencode.ts [model]         # Default openrouter/moonshotai/kimi-k3.1-pro

# (f) Rückfragen: AskUserQuestion als Form-Elicitation, Parken mit offener Frage per
#     session/cancel bzw. Prozessende, Fortsetzung per session/resume und session/load
node scripts/loop-probes/acp-ask.ts [modeId]               # Default auto, `-` lässt den Modus des Hosts

# (c) Remote Control aus einem Skript: interaktive Session in tmux `bs-ask-probe`
node scripts/loop-probes/remote-control.ts
node scripts/loop-probes/remote-control.ts --kill
```

(c) braucht `tmux` und den Menschen mit der Claude-App am Handy. Das Skript startet eine echte
Remote-Control-Session (Temp-Repo mit frischem Worktree, Settings-Allowlist, Echo-MCP-Server),
wartet bis zu 120 s auf Echo-Aufruf und URL im Pane und liest daraus die Prüfungen 1 bis 4
(Vertrauens- oder MCP-Abfrage, Prompt ohne Tastendruck, URL samt `--session-id`, Allowlist). Prüfung 5
(Session in der App, Benachrichtigung) ist die Zeile `manuell`: Das Skript fragt nicht, es lässt
die tmux-Session stehen. Die letzten 60 Zeilen des Panes liegen als `pane.txt` im Temp-Verzeichnis,
der Pfad steht in der Ausgabe. `--kill` beendet `bs-ask-probe` und löscht das Temp-Verzeichnis. Läuft
`bs-ask-probe` schon, bricht das Skript ab, ohne sie anzufassen.

(e) braucht `opencode` auf dem `PATH` und eine Anmeldung bei OpenRouter (`opencode auth login`).
Zwei Sessions: die erste wie die Triage, die zweite mit `OPENCODE_DISABLE_CLAUDE_CODE_SKILLS=1`;
findet nur die erste `backstube-triage`, stammen die Skills aus `~/.claude/skills`.
