# Backstube Modul 1 — Engine: Implementierungsplan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Die Workflow-Engine der Backstube: `state.db`, Journal, Instanz-Prüfung, reiner Planer aus Reconcile und Dispatch, Executor, Reaper, Lesemodell und die Befehle `backe loop plan|tick|status|log`, getestet mit einer Fake-Runtime.

**Architecture:** `buildSnapshot` liest Backlog (über den Service-Layer, je Rolle aus ihrer Arbeitskopie), `state.db` und Runtime. `planTick` ist rein und wendet die Regeln aus `backstube.md` §2.9.3 in fester Reihenfolge an; jede Regel sieht, welche Issues frühere Regeln schon belegt haben. `executeAction` führt jede Aktion zwischen zwei Journal-Einträgen aus. `tick` verbindet alles, `runLoop` weckt es bei Ereignissen oder nach `tick_s`.

**Tech Stack:** `node:sqlite` (`DatabaseSync`), zod, jsonc-parser, commander, Vitest mit Fake Timers, fast-check.

**Spec:** `docs/proposals/backstube.md` §2.9, §2.12 (Lease), §2.14, dazu §2.2, §2.3.5, §2.4, §2.5.1 für die Datentypen, §2.7.4 für die Eskalation. Status **spezifiziert**. Gesamtplan: `docs/superpowers/plans/2026-11-28-backstube-gesamtplan.md`.

## Global Constraints

Alle aus dem Gesamtplan, dazu:

- In diesem Modul gebaute Regeln: 2.1, 2.2, 2.3, 2.4 (nur `attempts` und `review_rounds`), 2.5, 2.7, 2.8, 2.9; Dispatch 3.1 und 3.2. Regeln 2.6, 2.10, 2.11, 2.12 und Dispatch 3.3, 3.4 kommen in späteren Modulen und stehen hier nicht als Stub.
- Arbeitsverzeichnis nur im Modus `scratch` (`<BACKE_HOME>/loop/<backlog>/scratch/<id>`); ein Workflow, der `worktree` oder `repo` mit Repo verlangt, führt bis Modul 3 zu `on_hold` mit Begründung.
- Eingebaute Workflows: `direct` und `task` aus `backstube.md` §2.5.1; `superpowers` kommt mit Modul 6 (bis dahin ist ein Issue mit Proposal-Bezug »unbekannter Workflow« → `on_hold`).
- Config-Defaults wörtlich aus `backstube.md` §2.3.5, mit `gates.paths: []` (Vorschlag aus §4.1).

## Review Focus

Die fünf Punkte aus dem Gesamtplan; ihre Tests stehen in Task 9 (Punkte 2, 3), Task 10 (Punkt 1), Task 1 (Punkt 4), Task 3 (Punkt 5) und Task 15 (alle fünf gegen echtes `backe`).

## Texte im Backlog

Was die Backstube ins Backlog schreibt (Kommentare, Titel von Entscheidungen, Begründungen eines `on_hold`), ist locale-unabhängig: feste englische Texte in `src/loop/backlog-texts.ts`, nicht im Katalog. Nur Ausgaben des CLI stehen zweisprachig in `*.messages.ts`.

---

## Dateien

| Datei | Verantwortung |
| --- | --- |
| `src/loop/paths.ts` | Pfade unter `<BACKE_HOME>/loop/<backlog>/` |
| `src/loop/db/schema.ts` | DDL §2.9.1, `SCHEMA_VERSION`, Migrationen |
| `src/loop/db/open.ts` | Öffnen mit Pragmas, Migration, Neuaufbau einer kaputten Datei, lesende Verbindung |
| `src/loop/db/tables.ts` | typisierte Zeilen und Zugriffe auf die sechs Tabellen |
| `src/loop/instance.ts` | eine Instanz je Host (§2.9.1) |
| `src/loop/journal.ts` | `step_events` schreiben, lesen, abräumen (§2.9.2) |
| `src/loop/config.ts` (+ `.messages.ts`) | zod-Schema und Lesen von `config.jsonc` |
| `src/loop/workflows.ts` (+ `.messages.ts`) | eingebaute Workflows, Auflösung von Workflow, Phase, Harness |
| `src/loop/issue-view.ts` | `backstube.*`-Properties eines Issues typisiert lesen |
| `src/loop/runtime/types.ts` | `HarnessRuntime`, `SpawnSpec` |
| `src/loop/workdirs.ts` | `Workdirs`, Modus `scratch` |
| `src/loop/backlog-texts.ts` | feste, locale-unabhängige Texte, die ins Backlog gehen |
| `src/loop/prompt.ts` | Start-Prompt aus §2.8 |
| `src/loop/snapshot.ts` | `LoopSnapshot` bauen |
| `src/loop/actions.ts` | Union `Action`, `RuleId` |
| `src/loop/plan.ts`, `src/loop/rules/*.ts` | reiner Planer, eine Datei je Regel |
| `src/loop/execute.ts` | eine Aktion ausführen, journalisiert |
| `src/loop/engine.ts` | `startEngine`, `tick`, `stopEngine`, Wiederaufnahme, Neuaufbau |
| `src/loop/reaper.ts` | Prozessgruppen, Scratch, Journal abräumen |
| `src/loop/run-loop.ts` | Schleife mit Wecken |
| `src/loop/read-model.ts` | `LoopState`, Journal seitenweise |
| `src/loop/index.ts` | einzige Tür für `cli/` (dynamischer Import) |
| `src/services/watch.ts`, `src/services/neighbors.ts` | aus `src/ui/` verschoben, damit `src/loop/` sie nutzen darf |
| `src/cli/commands/loop.ts` (+ `.messages.ts`) | `backe loop plan|tick|status|log` |
| `scripts/check-loop-chunk.ts` (+ `.test.ts`) | Build-Prüfung: `node:sqlite` nur im Loop-Chunk |
| `test/helpers/loop.ts`, `test/helpers/loop-runtime.ts`, `test/helpers/loop-arbitraries.ts` | Fixture, Fake-Runtime, Arbitraries |
| `test/loop/engine.e2e.test.ts`, `test/e2e/loop.test.ts` | Engine gegen echtes `backe`; CLI gegen `dist/cli.js` |

---

### Task 1: Pfade, Schema, Datenbank öffnen

**Files:**
- Create: `src/loop/paths.ts`, `src/loop/db/schema.ts`, `src/loop/db/open.ts`, `src/loop/db/open.messages.ts`
- Modify: `vitest.config.ts` (Schwelle `'src/loop/**': { lines: 90, branches: 90 }`), `test/conventions.test.ts`
- Test: `src/loop/db/open.test.ts`, `src/loop/paths.test.ts`

