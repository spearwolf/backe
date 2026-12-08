# Entscheidungstyp Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Entscheidungen werden ein eingebauter Issue-Typ (`type: decision`) mit eigenem Lebenszyklus, Antwort-Datensatz `{chosen|own, by, reason, at}`, Operation `issue.decide`, Formatversion 2 und `backe backlog migrate`; Backstube, UI und Skills stellen auf den Typ um.

**Architecture:** Der Typ lebt im Kern: Schema (`src/core/schemas.ts`) und Zustandsmodell (`src/core/state.ts`) erzwingen die Regeln, die Ops-Schicht (`src/ops/`) bekommt `issue.decide` und typ-bewusste Übergänge, Verify prüft `answer.by` gegen den Signierer. Services, CLI, Tool-Katalog (MCP und UI teilen ihn) und Loop lesen danach nur noch `type`/`decision`/`answer`, nie mehr `props.kind` oder `props['decision.*']`. Die Elicitation-Teile von RF (§2.2–§2.7) sind **nicht** Teil dieses Plans; sie folgen in einem eigenen Plan auf diesem Stand.

**Tech Stack:** TypeScript (Node, `--experimental-strip-types`-Stil mit `.ts`-Imports), zod 4, vitest, commander, React (web/), git-CLI.

**Spec:** `docs/proposals/rueckfragen.md` §2.8, §2.11, §3.9–§3.12, §4.1, §5 (Entscheidungstyp); Bezug `docs/proposals/backe.md` §2.4, §2.6, §2.13, §2.16.4, §2.25; `docs/proposals/backstube.md` §2.10.3; ADR-015.

## Global Constraints

- `type` hat genau einen Wert: `decision`. Ohne `type` ist ein Issue eine Aufgabe wie bisher.
- `decision.options`: 2–5 Einträge `{key, title, consequence}`; `key` passt auf `^[A-Za-z0-9_-]{1,24}$`, eindeutig; `title` eine Zeile; `consequence` darf leer sein. `recommended` ist ein `key` aus `options`. `multi`, `own` sind Booleans, Default `false`, und werden nur geschrieben, wenn `true`.
- `answer`: genau eins von `chosen` (String, bei `multi` nicht leere Liste ohne Wiederholung in Options-Reihenfolge) und `own` (nicht leerer Markdown, nur bei `decision.own`); `by` Handle (= Signierer), `reason` optional, `at` UTC-Timestamp.
- Feldreihenfolge im Frontmatter: `… created, type, decision, answer, props` (`rueckfragen.md §2.11.1`). Innerhalb `decision`: `options, recommended, multi, own`; innerhalb `answer`: `chosen, own, by, reason, at`.
- States einer Entscheidung: `todo`, `on_hold`, `done`, `rejected`, `cancelled`. `done` nur über `issue.decide`; `reopen` nur nach `todo`.
- `BACKLOG_FORMAT_VERSION = 2`.
- Jeder neue Text für Menschen steht in `*.messages.ts` in en **und** de (CLI ist zweisprachig; MCP-Texte englisch).
- Keine Kürzel (RF, BK, BS, UI) und keine Audit-Laufnummern in Code, Tests, Kommentaren oder Commits; Verweise als `rueckfragen.md §2.11.2`.
- Tests ohne Timing: keine echten Wartezeiten, Zeit über Fake Timers oder injiziertes `now`.
- Vor jedem Commit: `pnpm lint` und die betroffenen Tests grün; vor dem letzten Task `pnpm test`.

## Review Focus

