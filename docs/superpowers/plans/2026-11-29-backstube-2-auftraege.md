# Backstube Modul 2 — Aufträge und Einrichtung: Implementierungsplan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `backe loop start|stop|run|init|doctor`: Aufträge annehmen und zurückziehen, mit Vorschau samt Hindernissen, die Einrichtung beim ersten Start (Identitäten, Properties, Repos, Harness, Meldungen, `config.jsonc`) und eine Prüfung aller Voraussetzungen, die bis hierher existieren.

**Architecture:** Neue Module unter `src/loop/` schließen an die Engine aus Modul 1 an, ohne sie umzubauen: `orders.ts` löst das Ziel auf und schreibt `orders`, `preview.ts` rechnet die Vorschau rein aus Snapshot und Config, `setup.ts` führt die Einrichtung über den Service-Layer aus (Fragen über eine injizierte Schnittstelle), `start.ts` verbindet alles und läuft im Vordergrund über `startEngine` + `runLoop` oder übergibt an eine laufende Instanz. Für die Deklaration der Properties bekommt BK eine eigene Operation `props.declare`; der Loop ruft sie über einen Service auf.

**Tech Stack:** TypeScript strict/ESM, Node 26, commander, zod, jsonc-parser (`modify`/`applyEdits`), Vitest + Fake Timers, System-`git`.

**Spec:** `docs/proposals/backstube.md` §2.2, §2.3.1, §2.3.2, §2.3.4 (nur das Kommando erfragen), §2.3.5, §2.4, §2.13, §2.14, §5 »Aufträge tabellengetrieben«; `docs/proposals/backe.md` §2.12, §2.13, §2.16.4, §2.24 (neue Operation, Task 1). Status beider Proposals: siehe Kopf. Gesamtplan: `docs/superpowers/plans/2026-11-28-backstube-gesamtplan.md`.

## Global Constraints

Alle aus dem Gesamtplan, dazu:

- Einrichtung nur mit Terminal (`io.stdinIsTTY && io.isTTY`); ohne Terminal brechen `start` und `run` ohne Config mit `usage` und dem Hinweis `backe loop init` ab (`backstube.md` §2.3.2).
- Rollen der Einrichtung: `backstube`, alle Einträge aus `slots`, `reviewer`, `questions.as`; `triage` nur, wenn gesetzt. `operator` ist der aufgelöste User, der zugleich `human` wird (§2.3.2 Punkt 1).
- `config.jsonc` wird nur ergänzt: bestehende Werte und Kommentare bleiben, geschrieben wird über `jsonc-parser` `modify` und atomar (Temp-Datei + `rename`); das Ergebnis muss `LoopConfigSchema` bestehen, sonst wird nichts geschrieben.
- Ziel `sprint` ist nicht gebaut (§6 »Danach«): `--target sprint` → `usage` mit Hinweis, dass nur `default` verfügbar ist.
- Was die Vorschau als Hindernis zeigt, ist kein Fehler (§2.3.1). Das Anhalten beim Dispatch für Repo-Hindernisse kommt mit Modul 3, wo `Workdirs` den lokalen Pfad ohnehin braucht; bis dahin hält Modul 1 jedes Issue mit `cwd: worktree|repo` als `unsupported_mode` an.
- Der Proposal-Status als Hindernis (§2.5.7 Punkt 2) kommt mit Modul 6; bis dahin zeigt die Vorschau ein Issue mit Proposal-Bezug als `unknown_workflow` (`superpowers` fehlt), wie der Dispatch es anhält.
- Skills installieren und Remote Control prüfen (§2.3.2 Punkt 3) kommen mit den Modulen, die diese Artefakte bauen (3 und 5); Modul 2 richtet nur Harness-Kommando und Meldungs-Kommando ein.
- Ein ACP-Adapter-Kommando wird nicht geraten: `HARNESS_CANDIDATES` ist leer, bis die Vorab-Prüfung (a) ein geprüftes Kommando liefert; bis dahin fragt `init` danach.

## Review Focus