**Interfaces:**
- Produces:
  - `type LoopPaths = { dir: string; config: string; stateDb: string; worktrees: string; scratch: string }`
  - `loopPaths(homes: Homes, backlog: string): LoopPaths`
  - `SCHEMA_VERSION = 1`, `MIGRATIONS: readonly string[]` (Index 0 = DDL aus §2.9.1)
  - `openStateDb(path: string): { db: DatabaseSync; fresh: boolean }` — legt Verzeichnis und Datei an, setzt Pragmas, migriert in einer Transaktion; `fresh` ist `true`, wenn die Datei neu entstand oder neu aufgebaut wurde
  - `openStateDbReadOnly(path: string): DatabaseSync | undefined` — `undefined`, wenn die Datei fehlt

- [ ] **Step 1: Failing tests**

```ts
test('loopPaths liegt unter BACKE_HOME/loop/<backlog>', () => {
  expect(loopPaths({ home: '/h', backeHome: '/b' }, 'acme')).toEqual({
    dir: '/b/loop/acme', config: '/b/loop/acme/config.jsonc', stateDb: '/b/loop/acme/state.db',
    worktrees: '/b/loop/acme/worktrees', scratch: '/b/loop/acme/scratch',
  });
});
test('neue Datenbank: WAL, synchronous FULL, foreign_keys, alle Tabellen, Version 1', async () => {
  const { db, fresh } = openStateDb(join(await tempDir(), 'loop/state.db'));
  expect(fresh).toBe(true);
  expect(db.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
  expect(db.prepare('PRAGMA synchronous').get()).toEqual({ synchronous: 2 });
  expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
  expect(tableNames(db)).toEqual(['failures', 'kv', 'merge_jobs', 'orders', 'runs', 'step_events']);
  expect(kvValue(db, 'schema_version')).toBe('1');
});
test('zweites Öffnen migriert nicht erneut und ist nicht fresh', …);
test('neuere Schema-Version bricht mit unexpected ab und lässt die Datei unverändert', …);
  // kv schema_version = '2' → BackeError code 'unexpected', Hinweis nennt die Paketversion; Datei-Bytes gleich
test('kaputte Datei wird nach state.db.corrupt-<zeit> verschoben und neu angelegt', …);
  // Datei mit Müll-Bytes → fresh true, alte Datei unter dem neuen Namen vorhanden
test('lesende Verbindung sieht Writes der schreibenden (WAL)', …);
test('openStateDbReadOnly ohne Datei liefert undefined und legt nichts an', …);
```

In `test/conventions.test.ts`: `test('src/loop imports at runtime only services, git, context, core, i18n')` — jeder `import` ohne `type` in `src/loop/**/*.ts` zielt auf diese Schichten, `node:` oder Pakete aus `dependencies`; dazu ein Fall, der zeigt, dass die Prüfung `import { x } from '../store/…'` fängt und `import type` durchlässt (Muster: »the adapter layer check catches every form it names«).

- [ ] **Step 2:** `pnpm vitest run src/loop test/conventions.test.ts` → FAIL (Module fehlen).
- [ ] **Step 3: Implementieren.** DDL aus §2.9.1 wörtlich in `MIGRATIONS[0]`; `schema_version` und `created_at` in `kv`. Kaputt heißt: `new DatabaseSync` oder `PRAGMA integrity_check` wirft bzw. liefert nicht `ok`. Texte der Fehler in `open.messages.ts` (en + de).
- [ ] **Step 4:** `pnpm vitest run src/loop test/conventions.test.ts` → PASS.
- [ ] **Step 5: Commit** `feat(loop): state.db mit Schema aus backstube.md §2.9.1`

### Task 2: Tabellen-Zugriff

**Files:**
- Create: `src/loop/db/tables.ts`
- Test: `src/loop/db/tables.test.ts`

**Interfaces:**
- Consumes: `openStateDb` (Task 1)
- Produces (Zeilentypen mit den Spaltennamen aus §2.9.1, Zeitstempel als ISO-String):
  - `RunRow`, `RunStatus = 'running'|'done'|'failed'|'waiting'|'stalled'|'killed'`; `insertRun(db, row: Omit<RunRow,'id'|'ended_at'>): RunRow` vergibt `bs-<issue>-<phase>-<n>` mit dem kleinsten freien `n ≥ 1`; `updateRun(db, id, patch: Partial<Pick<RunRow,'status'|'handle'|'heartbeat_at'|'ended_at'>>)`; `listRuns(db, f?: { issues?: string[]; status?: RunStatus[] }): RunRow[]`
  - `OrderRow`, `insertOrder`, `listOrders(db, f?: { state?: OrderState[] })` aufsteigend nach `id`, `setOrderState(db, id, state, endedAt?)`
  - `MergeJobRow`, `insertMergeJob`, `listMergeJobs(db, f?)`, `updateMergeJob(db, id, patch)`
  - `FailureRow`, `insertFailure`, `listFailures(db, issue)` aufsteigend nach `round`
  - `StepEventRow`, `StepStatus = 'started' | 'succeeded' | 'failed' | 'skipped'`, `insertStepEvent(db, row): number` (nur `journal.ts` ruft es)
  - `kvGet(db, key): string | undefined`, `kvSet(db, key, value)`, `kvDelete(db, key)`, `kvIncr(db, key): number`

- [ ] **Step 1: Failing tests:** `insertRun` vergibt `bs-bk-7f3k2-build-1`, dann `-2`; `listRuns({status:['running']})` filtert; `listOrders` liefert Reihenfolge der IDs; `updateMergeJob` setzt `updated_at`; `kvIncr` zählt ab 1; ein `step_events`-Eintrag mit unbekannter `run_id` scheitert an `foreign_keys`.
- [ ] **Step 2:** `pnpm vitest run src/loop/db/tables.test.ts` → FAIL.
- [ ] **Step 3:** Prepared Statements je Funktion, keine SQL-Strings außerhalb von `src/loop/db/`.
- [ ] **Step 4:** → PASS.
- [ ] **Step 5: Commit** `feat(loop): Tabellenzugriff für runs, orders, merge_jobs, failures, kv`

### Task 3: Eine Instanz je Host

**Files:**
- Modify: `src/context/lock.ts` (Export), `src/context/lock.test.ts`
- Create: `src/loop/instance.ts`, `src/loop/instance.messages.ts`
- Test: `src/loop/instance.test.ts`

**Interfaces:**
- Produces:
  - in `lock.ts`: `lockHolderLive(holder: { pid?: number; time: number; host?: string }, opts?: LockOptions): boolean` — das Gegenstück zu `takeable` (fremder Host zählt als lebend, weil nicht prüfbar); `withFileLock` nutzt es selbst
  - `type InstanceInfo = { host: string; pid: number; started_at: string }`
  - `acquireInstance(db, me: InstanceInfo, opts?: LockOptions): void` — schreibt `kv.instance` als JSON; lebt der Eintrag, `BackeError('conflict', …)` mit Host und PID, Hinweis `backe loop status`
  - `instanceStatus(db, opts?: LockOptions): { running: boolean; host: string | null; pid: number | null }`
  - `releaseInstance(db, pid: number): void` — löscht nur den eigenen Eintrag