1. **Replay eines alten lokalen Writes auf eine umgestellte Entscheidung** (`issue.edit` mit `props['decision.chosen']`, `issue.move … done` aus Version 1): Erwartet wird ein Eintrag in der Konfliktablage, kein Absturz und kein stiller Write. → Test in Task 3.
2. **Hand-Edit (manual commit), der `answer.by` auf einen anderen Handle setzt oder `type` ändert:** `verify` lehnt ab. → Test in Task 5.
3. **`reopen` einer entschiedenen Entscheidung ohne `--reason`:** Der Transition-Kommentar entsteht trotzdem und trägt `answer`, der Text ist leer. → Test in Task 3.
4. **`decide <id> c a` bei `multi`:** Die Antwort wird `[a, c]` (Options-Reihenfolge); `decide <id> a a` scheitert mit Hinweis auf die Wiederholung. → Test in Task 3.
5. **Batch, der eine Entscheidung per Platzhalter anlegt und im selben Batch beantwortet** (`issue.create` mit `ref: $q`, dann `issue.decide` auf `$q`): gelingt als ein Commit. → Test in Task 3.

---

### Task 1: Schema — Felder `type`, `decision`, `answer`, Kommentarfeld `answer`, Formatversion 2

**Files:**
- Modify: `src/core/schemas.ts` (`KEY_ORDER.issue`, `KEY_ORDER.comment`, `IssueSchema`, `CommentSchema`, `BACKLOG_FORMAT_VERSION`)
- Modify: `src/core/decision.ts` (Options-Schemas wandern nach `schemas.ts`, hier nur Re-Export)
- Modify: `src/core/schemas.messages.ts`
- Test: `src/core/schemas.test.ts`

**Interfaces:**
- Produces (in `src/core/schemas.ts`):
  - `export const DECISION_KEY_RE`, `DecisionOptionSchema`, `DecisionOptionsSchema` (aus `decision.ts` verschoben, dort `export { … } from './schemas.ts'`)
  - `export const DecisionSchema = z.strictObject({ options: DecisionOptionsSchema, recommended: z.string().optional(), multi: z.literal(true).optional(), own: z.literal(true).optional() })`
  - `export const AnswerSchema = z.strictObject({ chosen: z.union([key, z.array(key).min(1)]).optional(), own: nonEmpty.optional(), by: Handle, reason: z.string().optional(), at: Timestamp })`
  - `export type Decision = z.infer<typeof DecisionSchema>`, `export type Answer = z.infer<typeof AnswerSchema>`
  - `export const DECISION_STATES: readonly State[] = ['todo', 'on_hold', 'done', 'rejected', 'cancelled']`
  - `Issue` bekommt `type?: 'decision'`, `decision?: Decision`, `answer?: Answer`; `Comment` bekommt `answer?: Answer` (nur bei `kind: transition`).

- [ ] **Step 1: Failing tests** in `src/core/schemas.test.ts`, `describe('Entscheidungstyp (rueckfragen.md §2.11.1)')`:
  - `decision ohne type wird abgelehnt`, `type ohne decision wird abgelehnt`
  - `answer nur bei done`: `{type:'decision', state:'todo', answer:{…}}` → Fehler auf `answer`; `{state:'done'}` ohne `answer` → Fehler
  - `state außerhalb DECISION_STATES` (`in_progress`, `review`, `backlog`, `blocked`) → Fehler auf `state`
  - `recommended muss ein key aus options sein`; `chosen muss aus options sein`; `chosen als Liste nur bei multi`; `Liste ohne Wiederholung`; `own nur bei decision.own`; `genau eins von chosen und own`
  - `options: 1 und 6 Einträge abgelehnt, 2 und 5 angenommen`
  - `kanonische Reihenfolge`: `serializeEntityFile('issue', …)` ergibt Zeilen `created`, `type`, `decision`, `answer`, `props` in dieser Folge
  - `Kommentar: answer nur an transition`
  - `BACKLOG_FORMAT_VERSION === 2`

- [ ] **Step 2:** `pnpm vitest run src/core/schemas.test.ts` → die neuen Tests FAIL.
- [ ] **Step 3:** Schemas und Kreuzregeln in `IssueSchema.superRefine` ergänzen; Meldungen en+de in `schemas.messages.ts`. Die Kreuzprüfung `chosen ∈ options` sitzt im `superRefine` des Issues, nicht in `AnswerSchema`, weil sie `decision` braucht.
- [ ] **Step 4:** Test grün; `pnpm vitest run src/core` grün (Fixtures mit `version: 1` in Tests, die die Version prüfen, auf `BACKLOG_FORMAT_VERSION` umstellen).
- [ ] **Step 5:** Commit `feat(core): Felder type, decision und answer nach rueckfragen.md §2.11.1`

