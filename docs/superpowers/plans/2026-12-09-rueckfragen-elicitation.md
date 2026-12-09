# Rückfragen über ACP-Elicitation: Implementierungsplan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ein Worker fragt mit `AskUserQuestion`; die Backstube macht daraus Entscheidungen im Backlog, beantwortet die Elicitation, solange die Session im Live-Fenster wartet, parkt sie danach und setzt dieselbe Session per `session/resume` fort (`rueckfragen.md` §2.2 bis §2.7, §2.9, §2.10).

**Architecture:** Die Runtime `acp` meldet `elicitation.form`, klassifiziert eingehende Elicitations, hält die offene Antwort je Session und kann parken und wiederaufnehmen. Den Eingang der Frage schreibt ein Engine-Modul als Batch des Slots. Reconcile bekommt eine Aktion `park` und eine Regel für `asking`; `resume` (Regel 2.5) beantwortet eine offene Elicitation, und der Start einer Phase nimmt eine geparkte Session wieder auf. Formular, Issue-Batch, Antwortformular und Fortsetzungs-Prompt sind reine Funktionen in einem Modul.

**Tech Stack:** TypeScript strict/ESM, Node 26 (`node:sqlite`), Vitest + fast-check, eigener JSON-RPC-Peer über NDJSON. Keine neue Runtime-Abhängigkeit.

**Spec:** `docs/proposals/rueckfragen.md` (RF) §2.2 bis §2.7, §2.9, §2.10, §4.1, §5; die dort abgelösten Stellen von `docs/proposals/backstube.md` (BS) §2.3.5, §2.8, §2.9.1, §2.9.3, §2.10 bis §2.10.4, §2.11.2, §3.6, §3.19, §3.31. Entscheidungstyp (RF §2.11) ist gebaut und Grundlage.

## Global Constraints

- Weicht Code vom Spec ab, gilt der Spec; eine Abweichung, die der Plan bewusst setzt, steht unter »Abweichungen« und wird gemeldet.
- Offene Entscheidungen, gesetzt: eine Triage-Session (RF §4.2); `questions.live_wait_min` Default `120`, ganze Minuten, `0` parkt sofort; OpenCode als Fragewerkzeug nicht in diesem Lauf (RF §4.3).
- Prompts, Bodies und Journal-Payloads sind fest englisch (BS §3.27); Ausgaben von CLI und UI zweisprachig in den `*.messages.ts` (en + de).
- Kürzel (BK, BS, RF, UI) nur in `docs/` und `ROADMAP.md`; Code, Tests, Commits schreiben den Dateinamen (`rueckfragen.md §2.4`).
- `src/loop/` schreibt ins Backlog nur über den Service-Layer (`executeWrite`, `src/loop/backlog-writes.ts`), nie über `store/` (BS §2.14).
- Tests ohne Timing: Zeit nur über injizierte Uhr bzw. Fake Timers, Runtime-Ereignisse über den Fake-Agent (`test/helpers/fake-acp-agent.ts`) bzw. `FakeRuntime`; keine echten Wartezeiten, keine Fristen als Synchronisation (RF §5).
- Keine Präzedenzfälle: Antworten sind keine Regeln (BS §3.7, RF §3.12); nichts liest frühere Antworten als Quelle.
- Freigaben (Plan-Gate, Plansatz, Proposal) und Eskalationen laufen nie über die Elicitation (RF §0.3, §2.9).
- Review-Befunde einschließlich Minors werden im selben Lauf behoben.

## Abweichungen und Präzisierungen

Bewusst gesetzt; jede wird in Task 11 im Spec nachgezogen und dem User gemeldet.

1. **`phase_timeout_min` ruht** (RF §2.4): Die Zeit im Live-Fenster zählt nicht zum Timeout. Die Summe abgeschlossener Wartezeiten eines Runs steht in `kv` `asked_ms:<run>` (keine neue Spalte); Regel 2.7 rechnet `started_at + limit + asked_ms`.
2. **Kontext des Workers** (RF §2.3): »auf 4000 Zeichen gekürzt« heißt, das Ende bleibt (die Sätze unmittelbar vor dem Aufruf), vorn steht `…`.
3. **Fortsetzen entscheidet der Start, nicht die Regel:** Regel 3.1 plant `start_phase` wie bisher; der Executor erkennt die Wiederaufnahme an `backstube.session` des Issues, dessen Run auf `parked` in derselben Phase steht. So ist »Run-Zeile fehlt« (RF §2.5) ein erkennbarer Rückfallgrund: Die Session nennt einen Run ohne Zeile, an dem Fragen hängen.
4. **Mehrfachauswahl und `question_<n>_custom`:** Der Adapter 0.113.0 hängt bei Mehrfachauswahl den Text aus `_custom` als weitere Wahl an (`applyAskElicitationResponse`). RF §2.4 legt `answer.reason` trotzdem dorthin; gebaut wird nach Spec, der Befund geht an den User.
5. **Veto mit Fortsetzung** merkt sich vetierte Entscheidungen bis zur Wiederaufnahme in `kv` `resume_vetoes:<issue>` (JSON `[{id, old}]`), weil `blocked_by` nach dem `resume` fehlt.

## Review Focus

