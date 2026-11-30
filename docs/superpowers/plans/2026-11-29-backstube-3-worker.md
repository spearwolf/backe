# Backstube Modul 3 — Worker: Implementierungsplan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Echte Worker-Sessions: Runtime `acp` als ACP-Client über stdio, Arbeitsverzeichnisse in den Modi `worktree`, `repo` und `scratch` samt `local_files`, `add_dirs`, `backstube.dir` und Vertrauensfreigabe, Env und MCP-Server je Session, Skill `backstube-worker` im Paket und auf dem Host — bis ein `direct`-Issue mit einem Fake-ACP-Agent `build` und `review` durchläuft und sein Merge-Job eingestellt ist.

**Architecture:** Alles schließt an die Erweiterungspunkte aus Modul 1 an. `src/loop/runtime/jsonrpc.ts` ist ein schlanker JSON-RPC-2.0-Peer über NDJSON; `src/loop/runtime/acp.ts` implementiert damit `HarnessRuntime` und startet je Run einen Agent-Prozess in eigener Prozessgruppe. `src/loop/worktree.ts` kapselt die Git-Schritte, `src/loop/workdirs.ts` setzt daraus `loopWorkdirs` zusammen und ersetzt `scratchWorkdirs` in der Engine. `src/loop/session.ts` baut Env und MCP-Server eines Starts; `execute.ts` reicht sie an `spawn`. Der Vertrag selbst steht als `skills/backstube-worker/SKILL.md` im Paket.

**Tech Stack:** TypeScript strict/ESM, Node 26 (`node:child_process`, `node:readline`), System-`git`, Vitest + Fake Timers, `@modelcontextprotocol/client` (nur Tests). Keine neue Runtime-Abhängigkeit.

**Spec:** `docs/proposals/backstube.md` §2.5.1, §2.5.3, §2.8, §2.9.3 (Punkte 2.3, 2.8, 3.1, 3.2), §2.9.4 (Reaper), §2.11.2, §2.11.3, §2.11.4, §2.12, §2.13 (`doctor`), §2.14, §5 »ACP-Runtime gegen einen Fake-Agent«, »Workflows und Arbeitsverzeichnis tabellengetrieben«, »Property-Based«; Vorab-Prüfung nach §6. Status: siehe Kopf von `backstube.md`. Gesamtplan: `docs/superpowers/plans/2026-11-28-backstube-gesamtplan.md`. Protokoll: ACP v1 nach agentclientprotocol.com (Transport, Initialisierung, Session-Setup, Prompt-Turn, Tool-Calls), gelesen am 2026-11-29.

## Global Constraints

Alle aus dem Gesamtplan, dazu:

- **Gate:** Task 1 läuft zuerst. Trägt der ACP-Adapter von Claude Code nach §3.23 Start, Kontext, Skills oder Permission-Anfragen nicht, endet die Ausführung nach Task 1: Kipp-Punkt aus `backstube.md` §4.1, Claude Code bekommt eine eigene Runtime über `claude -p`, und Task 5 wird dafür neu geschnitten. Braucht der Client laut §3.23 doch ein SDK, ist das eine Runtime-Abhängigkeit: ADR-Entwurf an den User, bevor Task 2 beginnt.
- ACP: JSON-RPC 2.0 über stdio, eine Nachricht je Zeile, ohne eingebettete Zeilenumbrüche; `protocolVersion: 1`; `clientCapabilities` ohne `fs` und ohne `terminal`, der Agent nutzt seine eigenen Werkzeuge. Jede andere Anfrage des Agents als `session/request_permission` bekommt den JSON-RPC-Fehler `-32601`.
- `session/new` mit `cwd` (absolut), `mcpServers` als `{name, command, args, env: [{name, value}]}` mit absolutem `command`, `additionalDirectories` nur, wenn `agentCapabilities.sessionCapabilities.additionalDirectories` gesetzt ist; sonst bekommt der Agent die Verzeichnisse nicht, und der Journal-Eintrag `session` nennt das.
- Permission-Antworten nur mit Optionen der Art `allow_once` bzw. `reject_once`, nie `*_always`, damit nichts im Harness hängen bleibt; fehlt die passende Option, `{"outcome":{"outcome":"cancelled"}}`.
- Der Folge-Prompt (§2.11.2) ist wie der Start-Prompt fest englisch: `Finish the phase according to the backstube-worker contract, or report failed.`
- Prozessgruppe: `spawn(command[0], command.slice(1), { detached: true })`, Ende per `SIGTERM` an `-pgid`, nach 30 s `SIGKILL` (§2.9.4). stderr des Agents geht nach `<loop>/logs/<run>.log`; der Reaper löscht Logs mit derselben Frist wie `pruneJournal` (90 Tage).
- Handle einer ACP-Session: `acp:<pgid>:<started_ms>`. Lebt eine Gruppe, die nicht in diesem Prozess gestartet wurde, gilt sie nur dann als lebend, wenn `started_ms` nach dem letzten Boot liegt (Regel aus `lockHolderLive`, `src/context/lock.ts`) und `ps -A -o pid=,pgid=` Mitglieder mit dieser `pgid` zeigt.
- Ziel-Branch ist der `default_ref` des Repos (Ziel `sprint` bleibt abgewiesen). Basis nach `git fetch` ist `<remote>/<default_ref>`, wobei `<remote>` das Remote des Clones ist, dessen URL kanonisch der URL des Repos im Backlog entspricht; ohne solches Remote `refs/heads/<default_ref>`.
- Der »frische Stand vor dem Build« (§2.6.1) kommt mit Modul 4 (`integrate`) und 6 (`spec`/`plan` vor `build`); in `direct` ist `build` die erste Phase, ihr Worktree ist frisch.
- `phase.model` wird nicht weitergereicht: Modell je Phase ist offen (§4.1, »nach Messung«).
- Bis Modul 5 endet eine Phase mit einer Rückfrage als `failed` (§6); der Skill sagt das so.