---

### Task 2: Zustandsmodell — Übergänge, Bereitschaft und Parent einer Entscheidung

**Files:**
- Modify: `src/core/state.ts` (`planTransition`), `src/core/state.messages.ts`
- Modify: `src/ops/graph.ts` (`readiness`)
- Modify: `src/ops/invariants.ts` (`checkIssueInvariants`)
- Test: `src/core/state.test.ts`, `src/ops/graph.test.ts`, `src/ops/invariants.test.ts` (anlegen, falls es fehlt)

**Interfaces:**
- Consumes: `DECISION_STATES`, `Issue.type` (Task 1)
- Produces: `planTransition(cur: Pick<Issue,'state'|'paused_from'|'blocked_by'|'type'>, kind, opts)` — gleiche Signatur, `cur.type` neu gelesen. `Readiness.reason` bekommt `'decision'`.

- [ ] **Step 1: Failing tests**, tabellengetrieben (`it.each`) in `state.test.ts`, `describe('Entscheidung (rueckfragen.md §2.11.2)')`:
  - erlaubt: `todo→on_hold` (move), `on_hold→todo` (resume), `todo→rejected`, `todo→cancelled`, `on_hold→cancelled`, `done→todo` (reopen), `rejected→todo`, `cancelled→todo`
  - abgelehnt mit Hinweis `backe issue decide`: `todo→done` (move), `on_hold→done` (move)
  - abgelehnt: `todo→in_progress|review|backlog|blocked` (move), `reopen` mit `to: 'backlog'`, `claim`
  - `reopen` ohne `to` landet bei einer Entscheidung in `todo` (bei Aufgaben weiter `backlog`)
  - `workflow.strict: true` ändert nichts an diesen Ergebnissen
- [ ] **Step 2:** `graph.test.ts`: `readiness` einer offenen Entscheidung ist `{ready:false, reason:'decision'}`; `selectNext` liefert sie nie, auch nicht mit `--level top`.
- [ ] **Step 3:** `invariants`: `issue.create`/`issue.edit` mit `parent` auf eine Entscheidung → Verletzung `schema` mit Meldung »decisions have no sub-issues«; eine Entscheidung mit eigenem `parent` ist erlaubt.
- [ ] **Step 4:** Tests FAIL laufen lassen, dann implementieren: In `planTransition` ein früher Zweig für `cur.type === 'decision'` mit eigener Tabelle; Hinweistexte en+de. `issueReopen` (`src/ops/state-ops.ts`) setzt `to` bei Entscheidungen auf `'todo'` statt `'backlog'`.
- [ ] **Step 5:** `pnpm vitest run src/core/state.test.ts src/ops` grün.
- [ ] **Step 6:** Commit `feat(core): Lebenszyklus einer Entscheidung nach rueckfragen.md §2.11.2`

---

### Task 3: Operation `issue.decide`, `set.decision`, `type` bei `issue.create`, Reopen mit Antwort im Kommentar

**Files:**
- Modify: `src/ops/operation.ts` (`IssueDecide`, `IssueCreate.type/decision`, `IssueEdit.set.decision`, `referencedIds`, `summarizeOp`)
- Create: `src/ops/decide-op.ts`, `src/ops/decide-op.messages.ts`
- Modify: `src/ops/apply.ts` (`dispatch`), `src/ops/issue-ops.ts` (create/edit), `src/ops/state-ops.ts` (`issueReopen`)
- Test: `src/ops/decide-op.test.ts`, `src/ops/operation.test.ts`, `src/ops/replay.test.ts`, `src/ops/batch.test.ts`