1. **Handle ist im Backlog schon User, aber ohne Identität auf diesem Host** (zweiter Rechner, gelöschte User-Config) → `init` prüft alle Rollen, bevor es schreibt, und bricht mit `conflict` und Hinweis ab, ohne einen Agent anzulegen. Test in Task 6.
2. **Einrichtung bricht nach den Identitäten ab** (Ctrl-C vor `config.jsonc`) → der nächste `init` überspringt vorhandene Identitäten und deklarierte Properties und setzt fort, ohne doppelte Commits. Test in Task 6.
3. **`start` zweimal für dasselbe Ziel**, auch während eine Instanz läuft → kein zweiter Auftrag, Ausgabe nennt den bestehenden. Test in Task 3.
4. **Von Hand kommentierte `config.jsonc`**, ein späterer `start` braucht ein neues Repo → nur `repos.<neu>` kommt hinzu, Kommentare und übrige Werte bleiben byte-gleich. Test in Task 5.
5. **Der Mensch ist kein Admin** → `props.declare` scheitert mit `policy`; `init` meldet eine Warnung mit Hinweis und richtet den Rest ein, denn nicht deklarierte Properties bleiben frei (`backe.md` §2.24); `doctor` warnt weiter. Test in Task 6.

---

## Dateien

| Datei | Verantwortung |
| --- | --- |
| `docs/proposals/backe.md` §2.16.4, §2.24 | Operation `props.declare` spezifiziert (Task 1) |
| `docs/proposals/backstube.md` §2.3.2 | Punkt »Properties« in der Einrichtung (Task 1) |
| `src/ops/operation.ts`, `src/ops/apply.ts`, `src/ops/replay.ts`, `src/ops/draft.ts`, `src/ops/props.ts` | Operation `props.declare`: Schema, Ausführung, Replay, Config-Schreiben im Draft |
| `src/services/props-declare.ts` (+ `.messages.ts`) | `declareProps(ctx, decls)` |
| `src/loop/props.ts` | `BACKSTUBE_PROPS`: die Deklarationen aus `backstube.md` §2.4 |
| `src/loop/orders.ts` (+ `.messages.ts`) | Ziel auflösen, Auftrag anlegen und zurückziehen |
| `src/loop/repo-detect.ts` | `verify`, `prepare`, `local_files` aus einem Clone erkennen |
| `src/loop/config-write.ts` | `config.jsonc` kommentarerhaltend ergänzen |
| `src/loop/setup.ts` (+ `.messages.ts`) | Einrichtung nach §2.3.2 |
| `src/loop/preview.ts` | Vorschau nach §2.3.1 |
| `src/loop/doctor.ts` (+ `.messages.ts`) | `backe loop doctor` für den Stand bis Modul 2 |
| `src/loop/start.ts` | `startOrder`, `runService`: Einrichtung, Vorschau, Auftrag, Vordergrund oder Übergabe |
| `src/loop/backlog-texts.ts` | Texte der neuen Hindernis-Codes |
| `src/loop/index.ts` | Exporte für `cli/` |
| `src/cli/commands/loop.ts` (+ `.messages.ts`) | `start`, `stop`, `run`, `init`, `doctor` |

---

### Task 1: Operation `props.declare` in BK

**Files:**
- Modify: `docs/proposals/backe.md` (§2.24 »Deklarierte Properties«, Beispielliste in §2.16.4), `docs/proposals/backstube.md` §2.3.2
- Modify: `src/ops/operation.ts`, `src/ops/apply.ts`, `src/ops/replay.ts`, `src/ops/draft.ts`
- Create: `src/services/props-declare.ts`, `src/services/props-declare.messages.ts`
- Test: `src/ops/props.test.ts` (ergänzen), `src/services/props-declare.test.ts`

**Interfaces:**
- Produces: Operation `{ op: 'props.declare'; props: Record<string, PropDeclaration> }`; `declareProps(ctx: ResolvedContext, props: Record<string, PropDeclaration>, deps?: WriteDeps): Promise<{ commit?: string; added: string[] }>`; `Draft.declareProp(key: string, decl: PropDeclaration): void`.