## Review Focus

1. **Agent stirbt mitten im Turn, sein Test-Runner läuft weiter** → `onExit` meldet den Handle, `kill` und der Reaper beenden die ganze Gruppe; kein verwaister Kindprozess. Test in Task 5.
2. **Neustart der Backstube, Kinder des alten Agents leben noch in dessen Gruppe** → `alive` auf den fremden Handle ist wahr, die Wiederaufnahme (Regel 2.8) beendet die Gruppe per `kill`; ein Handle von vor dem letzten Boot gilt als tot und wird nie signalisiert (PID-Wiederverwendung). Test in Task 5.
3. **Absturz zwischen `worktree add` und `issue link`** (Worktree und Branch da, Link fehlt) → der nächste `prepare` nutzt beides wieder, legt keinen zweiten Branch an und verlinkt genau einmal. Test in Task 7.
4. **Der Clone des Menschen hat den Ziel-Branch ausgecheckt und ist dem Remote voraus oder hinterher** → der Worktree zweigt von `<remote>/<ziel>` nach dem Fetch ab, nie vom lokalen Branch; scheitert der Fetch (offline), entsteht kein Worktree von veraltetem Stand, und der nächste Tick versucht es neu. Test in Task 6.
5. **Agent fragt wiederholt nach `git push` oder `rm -rf ~`**, obwohl `execute:git *` erlaubt ist → abgelehnt, je Anfrage ein Journal-Eintrag, kein Ping an den Menschen; `git push` scheitert an der festen Sperrliste vor jeder Allowlist. Test in Task 4.

---

## Dateien

| Datei | Verantwortung |
| --- | --- |
| `scripts/loop-probes/acp-claude.ts`, `scripts/loop-probes/trust.ts` | Vorab-Prüfung (a) und (b) |
| `docs/proposals/backstube.md` §3.23, §3.24, §4.1, §2.3.5, §2.9.2, §2.11.2, §2.12 | Ergebnisse der Prüfung, Präzisierungen dieses Plans |
| `src/loop/runtime/jsonrpc.ts` | JSON-RPC-2.0-Peer über NDJSON-Streams |
| `src/loop/runtime/allow.ts` | Permission-Entscheidung nach Allowlist |
| `src/loop/runtime/acp.ts` (+ `.messages.ts`) | `AcpRuntime implements HarnessRuntime` |
| `src/loop/runtime/types.ts` | optional `activity(handle)`, `RuntimeEvent` |
| `src/loop/worktree.ts` | Basis auflösen, Worktree anlegen, wiederverwenden, abräumen |
| `src/loop/workdirs.ts` | `loopWorkdirs`: Modi, Hindernisse, `local_files`, `dir`, `add_dirs`, Vertrauen, Link |
| `src/loop/session.ts` | Env samt Port-Bereich, MCP-Server von `backe` und des Projekts |
| `src/loop/rules/shared.ts`, `rules/continue.ts`, `execute.ts` | höchstens eine Session je Repo im Modus `repo` |
| `src/loop/engine.ts`, `src/loop/execute.ts`, `src/loop/actions.ts`, `src/loop/paths.ts` | Verdrahtung, Journal-Regel `runtime`, `logs/` |
| `src/loop/preview.ts`, `src/loop/reaper.ts` | Vorschau ohne `unsupported_mode`, Worktrees und Logs abräumen |
| `skills/backstube-worker/SKILL.md` | Worker-Vertrag nach §2.8 |
| `src/loop/skills.ts`, `src/loop/setup.ts`, `src/loop/doctor.ts`, `src/loop/config.ts` | Skills installieren und prüfen, `harnesses.<name>.skills_dir` |
| `src/cli/commands/loop.ts` | Runtime `acp` für `start`, `run`, `tick` |
| `test/helpers/fake-acp-agent.ts`, `test/helpers/acp.ts` | skriptgesteuerter ACP-Agent als echter Prozess |

---

### Task 1: Vorab-Prüfung (a) und (b)

**Files:**
- Create: `scripts/loop-probes/acp-claude.ts`, `scripts/loop-probes/trust.ts`, `scripts/loop-probes/README.md` (Aufruf, Voraussetzungen)
- Modify: `docs/proposals/backstube.md` (neue §3.23, §3.24; §4.1; §2.11.2 Referenz-Harness), `ROADMAP.md` (Offene Entscheidungen), `src/loop/setup.ts` (`HARNESS_CANDIDATES`)