- [ ] **Step 1: Failing tests** (`isAlive`, `host`, `bootTime` injiziert): lebende PID desselben Hosts → `conflict`; tote PID → übernommen; Eintrag vor dem letzten Boot mit wiedervergebener lebender PID → übernommen; fremder Host → `conflict`; `releaseInstance` mit fremder PID lässt den Eintrag stehen; `instanceStatus` liefert dieselbe Antwort wie `acquireInstance`.
- [ ] **Step 2:** `pnpm vitest run src/loop/instance.test.ts src/context/lock.test.ts` → FAIL.
- [ ] **Step 3:** `lockHolderLive` aus der vorhandenen `takeable`/`identity`-Logik in `lock.ts` ableiten, keine zweite Kopie der Boot-Regel.
- [ ] **Step 4:** → PASS (auch die bestehenden `lock.test.ts`-Fälle).
- [ ] **Step 5: Commit** `feat(loop): Instanz-Prüfung nach der Regel des Write-Locks`

### Task 4: Journal

**Files:**
- Create: `src/loop/journal.ts`
- Test: `src/loop/journal.test.ts`

**Interfaces:**
- Consumes: `tables.ts`
- Produces:
  - `type JournalEntry = { tick: number; issue_id?: string; run_id?: string; action: string; rule: RuleId; payload?: unknown }` (`RuleId` aus Task 9; bis dahin `string`, in Task 9 verschärft)
  - `journaled<T>(db, entry: JournalEntry, fn: () => Promise<T>, hooks?: { afterStarted?: () => void }): Promise<T>` — `started` vor `fn`, danach `succeeded` mit Ergebnis-Payload oder `failed` mit `{ error: { code?, message } }`; wirft weiter
  - `journalSkip(db, entry, reason: string): void` — ein Eintrag `skipped`
  - `readJournal(db, q: { issue?: string; before?: number; limit: number }): { events: StepEventRow[]; next_before?: number }` absteigend nach `id`
  - `pruneJournal(db, now: Date, days = 90): number`

- [ ] **Step 1: Failing tests:** Erfolg ergibt `started`, `succeeded`; ein Fehler ergibt `failed` mit `message` und wirft dieselbe Instanz; `afterStarted` wirft → nur `started` steht (simulierter Absturz, §5 »Engine gegen echtes SQLite«); `readJournal` paginiert mit `next_before`; `pruneJournal` löscht 91 Tage alte Einträge und behält 89 Tage alte.
- [ ] **Step 2:** → FAIL. **Step 3:** implementieren. **Step 4:** → PASS.
- [ ] **Step 5: Commit** `feat(loop): Journal der Aktionen`

### Task 5: Konfiguration

**Files:**
- Create: `src/loop/config.ts`, `src/loop/config.messages.ts`
- Modify: `scripts/gen-schemas.ts` (Eintrag `['loop-config.schema.json', LoopConfigSchema]`), `schemas/loop-config.schema.json` (generiert)
- Test: `src/loop/config.test.ts`

**Interfaces:**
- Produces:
  - `LoopConfigSchema` (zod) mit allen Keys aus `backstube.md` §2.3.5, Defaults wörtlich von dort; `harnesses.<name>`: `{ runtime: 'acp' | 'remote-control'; command: string[]; allow?: string[]; context?: string[]; project_mcp?: boolean }`; `workflows.<name>`: `WorkflowDef` aus Task 6; `human` Pflicht
  - `type LoopConfig = z.infer<typeof LoopConfigSchema>`
  - `readLoopConfig(path: string): Promise<LoopConfig | undefined>` — `undefined` ohne Datei; Parse- und Schemafehler als `BackeError('validation', …)` mit Key-Pfad wie bei der User-Config (`src/context/user-config.ts`)

- [ ] **Step 1: Failing tests:** minimale Datei `{ "human": "spw" }` ergibt die Defaults aus §2.3.5 (`limits.attempts === 2`, `limits.tick_s === 60`, `slots` `['bs-w1','bs-w2']`, `gates.paths` `[]`, `ports` `{ base: 41000, span: 100 }`); JSONC mit Kommentaren wird gelesen; `limits.attempts: 0` und unbekannter Key `limitz` sind `validation` mit Pfad; fehlt `human`, `validation`.
- [ ] **Step 2:** → FAIL. **Step 3:** implementieren, `pnpm gen:schemas`. **Step 4:** → PASS.
- [ ] **Step 5: Commit** `feat(loop): Host-Config nach backstube.md §2.3.5`

### Task 6: Workflows und ihre Auflösung

**Files:**
- Create: `src/loop/workflows.ts`, `src/loop/workflows.messages.ts`, `src/loop/issue-view.ts`
- Test: `src/loop/workflows.test.ts`, `src/loop/issue-view.test.ts`

**Interfaces:**
- Consumes: `LoopConfig`; `Issue` aus `core/schemas.ts`
- Produces:
  - `type PhaseDef = { name: string; role: 'slot' | 'reviewer' | 'backstube'; skills: string[]; skills_from?: string; harness?: string; model?: string; state_after?: State; gate?: string }`
  - `type WorkflowDef = { repo: 'required' | 'optional' | 'none'; cwd: 'worktree' | 'repo' | 'scratch'; phases: PhaseDef[]; choices?: Record<string, unknown> }` (Form der `choices` legt Modul 6 fest)
  - `BUILTIN_WORKFLOWS: Record<'direct' | 'task', WorkflowDef>` — `direct` wie das Beispiel in §2.5.1, `task` = `{ repo: 'optional', cwd: 'repo', phases: [{ name: 'run', role: 'slot', skills: [], state_after: 'done' }] }`
  - `resolveWorkflows(cfg): Map<string, WorkflowDef>` — eingebaute, von `cfg.workflows` überschrieben bzw. ergänzt; wirft `validation` bei `cwd: 'worktree'` ohne Phase `merge`, doppelten Phasennamen oder den reservierten Namen `integrate`, `close`
  - `type PhaseStatus = 'running' | 'waiting' | 'done' | 'failed' | 'stalled'` (§2.4)
  - `type BackstubeView = { workflow?: string; phase?: string; harness?: string; status?: PhaseStatus; attempts: number; round: number; session?: string; skip: boolean; proposal?: string; repo?: string }` und `backstubeView(issue: Issue): BackstubeView` (fehlende Zähler = 0)
  - `type StartPlan = { workflow: string; workflowSource: 'issue' | 'proposal' | 'order' | 'config'; phase: PhaseDef; harness: string }`
  - `type HoldReason = { code: 'unknown_workflow' | 'unknown_phase' | 'unknown_harness' | 'unsupported_mode'; detail: Record<string, string> }`, `type Hold = { hold: HoldReason }`; `holdText(r: HoldReason): string` in `src/loop/backlog-texts.ts` (Text für den Kommentar am Issue)
  - `resolveStart(issue: Issue, order: OrderRow | undefined, cfg: LoopConfig, workflows: Map<string, WorkflowDef>): StartPlan | Hold`
  - `nextPhase(wf: WorkflowDef, name: string): PhaseDef | undefined`, `previousPhase(wf, name)`