1. **Antwort kommt, während die Session gerade stirbt oder geparkt wird** → keine doppelte Fortsetzung, kein Fehlversuch: `resume` mit Antwort prüft vor dem Write `runtime.asking(handle)`; ohne offene Elicitation schreibt es nichts, und Regel `asking` parkt im nächsten Tick. Test in Task 7.
2. **Neustart der Backstube mit einer Session auf `asking`** → Run `parked`, `backstube.status: waiting`, `attempts` unverändert, Slot frei; nach der Antwort Wiederaufnahme. Test in Task 6 (Regel) und Task 10 (E2E).
3. **Die Triage benennt eine Option um** → die Antwort an die Session nennt den Titel aus `decision.options`; ein umbenannter Titel erreicht den Worker als anderes Label. Der Skill verbietet es (Task 9); `acceptContent` nimmt den Titel unverändert, kein Fallback. Test: Tabelle in Task 2 mit präzisierter `consequence`, gleichem `title`.
4. **Fehlerhaftes Formular** (eine Option, Feld ohne `oneOf`/`anyOf`, mehr als vier Fragen, zweite Elicitation während eine offen ist) → `decline`, Journal `elicitation` mit Grund, kein halber Batch. Tests in Task 2 und Task 3.
5. **Live-Fenster `0`** → Parken im ersten Tick nach dem Eingang, die Triage startet trotzdem im selben Tick. Test in Task 6.

---

## Dateien

| Datei | Verantwortung |
| --- | --- |
| `src/loop/db/schema.ts` | Migration 2: `runs.acp_session`, `resumed_from`, `asking_since` |
| `src/loop/db/tables.ts`, `src/loop/read-model-types.ts` | `RunRow`-Felder, `RunStatus` `parked` |
| `src/loop/issue-view.ts` | `PhaseStatus` `asking` |
| `src/loop/props.ts` | `backstube.status` mit `asking`, neue Property `backstube.ask` |
| `src/loop/config.ts` | `questions.live_wait_min` |
| `src/loop/ask.ts` (neu) | rein: Formular lesen, Batch, Body, Antwortformular, Fortsetzungs-Prompt |
| `src/loop/runtime/types.ts`, `src/loop/runtime/acp.ts` | Capability, Elicitation, `asking`/`answer`/`park`, Wiederaufnahme |
| `src/loop/ask-intake.ts` (neu) | Eingang der Frage: Batch als Slot, `asking_since` |
| `src/loop/engine.ts`, `src/loop/runtimes.ts` | `askQuestions` als Senke, `acp_session` aus dem Ereignis `session` |
| `src/loop/actions.ts`, `src/loop/plan.ts`, `src/loop/rules/asking.ts` (neu), `rules/human-first.ts`, `rules/timeout.ts`, `rules/unblocked.ts`, `src/loop/snapshot.ts` | Reconcile für `asking` und `parked` |
| `src/loop/execute.ts`, `src/loop/park.ts` (neu) | `park`, Antwort in `resume`, Wiederaufnahme im Start |
| `src/loop/triage.ts` | Veto parkt und merkt sich die Fortsetzung |
| `src/loop/read-model.ts`, `src/cli/commands/loop.ts`, `web/src/components/loop/loop-badges.tsx`, `web/src/views/loop.messages.ts` | `asking_until`, `parked` |
| `skills/backstube-worker`, `skills/backstube-clarify`, `skills/backstube-triage` | Vertrag nach RF §2.9, Aufbereitung nach RF §2.6, Auslöser nach RF §2.7 |
| `test/helpers/fake-acp-agent.ts`, `test/helpers/acp.ts`, `test/helpers/loop-runtime.ts`, `test/helpers/loop-arbitraries.ts` | Fake-Agent fragt, parkt, nimmt wieder auf; `FakeRuntime` fragt |
| `docs/proposals/*.md`, `ROADMAP.md` | Ist nach dem Bau |

---

### Task 1: Datenmodell und Config

**Files:**
- Modify: `src/loop/db/schema.ts`, `src/loop/db/tables.ts`, `src/loop/read-model-types.ts`, `src/loop/issue-view.ts`, `src/loop/props.ts`, `src/loop/config.ts`
- Modify: `web/src/components/loop/loop-badges.tsx`, `web/src/views/loop.messages.ts` (Badge `parked`, sonst kompiliert `Record<RunStatus, Badge>` nicht)
- Test: `src/loop/db/open.test.ts`, `src/loop/db/tables.test.ts`, `src/loop/config.test.ts`, `src/loop/props.test.ts`

**Interfaces:**
- Produces: `RunStatus = … | 'parked'`; `RunRow` + `acp_session: string | null`, `resumed_from: string | null`, `asking_since: string | null`; `RunInsert` mit diesen drei optional (Default `null`); `updateRun` erlaubt die drei Spalten; `PhaseStatus = … | 'asking'`; `LoopConfig['questions']['live_wait_min']: number`; `BACKSTUBE_PROPS['backstube.ask']` (`type: 'json'`); `SCHEMA_VERSION = 2`.