- [ ] **Step 1: Spec schreiben.** In `backe.md` §2.24 nach »Deklarierte Properties« einen Absatz: `props.declare` ergänzt Deklarationen in `backlog.jsonc`, nur für Admins (wie jede Änderung an `.backe/**`, §2.13). Je Key: nicht deklariert → hinzufügen; gleich deklariert (tief gleich) → nichts; anders deklariert → `conflict` mit dem Key, im Replay eine Verletzung. Verschärfen oder Entfernen bleibt Hand-Edit. Kommentare in `backlog.jsonc` bleiben erhalten. Kein CLI-Befehl; Aufrufer ist `backe loop init` (`backstube.md` §2.3.2). In §2.16.4 die Beispielliste um `{"op":"props.declare","props":{"backstube.skip":{"type":"boolean","description":"…"}}}` ergänzen. In `backstube.md` §2.3.2 nach Punkt 1 einen Punkt »Properties: die Deklarationen aus §2.4 per `props.declare` (BK §2.24); ist der Mensch kein Admin, bleibt es bei einer Warnung, denn nicht deklarierte Properties bleiben frei.« und die Nummern danach verschieben.
- [ ] **Step 2: Failing Tests** in `src/ops/props.test.ts`:
  - `props.declare adds undeclared keys and keeps comments` — Snapshot mit `backlog.jsonc` samt Kommentar `// keep me`; nach dem Apply steht der Key in `config.props`, der Kommentar im Dateitext.
  - `props.declare is a no-op for an identical declaration` — Ergebnis ohne geänderte Datei.
  - `props.declare rejects a different declaration` — `violation` mit dem Key.
  - `props.declare requires an admin` — Akteur nicht in `admins` → `violation('policy', …)`.
  - `replay of props.declare after a concurrent identical declaration is a no-op`; `… after a different declaration lands in conflicts`.
- [ ] **Step 3: Run** `pnpm vitest run src/ops/props.test.ts` — Expected: FAIL (`props.declare` unbekannt).
- [ ] **Step 4: Implement.** Schema `PropsDeclare` in `operation.ts` mit `PropDeclarationSchema` aus `core/schemas.ts` (dort exportieren); `case 'props.declare'` in `apply.ts` und `replay.ts` (Bezug für Folgeoperationen: keiner außer der Config); `Draft.declareProp` patcht den Text von `.backe/backlog.jsonc` mit `modify(text, ['props', key], decl, {formattingOptions: {insertSpaces: true, tabSize: 2}})` und aktualisiert `config` im Draft, damit spätere Ops desselben Batches die Deklaration sehen. Admin-Prüfung mit `isAdmin` aus `ops/admin.ts`.
- [ ] **Step 5: Service-Test** `src/services/props-declare.test.ts` gegen ein echtes Test-Backlog (`test/helpers/backlog.ts`): `declareProps` liefert `added`, ein zweiter Aufruf `added: []` und keinen Commit; `backe verify` akzeptiert den Commit.
- [ ] **Step 6: Implement** `declareProps` über `executeWrite(ctx, {kind: 'op', op})`; ohne neue Keys kein Write.
- [ ] **Step 7: Run** `pnpm vitest run src/ops src/services/props-declare.test.ts && pnpm lint` — Expected: PASS.
- [ ] **Step 8: Commit** `feat(ops): Operation props.declare nach backe.md §2.24` (Body nennt die Änderungen in `backe.md` §2.16.4, §2.24 und `backstube.md` §2.3.2).

### Task 2: Deklarationen der Backstube

**Files:**
- Create: `src/loop/props.ts`, Test `src/loop/props.test.ts`

**Interfaces:**
- Produces: `BACKSTUBE_PROPS: Readonly<Record<string, PropDeclaration>>`.