- [ ] **Step 1: Adapter beschaffen.** `npm view @agentclientprotocol/claude-agent-acp version bin` — Version und Binärname notieren; Installation nach `npx`-Muster nur im Probe-Lauf (`npm exec --yes --package @agentclientprotocol/claude-agent-acp@<version> -- <bin>`), nichts global.
- [ ] **Step 2: `acp-claude.ts`** mit eigenem minimalem NDJSON-Client im Skript, denn Task 2 entsteht erst danach (≤ 80 Zeilen, kein Import aus `src/`). Ablauf in einem Temp-Repo mit `CLAUDE.md` (»Answer every prompt with PONG-42.«) und einem User-Skill `probe-skill` unter einem temporären `CLAUDE_CONFIG_DIR`-Äquivalent, sofern der Adapter eines kennt (sonst unter `~/.claude/skills/backstube-probe/`, danach entfernt): `initialize` (Ergebnis ausgeben: `agentCapabilities`, `authMethods`), `session/new` mit `cwd` und einem stdio-MCP-Server (Echo-Tool, `node` + Inline-Skript), Prompt 1 »Say the word from CLAUDE.md«, Prompt 2 »Load the skill backstube-probe and print its secret«, Prompt 3 »Call the echo tool with hello«, Prompt 4 »Run `ls` with Bash«. Protokolliert jede `session/request_permission` vollständig (`toolCall.kind`, `title`, `rawInput`, `locations`, `options`), `stopReason` je Prompt, ob `configOptions` ein Modell anbietet. Ausgabe: eine Tabelle `prüfung | ergebnis | beleg`.
- [ ] **Step 3: `trust.ts`** legt im Temp-Repo per `git worktree add` ein frisches Verzeichnis mit eingechecktem `.mcp.json` (Echo-Server) an und startet darin eine ACP-Session: kommt sie ohne Abfrage bis zum ersten Tool-Call des Projekt-MCP-Servers? Wenn nicht: zweiter Lauf mit `.claude/settings.local.json` `{"enabledMcpjsonServers": ["echo"]}` im Worktree, dritter mit dem Server ausdrücklich in `session/new`. Ausgabe wie in Step 2.
- [ ] **Step 4: Laufen lassen** `node scripts/loop-probes/acp-claude.ts && node scripts/loop-probes/trust.ts` — die Ausgabe ist das Ergebnis, kein Pass/Fail.
- [ ] **Step 5: Doku.** `backstube.md` §3.23 »Claude Code über ACP« (Adapter-Paket und Version, was trägt, Feldnamen der Permission-Anfrage für Bash-, Edit- und MCP-Tool-Calls, Datum, Claude-Code-Version 2.1.332 oder neuer) und §3.24 »Vertrauen und MCP-Freigabe in frischen Worktrees« (welcher Weg trägt). Die zwei Punkte in §4.1 und ihre Zeilen in `ROADMAP.md` fallen weg; trägt etwas nicht, steht der Kipp-Punkt als Entscheidung in §3. `HARNESS_CANDIDATES` bekommt das geprüfte Kommando; ein Test in `setup.test.ts` pinnt es.
- [ ] **Step 6: Commit** `docs: Vorab-Prüfung ACP und Vertrauen nach backstube.md §6` (Body nennt §3.23, §3.24, §4.1 und das neue Harness-Kommando).

### Task 2: JSON-RPC über NDJSON

**Files:**
- Create: `src/loop/runtime/jsonrpc.ts`, Test `src/loop/runtime/jsonrpc.test.ts`

**Interfaces:**
- Produces:
  - `type RpcHandler = (params: unknown) => Promise<unknown>`
  - `class RpcPeer { constructor(input: Readable, output: Writable); request<T>(method: string, params: unknown): Promise<T>; notify(method: string, params: unknown): void; onRequest(method: string, h: RpcHandler): void; onNotification(method: string, h: (params: unknown) => void): void; readonly closed: Promise<void> }`
  - `class RpcError extends Error { code: number; data?: unknown }`

- [ ] **Step 1: Failing Tests** über zwei `PassThrough`-Paare: Request/Response mit Korrelation über `id` (zwei überlappende Requests, Antworten in umgekehrter Reihenfolge); Fehlerantwort → `RpcError` mit `code`; eingehender Request ohne Handler → Antwort `{"error":{"code":-32601}}`; Handler wirft → `-32603` mit der Meldung; Notification ohne Handler wird ignoriert; eine Zeile, die kein JSON ist, wird verworfen, ohne den Peer zu schließen; jede ausgehende Nachricht endet mit genau einem `\n` und enthält keinen weiteren; EOF auf `input` erfüllt `closed` und lässt offene Requests mit `RpcError` (`code` `-32000`, »connection closed«) scheitern.
- [ ] **Step 2: Run** `pnpm vitest run src/loop/runtime/jsonrpc.test.ts` — FAIL.
- [ ] **Step 3: Implement** mit `node:readline` (`crlfDelay: Infinity`) und fortlaufenden Integer-IDs.
- [ ] **Step 4: Run** — PASS. **Step 5: Commit** `feat(loop): JSON-RPC über NDJSON für die ACP-Runtime nach backstube.md §2.11.2`.

### Task 3: Fake-ACP-Agent

**Files:**
- Create: `test/helpers/fake-acp-agent.ts` (ausführbares Skript, nur erasable TS-Syntax), `test/helpers/acp.ts`, Test `test/helpers/acp.test.ts`