- [ ] **Step 1: Failing tests.** `open.test.ts`: eine `state.db` in Version 1 (mit einer Run-Zeile) öffnet als Version 2, die Zeile trägt `acp_session`, `resumed_from`, `asking_since` als `null`. `tables.test.ts`: `insertRun` mit `resumed_from` auf einen vorhandenen Run; `updateRun(db, id, { status: 'parked', asking_since: null, acp_session: 's-1' })` liest zurück. `config.test.ts`: ohne Angabe `questions.live_wait_min === 120`; `0` gültig; `-1` und `1.5` mit `validation` abgewiesen. `props.test.ts`: `backstube.status.values` enthält `asking`; `backstube.ask` ist `json`.
- [ ] **Step 2:** `pnpm vitest run src/loop/db src/loop/config.test.ts src/loop/props.test.ts` → FAIL.
- [ ] **Step 3: Implementieren.** `MIGRATIONS[1]`: drei `ALTER TABLE runs ADD COLUMN …` (`resumed_from TEXT REFERENCES runs(id)`). Kommentar im DDL von Migration 0 bleibt wörtlich. `backstube.status`-Beschreibung bleibt, Werte `running, asking, waiting, done, failed, stalled`. `backstube.ask` Beschreibung: `'Question of a worker session: the run that asked it and the form field, {"run": "<run>", "field": "question_<n>"}'`. `questions`: `live_wait_min: z.number().int().min(0).default(120)`, Default-Objekt ergänzen. Badge `parked`: Icon wie `waiting`, Label en `parked`, de `geparkt`.
- [ ] **Step 4:** Tests grün; `pnpm tsc -b` (bzw. `mise run typecheck`, falls vorhanden) grün.
- [ ] **Step 5: Commit** `feat(loop): runs für Wiederaufnahme, Status asking und parked, questions.live_wait_min`

### Task 2: Formular, Batch, Antwort und Fortsetzungs-Prompt (rein)

**Files:**
- Create: `src/loop/ask.ts`, `src/loop/ask.test.ts`

**Interfaces:**
- Produces (in `src/loop/runtime/types.ts`, damit die Runtime sie ohne `src/loop/` kennt):
  ```ts
  export type AskQuestion = { field: string; header?: string; question: string; multi: boolean;
    options: { label: string; description?: string }[] };
  export type AskForm = { toolCallId: string; questions: AskQuestion[]; context: string };
  export type AskAnswer = Record<string, string | string[]>;
  export type AskDecline = 'not_ask_user_question' | 'confirm' | 'invalid_form';
  ```
- Produces (in `src/loop/ask.ts`):
  - `ASK_TOOL = 'AskUserQuestion'`, `CONTEXT_LIMIT = 4000`, `ASK_PROP = 'backstube.ask'`
  - `readAskForm(params: unknown, toolName: string | undefined): Omit<AskForm, 'context'> | { decline: AskDecline }`
  - `workerContext(buffer: string): string`
  - `askOf(issue: Issue): { run: string; field: string } | undefined`
  - `questionOps(i: { work: Issue; run: string; phase: string; form: AskForm; assignee: string }): Operation[]`
  - `type AskedQuestion = { field: string; title: string; decision: Decision; state: State; answer?: Answer; reason?: string; byTriage: boolean }` (`reason`: Begründung aus dem jüngsten Transition-Kommentar bei `rejected`/`cancelled`)
  - `acceptContent(qs: AskedQuestion[]): AskAnswer`
  - `type VetoNote = { question: string; old: string; label: string; note?: string }`
  - `resumePrompt(i: { answers: AskedQuestion[]; vetoes: VetoNote[] }): string`

- [ ] **Step 1: Failing tests, tabellengetrieben** (`describe.each`):
  - `readAskForm`: Formular aus dem Adapter-Quelltext 0.113.0 (`askUserQuestionsToCreateRequest`: eine Frage mit Text in `message`, ohne `description`; vier Fragen mit `description`; `oneOf` bzw. `type: 'array', items.anyOf`; `const` = Label, `description` der Option) ergibt `questions` in Feldreihenfolge `question_0…`. `decline` bei: `toolName !== 'AskUserQuestion'` → `not_ask_user_question`; `toolCallId` mit `confirm_` → `confirm`; kein Feld `question_<n>`, ein Feld mit weniger als 2 oder mehr als 4 Optionen, mehr als 4 Fragen, Feld ohne `oneOf`/`items.anyOf`, `mode !== 'form'` → `invalid_form`. Ein Formular mit Feld `choice` (Refusal-Fallback) → `invalid_form`.
  - `workerContext`: leer → `''`; 3999 Zeichen unverändert; 5000 Zeichen → Länge 4000, beginnt mit `…`, endet mit dem Ende der Eingabe.
  - `questionOps`: eine Einfach- und eine Mehrfachfrage ergeben zwei `issue.create` mit `ref` `$q0`, `$q1`, `type: 'decision'`, `decision.options` `[{key:'a', title: <label>, consequence: <description ?? ''>}, …]`, `own: true`, `multi: true` nur bei der zweiten, `assignee`, `projects`/`sprints` des Arbeits-Issues, `props` `{'backstube.asked_by': <work>, 'backstube.ask': {run, field}}`; Titel = erste Zeile des Fragetexts, über 200 Zeichen auf 199 plus `…`; dazu `issue.move` des Arbeits-Issues `from: <state>`, `to: 'blocked'`, `blocked_by: ['$q0','$q1']` und `issue.edit` `backstube.status` `running → asking`.
  - Body (über `questionOps`): Abschnitte in dieser Reihenfolge, englisch: `## Question` (Header, dann Fragetext), `## Options` (`- **<label>**: <description>`), `## Worker context` (Kontext; leer bleibt der Abschnitt leer), `## Asked in` (`Issue <work>, phase <phase>, run <run>`).
  - `acceptContent`, Tabelle nach RF §2.4: Option → `{question_0: <title>}`; Option mit `reason` → zusätzlich `question_0_custom: <reason>`; Mehrfachauswahl `['a','c']` → Liste der Titel in Optionsreihenfolge; eigene Antwort → nur `question_0_custom: <own>` bzw. `<own>\n\n<reason>`; `rejected` → kein `question_0`, `question_0_custom: 'Not answered: <reason>'`; `cancelled` → `'Withdrawn: <reason>'`. Eine Triage-präzisierte `consequence` ändert nichts am Titel.
  - `resumePrompt` aus derselben Tabelle: `Backstube resume. Your questions were answered while the session was parked: 1. "<q>" → "<label>" (by human), note: "<reason>"; 2. "<q>" → not answered: "<reason>"; 3. "<q>" → withdrawn: "<reason>". Continue the phase where you stopped. Do not ask these questions again.` (`by triage`, wenn `byTriage`; `, note: …` nur mit `reason`; Mehrfachauswahl als `"A, C"`). Mit `vetoes` folgt je Eintrag `The human vetoed the answer to "<question>" ("<old>") and decided "<label>", note: "<note>". Revise what you built on the old answer, then continue the phase.`; ohne `answers` steht nach `Backstube resume.` nur der Veto-Teil.