- [ ] **Step 1: Failing tests, tabellengetrieben** (§5 »Workflows und Arbeitsverzeichnis«, soweit dieses Modul sie trägt):

| Fall | Erwartung |
| --- | --- |
| `backstube.workflow: task` am Issue | `task`, Quelle `issue` |
| `backstube.proposal` gesetzt, kein Workflow | `superpowers`, Quelle `proposal` → bis Modul 6 `Hold` »unbekannter Workflow superpowers« |
| Auftrag mit `workflow: task` | `task`, Quelle `order` |
| nichts | `direct`, Quelle `config` |
| `backstube.phase: review` bei `direct` | Phase `review`, Rolle `reviewer` |
| `backstube.phase: spec` bei `direct` | `Hold` mit Phase und Workflow im Text |
| Harness: Issue vor Phase vor global | je Ebene ein Fall |
| Harness nicht in `cfg.harnesses` | `Hold` |

- [ ] **Step 2:** → FAIL. **Step 3:** implementieren. **Step 4:** → PASS.
- [ ] **Step 5: Commit** `feat(loop): eingebaute Workflows direct und task, Auflösung nach backstube.md §2.3.5`

### Task 7: Runtime-Schnittstelle, Arbeitsverzeichnis, Fake-Runtime, Fixture

**Files:**
- Create: `src/loop/runtime/types.ts`, `src/loop/workdirs.ts`, `src/loop/prompt.ts`, `src/loop/backlog-texts.ts`
- Create: `test/helpers/loop-runtime.ts`, `test/helpers/loop.ts`
- Test: `src/loop/workdirs.test.ts`, `src/loop/prompt.test.ts`, `test/helpers/loop-runtime.test.ts`

**Interfaces:**
- Produces:
  - `type SpawnSpec = { run: string; issue: string; phase: string; slot: string; harness: string; prompt: string; cwd: string; addDirs: string[]; env: Record<string, string>; mcpServers: McpServerSpec[] }` (`McpServerSpec = { name: string; command: string[]; env: Record<string, string> }`; Modul 3 füllt `mcpServers`, hier `[]`)
  - `interface HarnessRuntime { spawn(spec: SpawnSpec): Promise<string>; alive(handle: string): Promise<boolean>; kill(handle: string): Promise<void>; link(handle: string): string | undefined; list(): Promise<string[]>; onExit(listener: (handle: string) => void): () => void }`
  - `type Runtimes = Partial<Record<'acp' | 'remote-control', HarnessRuntime>>`
  - `interface Workdirs { prepare(input: { issue: Issue; workflow: WorkflowDef }): Promise<{ cwd: string; addDirs: string[] } | Hold>; cleanup(issueId: string): Promise<void> }`
  - `scratchWorkdirs(paths: LoopPaths): Workdirs` — `<scratch>/<id>`, idempotent; Modus `worktree` oder `repo` mit gesetztem Repo → `{ hold: { code: 'unsupported_mode', detail: { mode } } }` (Modul 3 baut die Modi und entfernt den Code); `task` ohne Repo fällt auf `scratch` (§2.5.3 Punkt 2)
  - `startPrompt(i: { issue: string; workflow: string; phase: string; skills: string[] }): string` — Wortlaut aus §2.8; Modul 3 entscheidet die Sprache
  - `spawnEnv(i: { slot: string; issue: string; phase: string }): Record<string, string>` — `BACKE_USER`, `BACKE_LOOP=1`, `BACKE_LOOP_ISSUE`, `BACKE_LOOP_PHASE`, `BACKE_LOOP_SLOT` (§2.12; `BACKE_LOOP_PORT_BASE` mit Modul 3)
  - Test-Helfer `FakeRuntime implements HarnessRuntime`: Konstruktor `(script: (spec: SpawnSpec) => FakeStep, as: (role: string) => Promise<ResolvedContext>)`, `FakeStep = { kind: 'finish'; write(ctx: ResolvedContext, spec: SpawnSpec): Promise<void> } | { kind: 'crash' } | { kind: 'hang' }`; Felder `spawned: SpawnSpec[]`, `killed: string[]`; `settle(): Promise<void>` wartet auf alle laufenden `finish`-Writes (keine Zeitfristen); nach `finish` und `crash` ist der Handle tot und `onExit` feuert
  - Test-Helfer `loopFixture(opts?: { slots?: string[]; limits?: Partial<LoopConfig['limits']>; script?: … }): Promise<LoopFixture>` mit `testBacklog({ remote: true })`, Agents `backstube`, `bs-w1`, `bs-w2`, `bs-review` per `createAgent` als `spw`, `config.jsonc` mit `human: 'spw'`, `harness: 'fake'`, `harnesses.fake = { runtime: 'acp', command: ['fake'] }`; liefert `{ b, paths, cfg, runtime, as(role), issue(fields): Promise<string>, order(kind, ref): number }`; `deps(): EngineDeps` kommt in Task 10 dazu, sobald es den Typ gibt

- [ ] **Step 1: Failing tests:** `scratchWorkdirs.prepare` legt `<scratch>/bk-1` an und liefert ihn zweimal gleich; `direct` mit Repo → `Hold` mit Code `unsupported_mode`; `cleanup` entfernt das Verzeichnis; `startPrompt` enthält Issue, Workflow, Phase, Skills und `backstube-worker`; `FakeRuntime`: `finish` schreibt als Slot und meldet `onExit`, `crash` stirbt ohne Write, `hang` lebt bis `kill`.
- [ ] **Step 2:** → FAIL. **Step 3:** implementieren; `as(role)` im Fixture legt die Arbeitskopie der Rolle bei Bedarf per `ensureWorkingCopy` an. **Step 4:** → PASS.
- [ ] **Step 5: Commit** `feat(loop): Runtime-Schnittstelle, Scratch-Arbeitsverzeichnis, Fake-Runtime`

### Task 8: Snapshot

**Files:**
- Create: `src/loop/snapshot.ts`
- Test: `src/loop/snapshot.test.ts`

**Interfaces:**
- Consumes: `listIssues`, `openSnapshot` (`services/`), `tables.ts`, `HarnessRuntime`
- Produces:
  - `type LoopSnapshot = { tick: number; instanceStartedAt: string; orders: OrderRow[]; issues: Map<string, Issue>; orderIssues: Map<number, string[]>; unblockable: Set<string>; runs: RunRow[]; live: Set<string> /* run ids */; mergeJobs: MergeJobRow[]; activeJobs: Set<number>; failures: FailureRow[]; slotViews: Map<string, Issue>; paused: { all: boolean; repos: string[] } }`
  - `buildSnapshot(deps: SnapshotDeps, tick: number): Promise<LoopSnapshot>` mit `SnapshotDeps = { db; cfg; runtimes: Runtimes; as(role: string): Promise<ResolvedContext>; instanceStartedAt: string; activeJobs: Set<number> }`
