# Backstube Modul 5 — Rückfragen: Implementierungsplan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Eine Frage blockiert nur ihr Issue, nicht ihren Slot: Der Worker beantwortet Belegbares selbst (`backstube-clarify`), legt den Rest als Entscheidungen an und wartet auf `blocked`; die Backstube meldet das Bündel, startet eine Rückfrage-Session mit Remote Control (`backstube-ask`) oder lässt die Antwort per CLI und Tab Loop zu und setzt danach dieselbe Phase fort (`backstube.md` §6, Modul 5).

**Architecture:** Rückfrage-Sessions sind Runs mit `phase = 'ask'`, die der Snapshot getrennt von den Worker-Runs führt (`asks`), sodass keine Worker-Regel sie sieht; allein die neue Regel 2.12 startet und beendet sie. Ihre Runtime `remote-control` startet `claude --remote-control` in einer tmux-Session `bs-ask-<id>` und wird über die Phase gewählt, nicht über einen Eintrag in `harnesses`. Meldungen laufen über `src/loop/notify.ts`, das nie wirft und nie wartet, länger als 10 s. Der Wiedereinstieg nach der Antwort nutzt die vorhandene Regel 2.5 (`resume`) und Regel 3.1 (Start der Phase aus `backstube.phase`).

**Tech Stack:** TypeScript strict/ESM, Node 26 (`node:sqlite`, `node:child_process`), System-`tmux`, Claude Code CLI (geprüft mit 2.1.332), Vitest + Fake Timers + fast-check. Keine neue Runtime-Abhängigkeit.

**Spec:** `docs/proposals/backstube.md` §2.3.4, §2.8 (Punkte 1, 7), §2.9.1 (`runs.phase = ask`), §2.9.3 (Punkte 2.2, 2.5, 2.8, 2.12, 3.1), §2.9.4 (Reaper: `bs-ask-*`), §2.10 (ohne §2.10.3 Triage), §2.11.1, §2.11.4, §2.13 (`ask`, `doctor`), §2.14 (Skills im Paket), §3.6–§3.8, §4.1 »Remote Control aus einem Skript starten«, §5 »Meldungen und Rückfrage-Sessions«, »E2E«, »Property-Based«. Status: siehe Kopf von `backstube.md`. Gesamtplan: `docs/superpowers/plans/2026-11-28-backstube-gesamtplan.md`.

## Global Constraints

Alle aus dem Gesamtplan, dazu:

- Triage (§2.10.3), `backe loop stats` und das Veto (Regel 2.10) gehören nicht zu Modul 5; sie stehen hinter ihrer Bedingung in §6. Plan-Gate und `gates.split` kommen mit Modul 6; Modul 5 liefert nur den Kanal, den sie nutzen (§3.8).
- Die Ereignisse `stuck` und `done` kommen mit Modul 7; `notify.ts` kennt alle fünf Namen aus §2.3.4, Modul 5 sendet `question`, `escalated` und `stalled`.
- Eine Rückfrage-Session claimt nichts, bewegt kein Arbeits-Issue und belegt keinen Slot; sie schreibt nur als `questions.as` (Default `bs-ask`).
- Rückfrage-Runs: `runs.phase = 'ask'`, `runs.slot = cfg.questions.as`, `runs.harness = NULL`, Handle `rc:bs-ask-<issue>`. tmux-Namen immer exakt adressiert (`-t =bs-ask-<issue>`).
- Start-Prompt der Rückfrage-Session, fest englisch (§3.27): `Backstube questions. Issue <id>, open decisions: <d1>, <d2>. Load the skill backstube-ask.` Die Entscheidungen in der Reihenfolge von `blocked_by`.
- Titel der Rückfrage-Session aus dem Katalog: en `Questions on {id} · {title}`, de `Fragen zu {id} · {title}`.
- Meldungstexte stehen im Katalog (sie gehen an den Menschen, nicht ins Backlog); Env-Werte und Ereignisnamen sind englisch und fest.
- Kein Test startet ein echtes `claude`. Tests mit echtem tmux laufen nur, wenn `tmux` auf dem `PATH` liegt (`describe.skipIf`), und starten statt `claude` ein Skript aus `test/fixtures/`.

## Review Focus