**Interfaces:**
- Consumes: `RpcPeer` (Task 2).
- Produces:
  - `type FakeTurn = { updates?: number; permissions?: { kind: string; rawInput?: unknown; title?: string }[]; mcp?: { server: string; tool: string; args: object }[]; child?: 'sleep' | 'none'; ignoreSigterm?: boolean; exit?: 'after_turn' | 'mid_turn' | 'never'; stopReason?: 'end_turn' | 'cancelled' }`
  - `type FakeScript = { turns: FakeTurn[]; capabilities?: { additionalDirectories?: boolean } }`
  - `fakeAgentCommand(script: FakeScript, dir: string): { command: string[]; record: string }` — schreibt das Skript als JSON nach `dir`, liefert `[process.execPath, <fake-acp-agent.ts>, <script.json>, <record.ndjson>]`.
  - `readRecord(record: string): Promise<{ method: string; params: unknown; result?: unknown }[]>`

- [ ] **Step 1: Failing Test** in `acp.test.ts`: ein `RpcPeer` gegen den gestarteten Fake bekommt auf `initialize` `protocolVersion: 1`, auf `session/new` eine `sessionId`; ein Turn mit zwei `permissions` stellt zwei `session/request_permission`, protokolliert die Antworten in `record` und endet mit `stopReason`; `mcp` startet den Server aus `session/new.mcpServers` per `@modelcontextprotocol/client` (stdio) und ruft das Tool; `child: 'sleep'` startet `sleep 3600` als Kind in derselben Gruppe und schreibt dessen PID in `record`.
- [ ] **Step 2: Run** `pnpm vitest run test/helpers/acp.test.ts` — FAIL. **Step 3: Implement.** Der Fake liest Turn `n` beim `n`-ten `session/prompt`; ohne weiteren Turn antwortet er `end_turn` ohne Aktion. **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `test(loop): skriptgesteuerter ACP-Agent nach backstube.md §5`.

### Task 4: Permission-Allowlist

**Files:**
- Create: `src/loop/runtime/allow.ts`, Test `src/loop/runtime/allow.test.ts`
- Modify: `docs/proposals/backstube.md` §2.11.2 (Format der Allowlist)

**Interfaces:**
- Produces:
  - `type PermissionView = { kind: string; command?: string; paths: string[]; mcp?: { server: string; tool: string } }`
  - `viewOf(params: unknown): PermissionView` — Feldzuordnung nach `backstube.md` §3.23.
  - `type AllowInput = { allow: readonly string[]; cwd: string; addDirs: readonly string[] }`
  - `decide(view: PermissionView, input: AllowInput): { allow: true } | { allow: false; reason: 'denylist' | 'not_listed' | 'outside_workdir' }`
  - `defaultAllow(verify: readonly string[]): string[]`
  - `const DENY: readonly string[] = ['execute:git push*', 'execute:git checkout*', 'execute:git switch*', 'execute:sudo *']`
  - `answer(options: { optionId: string; kind: string }[], allow: boolean): { outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } }`

- [ ] **Step 1: Spec schreiben** in §2.11.2 nach »Permission-Anfragen«: Einträge sind `<kind>` (`read`, `search`, `edit`, `delete`, `move`, `fetch`, `think`) oder `execute:<muster>` (`*` passt auf beliebige Zeichen, verglichen mit dem ganzen Kommando) oder `mcp:<server>`. `read` und `search` gelten nur für Pfade unter `cwd` oder einem zusätzlichen Verzeichnis, `edit`, `delete`, `move` nur unter `cwd`. Vor jeder Allowlist gilt die feste Sperrliste (Push, Branch-Wechsel, `sudo`), auch im Modus `worktree`, denn der Ziel-Branch wird nie angefasst (§2.8 Punkt 3). Ohne `allow` gilt `read`, `search`, `edit`, `think`, `execute:git *`, `mcp:backe` und je `verify`-Kommando des Haupt-Repos `execute:<kommando>*`.
- [ ] **Step 2: Failing Tests** tabellengetrieben (`it.each`): `execute` mit `git status` erlaubt, `git push origin main` → `denylist` trotz `execute:git *`, `git checkout main` → `denylist`, `pnpm test --run src/x` erlaubt bei `verify: ['pnpm test']`, `rm -rf ~` → `not_listed`; `edit` auf `<cwd>/src/a.ts` erlaubt, auf `<home>/.bashrc` → `outside_workdir`, Pfad mit `..` aus `cwd` heraus → `outside_workdir`; `read` in einem `addDirs`-Verzeichnis erlaubt; `mcp:backe` erlaubt `issue_get`, ein anderer Server → `not_listed`; unbekannte `kind` → `not_listed`. `answer` wählt `allow_once` bzw. `reject_once`, ohne passende Option `cancelled`, nie eine `*_always`-Option.
- [ ] **Step 3: Run** — FAIL. **Step 4: Implement** (Pfade per `path.resolve` gegen `cwd`, Vergleich mit Trennzeichen am Ende). **Step 5: Run** — PASS.
- [ ] **Step 6: Commit** `feat(loop): Permission-Allowlist der Worker nach backstube.md §2.11.2`.

### Task 5: ACP-Runtime

**Files:**
- Create: `src/loop/runtime/acp.ts`, `src/loop/runtime/acp.messages.ts`, Test `src/loop/runtime/acp.test.ts`
- Modify: `src/loop/runtime/types.ts`