- Regeln:
  - Umfang je Auftrag: `sprint` → `listIssues({ sprints: [ref], all: true })`, `project` → `{ projects: [ref], all: true }`, `issue` → das Issue und `listIssues({ parent: ref, tree: true, all: true })`; dazu alle Issues mit Assignee aus `slots`, `reviewer`, `triage` (§2.9.3 Punkt 1). Daten aus `openSnapshot` der `backstube`-Arbeitskopie.
  - `live`: Runs mit `status: running`, deren `alive(handle)` wahr ist.
  - `slotViews`: für jedes Issue mit `backstube.status: running` ohne lebenden Run das Issue aus der Arbeitskopie seines Assignees (§2.9.3 Punkt 2.3).

- [ ] **Step 1: Failing tests** gegen `loopFixture`: Sprint-Auftrag umfasst genau die Sprint-Issues plus ein Slot-Issue außerhalb; Issue-Auftrag umfasst Sub-Issues zweiter Ebene; ein toter Handle fehlt in `live`; ein Abschluss, den nur `bs-w1` lokal geschrieben hat (`sync.mode manual` in dessen Arbeitskopie), steht in `slotViews`, nicht in `issues`.
- [ ] **Step 2:** → FAIL. **Step 3:** implementieren. **Step 4:** → PASS.
- [ ] **Step 5: Commit** `feat(loop): Snapshot aus Backlog, state.db und Runtime`

### Task 9: Planer — Reconcile und Dispatch

**Files:**
- Create: `src/loop/actions.ts`, `src/loop/plan.ts`, `src/loop/rules/{human-first,phase-ended,restart,crash,budget,unblocked,timeout,merge-abandoned,continue,claim}.ts`
- Create: `test/helpers/loop-arbitraries.ts`
- Test: `src/loop/plan.test.ts` (tabellengetrieben), `src/loop/plan.property.test.ts`

**Interfaces:**
- Consumes: `LoopSnapshot`, `resolveStart`, `backstubeView`, `nextPhase`
- Produces:
  - `type RuleId = '2.1' | '2.2' | '2.3' | '2.4' | '2.5' | '2.6' | '2.7' | '2.8' | '2.9' | '2.10' | '2.11' | '2.12' | '3.1' | '3.2' | '3.3' | '3.4' | 'recovery' | 'reaper'` (ersetzt `string` in `JournalEntry`)
  - `type Action = { rule: RuleId } & (`
    `| { kind: 'kill'; issue: string; run: string; handle: string; runStatus: RunStatus }`
    `| { kind: 'book_crash'; issue: string; run?: string; attempts: number }`
    `| { kind: 'sync_slot'; issue: string; slot: string }`
    `| { kind: 'escalate'; issue: string; reason: 'attempts' | 'review_rounds'; count: number }`
    `| { kind: 'resume'; issue: string; resetAttempts: boolean; resetRound: boolean }`
    `| { kind: 'stall'; issue: string; run: string; handle: string; attempts: number }`
    `| { kind: 'restart'; issue: string; run: string; slot: string; plan: StartPlan }`
    `| { kind: 'requeue_job'; job: number }`
    `| { kind: 'start_phase'; issue: string; slot: string; plan: StartPlan; resetAttempts: boolean; bumpRound: boolean }`
    `| { kind: 'enqueue_merge'; issue: string }`
    `| { kind: 'hold'; issue: string; reason: string }`
    `| { kind: 'claim'; slot: string; orders: number[]; exclude: string[] } )`
  - `type PlanContext = { now: Date; cfg: LoopConfig; workflows: Map<string, WorkflowDef>; planned: readonly Action[]; touched: ReadonlySet<string> }`
  - `type Rule = (s: LoopSnapshot, p: PlanContext) => Action[]`
  - `RULES: readonly Rule[]` in dieser Reihenfolge: 2.1, 2.2, 2.8, 2.3, 2.4, 2.5, 2.7, 2.9, 3.1, 3.2 (2.8 vor 2.3, wie §2.9.3 Punkt 2.8 verlangt)
  - `escalationReasons(issue: Issue, s: LoopSnapshot, cfg: LoopConfig): ('attempts' | 'review_rounds')[]` in `rules/budget.ts`, genutzt von 2.4 und 2.5 (Modul 4 ergänzt `integrate_rounds`, Wiederholung, Oszillation)
  - `planTick(s: LoopSnapshot, p: Omit<PlanContext, 'planned' | 'touched'>): Action[]` — wendet `RULES` an; ein Issue, für das eine frühere Regel eine Aktion geplant hat, überspringen spätere Regeln

**Regeln dieses Moduls** (Begriffe: *gehalten* = Assignee ist ein Slot aus `cfg.slots`, State `in_progress` oder `review`; *Session* = Run in `live`):

| Regel | Bedingung | Aktion |
| --- | --- | --- |
| 2.1 | Issue mit Session steht auf `on_hold`, `cancelled`, `rejected`, hat `backstube.skip`, oder sein Assignee ist kein Slot mehr bzw. ein anderer Slot als `runs.slot` einer Slot-Phase | `kill`, `runStatus: 'killed'` |
| 2.2 | `backstube.status` ∈ `done`, `failed`, `waiting`, Session lebt | `kill`, `runStatus` = dieser Status |
| 2.8 | Run `running` mit `started_at < instanceStartedAt` | `restart` mit `resolveStart` der aktuellen Phase; `attempts` unverändert |
| 2.3 | gehalten, `backstube.status: running`, keine Session | `slotViews` zeigt `done`/`failed`/`waiting` → `sync_slot`; sonst `book_crash` mit `attempts + 1` |
| 2.4 | `status: failed` (auch nach `book_crash` dieses Ticks) und `attempts ≥ limits.attempts`, oder `round ≥ limits.review_rounds` vor einem `build` nach »changes« | `escalate` |
| 2.5 | Issue im Umfang und in `unblockable` | `resume`; war der erledigte Blocker eine Entscheidung mit Ersteller `backstube`, mit `resetAttempts: true` und `resetRound` = eine Rundenbedingung aus `escalationReasons` trifft zu (§2.7.4 »Fortsetzen nach der Antwort«) |
| 2.7 | Session mit `started_at + phase_timeout_min ≤ now`, Phase ≠ `ask` | `stall` mit `attempts + 1` |
| 2.9 | Merge-Job `running`, nicht in `activeJobs` | `requeue_job` |
| 3.1 | gehalten, keine Session, `status` fehlt → aktuelle Phase starten; `done` → Phase aus `backstube.phase` starten (der Worker hat sie schon weitergesetzt); `failed`/`stalled` mit Restbudget → dieselbe Phase; Rolle `reviewer` → nur wenn `cfg.reviewer` keine Session hat und keine geplant ist; Phase `merge` → `enqueue_merge`, wenn kein offener Job existiert; `resolveStart` liefert `Hold` → `hold` | `start_phase` mit `resetAttempts` = Phase anders als die des letzten Runs, `bumpRound` = letzter Run war `review` und neue Phase ist dessen Vorgänger |
| 3.2 | Slot ohne Session, ohne geplanten Start, ohne gehaltenes startbares Issue | ein `claim` je freiem Slot mit allen `active`-Aufträgen in ID-Reihenfolge; `exclude` = Issues mit `backstube.skip` oder Phase `close` |