1. **Der Mensch antwortet per CLI, während die Rückfrage-Session offen ist** → im nächsten Tick endet die Session (`kill`), der Run steht auf `done`, keine zweite Session startet, und die Phase startet genau einmal neu. Test in Task 7 und Task 11.
2. **Der Mensch schließt die Rückfrage-Session unbeantwortet** → der Run wird geschlossen, keine neue Session und keine zweite Meldung `question`, bis eine neue Entscheidung dazukommt; `backe loop ask <id>` startet sie trotzdem. Test in Task 7 und Task 8.
3. **Neustart der Backstube, während eine Rückfrage-Session in tmux läuft** → der Run bleibt `running` und wird übernommen; Regel 2.8 bucht nichts, der Reaper meldet nichts. Test in Task 4 und Task 10.
4. **Worker setzt `waiting`, ohne sein Issue nach `blocked` zu bewegen** (Vertragsbruch) → Regel 2.2 bucht einen Fehlversuch statt ewig zu warten; nach `limits.attempts` eskaliert Regel 2.4. Test in Task 5.
5. **Meldungskommando hängt, fehlt oder endet mit Exit-Code ≠ 0** → nach höchstens 10 s beendet, Fehler im Journal, der Tick läuft weiter. Test in Task 3.

---

## Dateien

| Datei | Verantwortung |
| --- | --- |
| `scripts/loop-probes/remote-control.ts`, `scripts/loop-probes/README.md` | Vorab-Prüfung (c) |
| `docs/proposals/backstube.md` | Probe-Ergebnis (§3.31), Präzisierungen (Task 2), Ist nach dem Bau (Task 12) |
| `src/loop/config.ts` | `questions.command` |
| `src/loop/notify.ts` (+ `.messages.ts`) | Meldungskommando mit Timeout, Filter `events`, Journal |
| `src/loop/runtime/remote-control.ts` (+ `.messages.ts`) | tmux + `claude --remote-control`, Settings- und MCP-Datei |
| `src/loop/runtime/of-run.ts` | Runtime eines Runs: `ask` → `remote-control`, sonst nach Harness |
| `src/loop/snapshot.ts` | `asks`, `askSeen`, Lebendigkeit der Rückfrage-Runs |
| `src/loop/rules/questions.ts` | Regel 2.12 |
| `src/loop/rules/phase-ended.ts`, `rules/unblocked.ts`, `plan.ts`, `actions.ts` | `waiting` ohne `blocked`, `resume` löscht `waiting`, neue Aktionen |
| `src/loop/ask.ts` (+ `.messages.ts`) | Rückfrage-Session starten (Engine und `backe loop ask`) |
| `src/loop/execute.ts`, `engine.ts` | Handler `ask_open`, `ask_close`; Meldungen an `escalate` und `stall` |
| `src/loop/workdirs.ts` | `locate`: Arbeitsverzeichnis ohne Anlegen |
| `src/loop/runtimes.ts`, `reaper.ts`, `doctor.ts`, `setup.ts`, `skills.ts` | Runtime registrieren, `bs-ask-*` melden, Prüfungen, Einrichtung, Skill-Liste |
| `src/cli/commands/loop.ts` (+ `.messages.ts`) | `backe loop ask <id>` |
| `skills/backstube-clarify/SKILL.md`, `skills/backstube-ask/SKILL.md`, `skills/backstube-worker/SKILL.md` | Vorab-Klärung, Rückfrage-Dialog, Abschnitt »Questions« im Worker-Vertrag |
| `test/helpers/loop-runtime.ts`, `test/fixtures/fake-claude.sh`, `test/loop/engine.e2e.test.ts` | Fake-Rückfrage-Session, E2E |

---

### Task 1: Vorab-Prüfung (c) — Remote Control aus einem Skript

Braucht den Menschen: Er schaut aufs Handy. Das Ergebnis entscheidet Task 6 (Kommandozeile, Link) und, falls es scheitert, den Kipp-Punkt aus §4.1.

**Files:**
- Create: `scripts/loop-probes/remote-control.ts`
- Modify: `scripts/loop-probes/README.md`, `docs/proposals/backstube.md` §3 (neu §3.31), §4.1, `ROADMAP.md` (Zeile »Remote Control aus einem Skript starten«)

- [ ] **Step 1: Skript** nach dem Muster von `trust.ts`: legt ein Temp-Repo mit frischem Worktree an, schreibt eine Settings-Datei (`permissions.allow`: `Read`, `Glob`, `Grep`, `mcp__echo`) und eine MCP-Datei mit dem Echo-Server aus `client.ts`, startet `tmux new-session -d -s bs-ask-probe -c <worktree> -- claude --remote-control <name> --session-id <uuid> --settings <datei> --mcp-config <datei> --strict-mcp-config "<prompt>"`. Der Prompt verlangt einen Aufruf des Echo-Tools mit `PONG-43` und danach eine Frage an den Menschen. Ausgabe als Tabelle `prüfung | ergebnis | beleg` über `tmux capture-pane -p`:
  1. Session startet ohne Vertrauens- oder MCP-Abfrage im frischen Worktree.
  2. Initialer Prompt läuft ohne Tastendruck (Echo-Aufruf im Pane).
  3. Remote-Control-URL im Pane; enthält sie die `--session-id`? (entscheidet, ob `link()` deterministisch ist)
  4. Settings-Allowlist greift: Echo-Tool ohne Permission-Abfrage.
  5. Manuell, per Prompt im Terminal abgefragt: Erscheint die Session in der Claude-App, kommt eine Benachrichtigung, sobald sie auf den Menschen wartet?