- [ ] **Step 2:** `pnpm vitest run src/loop/ask.test.ts` → FAIL.
- [ ] **Step 3: Implementieren** in `src/loop/ask.ts`; `Operation`, `Decision`, `Answer`, `State` als Typen aus `src/ops/operation.ts` bzw. `src/core/schemas.ts`. Die Texte stehen als Funktionen in `ask.ts` (fest englisch, kein i18n).
- [ ] **Step 4:** Tests grün.
- [ ] **Step 5: Commit** `feat(loop): Formular, Fragen-Batch und Antwort einer Rückfrage nach rueckfragen.md §2.3, §2.4`

### Task 3: Runtime nimmt Fragen an und beantwortet sie

**Files:**
- Modify: `src/loop/runtime/types.ts`, `src/loop/runtime/acp.ts`, `test/helpers/fake-acp-agent.ts`, `test/helpers/acp.ts`
- Test: `src/loop/runtime/acp.test.ts`

**Interfaces:**
- Consumes: `readAskForm`, `workerContext` (Task 2).
- Produces:
  - `SpawnSpec.elicitation?: true` — nur dann meldet `initialize` `clientCapabilities.elicitation = { form: {} }`.
  - `RuntimeEvent.kind` + `'elicitation'`; die Runtime meldet nur Ablehnungen: Payload `{ tool_call_id, declined: AskDecline | 'busy' | 'intake_failed', message? }`, Status `skipped`. Den angenommenen Eingang journalisiert `intakeQuestions` (Task 5).
  - `AcpDeps.ask(spec: SpawnSpec, form: AskForm): Promise<void>` — schreibt die Fragen; lehnt ab, wenn es nicht schreiben kann.
  - `HarnessRuntime.asking(handle: string): boolean` — offene, angenommene Elicitation.
  - `HarnessRuntime.answer(handle: string, content: AskAnswer): boolean` — `accept` mit `content`; `false` ohne offene Elicitation.
  - Fake: `FakeTurn.ask?: { toolCallId?: string; toolName?: string; text?: string; form: object }` sendet `agent_message_chunk` mit `text`, dann `session/update` `tool_call` (`toolCallId`, `_meta.claudeCode.toolName`, leeres `rawInput`), dann `elicitation/create` mit `{sessionId, mode:'form', toolCallId, …form}`; die Antwort steht als `elicitation/create` mit `result` im Record, danach endet der Turn normal.

- [ ] **Step 1: Failing tests** gegen den Fake-Agent: Record von `initialize` zeigt `elicitation.form` nur bei `spec.elicitation`; ohne die Capability und mit `confirm_`-ID bzw. fremdem `toolName` bzw. MCP-Formular (Feld `token`) antwortet die Runtime `{action:'decline'}` und meldet `elicitation` `skipped` mit Grund; mit gültigem Formular ruft sie `deps.ask` mit `questions` und `context` = Text der Chunks seit dem letzten `tool_call` (ein Chunk vor einem früheren Tool-Call zählt nicht); `asking(handle)` ist danach `true`, `answer(handle, {question_0: 'blue'})` liefert `true`, der Record zeigt `{action:'accept', content:{question_0:'blue'}}`, `asking` ist wieder `false`, ein zweites `answer` liefert `false`. `deps.ask` lehnt ab → `decline`, Ereignis `intake_failed`. Eine zweite Elicitation, während eine offen ist → `decline` mit `busy`. Für den Folge-Prompt gilt `backstube.status: asking` wie `running` nicht: Nach einem Turn mit offener Elicitation gibt es keinen Folge-Prompt (der Turn endet ohnehin erst nach der Antwort).
- [ ] **Step 2:** `pnpm vitest run src/loop/runtime/acp.test.ts` → FAIL.
- [ ] **Step 3: Implementieren.** `converse` meldet die Capability aus `spec.elicitation`; `spawn` registriert `peer.onNotification('session/update', …)` (Name je `toolCallId` aus `tool_call`, Textpuffer aus `agent_message_chunk` mit `content.type === 'text'`, geleert bei jedem `tool_call`) und `peer.onRequest('elicitation/create', …)`. Die offene Elicitation steht an der `Session` (`ask?: { resolve(r: unknown): void }`); ihr Handler gibt ein Versprechen zurück, das erst `answer` erfüllt. Kein Timer.
- [ ] **Step 4:** Tests grün.
- [ ] **Step 5: Commit** `feat(loop): ACP-Runtime nimmt AskUserQuestion als Elicitation an (rueckfragen.md §2.2)`