- [ ] **Step 1: Failing tests, tabellengetrieben** (`plan.test.ts`, Snapshots über einen kleinen Builder in `loop-arbitraries.ts`): je Zeile der Tabelle mindestens ein Fall mit Aktion und ein Gegenfall ohne; dazu die Review-Focus-Fälle:
  - *Mensch greift ein:* Issue mit Session auf `on_hold` → genau `kill`, keine weitere Aktion für dieses Issue, kein `book_crash`; Assignee von Hand auf `spw` → `kill`; `backstube.phase` von Hand auf `review` gesetzt, keine Session, Status `done` → `start_phase` mit Phase `review`.
  - *Abschluss nur beim Slot:* `issues` zeigt `running`, `slotViews` zeigt `done` → `sync_slot`, kein `book_crash`.
  - *Neustart:* Run einer früheren Instanz → `restart`, kein `book_crash`, obwohl auch 2.3 passen würde.
  - Zwei freie Slots, ein Auftrag → zwei `claim`; Slot mit gehaltenem Issue auf `status: failed` und Restbudget → `start_phase`, kein `claim` für diesen Slot.
- [ ] **Step 2: Property-Tests** (`plan.property.test.ts`, fast-check, §5 »Property-Based«, soweit dieses Modul sie trägt): für beliebige Snapshots nach `planTick` (Sessions + geplante Starts zusammengezählt) nie zwei Sessions je Issue; nie mehr Slot-Sessions als `cfg.slots`, höchstens eine Reviewer-Session; jedes gehaltene `in_progress`-Issue ohne Session und ohne `waiting` bekommt eine Aktion; nie mehr `claim` als freie Slots.
- [ ] **Step 3:** `pnpm vitest run src/loop/plan` → FAIL.
- [ ] **Step 4:** Regeln implementieren, eine Datei je Regel, `planTick` in `plan.ts`.
- [ ] **Step 5:** → PASS.
- [ ] **Step 6: Commit** `feat(loop): reiner Planer mit Reconcile- und Dispatch-Regeln aus backstube.md §2.9.3`

### Task 10: Executor

**Files:**
- Create: `src/loop/execute.ts`
- Test: `src/loop/execute.test.ts`

**Interfaces:**
- Consumes: `Action`, `journaled`, `tables.ts`, `HarnessRuntime`, `Workdirs`, Services `editIssue`, `moveIssue`, `resumeIssue`, `addComment`, `executeWrite` (Batch), `nextClaim`, `claimIssue`, `syncNow`
- Produces:
  - `type EngineDeps = SnapshotDeps & { paths: LoopPaths; workdirs: Workdirs; workflows: Map<string, WorkflowDef>; now(): Date; tick: number; hooks?: { afterStarted?: (a: Action) => void } }`
  - `executeAction(a: Action, deps: EngineDeps): Promise<void>` — erschöpfender `switch` über `a.kind`, jede Aktion in `journaled({ action: a.kind, rule: a.rule, issue_id, run_id, payload: a })`; `BackeError` wird journalisiert und geschluckt, alles andere geworfen
- Wirkung je Aktion (alle Backlog-Writes als `backstube`, außer `claim` als Slot):
  - `start_phase`: `workdirs.prepare` → bei `Hold` stattdessen `hold`; `insertRun` (`status: running`, `handle: null`); Batch: `backstube.status: running`, `backstube.session: <run id>`, `backstube.harness`, bei `resetAttempts` `backstube.attempts: 0`, bei `bumpRound` `backstube.round + 1`; `spawn`; `updateRun(handle)`. Scheitert `spawn`: Run `failed`, `book_crash`-Wirkung.
  - `restart`: Run `killed` mit `ended_at`, dann wie `start_phase` ohne Zähleränderung.
  - `kill`: `runtime.kill`, Run auf `runStatus` mit `ended_at`.
  - `book_crash` / `stall`: Props `attempts`, `status` (`failed` bzw. `stalled`); bei `stall` vorher `kill`.
  - `escalate`: ein Batch mit `comment.add` (Grund, Zähler), `issue.create` (`$e1`, `kind: decision`, Assignee `cfg.human`, Titel aus `backlog-texts.ts` mit Issue-ID, Projekte und Sprints des Issues), `issue.move` nach `blocked` mit `blocked_by: ['$e1']` (§2.7.4). Assignee bleibt.
  - `resume`: ohne Rücksetzung `resumeIssue`; mit Rücksetzung ein Batch aus `issue.resume` und `issue.edit` mit `backstube.attempts: 0` bzw. `backstube.round: 0`.
  - `requeue_job`: `updateMergeJob({ status: 'pending', step: null })`.
  - `enqueue_merge`: `insertMergeJob({ kind: 'issue', repo: <backstube.repo bzw. erstes Repo des Issues>, target: 'default', branch: 'backstube/<id>' })`; ohne Repo `hold`. Ausgeführt werden Jobs erst mit Modul 4; bis dahin erreicht nur ein Issue mit von Hand gesetzter Phase `merge` diese Aktion.
  - `hold`: `issue.move` nach `on_hold` und `comment.add` mit dem Grund in einem Batch.
  - `claim`: je Auftrag in Reihenfolge `nextClaim(slotCtx, query)` (Sprint/Projekt) bzw. `claimIssue` auf den ersten bereiten Kandidaten (Issue-Auftrag: das Issue selbst, sonst `listIssues({ parent, tree: true, mode: 'ready' })`); `not_found` → nächster Auftrag, am Ende `journalSkip`; Erfolg → `resolveStart` und sofort `start_phase` im selben Tick.

- [ ] **Step 1: Failing tests** gegen `loopFixture` mit `FakeRuntime`:
  - `start_phase` legt Run, Props und Spawn an; `FakeRuntime.spawned[0]` hat `cwd` unter `scratch/` und `env.BACKE_USER === 'bs-w1'`.
  - *Absturz zwischen `started` und Wirkung* (Review Focus 1): `hooks.afterStarted` wirft bei `claim` nach dem Push → nächster `planTick` + `executeAction` erzeugt genau einen `start_phase` für das geclaimte Issue und keinen zweiten Claim; wirft bei `start_phase` nach `insertRun` und vor `spawn` → nach Neustart der Engine (neue `instanceStartedAt`) `restart` ohne `attempts + 1`.
  - `escalate` erzeugt eine Entscheidung an `spw`, das Issue steht auf `blocked` mit `blocked_by` darauf, Assignee unverändert.
  - `claim` ohne Kandidat in allen Aufträgen schreibt genau einen `skipped`-Eintrag.
  - Ein `BackeError` in einer Aktion landet als `failed` im Journal und bricht `executeAction` nicht ab.