- [ ] **Step 2: Lauf mit dem Menschen**, Ergebnis notieren; `tmux kill-session -t =bs-ask-probe`.
- [ ] **Step 3: Ergebnis eintragen**: §3.31 »Remote Control über tmux« (Version, Datum, Kommandozeile, Link-Regel, was nicht geprüft ist), offene Entscheidung in §4.1 und die Roadmap-Zeile streichen. Scheitert 1, 2 oder 5: Kipp-Punkt — `questions.via` Default `backlog` in §2.3.5 und `config.ts`, Task 6 und der Remote-Control-Teil von Task 7, 8 und 10 entfallen, der Rest bleibt.
- [ ] **Step 4: Commit** `docs: Remote Control aus einem Skript geprüft nach backstube.md §4.1, §6`

### Task 2: Spec-Präzisierungen

**Files:**
- Modify: `docs/proposals/backstube.md` §2.3.4, §2.3.5, §2.9.1, §2.9.3 (Punkte 2.2, 2.5, 2.12), §2.10.1, §2.12

- [ ] **Step 1: Rückfrage-Runs** in §2.9.1 und §2.10.1: `slot = questions.as`, `harness = NULL`, Handle `rc:bs-ask-<issue>`; die Runtime eines Runs folgt bei `phase = ask` aus `remote-control`, sonst aus `harnesses.<harness>.runtime`. Keine Regel außer 2.12 sieht diese Runs; deshalb gelten Timeout (2.7), Absturz (2.3) und Neustart (2.8) für sie nicht.
- [ ] **Step 2: Offene Entscheidungen eines Arbeits-Issues** in §2.10.1: Blocker aus `blocked_by` mit `kind: decision`, Assignee `human`, State weder `done` noch `cancelled` noch `rejected`. Das umfasst Rückfragen, Merge-Freigaben und Eskalationen (§2.10.1, erster Satz).
- [ ] **Step 3: »Neue Entscheidung«** in §2.9.3 Punkt 2.12 und §2.9.1: `kv` `ask_seen:<issue>` hält die sortierten IDs der Entscheidungen, die die letzte Rückfrage-Session bzw. die letzte Meldung `question` abgedeckt hat. Neu ist ein Bündel, sobald die offenen Entscheidungen eine ID außerhalb davon enthalten. Die Meldung `question` zählt nur Entscheidungen mit `backstube.asked_by`; Eskalationen melden sich als `escalated`.
- [ ] **Step 4: Wiedereinstieg** in §2.9.3 Punkt 2.5 und 2.2: `resume` eines Issues mit `backstube.status: waiting` entfernt im selben Batch `backstube.status`, damit Regel 3.1 die Phase aus `backstube.phase` neu startet, ohne Fehlversuch. `waiting` an einem Issue, das nicht auf `blocked` steht, ist ein Fehlversuch der Phase: Run `failed`, `attempts + 1`, `backstube.status: failed`.
- [ ] **Step 5: Kommando und Env** in §2.3.5 und §2.12: `questions.command`, Default `["claude"]`. Die Rückfrage-Session bekommt `BACKE_LOOP=1`, `BACKE_LOOP_ISSUE`, `BACKE_LOOP_PHASE=ask`, `BACKE_LOOP_SLOT` und `BACKE_USER` (= `questions.as`), keinen Port-Bereich, denn sie startet keine Dienste. Start-Prompt und Titel wie in den Global Constraints. In §2.8 nennt der Start-Prompt des Workers zusätzlich `, human <handle>` (`human` der Host-Config), weil der Worker Entscheidungen diesem Menschen zuweist und `backe mcp` den Operator seiner Identität nicht liefert.
- [ ] **Step 6: Meldungen** in §2.3.4: Das Kommando läuft in einer eigenen Prozessgruppe; nach 10 s `SIGKILL` an die Gruppe. `BACKE_LOOP_ISSUE` bzw. `BACKE_LOOP_ORDER` fehlen, wenn es kein Issue bzw. keinen Auftrag gibt (der Auftrag mit der kleinsten ID unter den aktiven und hängenden, wie `issue_workflows` in §2.14). Journal: `action: notify`, Regel der auslösenden Aktion, Status `succeeded` oder `failed` mit `{event, exit_code | error}`.
- [ ] **Step 7: Commit** `docs: Präzisierungen der Rückfragen vor Modul 5 nach backstube.md §2.3.4, §2.9.3, §2.10.1` (Body nennt jede Stelle).

### Task 3: Meldungen