**Interfaces:**
- Consumes: `RpcPeer` (Task 2), `viewOf`, `decide`, `answer` (Task 4), `lockHolderLive` (`src/context/lock.ts`), `PhaseStatus` (`issue-view.ts`).
- Produces:
  - in `types.ts`: `SpawnSpec.allow: string[]` (Allowlist dieses Starts, Task 9 füllt sie); `HarnessRuntime.activity?(handle: string): Date | undefined`; `type RuntimeEvent = { run: string; kind: 'session' | 'permission' | 'follow_up' | 'turn_end'; status: 'succeeded' | 'skipped' | 'failed'; payload: unknown }`
  - `type AcpDeps = { command(harness: string): string[]; phaseStatus(spec: SpawnSpec): Promise<PhaseStatus | undefined>; report(e: RuntimeEvent): void; logs: string; graceMs?: number; now?: () => Date; ps?: () => Promise<string> }`
  - `class AcpRuntime implements HarnessRuntime { constructor(deps: AcpDeps) }`

- [ ] **Step 1: Failing Tests** gegen den Fake aus Task 3 (echte Prozesse; Fake Timers nur für die 30-s-Frist, synchronisiert wird über `onExit` und `test/helpers/process.ts`):
  - `spawn` startet in eigener Gruppe (`pgid === pid`), schickt `initialize`, `session/new` mit `cwd`, `mcpServers` (env als `[{name, value}]`) und `additionalDirectories` nur bei angebotener Capability, dann `session/prompt` mit genau `[{type:'text', text: spec.prompt}]`; Handle hat die Form `acp:<pgid>:<ms>`; `report` bekommt `session`.
  - Turn endet, `phaseStatus` liefert `done` → kein Folge-Prompt, Prozessgruppe endet, `onExit(handle)` feuert, `alive` ist danach `false`.
  - Turn endet bei `running` → genau ein Folge-Prompt mit dem Text aus den Global Constraints, `report` `follow_up`; endet auch der bei `running` → Gruppe beendet, kein dritter Prompt, `report` `turn_end` mit `failed`. Kein Backlog-Write aus der Runtime; Regel 2.3 bucht den Fehlversuch.
  - Permission-Anfragen nach `spec.allow` beantwortet, eine Ablehnung ergibt `report` `permission` mit `skipped` und der `PermissionView`.
  - `session/update` setzt `activity(handle)` auf `now()`.
  - Agent stirbt mitten im Turn (`exit: 'mid_turn'`, `child: 'sleep'`) → `onExit` feuert, `kill(handle)` beendet das `sleep`-Kind (Review Focus 1).
  - `kill` mit `ignoreSigterm` → nach `graceMs` per Fake Timers `SIGKILL`, `onExit` feuert.
  - fremder Handle (`new AcpRuntime` als zweite Instanz, Gruppe der ersten mit lebendem Kind): `alive` wahr, `kill` beendet die Gruppe; Handle mit `ms` vor dem Boot (`ps`/Boot-Zeit injiziert) → `alive` falsch, `kill` signalisiert nichts (Review Focus 2).
  - `list()` nennt genau die in dieser Instanz gestarteten, lebenden Handles.
  - stderr des Agents landet in `<logs>/<run>.log`.
- [ ] **Step 2: Run** `pnpm vitest run src/loop/runtime/acp.test.ts` — FAIL.
- [ ] **Step 3: Implement.** Der Turn-Ablauf läuft als ein Promise je Handle, Fehler darin enden mit `report` `failed` und beendeter Gruppe, nie als unbehandelte Rejection. Boot-Zeit wie `lockHolderLive`; `ps -A -o pid=,pgid=` über `ps`-Dep.
- [ ] **Step 4: Run** — PASS, dazu `pnpm lint`.
- [ ] **Step 5: Commit** `feat(loop): Runtime acp mit Prozessgruppe und Folge-Prompt nach backstube.md §2.11.2`.

### Task 6: Worktree-Bausteine

**Files:**
- Create: `src/loop/worktree.ts`, Test `src/loop/worktree.test.ts`

**Interfaces:**
- Consumes: `git` (`src/git/exec.ts`), `gitRemotes` (`src/git/query.ts`), `normalizeRepoUrl` (`src/core/url.ts`).
- Produces:
  - `type Base = { ref: string; remote?: string }`
  - `resolveBase(clone: string, repo: { canonical: string; defaultRef: string }): Promise<Base>` — mit passendem Remote erst `git fetch <remote> <defaultRef>`, dann `<remote>/<defaultRef>`; sonst `refs/heads/<defaultRef>`.
  - `ensureWorktree(input: { clone: string; path: string; branch: string; base: Base }): Promise<{ created: boolean }>`
  - `removeWorktree(input: { clone: string; path: string; branch?: string }): Promise<void>` — `git worktree remove --force`, Branch nur löschen, wenn `branch` gesetzt ist; danach `git worktree prune`.