- [ ] **Step 1: Failing Test** `declares every property of backstube.md §2.4`: die Keys sind genau die 21 aus der Tabelle §2.4; Typen und Enum-Werte wörtlich: `backstube.status` enum `running, waiting, done, failed, stalled`; `backstube.target` `default, sprint`; `backstube.merge` `auto, manual`; `backstube.gate` `none, plan`; `backstube.route` `answered, escalated, invalid`; `backstube.choices` `json`; `attempts`, `round`, `predecided` `integer`; `skip`, `vetoed` `boolean`; der Rest `string`. Jede `description` ist englisch und nicht leer, und jede Deklaration besteht `PropDeclarationSchema`.
- [ ] **Step 2: Run** — FAIL. **Step 3:** Konstante schreiben (Beschreibungen sinngemäß aus der Spalte »Bedeutung«, englisch, locale-unabhängig wie `backlog-texts.ts`). **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat(loop): Deklarationen der backstube-Properties nach backstube.md §2.4`.

### Task 3: Aufträge — Ziel auflösen, anlegen, zurückziehen

**Files:**
- Create: `src/loop/orders.ts`, `src/loop/orders.messages.ts`, Test `src/loop/orders.test.ts`

**Interfaces:**
- Consumes: `insertOrder`, `listOrders`, `setOrderState`, `OrderRow`, `OrderKind` (`src/loop/db/tables.ts`); `ResolvedContext` mit `sprint`; `BacklogSnapshot`.
- Produces:
  - `type OrderArgs = { ref?: string; sprint?: string; issue?: string; project?: string; level?: 'leaf' | 'top'; workflow?: string; target?: 'default' | 'sprint'; close?: boolean }`
  - `type OrderTarget = { kind: OrderKind; ref: string }`
  - `resolveOrderTarget(ctx: ResolvedContext, s: BacklogSnapshot, args: OrderArgs): OrderTarget`
  - `placeOrder(db: DatabaseSync, target: OrderTarget, args: OrderArgs, now?: Date): { order: OrderRow; created: boolean }`
  - `withdrawOrder(db: DatabaseSync, target: OrderTarget, now?: Date): OrderRow`

- [ ] **Step 1: Failing Tests** tabellengetrieben (`it.each`) für `resolveOrderTarget`:
  - Sprint-Slug → `{kind: 'sprint'}`; Issue-ID → `{kind: 'issue'}`; `-p a/b` → `{kind: 'project', ref: 'a/b'}`.
  - kein Argument, Kontext-Sprint `w47` → `{kind: 'sprint', ref: 'w47'}`; kein Argument, kein Kontext-Sprint → `usage` mit Hinweis auf `<sprint>`/`--sprint`.
  - Argument passt auf Sprint und Issue → `ambiguous` mit Hinweis `--sprint`/`--issue`; mit `--sprint` bzw. `--issue` eindeutig.
  - Argument passt auf nichts → `not_found`; zwei Ziele zugleich (`ref` und `-p`) → `usage`.
  - `--target sprint` → `usage` (Global Constraints).
- [ ] **Step 2: Failing Tests** für `placeOrder`/`withdrawOrder` gegen echtes SQLite (`test/helpers/loop.ts`): neuer Auftrag `created: true` mit `level`, `workflow`, `target`, `close: 0` bei `close: false`; gleiches Ziel mit Auftrag auf `active` oder `stuck` → `created: false` und derselbe Auftrag (Review Focus 3); nach `stopped`/`done` entsteht ein neuer. `withdrawOrder` setzt `stopped` und `ended_at`; ohne aktiven Auftrag für das Ziel → `not_found`.
- [ ] **Step 3: Run** `pnpm vitest run src/loop/orders.test.ts` — FAIL.
- [ ] **Step 4: Implement.** Ein unbekannter `--workflow` wird hier nicht geprüft (das macht `startOrder` gegen `resolveWorkflows`, Task 7). Messages en + de.
- [ ] **Step 5: Run** — PASS. **Step 6: Commit** `feat(loop): Aufträge auflösen und anlegen nach backstube.md §2.3.1`.

### Task 4: Repo-Erkennung

**Files:**
- Create: `src/loop/repo-detect.ts`, Test `src/loop/repo-detect.test.ts`

**Interfaces:**
- Produces: `type RepoDetection = { verify: string[]; prepare?: { run: string[]; when_changed: string[] }; local_files: string[] }`; `detectRepo(path: string): Promise<RepoDetection>`.

- [ ] **Step 1: Failing Tests** mit Temp-Repos (`test/helpers/git.ts`), `it.each` über die Lockfiles:

  | Lockfile | Paketmanager | `prepare.run` |
  | --- | --- | --- |
  | `pnpm-lock.yaml` | `pnpm` | `pnpm install --frozen-lockfile` |
  | `package-lock.json` | `npm` | `npm ci` |
  | `yarn.lock` + `.yarnrc.yml` | `yarn` | `yarn install --immutable` |
  | `yarn.lock` ohne `.yarnrc.yml` | `yarn` | `yarn install --frozen-lockfile` |
  | `bun.lock` | `bun` | `bun install --frozen-lockfile` |

  `when_changed` ist `[<lockfile>]`. `verify` sind die vorhandenen Skripte aus `lint`, `typecheck`, `test` in dieser Reihenfolge als `<pm> run <name>`. Ohne `package.json` oder ohne diese Skripte: `verify: []`, ohne Lockfile kein `prepare`. `local_files` enthält von `CLAUDE.local.md`, `.claude/settings.local.json`, `.mcp.json` genau die, die existieren und nicht eingecheckt sind (ein eingechecktes `.mcp.json` fehlt); `.env` nie.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement** (eingecheckt: `git ls-files --error-unmatch -- <pfad>` über die Git-Bausteine aus `src/git/`). **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat(loop): verify, prepare und local_files aus dem Clone erkennen nach backstube.md §2.3.2`.