### Task 4: Runtime parkt und nimmt Sessions wieder auf

**Files:**
- Modify: `src/loop/runtime/types.ts`, `src/loop/runtime/acp.ts`, `test/helpers/fake-acp-agent.ts`, `test/helpers/acp.ts`
- Test: `src/loop/runtime/acp.test.ts`

**Interfaces:**
- Produces:
  - `HarnessRuntime.park(handle: string): Promise<void>` — `session/cancel`, offene Elicitation bleibt unbeantwortet, dann Ende der Gruppe; nie ein Folge-Prompt, nie `turn_end` `failed`. Spätestens nach `graceMs` endet die Gruppe auch ohne Turn-Ende.
  - `SpawnSpec.resume?: { session: string; prompt: string }`.
  - Ereignis `session` trägt `session_id` und bei `resume` zusätzlich `resume: 'resumed' | 'loaded' | { fallback: 'not_supported' | 'error', message? }`.
  - Fake: `FakeScript.capabilities` + `loadSession?: boolean`, `resume?: boolean`; Handler `session/resume` und `session/load` (Record mit Params; `load` schickt vorher `replay` `agent_message_chunk`- und `tool_call`-Updates); `FakeScript.resumeError?: true` lässt beide mit `-32603` scheitern; auf `session/cancel` bei offener Elicitation schickt der Fake `$/cancel_request` und beendet den Turn mit `stopReason: 'cancelled'`.

- [ ] **Step 1: Failing tests:** `park` bei offener Elicitation → Record `session/cancel`, `$/cancel_request` vom Fake, keine Antwort auf die Elicitation, kein `session/prompt` mit `FOLLOW_UP_PROMPT`, kein Ereignis `turn_end`, `onExit` kommt. `park` mit Fake, der `session/cancel` ignoriert (`ignoreSigterm` nicht gesetzt, Turn hängt): Mit Fake Timers nach `graceMs` beendet. Wiederaufnahme: `resume` → `session/resume` mit `{sessionId, cwd, mcpServers, _meta}` gleich dem, was `session/new` bekäme (Hook der Sperrliste eingeschlossen), danach Modus wie beim Start und `session/prompt` mit `resume.prompt`, Ereignis `resume: 'resumed'`; nur `loadSession` → `session/load`, Replay-Updates erzeugen keinen Kontext (eine Elicitation danach trägt nur Text nach dem Load), `loaded`; weder noch → `session/new` und `spec.prompt`, `fallback: 'not_supported'`; `resumeError` → `session/new` und `spec.prompt`, `fallback: 'error'` mit Meldung.
- [ ] **Step 2:** → FAIL.
- [ ] **Step 3: Implementieren.** `Session.parking: boolean`; `converse` prüft nach jedem Turn `parking` vor dem Folge-Prompt; `park` setzt `parking`, schickt `session/cancel` (`peer.notify`) und beendet die Gruppe über `end`, sobald `drive` fertig ist oder die Frist (`graceMs`, `timer.unref()`) abläuft. Während `session/load` läuft, ignoriert der Update-Handler alles.
- [ ] **Step 4:** Tests grün.
- [ ] **Step 5: Commit** `feat(loop): ACP-Runtime parkt Sessions und nimmt sie per session/resume wieder auf (rueckfragen.md §2.5)`

### Task 5: Eingang der Frage in der Engine

**Files:**
- Create: `src/loop/ask-intake.ts`, `src/loop/ask-intake.test.ts`
- Modify: `src/loop/engine.ts`, `src/loop/runtimes.ts`, `src/loop/execute.ts` (`startPhase` setzt `elicitation: true`), `test/helpers/loop-runtime.ts`, alle Test-Literale vom Typ `HarnessRuntime` (`engine.test.ts`, `reaper.test.ts`, `execute.test.ts`, `triage.test.ts`)
- Test: `src/loop/ask-intake.test.ts`, `src/loop/runtimes.test.ts`, `src/loop/engine.test.ts`

**Interfaces:**
- Consumes: `questionOps`, `AskForm` (Task 2); `AcpDeps.ask` (Task 3).
- Produces:
  - `intakeQuestions(deps: EngineDeps, spec: SpawnSpec, form: AskForm): Promise<{ questions: string[] }>` — Batch als `spec.slot` über `executeWrite(await deps.as(spec.slot), { kind: 'derive', … })`; Vorbedingung unter dem Lock: Arbeits-Issue `in_progress` oder `review`, `backstube.status: running`, `backstube.session === spec.run`, sonst `BackeError('conflict')`. Assignee `cfg.triage ?? cfg.human`. Danach `updateRun(asking_since: now)` und Journal `runtime`-Ereignis `elicitation` `succeeded` mit den IDs.
  - `Engine.askQuestions(spec, form): Promise<void>` (nach `stop` abgelehnt); `engineRuntimes` bindet `AcpDeps.ask` daran wie `report`.
  - `Engine.runtimeEvent`: Ereignis `session` mit `session_id` setzt `runs.acp_session`.
  - Test-Helfer `askless: Pick<HarnessRuntime, 'asking' | 'answer' | 'park'>` in `test/helpers/loop-runtime.ts`; `FakeRuntime` implementiert alle drei (`answered: {handle, content}[]`, `parked: string[]`, `asking` aus einer Menge) und bekommt `FakeStep` `{ kind: 'ask'; form: Omit<AskForm, 'toolCallId'> }`, das `onAsk?: (spec, form) => Promise<void>` ruft und bis `answer` oder `park` lebt.