**Files:**
- Create: `src/loop/notify.ts`, `src/loop/notify.messages.ts`, `src/loop/notify.test.ts`
- Modify: `src/loop/engine.ts` (`EngineDeps.notify`), `src/loop/execute.ts` (`escalate`, `stall`), `src/loop/execute.test.ts`

**Interfaces:**
- Produces: `type NotifyEvent = 'question' | 'escalated' | 'stalled' | 'stuck' | 'done'`; `type Notice = { event: NotifyEvent; rule: RuleId; issue?: string; order?: number; text: string }`; `type Notifier = (n: Notice) => Promise<void>`; `createNotifier(i: { cfg: LoopConfig; db: DatabaseSync; tick(): number; spawn?: typeof spawn; setTimeout?: typeof setTimeout }): Notifier`; `EngineDeps.notify: Notifier`; Katalog `m.escalated(id, title, reason)`, `m.stalled(id, title, phase)`, `m.question(id, title, decisions, link?)`.

- [ ] **Step 1: Failing tests** in `notify.test.ts` mit `test/fixtures/notify-capture.sh` (schreibt stdin und `BACKE_LOOP_*` in eine Datei):
  - `passes text on stdin and event, issue, order as env`
  - `omits BACKE_LOOP_ISSUE and BACKE_LOOP_ORDER when absent`
  - `skips events not listed in notify.events` (kein Spawn, kein Journal)
  - `without notify config does nothing`
  - `journals a non-zero exit as failed with exit_code and resolves`
  - `journals a missing command as failed and resolves`
  - `kills the process group after 10 s` (Fake Timers; Fixture `test/fixtures/notify-hang.sh` startet ein Kind und schläft; nach `vi.advanceTimersByTime(10_000)` ist die Gruppe tot, Journal `failed` mit `error: 'timeout'`)
- [ ] **Step 2:** `pnpm vitest run src/loop/notify.test.ts` → FAIL (Modul fehlt)
- [ ] **Step 3: `createNotifier`** mit `spawn(cmd[0], cmd.slice(1), { detached: true, stdio: ['pipe', 'ignore', 'ignore'] })`, Env = Env der Engine ohne geerbte `BACKE_LOOP_*` plus die drei Variablen; ein Promise, das bei `exit`, `error` oder Timeout auflöst, nie verwirft.
- [ ] **Step 4: Verdrahten:** `escalate` meldet nach dem Batch `escalated`, `stall` nach dem Write `stalled`; Order über `orderOf`. Tests in `execute.test.ts`: `escalate notifies escalated once after the batch`, `stall notifies stalled`, `a failing notify does not fail the action`.
- [ ] **Step 5:** `pnpm vitest run src/loop` → PASS
- [ ] **Step 6: Commit** `feat(loop): Meldungen über ein Kommando nach backstube.md §2.3.4`

### Task 4: Rückfrage-Runs im Snapshot

**Files:**
- Create: `src/loop/runtime/of-run.ts`
- Modify: `src/loop/snapshot.ts`, `src/loop/engine.ts` (`runtimeOf`), `src/loop/execute.ts` (`runtimeFor`), `src/loop/reaper.ts`, `src/loop/snapshot.test.ts`, `test/helpers/snapshot.ts`, `test/helpers/loop-arbitraries.ts`

**Interfaces:**
- Produces: `ASK_PHASE = 'ask'`; `runtimeOfRun(run: Pick<RunRow, 'phase' | 'harness'>, cfg: LoopConfig, runtimes: Runtimes): HarnessRuntime | undefined`; `LoopSnapshot.asks: RunRow[]` (alle Runs mit `phase = 'ask'`), `LoopSnapshot.runs` ohne sie; `LoopSnapshot.live` umfasst beide; `LoopSnapshot.askSeen: Map<string, string[]>` aus `kv` `ask_seen:<issue>`.

- [ ] **Step 1: Failing tests** in `snapshot.test.ts`: `ask runs are in asks, not in runs`, `a live ask run of an earlier instance is live`, `askSeen reads ask_seen keys, a broken value is empty`.
- [ ] **Step 2:** Lauf → FAIL
- [ ] **Step 3:** `runtimeOfRun` in `of-run.ts`; die drei Kopien in `snapshot.ts`, `engine.ts`, `execute.ts` und die Auswahl im Reaper gehen darauf zurück. `buildSnapshot` trennt `asks` ab.
- [ ] **Step 4:** Arbitraries erzeugen auch Rückfrage-Runs; vorhandene Properties in `plan.property.test.ts` laufen damit (keine Regel plant für sie etwas außer 2.12, die es in diesem Task noch nicht gibt).
- [ ] **Step 5:** `pnpm vitest run src/loop test/helpers` → PASS
- [ ] **Step 6: Commit** `refactor(loop): Rückfrage-Runs getrennt im Snapshot, Runtime je Run nach backstube.md §2.9.1, §2.10.1`