**Interfaces:**
- Consumes: Task 1, Task 2
- Produces:
  - Op-Schema: `{op:'issue.decide', id: IssueRef, answer: {chosen?: string|string[], own?: string, reason?: string, at: Timestamp}}` (`by` steht nicht in der Op; es ist der Akteur)
  - `export function issueDecide(d: Draft, op: OpOf<'issue.decide'>): OpOf<'issue.decide'>`
  - `IssueCreate`: `type: z.literal('decision').optional()`, `decision: DecisionSchema.optional()`; `IssueEdit.set.decision: fromTo(DecisionSchema)`

- [ ] **Step 1: Failing tests** `decide-op.test.ts`:
  - `beantwortet todo`: State `done`, `answer = {chosen:'b', by: actor, at: op.at}`; `paused_from` fehlt
  - `beantwortet on_hold` → `done`, `paused_from` entfernt
  - `multi`: `chosen: ['c','a']` wird `['a','c']` gespeichert; `['a','a']` → Verletzung `schema`
  - abgelehnt: unbekannter key, Liste ohne `multi`, `own` ohne `decision.own`, beides, keins, Issue ohne `type`, State `done`/`rejected`/`cancelled`
  - `No-op`: gleiche Antwort auf schon entschiedene Entscheidung (gleiches `chosen` bzw. `own`) → keine Änderung
  - `Verletzung`: andere Antwort auf schon entschiedene → `violation('precondition')`
  - `set.decision` nur ohne `answer`; mit `answer` → Verletzung
  - `type` ist in `issue.edit` nicht setzbar (Schema lehnt ab)
- [ ] **Step 2:** `state-ops` Reopen-Test: `reopen` aus `done` entfernt `answer`, legt einen Transition-Kommentar mit `answer` (identisch zur alten) im Frontmatter an; ohne `reason` mit leerem Text (Review Focus 3).
- [ ] **Step 3:** `replay.test.ts`: lokales `issue.edit props{'decision.chosen'}` und lokales `issue.move todo→done` auf einen Remote-Stand mit umgestellter Entscheidung → Einheit in der Konfliktablage (Review Focus 1).
- [ ] **Step 4:** `batch.test.ts`: `issue.create` mit `ref:'$q', type:'decision', decision:{…}` gefolgt von `issue.decide` auf `$q` → ein Commit, Issue `done` (Review Focus 5).
- [ ] **Step 5:** Tests FAIL, dann implementieren. `issueDecide`: `settle`-artige Vorbedingung wie in `state-ops.ts` (Zielwert erreicht → No-op), `by = d.ctx.actor`, Sortierung nach Options-Index, `d.putIssue` mit `state:'done'`, ohne `paused_from`/`blocked_by`. Im `issue.create` ist `state` bei `type: decision` `todo` (anderer expliziter State → Verletzung).
- [ ] **Step 6:** `pnpm vitest run src/ops` grün.
- [ ] **Step 7:** Commit `feat(ops): issue.decide und Antwort im Reopen-Kommentar nach rueckfragen.md §2.11.2, §2.11.3`

---

### Task 4: Schreiben auf Formatversion 1, Hinweis auf `props.kind`, Hand-Edits

**Files:**
- Modify: `src/services/write.ts` (`checkFormatVersion` → gibt die Version zurück; neue Prüfung der Ops)
- Modify: `src/ops/translate.ts` (manuelle Commits)
- Modify: `src/services/write.messages.ts`, `src/ops/translate.messages.ts`, `src/ops/notice.ts`
- Test: `src/services/write.test.ts`, `src/ops/translate.test.ts`

**Interfaces:**
- Produces: `export function assertTypeAllowed(version: number, ops: readonly Operation[]): void` in `src/services/write.ts`; Notice-Code `kind_prop` (Hinweis auf `--type decision`).

- [ ] **Step 1: Failing tests**:
  - Version 1: `issue.create` mit `type`, `issue.edit` mit `set.decision`, `issue.decide` → `BackeError('validation')` mit Hint `backe backlog migrate`; ein gewöhnlicher Write und `issue edit --prop kind=decision` gehen durch.
  - Version 2: Write mit `props.kind: 'decision'` gelingt mit Notice `kind_prop`.
  - `translate`: manueller Commit, der `type` eines bestehenden Issues ändert → Verletzung `policy`; einer, der `answer`/`decision` ändert → `MANUAL` (Verify prüft, Task 5).