- [ ] **Step 2:** → FAIL. **Step 3:** implementieren. **Step 4:** → PASS.
- [ ] **Step 5: Commit** `feat(loop): Executor mit Journal je Aktion`

### Task 11: Engine — Start, Tick, Wiederaufnahme, Reaper

**Files:**
- Create: `src/loop/engine.ts`, `src/loop/reaper.ts`
- Test: `src/loop/engine.test.ts`, `src/loop/reaper.test.ts`

**Interfaces:**
- Consumes: alles aus Task 1–10
- Produces:
  - `type Engine = { deps: EngineDeps; tick(): Promise<TickResult>; stop(): Promise<void> }`, `TickResult = { tick: number; actions: Action[] }`
  - `startEngine(input: { homes: Homes; env: Env; backlog: string; runtimes: Runtimes; now?: () => Date; lock?: LockOptions }): Promise<Engine>` — Config lesen (fehlt sie: `BackeError('not_found', …)`, Hinweis `backe loop init`), `openStateDb`, `acquireInstance`, Wiederaufnahme, ein Reaper-Lauf
  - Wiederaufnahme (§2.9.4): Merge-Jobs `running` → `pending` (Journal-Regel `recovery`); bei `fresh` je gehaltenem Issue mit `backstube.status: running` eine Run-Zeile mit `started_at = '1970-01-01T00:00:00.000Z'`, damit Regel 2.8 sie im ersten Tick neu startet
  - `tick()`: `kvIncr('tick')`; `syncNow` der `backstube`-Arbeitskopie (Fehler → Journal `failed`, weiter mit lokalem Stand); `buildSnapshot`; `planTick`; Aktionen der Reihe nach `executeAction`; `heartbeat_at = now` für Runs in `live`; jeder zehnte Tick `reap`; `kv.last_tick`
  - `stop()`: alle lebenden Runs per `kill` beenden (Runs bleiben `running`, der nächste Start greift Regel 2.8, §2.3.1 »Vordergrund oder Dienst«), `releaseInstance`, DB schließen
  - `planOnce(input): Promise<Action[]>` — Snapshot und Plan ohne Instanz und ohne Ausführung (`backe loop plan`)
  - `reap(deps): Promise<void>` — Handles aus `runtime.list()` ohne Run auf `running` → `kill` (`SIGTERM`/`SIGKILL` macht die Runtime); Scratch-Verzeichnisse von Issues auf `done`, `cancelled`, `rejected` → `workdirs.cleanup`; `pruneJournal`

- [ ] **Step 1: Failing tests:** zweiter `startEngine` auf demselben Backlog → `conflict` (Review Focus 5) und `instanceStatus` liefert dabei `running: true`; `stop` gibt die Instanz frei; nach gelöschter `state.db` mit einem Issue auf `running` startet der erste Tick die Phase neu und `backstube.attempts` bleibt (Review Focus 4); Merge-Job auf `running` steht nach `startEngine` auf `pending`; Reaper beendet einen verwaisten Handle und räumt das Scratch-Verzeichnis eines `done`-Issues; ein Sync-Fehler hält den Tick nicht an.
- [ ] **Step 2:** → FAIL. **Step 3:** implementieren. **Step 4:** → PASS.
- [ ] **Step 5: Commit** `feat(loop): Engine mit Wiederaufnahme und Reaper`

### Task 12: Schleife und Wecken

**Files:**
- Move: `src/ui/watch.ts` → `src/services/watch.ts`, `src/ui/neighbors.ts` → `src/services/neighbors.ts` samt Tests (`git mv`), Imports in `src/ui/` nachziehen
- Create: `src/loop/run-loop.ts`
- Test: `src/loop/run-loop.test.ts`

**Interfaces:**
- Consumes: `Engine`, `watchNeighbors` (unverändert, nur verschoben), `HarnessRuntime.onExit`
- Produces:
  - `runLoop(engine: Engine, opts: { signal: AbortSignal; watch?: WatchFn; until?: (r: TickResult) => boolean }): Promise<void>` — Tick, dann warten auf das erste von: Nachbar-Bewegung (Entprellung 500 ms), `onExit` einer Runtime, Ende eines Merge-Jobs (Ereignis-Hook, Modul 4 löst ihn aus), `cfg.limits.tick_s`; `signal` beendet nach dem laufenden Tick und ruft `engine.stop()`

- [ ] **Step 1: Failing tests** mit `vi.useFakeTimers()` und `fakeWatcher()`: ohne Ereignis läuft der zweite Tick erst nach `tick_s`; ein `onExit` weckt sofort; zwei Nachbar-Ereignisse binnen 500 ms ergeben einen Tick; `abort` während des Wartens beendet ohne weiteren Tick; `until` beendet nach dem passenden Tick.
- [ ] **Step 2:** → FAIL (nach dem Verschieben müssen die verschobenen Tests weiter grün sein: `pnpm vitest run src/services/watch src/services/neighbors src/ui`).
- [ ] **Step 3:** implementieren. **Step 4:** → PASS.
- [ ] **Step 5: Commit** `refactor(services): Watcher aus ui nach services` und danach `feat(loop): Schleife mit Wecken bei Bewegung und Ereignis`

### Task 13: Lesemodell

**Files:**
- Create: `src/loop/read-model.ts`, `src/loop/read-model.messages.ts`
- Test: `src/loop/read-model.test.ts`

**Interfaces:**
- Consumes: `openStateDbReadOnly`, `instanceStatus`, `readJournal`, `listIssues`
- Produces:
  - `LoopState` genau in der Form aus `backstube.md` §2.14 (Keys snake_case wie dort): `{ instance: { running, host, pid, last_tick }, paused: { all, repos }, orders: [{ id, kind, ref, state, open, done }], scope: string[], slots: [{ handle, role, issue?, phase?, run? }], runs: [...], rounds: [...], queues: [...], attention: [{ issue, kind, reason }] }`
  - `readLoopState(input: { homes: Homes; backlog: string; ctx: ResolvedContext; lock?: LockOptions }): Promise<LoopState | undefined>` — `undefined` ohne `config.jsonc`; ohne `state.db` leere Listen und `running: false`; `queues` je Repo und Ziel aus `merge_jobs` (in diesem Modul nur `pending`), `rounds` aus `failures`
  - `attention.kind` in diesem Modul: `escalated` (blockiert auf eine offene Entscheidung mit Ersteller `backstube`), `decision` (blockiert auf eine offene Entscheidung eines anderen Erstellers), `stalled` (`backstube.status: stalled`), `on_hold` (im Umfang); `merge_approval` kommt mit Modul 4
  - `readJournalPage(input: { homes; backlog; issue?: string; before?: number; limit?: number }): { events: …; next_before?: number }` (Default-Limit 50)