- [ ] **Step 1: Failing Tests** gegen echte Repos (`test/helpers/git.ts`, lokaler Bare-Remote):
  - Remote ist zwei Commits weiter als der lokale `main`, der im Clone ausgecheckt ist → Worktree steht auf dem Remote-Stand, der lokale `main` bleibt unverändert (Review Focus 4).
  - Clone ohne Remote → Basis `refs/heads/main`; Remote mit anderer URL als das Repo → wie ohne Remote.
  - Fetch scheitert (Remote-Pfad entfernt) → `BackeError` `unexpected`, kein Worktree angelegt.
  - Zweiter `ensureWorktree` auf denselben Pfad → `created: false`, kein neuer Branch; Branch da, Verzeichnis fehlt → Worktree aus dem bestehenden Branch, Basis wird ignoriert.
  - `removeWorktree` mit und ohne `branch`; ein schon fehlender Worktree ist kein Fehler.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat(loop): Worktree vom Remote-Stand des Ziel-Branches nach backstube.md §2.5.3`.

### Task 7: Arbeitsverzeichnisse

**Files:**
- Modify: `src/loop/workdirs.ts`, `src/loop/preview.ts` (Fallback `unsupportedMode` entfällt), `src/loop/reaper.ts`, `src/loop/workflows.ts` (`HoldReason['code']` um `target_missing`, `worktree_failed`), `src/loop/backlog-texts.ts`
- Test: `src/loop/workdirs.test.ts`, `src/loop/preview.test.ts`, `src/loop/reaper.test.ts`

**Interfaces:**
- Consumes: Task 6; `locateRepo` (`services/repo-local.ts`), `linkIssue` (`services/issues.ts`), `repoObstacle` (`preview.ts`), `mainRepoRef`, `backstubeView`.
- Produces:
  - `type WorkdirDeps = { paths: LoopPaths; cfg: LoopConfig; as(role: string): Promise<ResolvedContext>; trust(cwd: string, repo: string): Promise<void> }`
  - `loopWorkdirs(deps: WorkdirDeps): Workdirs` — Rückgabe von `prepare` um `repo?: string` (Repo-Name) ergänzt.
  - `Workdirs.cleanup(issueId: string, opts?: { keepBranch: boolean }): Promise<void>`

- [ ] **Step 1: Failing Tests** tabellengetrieben (§5 »Workflows und Arbeitsverzeichnis«):
  - `worktree`: Pfad `<repos.<n>.worktrees ?? cfg.worktrees ?? paths.worktrees>/<repo>/<id>`, Branch `backstube/<id>`, danach als `backstube` verlinkt (`repos` des Issues enthält `<repo>@backstube/<id>`); zweiter Aufruf verlinkt nicht erneut; Worktree und Branch da, Link fehlt → genau ein Link (Review Focus 3).
  - `repo`: `cwd` ist der Clone; `scratch`: `<scratch>/<id>` für `repo: optional` ohne Repo und für `repo: none`.
  - `backstube.dir: packages/web` → `cwd` ist `<worktree>/packages/web`; ein `dir`, das aus dem Repo herausführt (`../x`), → Hold mit Text.
  - Hindernisse über `repoObstacle`: `repo_missing`, `repo_not_local` (`locateRepo` wirft `not_found`), `verify_missing`; Repo ohne `default_ref` → `target_missing`; `worktree add` scheitert → `worktree_failed` mit Git-Meldung; ein Fetch-Fehler wirft und hält nicht an (Review Focus 4).
  - `local_files`: beim Anlegen kopiert, vor jedem weiteren `prepare` frisch überschrieben (die Session hatte die Kopie geändert), fehlende Datei im Clone übersprungen, nie ein Symlink.
  - `addDirs`: Clones der übrigen Repos des Issues plus `repos.<n>.add_dirs` (expandiert); ein weiteres Repo ohne lokalen Pfad fehlt nur.
  - `trust(cwd, repo)` genau einmal je neu angelegtem Worktree, nicht im Modus `scratch`.
  - `cleanup` entfernt Worktree und Branch, mit `keepBranch` nur den Worktree.
  - Vorschau: ein `direct`-Issue mit lokalem Repo und `verify` hat kein Hindernis mehr (bisher `unsupported_mode`).
  - Reaper: Worktree eines `done`-Issues samt Branch weg; eines `cancelled`- oder `rejected`-Issues ohne Branch weg, der Branch bleibt, bis der Sprint des Issues geschlossen ist; unbekanntes Issue bleibt liegen; ein Run, der nicht mehr auf `running` steht, dessen Gruppe aber noch lebt (frühere Instanz), → `kill` (§2.9.4); Logs älter als 90 Tage weg.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement.** `trust` nach §3.24 (Task 1): trägt der Adapter frische Verzeichnisse ohne Abfrage, ist es ein No-op; sonst der dort belegte Weg, und zwar nur im Worktree, nie im Clone des Menschen. `unsupportedMode` und `scratchWorkdirs` entfallen samt Tests.
- [ ] **Step 4: Run** `pnpm vitest run src/loop` — PASS.
- [ ] **Step 5: Commit** `feat(loop): Arbeitsverzeichnisse worktree, repo und scratch nach backstube.md §2.5.3`.

### Task 8: Eine Session je Repo im Modus `repo`

**Files:**
- Modify: `src/loop/rules/shared.ts`, `src/loop/rules/continue.ts`, `src/loop/execute.ts` (`startAfterClaim`)
- Test: `src/loop/plan.test.ts`, `src/loop/plan.property.test.ts`, `src/loop/execute.test.ts`

**Interfaces:**
- Produces: `repoModeBusy(s: LoopSnapshot, issue: Issue, p: Pick<PlanContext, 'cfg' | 'workflows' | 'planned'>): boolean` — ein anderes Issue desselben Haupt-Repos hat eine lebende Session oder einen in diesem Tick geplanten Start, und beide Workflows haben `cwd: repo`.

- [ ] **Step 1: Failing Tests:** Regel 3.1 plant für das zweite `task`-Issue im selben Repo keinen Start, solange das erste eine Session hat, und plant ihn im Tick nach deren Ende; zwei Issues in verschiedenen Repos starten im selben Tick; `startAfterClaim` plant bei belegtem Repo keinen Start (das Issue bleibt geclaimt, 3.1 übernimmt). Property in `plan.property.test.ts`: je Repo höchstens eine Session im Modus `repo` (§5 »Property-Based«).
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat(loop): höchstens eine Session je Repo im Modus repo nach backstube.md §2.9.3`.