- [ ] **Step 2:** FAIL, implementieren, grün: `pnpm vitest run src/services/write.test.ts src/ops/translate.test.ts`.
- [ ] **Step 3:** Commit `feat(write): Typ nur ab Formatversion 2, Hinweis auf props.kind nach rueckfragen.md §2.11.6`

---

### Task 5: Verify — `answer.by`, unveränderliches `type`

**Files:**
- Modify: `src/ops/verify-policy.ts` (`checkIssueFile`), `src/ops/verify-policy.messages.ts`
- Test: `src/ops/verify-policy.test.ts`

**Interfaces:**
- Produces: Gründe `m.answerByMismatch(id, by, actor)`, `m.fieldChanged('type', id)`. `checkIssueFile` bekommt die Op des Commits nicht; die Ausnahme für die Umstellung kommt in Task 8 über `CommitPolicyInput.migration?: ReadonlySet<string>` (IDs, deren Antwort der Umstellungs-Commit setzt und die Task 8 separat nachrechnet).

- [ ] **Step 1: Failing tests**: neues Issue mit `type` ok; geändertes `type` → `fieldChanged`; neu gesetzte oder geänderte `answer` mit `by ≠ actor` → `answerByMismatch` (Review Focus 2); unverändertes `answer` bei einer Änderung an `props` → ok; `answer.by ≠ actor`, aber ID in `migration` → ok.
- [ ] **Step 2:** FAIL, implementieren, grün: `pnpm vitest run src/ops/verify-policy.test.ts`.
- [ ] **Step 3:** Commit `feat(verify): answer.by gegen den Signierer, type unveränderlich nach rueckfragen.md §2.11.6`

---

### Task 6: Services und CLI — anlegen, bearbeiten, entscheiden, auflisten, zeigen

**Files:**
- Modify: `src/core/decision.ts` (`decisionView` liest `issue.decision`; `decisionAnswerOps` → `decisionAnswerOp`; `assertOpenDecision` an `type`; `takesContinue` entfällt; neu `questionnaire`)
- Modify: `src/services/issues.ts` (`IssueCreateInput.type/decision`, `IssueEditInput.decision`, `decideIssue`), `src/services/issue-list.ts`, `src/ops/issue-query.ts`
- Modify: `src/cli/commands/issue.ts` (`create --type --decision`, `edit --decision`, `list --type --decided-by`, `decide`), `src/cli/render-issue.ts`, `*.messages.ts`
- Test: `src/core/decision.test.ts`, `src/services/issues.test.ts`, `src/ops/issue-query.test.ts`, `src/cli/render-issue.test.ts`, CLI-Goldens unter `test/`

**Interfaces:**
- Consumes: Task 1–3
- Produces:
  - `decisionView(issue: Pick<Issue,'decision'>): { options: DecisionOption[]; recommended?: string }` (kein Body-Fallback, kein `source` mehr)
  - `decisionAnswerOp(issue: Pick<Issue,'id'|'state'|'type'|'decision'|'answer'>, input: IssueDecideInput, now: string): OpOf<'issue.decide'>` mit `IssueDecideInput = { choice?: string[]; own?: string; reason?: string }`
  - `questionnaire(s: BacklogSnapshot, issue: Issue): Issue[]` — offene Entscheidungen mit gleicher `props['backstube.ask'].run`, ohne `issue`, nach `created`, dann ID
  - `IssueSelector.type?: 'decision'`, `IssueSelector.decidedBy?: string | 'human' | 'agent'` (impliziert `type` und `states: ['done']`)
  - `parseDecisionArg(text: string): Decision` (JSON inline oder `@datei`) in `src/cli/commands/issue.ts`