### Task 5: Wiedereinstieg nach der Antwort

**Files:**
- Modify: `src/loop/actions.ts`, `src/loop/plan.ts` (`afterBooking`), `src/loop/rules/unblocked.ts`, `src/loop/rules/phase-ended.ts`, `src/loop/execute.ts` (`resume`, `kill`, `close_run`), `src/loop/plan.test.ts`, `src/loop/execute.test.ts`

**Interfaces:**
- Produces: `resume` bekommt `clearWaiting: boolean`; `kill` und `close_run` bekommen `failWaiting?: true` (schreibt zusätzlich `backstube.status: failed`; `afterBooking` setzt dann `status: 'failed'`).

- [ ] **Step 1: Failing tests** in `plan.test.ts`:
  - `blocked waiting issue with an open decision gets nothing`
  - `unblockable waiting issue is resumed with clearWaiting`
  - `after resume without status the same phase starts in the same slot without resetAttempts` (Issue `in_progress`, `backstube.phase: build`, kein Status, letzter Run `build` mit Status `waiting` → `start_phase` `build`, `resetAttempts: false`, `bumpRound: false`)
  - `waiting on an issue that is not blocked closes the run as failed and books an attempt` (`failWaiting: true`, `attempts + 1`)
  - `the resumed slot is not claimed for new work in the same tick` (vorhandene Reservierung über `resume`)
- [ ] **Step 2:** Lauf → FAIL
- [ ] **Step 3:** Regel 2.5 setzt `clearWaiting` bei `backstube.status: waiting`; Handler `resume` schreibt `backstube.status: null` im selben Batch. Regel 2.2 setzt `failWaiting` bei `waiting` und State ≠ `blocked`.
- [ ] **Step 4:** Tests in `execute.test.ts`: `resume with clearWaiting removes backstube.status in the resume batch`, `close_run with failWaiting writes status failed and attempts`.
- [ ] **Step 5:** `pnpm vitest run src/loop` → PASS
- [ ] **Step 6: Commit** `feat(loop): Wiedereinstieg nach Rückfragen nach backstube.md §2.10.2, §2.9.3 Punkte 2.2, 2.5`

### Task 6: Runtime `remote-control`

Kommandozeile und Link-Regel aus §3.31 (Task 1).

**Files:**
- Create: `src/loop/runtime/remote-control.ts`, `src/loop/runtime/remote-control.messages.ts`, `src/loop/runtime/remote-control.test.ts`, `test/fixtures/fake-claude.sh`
- Modify: `src/loop/runtime/types.ts` (`SpawnSpec.title?: string`, `SpawnSpec.sessionId?: string`), `src/loop/runtimes.ts`, `src/loop/config.ts` (`questions.command`)

**Interfaces:**
- Consumes: `SpawnSpec` (Task 4 legt nichts daran um).
- Produces: `class RemoteControlRuntime implements HarnessRuntime`, `constructor(deps: { command: string[]; files: string; exec(argv: string[], opts?: { cwd?: string }): Promise<{ exitCode: number; stdout: string; stderr: string }> })`. `files` ist `<loop>/ask/`; je Run `<files>/<run>/settings.json` und `mcp.json`. `spawn` liefert `rc:bs-ask-<issue>`; `alive` = `tmux has-session -t =<name>` mit Exit 0; `kill` = `tmux kill-session -t =<name>`, fehlende Session ist kein Fehler; `list` = Namen aus `tmux list-sessions -F '#{session_name}'` mit Präfix `bs-ask-`, ohne tmux-Server leer; `onExit` meldet nichts (die Schleife sieht das Ende über `tick_s`); `link` nach §3.31, sonst `undefined`. `loopRuntimes` baut sie mit `questions.via === 'remote-control'`.

- [ ] **Step 1: Failing tests** mit Fake-`exec`:
  - `spawn starts tmux detached in cwd with env, title, settings, mcp config and prompt` (genaue `argv` nach §3.31; `-e K=V` je Env-Eintrag)
  - `settings allow only reading tools and the backe MCP server` (`Read`, `Glob`, `Grep`, `mcp__backe`)
  - `mcp.json carries backe mcp with BACKE_USER of questions.as`
  - `alive is false when tmux reports no session or no server`
  - `kill of a missing session resolves`
  - `list returns only bs-ask- sessions`
  - mit echtem tmux (`describe.skipIf(!hasTmux)`), `questions.command = [fake-claude.sh]`: `a spawned session is alive until killed`