### Task 5: `config.jsonc` ergänzen

**Files:**
- Create: `src/loop/config-write.ts`, Test `src/loop/config-write.test.ts`

**Interfaces:**
- Consumes: `LoopConfigSchema`, `readLoopConfig` (`src/loop/config.ts`).
- Produces: `type ConfigSet = { path: (string | number)[]; value: unknown }`; `updateLoopConfig(file: string, sets: readonly ConfigSet[]): Promise<LoopConfig>`.

- [ ] **Step 1: Failing Tests:** ohne Datei entsteht eine, die `readLoopConfig` liest; eine Datei mit Kommentaren bekommt `repos.webapp` dazu und ist sonst byte-gleich bis auf den eingefügten Block (Review Focus 4); ein Set, das das Schema verletzt (`slots: []`), wirft `validation` und lässt die Datei unverändert; das Verzeichnis entsteht bei Bedarf.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement** mit `modify`/`applyEdits` (Formatierung zwei Leerzeichen), Prüfung per `LoopConfigSchema.safeParse` auf dem geparsten Ergebnis, Schreiben über Temp-Datei im selben Verzeichnis und `rename`. **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat(loop): config.jsonc kommentarerhaltend ergänzen nach backstube.md §2.3.5`.

### Task 6: Einrichtung

**Files:**
- Create: `src/loop/setup.ts`, `src/loop/setup.messages.ts`, Test `src/loop/setup.test.ts`

**Interfaces:**
- Consumes: `createAgent` (`services/agent.ts`), `declareProps` (Task 1), `BACKSTUBE_PROPS` (Task 2), `locateRepo` (`services/repo-local.ts`), `detectRepo` (Task 4), `updateLoopConfig` (Task 5), `loopPaths`.
- Produces:
  - `type SetupAsk = { verify(repo: string, detected: RepoDetection): Promise<string[]>; harnessCommand(): Promise<string[]>; notifyCommand(): Promise<string[] | undefined>; confirm(message: string): Promise<boolean> }`
  - `type SetupStep = { step: 'identities' | 'props' | 'repos' | 'harness' | 'notify' | 'config'; status: 'done' | 'skipped' | 'warn'; detail: string }`
  - `type SetupInput = { ctx: ResolvedContext; homes: Homes; repos: readonly string[]; ask: SetupAsk; report?: (s: SetupStep) => void }`
  - `runSetup(input: SetupInput): Promise<{ config: LoopConfig; steps: SetupStep[] }>`
  - `missingRepos(cfg: LoopConfig, repos: readonly string[]): string[]`
  - `const HARNESS_CANDIDATES: readonly (readonly string[])[] = []`

- [ ] **Step 1: Failing Tests** gegen ein echtes Test-Backlog mit Fake-`SetupAsk`:
  - frisches Backlog: legt `backstube`, `bs-w1`, `bs-w2`, `bs-review`, `bs-ask` mit `operator` = User an; deklariert `BACKSTUBE_PROPS`; erkennt `verify` und fragt nicht; schreibt `human`, `harnesses['claude-acp'] = {runtime: 'acp', command}` aus `harnessCommand()`, `repos.<name>` und `notify.command`, wenn `notifyCommand()` eines liefert.
  - `verify` nicht erkannt → `ask.verify` wird genau einmal je Repo gefragt; leere Antwort → Repo ohne `verify`, Step `warn`.
  - Rolle ist User im Backlog, hat hier aber keine Identität → `conflict` mit Hinweis, kein Agent angelegt, keine Datei geschrieben (Review Focus 1).
  - zweiter Lauf nach Abbruch vor `config` (Fake wirft in `notifyCommand`): vorhandene Identitäten `skipped`, `props` `skipped`, kein neuer Commit (Review Focus 2).
  - User nicht Admin → Step `props` `warn` mit Hinweis, Rest `done` (Review Focus 5).
  - Config schon vorhanden, neues Repo: nur `missingRepos` werden erkannt und gefragt, Identitäten und Harness nicht erneut (§2.3.2 »fragt `start` nur dessen Werte nach«).
  - Repo ohne lokalen Pfad (`locateRepo` → `not_found`) → Step `repos` `warn` mit Hinweis `backe repo scan`, Repo bleibt ohne Eintrag.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement.** Reihenfolge: erst alle Rollen prüfen (Identität in `ctx.userConfig.identities[backlog]`, User im Snapshot), dann schreiben. `policy` aus `declareProps` wird zum `warn`, jeder andere Fehler bricht ab. Nach den Identitäten den Kontext neu auflösen, damit spätere Writes die neue User-Config sehen. Harness: erster Eintrag aus `HARNESS_CANDIDATES`, der auf `PATH` liegt (`findOnPath` aus `context/paths.ts`), sonst `ask.harnessCommand()`. Config zuletzt in einem `updateLoopConfig`-Aufruf.
- [ ] **Step 4: Run** — PASS. **Step 5: Commit** `feat(loop): Einrichtung beim ersten Start nach backstube.md §2.3.2`.

### Task 7: Vorschau

**Files:**
- Create: `src/loop/preview.ts`, Test `src/loop/preview.test.ts`
- Modify: `src/loop/workflows.ts` (`HoldReason['code']` um `repo_missing | repo_not_local | verify_missing`), `src/loop/backlog-texts.ts` (`holdText` für die drei Codes, englisch)

**Interfaces:**
- Consumes: `orderScope` (`snapshot.ts`), `resolveStart`, `resolveWorkflows`, `pickWorkflow` (`workflows.ts`), `compareIssues` (`ops/order.ts`), `selectNext` (`ops/next.ts`), `backstubeView` (`issue-view.ts`).
- Produces:
  - `type PreviewItem = { id: string; title: string; state: State; ready: boolean; workflow: string; workflow_source: StartPlan['workflowSource']; repo?: string; depends_on: string[]; obstacle?: HoldReason }`
  - `type Preview = { target: OrderTarget; items: PreviewItem[]; obstacles: number }`
  - `buildPreview(input: { ctx: ResolvedContext; snapshot: BacklogSnapshot; cfg: LoopConfig; order: OrderRow; local: ReadonlyMap<string, string> }): Preview` — rein; `local` ist Repo-Name → lokaler Pfad, vom Aufrufer per `locateRepo` gefüllt.
  - `repoObstacle(issue: Issue, wf: WorkflowDef, cfg: LoopConfig, local: ReadonlyMap<string, string>): HoldReason | undefined` — Modul 3 ruft dieselbe Funktion beim Dispatch.

- [ ] **Step 1: Failing Tests** tabellengetrieben (§5 »Vorschau mit jedem Hindernis«): offene Issues des Auftrags (ohne `done`, `cancelled`, `rejected`) in `compareIssues`-Reihenfolge; `ready` wie `selectNext` mit `exclude` der schon gelisteten; Workflow mit Herkunft `issue`, `proposal`, `order`, `config`; Hindernisse: `unknown_workflow` (auch Proposal-Bezug, solange `superpowers` fehlt), `unknown_harness`, `repo_missing` (Workflow `repo: required`, Issue ohne Repo), `repo_not_local` (kein Eintrag in `local`), `verify_missing` (Workflow mit Phase `merge`, Repo ohne `verify`); `obstacles` zählt sie; `backstube.skip: true` erscheint nicht.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** Haupt-Repo nach §2.5.3 Punkt 1 (`backstube.repo`, sonst erster Eintrag in `repos`). **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat(loop): Vorschau eines Auftrags mit Hindernissen nach backstube.md §2.3.1`.