- [ ] **Step 1: Failing tests**:
  - `decisionAnswerOp`: Einfach, mehrere `choice` bei `multi`, `own`; Fehler wie heute (`decisionNeedsAnswer`, `decisionUnknownOption`, neu `decisionOwnNotAllowed`)
  - `issue-query`: `--type decision` filtert; `--decided-by human` liefert nur `done`-Entscheidungen mit `answer.by` einer `kind: human`-Identität; `agent` entsprechend; Handle exakt
  - `questionnaire`: zwei offene Fragen mit gleicher `backstube.ask.run`, eine erledigte, eine aus anderem Run → nur die eine offene andere
  - `render-issue`: offene Entscheidung zeigt Optionen und »Also open in this questionnaire: <ids>«; entschiedene zeigt Antwort mit `by`, `at`, `reason`
  - CLI: `issue decide <id> a c` bei `multi` schreibt `issue.decide` mit `['a','c']`; `issue create --type decision --decision '{"options":[…]}'` legt in `todo` an; `issue list --decided-by human --json` trägt `type`, `decision`, `answer`
- [ ] **Step 2:** FAIL, implementieren, grün: `pnpm vitest run src/core/decision.test.ts src/services src/ops/issue-query.test.ts src/cli`.
- [ ] **Step 3:** Commit `feat(cli): Entscheidungen anlegen, beantworten und abfragen nach rueckfragen.md §2.11.3, §2.11.4`

---

### Task 7: Tool-Katalog — `issue_decide`, Felder in `issue_create`/`issue_update`/`issue_list`

**Files:**
- Modify: `src/tools/write.ts`, `src/tools/read.ts`, `src/tools/tools.messages.ts`
- Test: `src/tools/write.test.ts`, `src/tools/catalog.test.ts`, `src/mcp/write-tools.test.ts`

**Interfaces:**
- Consumes: Task 6 (`createIssue`, `editIssue`, `decideIssue`, `IssueSelector`)
- Produces: Tool `issue_decide` mit Input `{ id: string, chosen?: string | string[], own?: string, reason?: string }`, `kind: 'write'`, `surfaces: ALL_SURFACES`; `issue_create` + `type`, `decision`; `issue_update` + `decision`; `issue_list` + `type`, `decided_by`.

- [ ] **Step 1: Failing tests**: Katalog enthält `issue_decide` auf allen Oberflächen; MCP-Aufruf `issue_decide` schreibt dieselbe Op wie die CLI; `issue_create` mit `type`/`decision` legt an; Schema-Fehler bei `chosen: []`.
- [ ] **Step 2:** FAIL, implementieren, grün: `pnpm vitest run src/tools src/mcp`.
- [ ] **Step 3:** Commit `feat(tools): issue_decide und Entscheidungsfelder in issue_create, issue_update, issue_list`

---

### Task 8: Umstellung `backe backlog migrate` und ihre Prüfung in `verify`

**Files:**
- Create: `src/services/decision-history.ts`, `src/services/migrate.ts`, `src/services/migrate.messages.ts`
- Modify: `src/ops/operation.ts` (`BacklogMigrate`), `src/ops/apply.ts`, `src/ops/admin.ts` (nur Admins), `src/services/verify.ts` (Ausnahme nachrechnen), `src/cli/commands/backlog.ts`
- Test: `src/services/migrate.test.ts`, `src/services/decision-history.test.ts`, `src/services/verify.test.ts`, Fixture `test/fixtures/backlog-v1-decisions/` (über einen Test-Helper erzeugt, nicht als statisches Repo)

**Interfaces:**
- Produces:
  - `findDoneCommit(wc: string, head: string, path: string): Promise<{ commit: string; actor: string; at: string; chosen: PropValue | undefined; reason?: string } | undefined>` — geht `git log --format=%H -- <path>` ab `head` zurück, bis der State nicht mehr `done` ist; Akteur über die vorhandene Signaturprüfung (`signatureCache`, `loadStates` aus `verify-state.ts`); `reason` ist der Text des im selben Commit angelegten Kommentars ohne die Zeile von `m.answerComment`
  - `planMigration(s: BacklogSnapshot, done: ReadonlyMap<string, DoneInfo>): { op: OpOf<'backlog.migrate'>; skipped: { id: string; reason: 'no_options' | 'done_without_answer' | 'has_children' }[] }` — rein, ohne git
  - Op `{op:'backlog.migrate', issues: {id, type:'decision', decision, state, answer?: {…, from_commit}}[]}`; Apply setzt `version: 2` in `.backe/backlog.jsonc`, schreibt die Felder, entfernt `props.kind`, `decision.options|recommended|multi|chosen`, `blocked_by`/`paused_from` nach `rueckfragen.md §2.11.6`
  - `migrateBacklog(ctx, { dryRun: boolean }): Promise<MigrationReport>`; CLI `backe backlog migrate [--dry-run]`