- [ ] **Step 2:** Lauf → FAIL
- [ ] **Step 3:** Implementieren; Config-Test `questions.command defaults to ["claude"]` in `config.test.ts`.
- [ ] **Step 4:** `pnpm vitest run src/loop/runtime src/loop/config.test.ts` → PASS
- [ ] **Step 5: Commit** `feat(loop): Runtime remote-control für Rückfrage-Sessions nach backstube.md §2.11.1`

### Task 7: Regel 2.12 und Rückfrage-Session starten

**Files:**
- Create: `src/loop/rules/questions.ts`, `src/loop/ask.ts`, `src/loop/ask.messages.ts`, `src/loop/ask.test.ts`
- Modify: `src/loop/actions.ts`, `src/loop/plan.ts` (`RULES` nach `mergeAbandoned`, vor `continuePhases`; `afterBooking`), `src/loop/execute.ts`, `src/loop/workdirs.ts`, `src/loop/plan.test.ts`, `src/loop/execute.test.ts`, `src/loop/workdirs.test.ts`

**Interfaces:**
- Consumes: `LoopSnapshot.asks`, `askSeen` (Task 4); `Notifier` (Task 3); `RemoteControlRuntime` über `runtimeOfRun` (Task 4, 6).
- Produces:
  - `openDecisions(issue: Issue, blockers: Map<string, Issue>, human: string): Issue[]` in `rules/questions.ts` (Reihenfolge von `blocked_by`).
  - Aktionen `{ kind: 'ask_open'; issue: string; decisions: string[]; spawn: boolean }` und `{ kind: 'ask_close'; issue: string; run: string; handle?: string }`, beide Regel `'2.12'`, beide in `afterBooking` ohne Buchung.
  - `Workdirs.locate(input: { issue: Issue; workflow: WorkflowDef }): Promise<{ cwd: string; mode: SessionMode }>`: vorhandener Worktree, sonst Clone des Haupt-Repos, sonst Scratch (angelegt, falls er fehlt); legt keinen Worktree an.
  - `startAsk(deps: AskDeps, issue: Issue, decisions: Issue[]): Promise<{ run: string; handle: string; link?: string }>` in `ask.ts`; `AskDeps = Pick<EngineDeps, 'db' | 'cfg' | 'runtimes' | 'workdirs' | 'workflows' | 'backe' | 'now' | 'as'>`.
- [ ] **Step 1: Failing tests** für Regel 2.12 in `plan.test.ts`:
  - `blocked issue with open decisions and no ask run starts one with all open decisions` (`spawn: true`)
  - `with questions.via backlog only announces` (`spawn: false`)
  - `nothing when askSeen already covers every open decision`
  - `a new decision after an unanswered ask session starts a new one`
  - `live ask run and open decisions: nothing`
  - `live ask run without open decisions is closed with handle`
  - `dead ask run is closed without handle` (deckt Neustart und unbeantwortetes Ende ab)
  - `ask runs are never touched by rules 2.1, 2.3, 2.7, 2.8` (Property in `plan.property.test.ts`: keine Aktion außer `ask_open`/`ask_close` nennt einen Rückfrage-Run)
  - `issues outside orders and roles are ignored` (Umfang wie bei Regel 2.5)
- [ ] **Step 2:** Lauf → FAIL
- [ ] **Step 3:** Regel 2.12 nach §2.9.3 Punkt 2.12 mit den Präzisierungen aus Task 2; Notbremse hält sie nicht an (Antworten sind keine Arbeit).
- [ ] **Step 4: Failing tests** für den Executor in `execute.test.ts` und `ask.test.ts`:
  - `ask_open with spawn inserts an ask run, spawns, stores the handle and writes ask_seen`
  - `ask_open writes backstube.session with the link when the runtime has one`
  - `ask_open notifies question once with the decisions that carry asked_by and none for an escalation only`
  - `ask_open without spawn only notifies and writes ask_seen`
  - `ask_open when the runtime is missing journals failed and writes no ask_seen` (nächster Tick versucht es neu)
  - `ask_close kills the session and closes the run as done`
  - `locate returns the existing worktree, else the clone, else scratch; never creates a worktree`
- [ ] **Step 5:** Implementieren; Env über `sessionEnv` ohne Port-Bereich (Task 2 Step 5), MCP über `backeMcpServer` mit `slot = questions.as`.
- [ ] **Step 6:** `pnpm vitest run src/loop` → PASS
- [ ] **Step 7: Commit** `feat(loop): Regel 2.12 startet und beendet Rückfrage-Sessions nach backstube.md §2.9.3, §2.10.1`

### Task 8: `backe loop ask <id>`

**Files:**
- Modify: `src/loop/ask.ts`, `src/loop/index.ts`, `src/cli/commands/loop.ts`, `src/cli/commands/loop.messages.ts`, `src/cli/commands/loop.test.ts`, `src/loop/ask.test.ts`