### Task 8: `startOrder`, `runService`, `stopOrder`

**Files:**
- Create: `src/loop/start.ts`, Test `src/loop/start.test.ts`
- Modify: `src/loop/index.ts`

**Interfaces:**
- Consumes: Tasks 3, 5–7; `startEngine`, `EngineInput`, `TickResult` (`engine.ts`); `runLoop` (`run-loop.ts`); `instanceStatus` (`instance.ts`); `openStateDb`, `openStateDbReadOnly` (`db/open.ts`).
- Produces:
  - `type StartUi = SetupAsk & { tty: boolean; showPreview(p: Preview): void; showSetup(s: SetupStep): void; showTick(r: TickResult): void }`
  - `type StartInput = EngineInput & { ctx: ResolvedContext; args: OrderArgs; dryRun: boolean; yes: boolean; ui: StartUi; signal: AbortSignal }`
  - `type StartOutcome = { preview: Preview; order?: OrderRow; created?: boolean; handedTo?: { host: string; pid: number }; setup?: SetupStep[] }`
  - `startOrder(input: StartInput): Promise<StartOutcome>`
  - `runService(input: EngineInput & { ui: Pick<StartUi, 'showTick'>; signal: AbortSignal }): Promise<void>`
  - `stopOrder(input: { homes: Homes; backlog: string; ctx: ResolvedContext; args: OrderArgs }): Promise<OrderRow>`