- [ ] **Step 1: Failing tests** `planMigration` (rein, tabellengetrieben) über jede Zeile aus `rueckfragen.md §2.11.6`: Optionen aus Props; Optionen nur im Body; Backstube-Eskalation ohne Optionen → `continue`/`hold`, `own` fehlt; `creator: backstube` mit `asked_by` → ohne `own`; Worker-Frage → `own: true`; States `backlog|in_progress|review|blocked` → `todo` ohne `blocked_by`/`paused_from`; `on_hold` → `paused_from: todo`; `done` mit key → `chosen`; `done` mit Freitext → `own`; `multi` mit Liste; `done` ohne `decision.chosen`, ohne Optionen, mit Sub-Issues → `skipped` mit Grund.
- [ ] **Step 2:** `decision-history.test.ts` gegen ein temporäres Git-Repo aus dem Test-Helper: zwei Commits nach `done` (Reopen dazwischen) → der jüngere gewinnt; Akteur = Signierer.
- [ ] **Step 3:** `migrate.test.ts` end-to-end: `--dry-run` schreibt nichts und berichtet; echter Lauf = ein signierter Commit mit `Backe-Op: backlog.migrate`, danach `version: 2`; Nicht-Admin → Fehler; ungepushte lokale Commits werden vorher per Sync-Runde eingespielt (bestehenden Sync-Helper wie bei `claim` nutzen).
- [ ] **Step 4:** `verify.test.ts`: Umstellungs-Commit mit korrekten Antworten → gültig; mit gefälschtem `by`, falschem `at`, falschem `chosen`, `from_commit` außerhalb der Historie oder `type` an einem Issue ohne `props.kind` davor → ungültig mit Grund.
- [ ] **Step 5:** FAIL, implementieren, grün: `pnpm vitest run src/services/migrate.test.ts src/services/decision-history.test.ts src/services/verify.test.ts`.
- [ ] **Step 6:** Commit `feat(backlog): backe backlog migrate auf Formatversion 2 nach rueckfragen.md §2.11.6`

---

### Task 9: Backstube auf den Typ umstellen

**Files:**
- Modify: `src/loop/approval.ts`, `src/loop/split.ts`, `src/loop/proposal.ts`, `src/loop/execute.ts`, `src/loop/triage.ts`, `src/loop/rules/triage.ts`, `src/loop/rules/questions.ts`, `src/loop/rules/unblocked.ts`, `src/loop/attention.ts`, `src/loop/order-end.ts`, `src/loop/props.ts`, `src/loop/read-model.ts`, `src/loop/read-model-types.ts`, `src/loop/doctor.ts`, `src/cli/commands/loop.ts`
- Test: die jeweiligen `*.test.ts` in `src/loop/`, `src/loop/doctor.test.ts`

**Interfaces:**
- Consumes: Task 3 (`issue.decide`), Task 6 (`decisionView`, `decisionAnswerOp`)
- Produces: `isDecision(i: Issue): boolean` (`i.type === 'decision'`) und `chosenOf(i: Issue): string | string[] | undefined` in `src/loop/decision-read.ts`, von allen Loop-Modulen statt `props.kind`/`props['decision.chosen']` benutzt.