**Interfaces:**
- Produces: `requestAsk(input: { homes: Homes; env: Env; backlog: string; issue: string }): Promise<{ issue: string; run: string; handle: string; link?: string; existing: boolean }>`; JSON-Ausgabe snake_case.

- [ ] **Step 1: Failing tests:**
  - `starts an ask session for open decisions and writes ask_seen`
  - `returns the live session instead of a second one` (`existing: true`)
  - `starts again after an unanswered end without a new decision`
  - `issue without open decisions is validation with a hint to backe loop status`
  - `unknown issue is not_found`, `without config not_found with hint to backe loop init`
  - `works while an instance runs` (DB offen in einem zweiten Handle; die Instanz übernimmt den Run im nächsten Tick)
  - CLI: Text nennt Session-Name und Link; `--format json` liefert das Objekt.
- [ ] **Step 2:** Lauf → FAIL
- [ ] **Step 3:** `requestAsk` lädt Config, Backlog als `backstube`, prüft offene Entscheidungen, sucht einen lebenden Rückfrage-Run, sonst `startAsk`. Funktioniert auch bei `questions.via: backlog`, solange die Runtime gebaut werden kann; sonst `validation` mit Hinweis auf `backe loop doctor`.
- [ ] **Step 4:** `pnpm vitest run src/loop/ask.test.ts src/cli/commands/loop.test.ts` → PASS
- [ ] **Step 5: Commit** `feat(loop): backe loop ask nach backstube.md §2.10.1, §2.13`

### Task 9: Skills und Worker-Vertrag

**Files:**
- Create: `skills/backstube-clarify/SKILL.md`, `skills/backstube-ask/SKILL.md`
- Modify: `skills/backstube-worker/SKILL.md` (§5 »Failing«, neuer Abschnitt »Questions«), `src/loop/skills.ts` (`LOOP_SKILLS`), `src/loop/skills.test.ts` (`package.json` `files` enthält `skills` schon)

Englisch wie `backstube-worker`; jeder Skill setzt den Skill `backe` voraus, statt ihn zu wiederholen (§2.14).

- [ ] **Step 1: `backstube-clarify`** aus §2.10.4 ohne Abstriche: die sechs Quellen in Suchreihenfolge samt Abfrage für Quelle 1, Ablage per `repos.<name>.sources` bzw. Projekt-Harness, »vorab entschieden« nur zwingend und belegt, die Liste »always open« samt beiden Pflicht-Eskalationen, `backstube.merge: manual` bei Eskalation wegen Scope, Schnittstellen und Formaten oder Sicherheit, Lizenzen und Kosten, der Block »Decided in advance« (Frage, Antwort, Beleg).
- [ ] **Step 2: Abschnitt »Questions« in `backstube-worker`** nach §2.10.2 und §2.8 Punkt 7: Vorab-Klärung mit `backstube-clarify` zuerst; Fragen sammeln; Zwischenstand committen (nicht im Modus `repo`) und als Kommentar zusammenfassen; ein Batch mit je Frage `issue.create` (`kind: decision`, Assignee = `human` aus dem Start-Prompt, `backstube.asked_by`, Projekte und Sprints des Arbeits-Issues, Body als Entscheidungsvorlage nach BK §2.25), dann `issue.move` nach `blocked` mit `blocked_by` auf die Refs und `issue.edit` mit `backstube.status: waiting` und dem addierten `backstube.predecided`. §5 »Failing« verliert den Satz »end the phase as failed« für Entscheidungen.
- [ ] **Step 3: Start-Prompt nennt den Menschen** (Präzisierung aus Task 2 Step 5; `backe mcp` liefert den `operator` einer Identität nicht): `startPrompt` (`src/loop/prompt.ts`) hängt nach `state after <state_after>` fest `, human <cfg.human>` an. Test `start prompt names the human` in `prompt.test.ts`; vorhandene Prompt-Tests ziehen den Zusatz nach.
- [ ] **Step 4: `backstube-ask`** nach §2.10.1: Entscheidungen aus dem Start-Prompt laden, jede als Vorlage vorlegen (Frage, Optionen mit Folgen, Vorschlag, Kipp-Punkt), Nachfragen aus Spec, Zwischenstand und Quellen beantworten, eine Antwort außerhalb der Optionen annehmen; je Entscheidung ein Batch als `questions.as`: Kommentar mit der Antwort wörtlich und Herkunft (`Answer from <human> via Remote Control, session <name>`), `decision.chosen`, `done`. Nie: claimen, das Arbeits-Issue ändern, Arbeit beginnen; Ende, sobald alles beantwortet ist.
- [ ] **Step 5:** `LOOP_SKILLS = ['backstube-worker', 'backstube-clarify', 'backstube-ask']`; Tests `doctor reports missing clarify and ask skills`, `doctor --fix installs all loop skills`, `every loop skill ships in the package` (Pack-Smoke bzw. `files`).
- [ ] **Step 6:** `pnpm vitest run src/loop/skills.test.ts src/loop/doctor.test.ts src/loop/prompt.test.ts` → PASS
- [ ] **Step 7: Commit** `feat(loop): Skills backstube-clarify und backstube-ask, Rückfragen im Worker-Vertrag nach backstube.md §2.8, §2.10`