- [ ] **Step 1: Failing Tests** (§5 »Aufträge tabellengetrieben«, Fake-Runtime aus `test/helpers/loop-runtime.ts`, Fake Timers, Fake-Watcher):
  - ohne Config, mit Terminal → Einrichtung läuft vor der Vorschau; ohne Terminal → `usage` mit Hinweis `backe loop init`, nichts geschrieben.
  - unbekannter `--workflow` → `usage` mit der Liste aus `resolveWorkflows`.
  - Hindernisse, `yes: false`, `confirm` → `false`: kein Auftrag; `yes: true`: Auftrag ohne Frage; ohne Terminal und ohne `-y` → `usage` mit Hinweis `-y`.
  - `dryRun` → Vorschau, kein Auftrag, keine Einrichtung (fehlt die Config, rechnet die Vorschau mit `LoopConfigSchema.parse({human: ctx.user.value})`).
  - laufende Instanz (Instanz-Eintrag mit lebender PID) → Auftrag angelegt, `handedTo` gesetzt, keine Engine gestartet.
  - keine Instanz → Vordergrund: `runLoop` mit `until`: kein Auftrag mehr auf `active` oder `stuck`; ein `withdrawOrder` aus dem Test beendet die Schleife; `signal.abort()` beendet sie ebenfalls, der Auftrag bleibt `active`.
  - `runService` ohne Config → `usage` mit Hinweis `backe loop init`; mit Config läuft er, bis `signal` abbricht, auch ohne Aufträge.
  - `stopOrder` ohne Ziel nimmt den Kontext-Sprint; laufende Phasen bleiben unberührt (kein `kill` im Journal).
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement.** Repos des Auftrags = Haupt-Repos seiner Issues (wie in Task 7); `runSetup` nur bei fehlender Config oder bei `missingRepos`. `start` hält die Datenbank für Instanz-Prüfung und `placeOrder` kurz offen und schließt sie vor `startEngine`.
- [ ] **Step 4: Run** — PASS. **Step 5: Commit** `feat(loop): start, run und stop nach backstube.md §2.3.1`.

### Task 9: `backe loop doctor`

**Files:**
- Create: `src/loop/doctor.ts`, `src/loop/doctor.messages.ts`, Test `src/loop/doctor.test.ts`

**Interfaces:**
- Consumes: `DoctorCheck`, `doctorFailure` (`services/doctor.ts`), `findOnPath` (`context/paths.ts`); `BACKSTUBE_PROPS`; `readLoopConfig`; `openStateDbReadOnly` (`db/open.ts`), `SCHEMA_VERSION` (`db/schema.ts`).
- Produces: `runLoopDoctor(input: { ctx: ResolvedContext; homes: Homes; env: Env }): Promise<DoctorCheck[]>`.