- [ ] **Step 1: Failing tests** je Modul auf den neuen Feldern (die bestehenden Tests mit `props.kind` werden umgeschrieben, nicht ergänzt):
  - Freigaben (Plan-Gate, Plansatz, Proposal, Eskalation) legen `type:'decision'` mit festen Optionen und ohne `own` an (`backstube.md §2.10.1`, `rueckfragen.md §2.11.4`); Eskalation mit `continue`/`hold`
  - Triage-Bündel: offene Entscheidungen mit Assignee = Triage-Identität; `answered` schreibt `issue.decide` der Triage-Identität plus `backstube.route`; `escalated` setzt Assignee `human`, Typ bleibt; Veto setzt Assignee `human`, liest das alte Label aus dem jüngsten Transition-Kommentar mit `answer`
  - Präzedenzfall: `--decided-by human`-Semantik (`answer.by` Mensch)
  - `loop run`/`start` auf Version 1 → Fehler mit Hinweis `backe backlog migrate`; `loop doctor` meldet Version 1
  - `props.ts` deklariert `decision.*` und `kind` nicht mehr
- [ ] **Step 2:** FAIL, implementieren, grün: `pnpm vitest run src/loop src/cli/commands/loop.test.ts`.
- [ ] **Step 3:** Commit `feat(loop): Entscheidungen und Fragen als Issue-Typ nach rueckfragen.md §2.11.4`

---

### Task 10: UI — Entscheidungsblock, Fragebogen, Aktionen

**Files:**
- Modify: `web/src/components/issue/edit/DecisionAnswer.tsx`, `web/src/components/issue/edit/IssueActions.tsx`, `web/src/app/loop-model.ts`, `web/src/components/loop/TriagePanel.tsx` und deren Messages
- Test: `web/src/components/issue/edit/decision-answer.test.tsx`, `web/src/components/issue/edit/actions.test.tsx`, Tests zu `loop-model`

**Interfaces:**
- Consumes: `decisionView`, `decisionAnswerOp`, `questionnaire` (Task 6), Tool `issue_decide` bzw. `batch` (Task 7)

- [ ] **Step 1: Failing tests**: Block zeigt Optionen aus `issue.decision`; »Eigene Antwort« nur bei `decision.own`; Mehrfachauswahl bei `multi`; »Wählen« in einem Fragebogen schreibt einen `batch` mit je einem `issue.decide`; entschiedene Entscheidung zeigt Antwort mit `by`, `at`, `reason`; »Übernehmen« fehlt bei `type: decision`; Triage-Liste liest `answer.chosen`.
- [ ] **Step 2:** FAIL, implementieren, grün: `pnpm vitest run web`.
- [ ] **Step 3:** Commit `feat(ui): Entscheidungen aus den Feldern, Fragebogen nach ui.md §2.9.6 und rueckfragen.md §2.11.5`

---

### Task 11: Skills und Proposal-Nachführung

**Files:**
- Modify: `skills/backe/SKILL.md`, `skills/backstube-worker/SKILL.md`, `skills/backstube-clarify/SKILL.md`, `skills/backstube-triage/SKILL.md`
- Modify: `docs/proposals/rueckfragen.md` (Status-Satz), `ROADMAP.md`
- Test: `src/loop/skills.test.ts`, `scripts/loop-acceptance/skill-contract.test.ts`

- [ ] **Step 1:** Skills: `kind: "question"`/`"decision"` → `type: "decision"` mit `decision` (Worker: `own: true` bei Rückfragen, `own` weg bei Freigaben); Präzedenzfälle über `issue_list` mit `decided_by: "human"`; Triage-Writes über `issue_decide`. Keine Abschnittsnummern im Skill (`backe.md §2.19`).
- [ ] **Step 2:** `pnpm vitest run src/loop/skills.test.ts scripts/loop-acceptance` grün (Skill-Fassungen/Hashes nachziehen, wie der Test es verlangt).
- [ ] **Step 3:** `rueckfragen.md`: Status-Satz auf `in Umsetzung` mit »gebaut: Entscheidungstyp (§2.11)«; `ROADMAP.md`: §2.11 im RF-Strang abhaken. `pnpm lint && pnpm test` grün.
- [ ] **Step 4:** Commit `docs(skills): Entscheidungen als Issue-Typ in den Skills, rueckfragen.md §2.11 gebaut`