### Task 9: Session-Start mit Env und MCP-Servern

**Files:**
- Create: `src/loop/session.ts`, Test `src/loop/session.test.ts`
- Modify: `src/loop/prompt.ts` (`spawnEnv` wandert nach `session.ts`), `src/loop/execute.ts` (`startPhase`), `src/loop/engine.ts` (`EngineInput`, `heartbeat`, Runtime-Events ins Journal), `src/loop/actions.ts` (`RuleId` um `'runtime'`), `src/loop/paths.ts` (`logs`), `docs/proposals/backstube.md` §2.9.2, §2.12

**Interfaces:**
- Produces:
  - `portBase(cfg: LoopConfig, identity: string): number` — `ports.base + k · ports.span`, `k` = Index in `slots`, der Reviewer `k = slots.length`; die Merge-Worktrees bekommen `slots.length + 1` (Modul 4).
  - `sessionEnv(i: { cfg: LoopConfig; slot: string; issue: string; phase: string }): Record<string, string>` — Keys aus §2.12 plus `BACKE_USER`.
  - `backeMcpServer(i: { backeCommand: string[]; backlog: string; slot: string; env: Env }): McpServerSpec` — `{name: 'backe', command: backeCommand[0], args: [...rest, 'mcp', '--backlog', backlog], env: {BACKE_USER: slot, BACKE_HOME?}}`.
  - `projectMcpServers(cwd: string): Promise<McpServerSpec[]>` — stdio-Einträge aus `<cwd>/.mcp.json` (`mcpServers.<name>.{command,args,env}`); fehlt die Datei, `[]`; ungültig → `validation`.
  - `EngineInput.backeCommand?: string[]` — Default `[process.execPath, ...process.execArgv, process.argv[1]]`.

- [ ] **Step 1: Spec schreiben:** §2.12 Port-Bereich: Reihenfolge Slots, Reviewer, Merge-Worktrees. §2.9.2: Ereignisse einer Runtime (Session angelegt, Permission abgelehnt, Folge-Prompt, Turn-Ende ohne Abschluss) stehen mit der Regel `runtime` und der Run-ID im Journal.
- [ ] **Step 2: Failing Tests:** `portBase` für `bs-w1`, `bs-w2`, `bs-review` bei `{base: 41000, span: 100}` → `41000`, `41100`, `41200`; `sessionEnv` enthält `BACKE_LOOP_PORT_BASE`; `backeMcpServer` mit absolutem `command`; `projectMcpServers` ohne Datei, mit zwei Servern, mit HTTP-Eintrag (übersprungen), mit kaputtem JSON. In `execute.test.ts`: `spawn` bekommt `allow` = `harnesses.<h>.allow`, sonst `defaultAllow(repos.<haupt-repo>.verify)`; den `backe`-Server immer und die Projekt-Server nur bei `harnesses.<h>.project_mcp: true`; `addDirs` aus `prepare`. In `engine.test.ts`: ein `RuntimeEvent` landet als `step_events`-Zeile mit `rule = 'runtime'`, `run_id` und dem aktuellen Tick; `heartbeat_at` übernimmt `activity(handle)`, wenn die Runtime eine liefert, sonst die Tick-Zeit.
- [ ] **Step 3: Run** — FAIL. **Step 4: Implement.** **Step 5: Run** `pnpm vitest run src/loop` — PASS.
- [ ] **Step 6: Commit** `feat(loop): Env, Port-Bereich und MCP-Server je Session nach backstube.md §2.11.3, §2.12`.

### Task 10: Skill `backstube-worker` und seine Installation

**Files:**
- Create: `skills/backstube-worker/SKILL.md`, `src/loop/skills.ts`, Tests `src/loop/skills.test.ts`
- Modify: `src/loop/config.ts` (`HarnessSchema.skills_dir`), `src/loop/setup.ts` (+ `.messages.ts`, Schritt `skills`), `src/loop/doctor.ts` (+ `.messages.ts`, `loop.skills.<harness>`, `--fix` für Skills), `docs/proposals/backstube.md` §2.3.5

**Interfaces:**
- Produces:
  - `const LOOP_SKILLS: readonly string[] = ['backstube-worker']` (Module 5 und 6 ergänzen)
  - `skillStatus(skillsDir: string, name: string): Promise<'ok' | 'missing' | 'outdated'>` — `outdated`, wenn `SKILL.md` nicht byte-gleich mit der Paketfassung ist.
  - `installSkill(skillsDir: string, name: string): Promise<void>` — kopiert `skills/<name>/` aus dem Paket, atomar je Datei.
  - `SetupAsk.confirm` wird für die Installation genutzt; `SetupStep['step']` um `'skills'`.