- [ ] **Step 1: Failing Tests** je Check-ID, jeweils `ok` und der Fehlerfall:
  - `loop.config` — fehlt → `fail` mit Hinweis `backe loop init`; ungültig → `fail` mit der Schema-Meldung.
  - `loop.identities` — jede Rolle aus den Global Constraints hat Identität und Key-Datei; fehlt eine → `fail`.
  - `loop.props` — alle `BACKSTUBE_PROPS` deklariert und gleich; fehlend → `warn`, abweichend → `warn` mit Key.
  - `loop.db` — fehlt → `ok` mit »wird beim Start angelegt«; neuere Schema-Version → `fail`.
  - `loop.harness.<name>` — `command[0]` auf `PATH` → `ok`, sonst `fail`.
  - `loop.repo.<name>.path`, `.local_files` (fehlende Datei im Clone → `warn`), `.verify` (leer → `warn`, »Pflicht für Auto-Merge«), `.context` (keine der Dateien aus `harnesses.<h>.context` im Repo → `warn`, §2.5.3 Punkt 5).
  - `loop.notify` — fehlt → `warn` (§2.3.4); Programm nicht auf `PATH` → `fail`.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** Kein `--fix` in diesem Modul (Merge-Worktrees und Skills kommen mit Modul 3 und 4); `doctor --fix` → `usage` mit Hinweis. **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat(loop): backe loop doctor für Einrichtung und Repos nach backstube.md §2.13`.

### Task 10: CLI

**Files:**
- Modify: `src/cli/commands/loop.ts`, `src/cli/commands/loop.messages.ts`
- Test: `test/e2e/loop.test.ts` (CLI-Fälle)

**Interfaces:**
- Consumes: `startOrder`, `runService`, `stopOrder`, `runSetup`, `runLoopDoctor` über `loadLoop()`; `interactiveResolver`-Muster aus `src/cli/prompt.ts` für `SetupAsk`.

- [ ] **Step 1: Failing Tests:** `start` und `stop` mit `[target]`, `-p`, `--sprint`, `--issue`, `--level top`, `--workflow`, `--target`, `--no-close`, `--dry-run`, `-y`; `--format json` gibt `StartOutcome` in snake_case aus (`preview.items[].workflow_source`, `handed_to`); `init` ohne Auftrag; `doctor` mit Exit-Code aus `doctorFailure`; `run`. Ctrl-C (`SIGINT`) bricht über ein `AbortController` ab. Texte en + de.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** Vorschau als Spalten `id`, `state`, `ready`, `workflow (Herkunft)`, `repo`, `depends_on`, Hindernis via `holdText`; Fortschritt im Vordergrund je Tick mit `actionRow`. **Step 4: Run** `pnpm vitest run src/cli && pnpm build` (enthält `scripts/check-loop-chunk.ts`) — PASS, `dist/cli.js` ohne `node:sqlite`.
- [ ] **Step 5: Commit** `feat(cli): backe loop start, stop, run, init und doctor nach backstube.md §2.13`.

### Task 11: E2E und Doku

**Files:**
- Test: `test/e2e/loop.test.ts` (ergänzen)
- Modify: `docs/proposals/backstube.md` (Kopf, §1), `ROADMAP.md`, `docs/superpowers/plans/2026-11-28-backstube-gesamtplan.md` (Umriss Modul 3: `repoObstacle` beim Dispatch)

- [ ] **Step 1: E2E** gegen echtes `backe` mit lokalem Hub: frisches Backlog, Sprint mit einem `task`-Issue ohne Repo; `backe loop start <sprint> -y` mit Fake-`SetupAsk` richtet ein, legt den Auftrag an und claimt das Issue im ersten Tick als `bs-w1`; `backe loop stop` beendet den Vordergrund; `backe loop doctor` ist danach ohne `fail`.
- [ ] **Step 2: Run** `pnpm lint && pnpm test` — PASS, Coverage `src/loop/**` ≥ 90/90.
- [ ] **Step 3: Doku:** `backstube.md` Status-Satz um Modul 2 ergänzen, §1 »`backe loop` (Modul 1)« auf den Stand nach Modul 2 ziehen (Aufträge, Einrichtung, `doctor`; Repo-Hindernisse zeigt die Vorschau, angehalten wird mit Modul 3); Präzisierungen aus diesem Plan als Gegenwart in §2.3.1 nachziehen: gleiches Ziel ergibt keinen zweiten Auftrag, unbekannter `--workflow` ist ein Fehler, ohne Terminal mit Hindernissen braucht es `-y`, `--target sprint` ist bis zu seinem Bau abgewiesen. `ROADMAP.md`: Stand-Satz »Modul 1 und 2 gebaut, als Nächstes Modul 3«.
- [ ] **Step 4: Commit** `docs: backstube.md nach Modul 2`.