- [ ] **Step 1: Failing tests** mit `loopFixture`: Ein Issue in Phase `spec`, Run gestartet; `intakeQuestions` mit einer und mit vier Fragen legt je Frage eine Entscheidung an (signiert von `bs-w1`, Assignee `bs-triage`; mit `triage: null` der Mensch), Arbeits-Issue `blocked` mit `blocked_by` auf alle, `backstube.status: asking`, Run mit `asking_since`. Steht das Issue nicht mehr auf `running` oder auf einem anderen Run → `conflict`, nichts geschrieben. `runtimeEvent({kind:'session', payload:{session_id:'s-1'}})` setzt `acp_session`. `startPhase` übergibt `elicitation: true`, `startTriage` nicht (`FakeRuntime.spawned`).
- [ ] **Step 2:** → FAIL.
- [ ] **Step 3: Implementieren.**
- [ ] **Step 4:** `pnpm vitest run src/loop` grün.
- [ ] **Step 5: Commit** `feat(loop): Rückfrage wird Entscheidung im Backlog (rueckfragen.md §2.3)`

### Task 6: Reconcile für `asking` und `parked`

**Files:**
- Create: `src/loop/rules/asking.ts`
- Modify: `src/loop/actions.ts`, `src/loop/plan.ts`, `src/loop/rules/human-first.ts`, `src/loop/rules/timeout.ts`, `src/loop/rules/unblocked.ts`, `src/loop/snapshot.ts`, `test/helpers/loop-arbitraries.ts`
- Test: `src/loop/plan.test.ts`, `src/loop/plan.property.test.ts`, `src/loop/snapshot.test.ts`

**Interfaces:**
- Produces:
  - `Action` `{ kind: 'park'; issue: string; run: string; handle?: string; reason: 'human' | 'window' | 'restart' | 'lost' }`, Regeln `2.1` (`human`), `2.7` (`window`), `2.8` (`restart`, `lost`); `afterBooking` setzt `status: 'waiting'`.
  - `resume` + `answer?: { run: string; handle: string }`.
  - `LoopSnapshot.askedMs: Map<string, number>` aus `kv` `asked_ms:<run>`.
  - `isAsking(r: RunRow): boolean` (`status === 'running' && asking_since !== null`) in `rules/shared.ts`.

- [ ] **Step 1: Failing tests, `plan.test.ts`** (Uhr über `NOW`, keine echten Zeiten):
  - Session auf `asking`, `asking_since` vor `live_wait_min − 1` Minuten → keine Aktion außer Triage-Start (`start_triage` für die offenen Fragen im selben Plan); genau am Fensterende → `park` `window` mit `handle`; `live_wait_min: 0` → `park` im ersten Tick, `start_triage` im selben Plan.
  - `asking`-Run länger als `phase_timeout_min` → kein `stall`. `running`-Run mit `asked_ms` von 100 Minuten, `started_at + limit` überschritten, `+ asked_ms` nicht → kein `stall`.
  - `asking`-Run einer früheren Instanz → `park` `restart` ohne `handle`, kein `book_crash`, `attempts` unverändert; ein lebender, aber nicht mehr in `live` geführter Run (Session tot) → `park` `lost`.
  - Arbeits-Issue mit `asking`-Session auf `on_hold`, `cancelled` oder `rejected` → `park` `human` statt `kill`.
  - Alle Fragen erledigt (`unblockable`), Session lebt → `resume` mit `answer: {run, handle}`, `clearWaiting: false`, kein `kill`. `asking` ohne Run (Run-Zeile fehlt) → `resume` mit `clearWaiting: true`.
  - Nach `park` (Status `waiting`, Run `parked`) und Antwort → `resume` `clearWaiting: true`; im Tick danach `start_phase` derselben Phase mit `resetAttempts: false` (vor jedem `claim` im Plan).
- [ ] **`plan.property.test.ts`:** `arbPlanCase` erzeugt auch Runs mit `asking_since` und `parked`; bestehende Invarianten (eine Aktion je Issue und Tick, kein Start bei belegter Identität) gelten weiter, dazu: Ein Run mit `asking_since` bekommt nie `stall` und nie `kill`.
- [ ] **Step 2:** → FAIL.
- [ ] **Step 3: Implementieren.** `asking` steht in `RULES` direkt nach `humanFirst`. `timeout` überspringt `isAsking` und addiert `askedMs`. `unblocked`: Status `asking` mit lebendem `isAsking`-Run → `answer`; Status `asking` ohne solchen Run → wie `waiting`.
- [ ] **Step 4:** `pnpm vitest run src/loop/plan.test.ts src/loop/plan.property.test.ts src/loop/snapshot.test.ts` grün.
- [ ] **Step 5: Commit** `feat(loop): Live-Fenster und Parken im Reconcile (rueckfragen.md §2.4, §2.5)`

### Task 7: Executor: parken, antworten, wiederaufnehmen

**Files:**
- Create: `src/loop/park.ts`
- Modify: `src/loop/execute.ts`, `src/loop/reaper.ts` (räumt `asked_ms:<run>` von Runs, die nicht `running` sind)
- Test: `src/loop/execute.test.ts`, `src/loop/reaper.test.ts`