- [ ] **Step 1: Skill schreiben**, englisch, Frontmatter `name: backstube-worker` und eine `description`, die sagt, wann er greift (Start-Prompt der Backstube). Inhalt nach §2.8 Punkte 1–6 in eigenen Worten, mit den Tool-Namen aus `src/tools/catalog.ts` (`issue_get`, `batch`, `comment_add`, `attachment_add`); Punkt 7 bis Modul 5: »If you cannot continue without a human decision, end the phase as `failed` and say in the comment what needs deciding.« Er setzt den Skill `backe` voraus und sagt, dass dessen Arbeitsablauf hier nicht gilt.
- [ ] **Step 2: Spec schreiben:** §2.3.5 `harnesses.<name>.skills_dir` (User-Skill-Verzeichnis des Harness; für Claude Code `~/.claude/skills`, von der Einrichtung gesetzt, wenn §3.23 es belegt).
- [ ] **Step 3: Failing Tests:** jeder Tool-Name in Backticks im Skill steht in `TOOLS`; Frontmatter ist gültiges YAML mit `name` = Verzeichnisname; `skillStatus` für fehlend, gleich, abweichend; `installSkill` legt das Verzeichnis an. Einrichtung: Skill fehlt, `confirm` → `true` → installiert, `done`; `false` → `warn` mit Hinweis `backe loop doctor --fix`; Harness ohne `skills_dir` → `warn`. Doctor: `loop.skills.<harness>` `ok`/`warn` (fehlt)/`warn` (veraltet); `doctor --fix` installiert nach Bestätigung, ohne Terminal → `usage`; `--fix` für Merge-Worktrees bleibt bis Modul 4 ohne Wirkung und sagt das.
- [ ] **Step 4: Run** — FAIL. **Step 5: Implement.** Paketpfad wie `src/mcp/skills.ts`. **Step 6: Run** — PASS.
- [ ] **Step 7: Commit** `feat(loop): Skill backstube-worker im Paket, Installation und doctor nach backstube.md §2.8, §2.14`.

### Task 11: CLI-Verdrahtung

**Files:**
- Modify: `src/cli/commands/loop.ts`, `src/loop/index.ts`, `src/loop/start.ts`
- Test: `src/cli/commands/loop.test.ts` (bzw. bestehende CLI-Tests), `scripts/check-loop-chunk.test.ts`

**Interfaces:**
- Consumes: `AcpRuntime` (Task 5), `loopRuntimes(input: { homes: Homes; env: Env; backlog: string; cfg: LoopConfig; report: (e: RuntimeEvent) => void }): Runtimes` (neu in `src/loop/index.ts`; `phaseStatus` liest `backstubeView(issue).status` aus der Arbeitskopie des Slots).

- [ ] **Step 1: Failing Tests:** `start`, `run` und `tick` übergeben `runtimes.acp`; `plan` bleibt ohne Runtime (Trockenlauf); `dist/cli.js` enthält weiterhin kein `node:sqlite` und keinen ACP-Code.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** `pnpm vitest run src/cli && pnpm build` — PASS.
- [ ] **Step 5: Commit** `feat(cli): Runtime acp für backe loop start, run und tick nach backstube.md §2.11.2`.

### Task 12: E2E und Doku

**Files:**
- Test: `test/e2e/loop.test.ts` (ergänzen)
- Modify: `docs/proposals/backstube.md` (Kopf, §1, §3), `ROADMAP.md`, `docs/superpowers/plans/2026-11-28-backstube-gesamtplan.md` (Umriss Modul 4)

- [ ] **Step 1: E2E** gegen echtes `backe` mit lokalem Hub und einem Code-Repo mit Bare-Remote und `verify: ['true']`: Config mit Harness `fake` (`command` aus `fakeAgentCommand`, `runtime: 'acp'`), `backeCommand: [process.execPath, CLI]`. Ein `direct`-Issue mit Repo; der Fake-Agent schließt `build` über `backe mcp` als `bs-w1` mit dem Abschluss-Batch nach §2.8 Punkt 4 ab (Kommentar, `backstube.phase: review`, `backstube.status: done`, Move nach `review`) und `review` als `bs-review` ebenso (`backstube.phase: merge`). Erwartet nach `backe loop tick`-Folge: Worktree unter `worktrees/<repo>/<id>` auf Branch `backstube/<id>`, Link am Issue, ein Merge-Job auf `pending`, `backe loop log <id>` zeigt `spawn` mit Regel `3.2` bzw. `3.1` und die `runtime`-Einträge; kein Prozess des Fakes lebt danach. Zweiter Fall: Fake stirbt mitten im Turn → Regel 2.3 bucht `attempts: 1`, der Neustart läuft im selben Worktree.
- [ ] **Step 2: Run** `pnpm lint && pnpm test` — PASS, Coverage `src/loop/**` ≥ 90/90.
- [ ] **Step 3: Doku:** `backstube.md` Status-Satz um Modul 3; §1 »`backe loop`« auf den Stand nach Modul 3 (echte Runtime `acp`, Arbeitsverzeichnisse, Skill; Repo-Hindernisse hält der Dispatch jetzt an; `unsupported_mode` entfällt); §3 neue Domain-Entscheidungen mit je einem Satz warum: eigener JSON-RPC-Client statt SDK (BK §2.20), Allowlist mit fester Sperrliste, Folge-Prompt englisch, Handle mit Startzeit gegen PID-Wiederverwendung, `default_ref` Pflicht für Worktrees. `ROADMAP.md`: Stand-Satz »Module 1–3 gebaut, als Nächstes Modul 4«. Gesamtplan, Umriss Modul 4: Merge-Port-Bereich `slots.length + 1`, `Workdirs.cleanup` nach `done`.
- [ ] **Step 4: Commit** `docs: backstube.md nach Modul 3`.