- [ ] **Step 1: Failing tests:** ein laufender Tick einer Engine und `readLoopState` daneben (eigene lesende Verbindung) liefern denselben `last_tick`; jede `attention.kind` dieses Moduls mit einem Fall; ohne Config `undefined`; ohne `state.db` keine Datei angelegt; `orders[].open`/`done` zählt aus dem Backlog.
- [ ] **Step 2:** → FAIL. **Step 3:** implementieren. **Step 4:** → PASS.
- [ ] **Step 5: Commit** `feat(loop): Lesemodell nach backstube.md §2.14`

### Task 14: CLI `backe loop plan|tick|status|log` und eigener Chunk

**Files:**
- Create: `src/loop/index.ts`, `src/cli/commands/loop.ts`, `src/cli/commands/loop.messages.ts`, `scripts/check-loop-chunk.ts`, `scripts/check-loop-chunk.test.ts`
- Modify: `src/cli/run.ts` (`loopCommands(program, rt)`), `package.json` (`build` ruft `node scripts/check-loop-chunk.ts` nach `tsdown`)
- Test: `test/e2e/loop.test.ts`, Golden-Dateien unter `test/e2e/golden/`

**Interfaces:**
- Consumes: `startEngine`, `planOnce`, `readLoopState`, `readJournalPage` über `src/loop/index.ts`
- Produces:
  - `src/loop/index.ts` exportiert genau `startEngine`, `planOnce`, `readLoopState`, `readJournalPage` und die Typen; `loop.ts` importiert Werte nur per `await import('../../loop/index.ts')`, Typen per `import type`
  - `backe loop plan` — Text je Aktion `<regel>  <aktion>  <issue|slot>  <detail>`; JSON `{"actions":[{"rule","action","issue"?,"slot"?,"detail"}]}`
  - `backe loop tick` — genau ein Tick mit Instanz, Ausgabe wie `plan` für die ausgeführten Aktionen
  - `backe loop status` — Text: Instanz, Aufträge, Slots, Runs, Braucht dich; `--format json` das `LoopState`
  - `backe loop log <id> [--limit <n>] [--before <id>]` — Journal-Zeilen `<zeit>  <aktion>  <regel>  <status>`; JSON `{"events":[…],"next_before"?}`
  - Ohne Config: `not_found` mit Hinweis `backe loop init` (Exit-Code nach `backe.md` §2.18)
  - Runtimes in diesem Modul: leer; `tick` mit einem Issue, das eine Session bräuchte, journalisiert den Spawn als `failed` (»keine Runtime für acp«) und bucht einen Fehlversuch
  - `check-loop-chunk.ts`: `dist/cli.js` enthält `node:sqlite` nicht, genau ein anderer `dist/*.js` enthält es; sonst Exit 1 mit Dateinamen

- [ ] **Step 1: Failing tests:** E2E gegen `dist/cli.js`: `loop status --format json` ohne Config → `not_found` samt Hinweis (en und de); mit Config aus dem Test und leerer DB → Golden `loop-status-empty.json`; `loop plan` mit einem Sprint-Auftrag (Zeile direkt per `insertOrder` in der Test-DB) und einem bereiten Issue → Golden mit einer `claim`-Aktion Regel `3.2`; `loop log <id>` nach einem `tick` listet `claim`. `check-loop-chunk.test.ts` mit zwei Fixture-Verzeichnissen (gut, schlecht).
- [ ] **Step 2:** `pnpm run build && pnpm vitest run test/e2e/loop.test.ts scripts/check-loop-chunk.test.ts` → FAIL.
- [ ] **Step 3:** implementieren; Texte en + de in `loop.messages.ts`.
- [ ] **Step 4:** → PASS; `pnpm run lint` sauber (Konventionstests für Anführungszeichen, snake_case und Literale laufen mit).
- [ ] **Step 5: Commit** `feat(loop): backe loop plan, tick, status, log als eigener Chunk`

### Task 15: Engine gegen echtes `backe`

**Files:**
- Create: `test/loop/engine.e2e.test.ts`

**Interfaces:**
- Consumes: `loopFixture`, `FakeRuntime`, `startEngine`, `runLoop`

- [ ] **Step 1: Szenarien** (Fake-Worker schreibt den Abschluss-Batch aus `backstube.md` §2.8 Punkt 4 als Slot: Kommentar, `backstube.status: done`, State-Move nach `done` für `task`):
  1. Ein `task`-Issue im Sprint-Auftrag: Claim durch `bs-w1`, Session, Abschluss, `done`; Scratch-Verzeichnis nach dem Reaper-Lauf weg.
  2. Zwei Issues, zwei Slots: beide laufen parallel, nie mehr als zwei Sessions (`runtime.spawned` mit überlappenden Lebenszeiten zählen).
  3. Absturz der Session: `attempts` 1, Neustart, Erfolg.
  4. Zwei Abstürze: Eskalation an `spw`, Issue `blocked`; `spw` beantwortet die Entscheidung (Kommentar, `decision.chosen`, `done`) → `resume` mit `backstube.attempts: 0` → Phase startet neu und läuft durch; ohne Rücksetzung gäbe es im selben Tick eine zweite Eskalation.
  5. Neustart der Backstube mitten in der Phase (`hang`, dann `engine.stop()`, neuer `startEngine`): Run `killed`, Phase neu, `attempts` unverändert.
  6. Abschluss nur in der Arbeitskopie von `bs-w1`: kein `book_crash`, nach `sync_slot` normaler Fortgang.
  7. `state.db` zwischen zwei Engines gelöscht: Fortgang ohne Verlust von `backstube.attempts`.
  8. Mensch setzt ein laufendes Issue auf `on_hold`: Session beendet, Backstube schreibt danach nichts mehr an dieses Issue (Commits mit `Backe-Actor: backstube` zählen).
- [ ] **Step 2:** `pnpm vitest run test/loop` → FAIL bis alle Tasks stehen, dann PASS.
- [ ] **Step 3:** `mise run check` → grün (lint, build, test mit Coverage-Schwellen).
- [ ] **Step 4: Doku nachziehen** (transparent, im selben Commit): `docs/proposals/backstube.md` Kopf auf »in Umsetzung: Modul 1 (Engine) gebaut«, Ist in §1 um `backe loop plan|tick|status|log`, Präzisierungen aus der Umsetzung als Gegenwart. `ROADMAP.md`: Stand unter »Backstube (BS)«.
- [ ] **Step 5: Commit** `test(loop): Engine gegen echtes backe mit Fake-Runtime` und `docs: backstube.md nach Modul 1`