**Interfaces:**
- Consumes: `park`/`resume`-Aktionen (Task 6), `acceptContent`, `resumePrompt`, `askOf` (Task 2), `HarnessRuntime.asking/answer/park` (Task 3, 4).
- Produces:
  - `parkRun(deps: EngineDeps, t: { issue: string; run: string; handle?: string; expect?: Expect }): Promise<void>` — `runtime.park(handle)` bei lebender Session; Run `parked`, `ended_at`, `asked_ms` fortgeschrieben, `asking_since: null`; `backstube.status` `asking`/`running` → `waiting` (nur solange das Issue wie geplant dasteht). Veto (Task 8) nutzt sie.
  - `askedQuestions(deps: EngineDeps, run: string): Promise<AskedQuestion[]>` — Fragen mit `backstube.ask.run === run`, nach Feld sortiert, `reason` aus dem jüngsten Transition-Kommentar (`listIssueComments`), `byTriage` = `answer.by === cfg.triage`.
  - Start mit Wiederaufnahme in `startPhase`: `resumeOf(deps, issue, phase): { from: RunRow } | { fallback: 'run_missing' | 'no_session' | 'cwd_missing' | 'cwd_changed' } | undefined`.

- [ ] **Step 1: Failing tests** mit `loopFixture` und `FakeRuntime`:
  - `park`: lebende Session → `runtime.parked` enthält den Handle, Run `parked`, Issue `waiting`, Slot frei (nächster `claim` im selben Slot möglich); `asked_ms` = Fensterdauer.
  - `resume` mit `answer`: Tabelle aus Task 2 (Option, Notiz, eigene Antwort, Mehrfachauswahl, `rejected`) ergibt in `runtime.answered` genau das `acceptContent`; Issue `in_progress`, `backstube.status: running`, `asking_since: null`, `asked_ms` gesetzt; die Session läuft weiter (kein `kill`). `runtime.asking` `false` → `Skipped('not_asking')`, nichts geschrieben.
  - Start nach Park: `spawned[n].resume.session` ist `acp_session` des geparkten Runs, `resume.prompt` gleich `resumePrompt` derselben Tabelle, `cwd` gleich; neuer Run mit `resumed_from`; `attempts` unverändert. Rückfall ohne Fehlversuch, Grund im Journal-Ergebnis von `start_phase` (`resume_fallback`): `acp_session` fehlt (`no_session`), `cwd` gelöscht (`cwd_missing`), `prepare` liefert einen anderen Pfad (`cwd_changed`), `backstube.session` nennt einen Run ohne Zeile, an dem Fragen hängen (`run_missing`); in allen Fällen `resume` fehlt und `prompt` ist der Start-Prompt.
- [ ] **Step 2:** → FAIL.
- [ ] **Step 3: Implementieren.** `kv` `resume_vetoes:<issue>` liest der Start für `resumePrompt` und löscht ihn bei jedem Start einer Phase des Issues.
- [ ] **Step 4:** `pnpm vitest run src/loop` grün.
- [ ] **Step 5: Commit** `feat(loop): parken, live antworten und geparkte Sessions fortsetzen (rueckfragen.md §2.4, §2.5)`

### Task 8: Veto mit Fortsetzung

**Files:**
- Modify: `src/loop/triage.ts` (`bookVeto`, `waitOn`), `src/loop/execute.ts`
- Test: `src/loop/triage.test.ts`, `src/loop/execute.test.ts`

**Interfaces:**
- Consumes: `parkRun` (Task 7), `vetoedLabel` (`src/loop/decision-read.ts`), `VetoNote`/`resumePrompt` (Task 2).
- Produces: `bookVeto` parkt eine lebende Session des Arbeits-Issues in derselben Phase (Status `running` oder `asking`) statt sie Regel 2.2 zu überlassen und hängt `{id, old}` an `kv` `resume_vetoes:<work>`, ebenso, wenn der jüngste Run des Arbeits-Issues in seiner Phase auf `parked` steht. `waitOn` setzt `waiting` auch aus `asking`.

- [ ] **Step 1: Failing tests:** laufende Session + Veto → `runtime.parked`, Run `parked`, `resume_vetoes` mit dem alten Label; nach Antwort des Menschen enthält `spawned[n].resume.prompt` den Veto-Satz mit `old`, neuem Label und `answer.reason`. Geparkte Session + Veto → der Satz steht zusätzlich nach den Antworten. Erledigtes Arbeits-Issue → unverändert »Nacharbeit nach Veto«, kein Park, kein `kv`-Eintrag. Phase seitdem gewechselt (jüngster Run in anderer Phase beendet) → kein `kv`-Eintrag.
- [ ] **Step 2:** → FAIL.
- [ ] **Step 3: Implementieren.**
- [ ] **Step 4:** Tests grün.
- [ ] **Step 5: Commit** `feat(loop): Veto parkt und setzt die Session mit dem Veto-Prompt fort (rueckfragen.md §2.7)`

### Task 9: Skills

**Files:**
- Modify: `skills/backstube-worker/SKILL.md`, `skills/backstube-clarify/SKILL.md`, `skills/backstube-triage/SKILL.md`; prüfen: `skills/backstube-intake/SKILL.md`, `skills/backe/SKILL.md` (Abschnitt »Decisions and questions«)
- Test: `src/loop/skills.test.ts`, `src/mcp/skills.test.ts` (falls sie Inhalte prüfen)