### Task 10: Doctor, Einrichtung, Reaper

**Files:**
- Modify: `src/loop/doctor.ts` (+ `.messages.ts`, `.test.ts`), `src/loop/setup.ts` (+ `.messages.ts`, `.test.ts`), `src/loop/reaper.ts`, `src/loop/reaper.test.ts`

- [ ] **Step 1: Failing tests:**
  - Doctor `loop.remote_control`: `ok with tmux and questions.command on PATH`, `fail without tmux, hint to questions.via backlog`, `fail when questions.command lacks --remote-control in its --help`, `skipped with questions.via backlog`.
  - Einrichtung Schritt 4: `detects tmux and claude and keeps remote-control`, `without tmux writes questions.via backlog and says so`; Rolle `bs-ask` wird angelegt (vorhanden, Test nur ergänzen, falls er fehlt).
  - Reaper: `reports bs-ask sessions without run, never kills them` (Journal `reaper`, `skipped`, `{sessions: [...]}`), `a live ask run of an earlier instance is not reported`.
- [ ] **Step 2:** Lauf → FAIL
- [ ] **Step 3:** Implementieren; `--help`-Prüfung mit Timeout 10 s.
- [ ] **Step 4:** `pnpm vitest run src/loop/doctor.test.ts src/loop/setup.test.ts src/loop/reaper.test.ts` → PASS
- [ ] **Step 5: Commit** `feat(loop): doctor, Einrichtung und Reaper für Rückfrage-Sessions nach backstube.md §2.3.2, §2.9.4, §2.13`

### Task 11: E2E und Properties

**Files:**
- Modify: `test/helpers/loop-runtime.ts` (FakeRuntime als `remote-control`: Script nach `spec.phase === 'ask'`), `test/loop/engine.e2e.test.ts`, `src/loop/plan.property.test.ts`

- [ ] **Step 1: E2E** gegen echtes `backe` mit lokalem Hub, Fake-Worker und Fake-Rückfrage-Session, `notify.command` = `notify-capture.sh`:
  - `a question blocks only its issue`: zwei `direct`-Issues, zwei Slots. Issue A fragt in `build` (Batch nach Task 9: zwei Entscheidungen, `blocked`, `waiting`); Issue B läuft parallel bis in den Ziel-Branch. Genau eine Meldung `question` mit beiden IDs; eine Rückfrage-Session für A; sie beantwortet beide als `bs-ask` mit Herkunft; im nächsten Tick ist sie beendet, A wird fortgesetzt, `build` startet erneut im selben Slot und Worktree, A landet im Ziel-Branch. `attempts` von A bleibt 0.
  - `an answer via CLI ends the ask session` (Review Focus 1).
  - `an unanswered ask session is not restarted until a new decision` (Review Focus 2).
  - `a restart of the Backstube keeps the ask session` (Review Focus 3).
- [ ] **Step 2: Properties:** `at most one live ask run per issue`, `ask runs never count as slot sessions` (Kapazität und `busyIdentities` unverändert), `ask_open only for blocked issues with an open decision outside askSeen`.
- [ ] **Step 3:** `pnpm lint && pnpm test && pnpm build` (Coverage `src/loop/**` lines 90, branches 90; `check-loop-chunk` hält `node:sqlite` aus `dist/cli.js`) → PASS
- [ ] **Step 4: Commit** `test(loop): Rückfrage über eine Fake-Rückfrage-Session bis in den Ziel-Branch nach backstube.md §5`

### Task 12: Doku nach Modul 5

**Files:**
- Modify: `docs/proposals/backstube.md` (Kopf, §1, §2.13 nur falls nötig), `ROADMAP.md`, `docs/superpowers/plans/2026-11-28-backstube-gesamtplan.md` (Modul 5 als gebaut)

- [ ] **Step 1:** Status-Satz »Gebaut sind die Module 1 bis 5« samt Inhalt von Modul 5; Offenes: Module 6 und 7, `kick`, Ziel `sprint`, `github-pr`, Triage hinter ihrer Bedingung.
- [ ] **Step 2:** Roadmap »Stand«: als Nächstes Modul 6 (Superpowers); Zeile der offenen Entscheidung zu Remote Control ist mit Task 1 schon weg.
- [ ] **Step 3: Commit** `docs: backstube.md und Roadmap nach Modul 5`