- [ ] **Step 1: `backstube-worker`** nach RF §2.9, englisch: §1 »Load the context« — nach einer Antwort im Tool-Ergebnis bzw. im Prompt »Backstube resume.« weiterarbeiten; Antworten aus dem Backlog nur nach einem Neustart der Phase (Rückfall). §6 »Questions« ersetzt: mit `AskUserQuestion` fragen, wo ein Skill fragen würde; bis zu vier Fragen in einem Aufruf; unmittelbar davor zwei bis fünf Sätze, woran die Session ist, was blockiert, was sie geprüft hat; in `worktree` den Entwurf vorher committen; keine Vorab-Klärung, kein `backstube.predecided`; `Not answered: …` heißt ungültig, `Withdrawn: …` hinfällig; Prozessfragen (`Process choices`) und Vorgaben der Phase `spec` bleiben; ohne Fragewerkzeug der bisherige Weg (Batch, `waiting`, Stop) ohne Vorab-Klärung; Plan-Gate nie über das Fragewerkzeug. Der Absatz zum späteren Widerspruch bleibt.
- [ ] **Step 2: `backstube-clarify`:** nur noch für die Triage (und die Vorgaben der Phase `spec`); neuer Abschnitt »Prepare an escalation« mit der Vorlage aus RF §2.6, Punkte 1 bis 5, und der Regel: Optionen präzisieren, nie umbenennen oder umsortieren; eine fehlende Option unter »Recommendation« als eigene Antwort.
- [ ] **Step 3: `backstube-triage`:** Die Session startet, während der Worker live wartet; Kontext ist der Abschnitt »Worker context« im Body; `escalated` schreibt den Body nach `backstube-clarify` neu und lässt `title` und Reihenfolge der Optionen stehen.
- [ ] **Step 4:** `pnpm vitest run src/loop/skills.test.ts src/mcp/skills.test.ts src/loop/prompt.test.ts` grün; `grep -rn "predecided\|Pre-clarify first" skills/` nur noch, wo der Rückfall es meint.
- [ ] **Step 5: Commit** `docs(skills): Rückfragen über AskUserQuestion, Aufbereitung durch die Triage (rueckfragen.md §2.6, §2.9)`

### Task 10: Lesemodell, `loop status` und E2E

**Files:**
- Modify: `src/loop/read-model.ts`, `src/loop/read-model-types.ts`, `src/cli/commands/loop.ts` samt Messages
- Test: `src/loop/read-model.test.ts`, `src/cli/commands/loop.test.ts`, `test/loop/engine.e2e.test.ts`

**Interfaces:**
- Produces: `LoopState['runs'][number]` + `asking_until?: string` (`asking_since + live_wait_min`), `resumed_from?: string`; `loop status` zeigt im Statusfeld eines Runs `asking until <zeit>` bzw. `parked` (en/de).

- [ ] **Step 1: Failing tests:** Lesemodell mit `asking`- und `parked`-Run; Textausgabe von `loop status` in beiden Sprachen.
- [ ] **Step 2: E2E (`engine.e2e.test.ts`)**, Tick für Tick ohne Zeit, `FakeRuntime` mit `ask`-Schritt: (a) Frage → Triage-Start im nächsten Tick, Triage beantwortet, Antwort erreicht die Session live, Phase endet; (b) Frage ohne Triage, Uhr über das Fenster → geparkt, Slot claimt ein anderes Issue, Mensch entscheidet, Wiederaufnahme mit `resume.session`; (c) Neustart der Engine bei `asking` → `parked` ohne Fehlversuch, nach der Antwort Wiederaufnahme; (d) Veto auf eine Triage-Antwort bei laufender Session → geparkt, Fortsetzung mit Veto-Satz.
- [ ] **Step 3:** → FAIL, implementieren, grün.
- [ ] **Step 4: Commit** `feat(loop): asking und parked im Lesemodell und in loop status`

### Task 11: Docs und Abschluss

**Files:**
- Modify: `docs/proposals/rueckfragen.md`, `docs/proposals/backstube.md`, `ROADMAP.md`
- Delete: `docs/superpowers/briefing-rueckfragen-elicitation.md` (liegt nur im Haupt-Checkout, ungetrackt)

- [ ] **Step 1: RF:** Status »gebaut«; Format des Fortsetzungs-Prompts in §2.5 (Einträge mit `; `, Schlusspunkt; fehlende Begründung `no reason given`); Abschnitt 1 (Ist) beschreibt den gebauten Stand; Abweichungen 1, 2, 5 als Präzisierung in §2.4, §2.3, §2.7; Abweichung 3 in §2.5 (»erkennt der Start«); Abweichung 4 als Hinweis in §2.4 mit Kipp-Punkt.
- [ ] **Step 2: BS:** jeder Abschnitt aus RF §4.1 beschreibt den neuen Ist-Stand knapp und verweist für Einzelheiten auf RF; die Kästen »RF löst diesen Abschnitt ab« entfallen; DDL in §2.9.1 mit den drei Spalten und `parked`; §2.4 `backstube.status` mit `asking`, `backstube.ask`; §2.3.5 `questions.live_wait_min`.
- [ ] **Step 3: ROADMAP:** Strang »Rückfragen (RF)« entfällt aus »Geplant«; die zwei offenen Entscheidungen bleiben mit ihrem Kipp-Punkt.
- [ ] **Step 4:** `mise run check` im Worktree grün; `pnpm run test:e2e` grün.
- [ ] **Step 5: Commit** `docs: Rückfragen über Elicitation als Ist in rueckfragen.md, backstube.md und ROADMAP`
