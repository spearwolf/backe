# Backstube Modul 6 — Superpowers: Implementierungsplan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ein Issue mit Proposal-Bezug läuft mit `superpowers` durch `spec` → `plan` → `build` → `review` → `merge`; ein Plansatz wird nach Freigabe zu einem Doku-Commit und einer Kette von Sub-Issues, die einzeln mergen, und der Parent schließt mit `close` ab (`backstube.md` §6, Modul 6, »Fertig, wenn: Plansatz mit drei Plänen läuft als Kette bis `close`«).

**Architecture:** Alles dockt an den Erweiterungspunkten aus Modul 1 an. Prozessfragen und Skills löst der Orchestrator als Tabelle auf (`src/loop/choices.ts`) und schreibt sie in den Start-Prompt. Den Split erkennt Regel 3.1 rein am Backlog (Anhang `split.json`, Phase fertig); prüfen, fragen und schreiben tut der Executor (`src/loop/split.ts`). Der Doku-Job ist ein Merge-Job `kind = docs`; sein Abschluss-Batch legt die Sub-Issues im selben `backe`-Batch an, der den Merge-Commit verlinkt, sodass zwischen Merge und Split kein Zwischenstand existiert. `close` ist Regel 2.6. Der Proposal-Status ist ein Textabgleich im Ziel-Branch (`src/loop/proposal.ts`).

**Tech Stack:** TypeScript strict/ESM, Node 26 (`node:sqlite`, `node:child_process`), zod, Vitest + Fake Timers + fast-check, System-`git`. Keine neue Runtime-Abhängigkeit.

**Spec:** `docs/proposals/backstube.md` §2.4, §2.5 (ganz), §2.6.1 (»Frischer Stand vor dem Build«), §2.6.3 (`kind = docs`), §2.8 (Punkte 1, 3, 8, 9), §2.9.3 (Punkte 2.6, 3.1, 3.2), §3.8, §3.18, §3.21, §5 »Workflows und Arbeitsverzeichnis«, »Split«, »Proposal-Bezug«, »E2E«, »Property-Based«. Status: siehe Kopf von `backstube.md`. Gesamtplan: `docs/superpowers/plans/2026-11-28-backstube-gesamtplan.md`.

## Global Constraints

Alle aus dem Gesamtplan, dazu:

- Superpowers wird unverändert genutzt; jede Anpassung an den Factory-Betrieb steht im Skill `backstube-worker` oder im Start-Prompt (`backstube.md` §0.2, §2.8).
- Der Start-Prompt bleibt fest englisch und locale-unabhängig (`backstube.md` §2.8, §3.27); eingebaute `note`-Texte sind deshalb englisch.
- Sub-Issues legt nur die Backstube an, als `backstube`, in genau einem Batch (`backstube.md` §2.5.5, §2.8 Punkt 6).
- Ziel bleibt nur `default`; Ziel `sprint`, `gates.sprint` und Regel 3.4 gehören nicht zu Modul 6 (`backstube.md` §6, »Danach, wenn die Bedingung eintritt«).
- Ende eines Auftrags (Regel 2.11, Meldungen `done`/`stuck`, `sprint close`) ist Modul 7; Modul 6 schließt nur Issues ab, keine Aufträge.
- ADRs, Masterplan und die Vorrangregel des Proposal-Index ändert keine Session; der Skill sagt das, der Code prüft es nicht (`backstube.md` §2.5.7 Punkt 4).
- Status-Werte im Kopf eines Proposals sind die deutschen des Projekt-Harness: `Pre-Proposal`, `Entwurf`, `spezifiziert`, `in Umsetzung`, `gebaut`, `verworfen`.

## Review Focus

1. **Absturz zwischen dem Veröffentlichen des Doku-Commits und dem Split-Batch** → die Wiederaufnahme findet den Commit über den Trailer (`published`) und führt den Abschluss-Batch genau einmal aus; keine doppelten Sub-Issues, auch nicht, wenn der Batch schon stand (dann ist `split.json` weg und Kinder existieren → nichts). Test in Task 11.
2. **Der Mensch antwortet »Überarbeiten«** → `plan` läuft neu mit dem Hinweis aus der Antwort, die alte Entscheidung zählt für den neuen Plansatz nicht, die Freigabe wird neu gefragt. Test in Task 10.
3. **Ein Teil eines Plansatzes wird `cancelled`** → Parent auf `on_hold` mit Hinweis auf diesen Teil, kein `close`, genau ein Kommentar. Test in Task 8.
4. **Die `plan`-Session hängt `split.json` an und scheitert danach am Abschluss-Batch** → beim Neustart der Phase ist der veraltete Anhang weg (sonst scheiterte das erneute `attachment_add` am eindeutigen Namen, `backe.md` §2.8). Test in Task 10.
5. **Frischer Stand vor dem Build mit Konflikt** → `integrate` löst ihn, danach läuft `build` (nicht `review`), und kein Merge-Job entsteht ohne Build. Test in Task 7.

---

## Dateien

| Datei | Verantwortung |
| --- | --- |
| `docs/proposals/backstube.md` | Präzisierungen (Task 1), Ist nach dem Bau (Task 15) |
| `src/loop/config.ts`, `schemas/loop-config.schema.json` | `ChoiceSchema`, `PhaseDef.proposal_skills`, `PhaseDef.fresh_base` |
| `src/loop/workflows.ts` (+ `.messages.ts`) | eingebauter Workflow `superpowers`, `CLOSE_PHASE`, Querprüfung der Prozessfragen, Phasen-Reset |
| `src/loop/choices.ts` (neu) | Prozessfragen auflösen, Skills einer Phase, Prompt-Klausel |
| `src/loop/issue-view.ts` | `choices`, `plan`, `gate` in `BackstubeView` |
| `src/loop/prompt.ts` | Klauseln für Prozessfragen, Split-Grenzen, Plan-Gate; Rücksprung aus `integrate` |
| `src/loop/proposal.ts` (neu) | Status aus dem Kopf eines Proposals im Ziel-Branch |
| `src/loop/split.ts` (neu) | Manifest lesen und prüfen, Freigabe, Batch-Operationen für Split und `close` |
| `src/loop/rules/close.ts` (neu) | Regel 2.6 |
| `src/loop/rules/continue.ts`, `rules/claim.ts`, `plan.ts`, `actions.ts` | Split statt Start, Phasen-Reset, Regel 2.6 in `RULES` |
| `src/loop/execute.ts` | Handler `split`, `reset_phase`, `close_issue`, `claim_close`; frischer Stand; Proposal-Prüfung; `split.json` beim Start entfernen; `level: top` |
| `src/loop/merge/runner.ts`, `rules/merge-queues.ts` | Doku-Job: Titel, Gates, leerer Branch, Abschluss mit Split bzw. `close` |
| `src/loop/preview.ts`, `src/loop/start.ts` | Proposal-Hindernis in der Vorschau |
| `src/loop/backlog-texts.ts` | Kommentare und Titel (locale-unabhängig) |
| `src/loop/skills.ts`, `skills/backstube-intake/SKILL.md` (neu), `skills/backstube-worker/SKILL.md` | Skill-Liste, Eingangsprüfung, Worker-Vertrag für `superpowers` |
| `test/loop/engine.e2e.test.ts`, `src/loop/plan.property.test.ts` | E2E und Properties |

---

### Task 1: Spec-Präzisierungen

**Files:**
- Modify: `docs/proposals/backstube.md` §2.4, §2.5.1, §2.5.2, §2.5.5, §2.5.6, §2.5.7, §2.6.1, §2.8, §2.9.1 (Kommentar `kv`), §2.9.3 (Punkte 2.6, 3.1)

Jede Präzisierung als Aussage über das, was gilt, ohne »präzisiert gegenüber«:

- [ ] **Step 1: Phasen-Felder** in §2.5.1: `proposal_skills` (Skills, die der Start-Prompt nur bei Proposal-Bezug nennt) und `fresh_base` (vor dem ersten Start dieser Phase den Ziel-Branch in den Issue-Branch mergen, §2.6.1). `superpowers` setzt an `build` `proposal_skills: ["project-harness-dev-docs"]` und `fresh_base: true`, an `plan` `gate: "plan"`. Die implizite Phase `close` nennt `project-harness-dev-docs`, führt zu `merge` mit State `review` und ist in jedem Workflow mit `merge` auflösbar.
- [ ] **Step 2: Prozessfragen im Prompt** (§2.5.6, §2.8): Welche Phase eine Frage stellt, lässt sich nicht aus der Config ablesen, weil Skills einander aufrufen (`subagent-driven-development` ruft `using-git-worktrees`). Deshalb nennt der Start-Prompt jeder Phase mit `role: slot` außer `integrate` alle Prozessfragen des Workflows: `Process choices: <q> = <v> (issue|fixed)` bzw. `<q> recommended, default <d>` bzw. `<q> ask`, je mit `, note: <note>` des geltenden bzw. des Default-Werts, getrennt durch `; `. Die eingebauten `note`-Texte sind englisch (»The worktree exists already; do not create another one.«, »Keep the branch; merging happens only through the merge queue.«).
- [ ] **Step 3: Split-Grenzen und Gate im Prompt** (§2.8): Phasen namens `plan` und `intake` bekommen `, split: at most <plan_tasks> tasks per plan, at most <split_parts> parts`; eine Phase mit `gate`, deren Gate für das Issue aktiv ist (`backstube.gate`, sonst `gates.plan`), bekommt `, gate <gate>`. Ohne diese Angaben könnte der Worker das Split-Kriterium nicht anwenden, denn er sieht die Host-Config nicht.
- [ ] **Step 4: Manifest verbrauchen** (§2.5.5): Die Backstube entfernt `split.json` (`attach.rm`) im Batch, der darauf handelt: Split, Teil-Anzahl eins, ungültiges Manifest, »Überarbeiten«. Startet eine Phase, während `split.json` am Issue hängt, ist der Anhang veraltet und fällt im Start-Batch weg. Die Freigabe »Plansatz freigeben?« ist eine Entscheidung mit `backstube.asked_by` und den Optionen `approve`, `revise`, `cancel`; `kv` `split_gate:<issue>` hält ihre ID. `revise`: Phase zurück auf die teilende Phase, `backstube.status` entfernt; `cancel`: `on_hold` mit Kommentar, wie eine abgelehnte Merge-Freigabe (§2.6.5). Ein ungültiges Manifest setzt die teilende Phase mit `attempts + 1` auf `failed`.
- [ ] **Step 5: Doku-Job** (§2.5.5, §2.6.3): Mit Commits im Branch setzt die Backstube die Phase auf `merge`; die Merge-Phase eines Issues mit `split.json` oder mit Sub-Issues stellt einen Job `kind = docs` ein. Sein Abschluss-Batch verlinkt den Merge-Commit und legt im selben Batch die Sub-Issues an (Split) bzw. schreibt Kommentar und `done` (`close`). Titel: »Spec und Pläne: <Titel>« bzw. »Doku: <Titel>«. Ein Doku-Job ohne Änderungen endet ohne Commit mit demselben Abschluss-Batch; ohne Commits im Branch entfällt er ganz.
- [ ] **Step 6: Frischer Stand mit Konflikt** (§2.6.1): Der Konflikt wird eine anstehende Zeile in `failures` ohne Merge-Job, `kv` `integrate_return:<issue>` hält die unterbrochene Phase, und `integrate` führt dorthin zurück (State `in_progress`) statt zum Review.
- [ ] **Step 7: Proposal-Prüfung** (§2.5.7 Punkt 2): Beim Dispatch heißt beim ersten Start eines Issues (kein früherer Run in `runs`); spätere Phasen prüfen nicht erneut. Der Status steht in der ersten Zeile des Kopfs, die `Status:` enthält; verglichen wird das erste Wort bzw. `Pre-Proposal`/`in Umsetzung` ohne Groß-/Kleinschreibung. Der Pfad kommt aus `backstube.proposal`; `repos.<name>.sources` betrifft nur die Vorab-Klärung.
- [ ] **Step 8: Unbekannte Phase** (§2.4 gegen §2.5.1): Eine unbekannte Phase setzt die Backstube auf die erste Phase des Workflows zurück und schreibt das als Kommentar (§2.5.1 ist der speziellere Fall); unbekannter Workflow, Harness und Wert einer Prozessfrage bleiben `on_hold`.
- [ ] **Step 9: Plan-Gate für einen einzelnen Plan** (§2.5.2): Die `plan`-Session stellt die Frage; bei `cancel` bewegt sie das Issue im Abschluss-Batch nach `on_hold` mit Kommentar, bei `revise` überarbeitet sie und fragt erneut. Bei einem Plansatz fragt sie nicht, die Backstube fragt einmal für den Satz.
- [ ] **Step 10: Commit** `docs: backstube.md präzisiert Prozessfragen, Split, Doku-Job und Proposal-Prüfung für Modul 6`

### Task 2: Config und eingebauter Workflow `superpowers`

**Files:**
- Modify: `src/loop/config.ts`, `src/loop/workflows.ts`, `src/loop/workflows.messages.ts`, `schemas/loop-config.schema.json` (per `pnpm gen:schemas`), `src/loop/config.test.ts`, `src/loop/workflows.test.ts`

**Interfaces:**
- Produces:
  - `ChoiceSchema = z.strictObject({ asked_by: z.string().min(1), policy: z.enum(['recommended','fixed','ask']), default: z.string().min(1), values: z.record(z.string(), z.strictObject({ skills: z.array(z.string()).default([]), note: z.string().optional() })) })`; `WorkflowDefSchema.choices: z.record(z.string(), ChoiceSchema).default({})`; `type ChoiceDef`.
  - `PhaseDefSchema` zusätzlich `proposal_skills: z.array(z.string()).default([])`, `fresh_base: z.boolean().default(false)`.
  - `BUILTIN_WORKFLOWS: Record<'superpowers' | 'direct' | 'task', WorkflowDef>`; `superpowers` nach `backstube.md` §2.5.2 und §2.5.6 samt Task 1: `spec` (`brainstorming`, `backstube-clarify`), `plan` (`writing-plans`, `gate: 'plan'`), `build` (`skills_from: 'execution'`, `test-driven-development`, `systematic-debugging`, `verification-before-completion`, `proposal_skills: ['project-harness-dev-docs']`, `fresh_base: true`, `state_after: 'review'`), `review` (`role: 'reviewer'`, `requesting-code-review`, `verification-before-completion`), `merge` (`role: 'backstube'`); `choices` `execution`, `worktree`, `finish` mit englischen Notes.
  - `CLOSE_PHASE: PhaseDef = { name: 'close', role: 'slot', skills: ['project-harness-dev-docs'], … }` in `workflows.ts`.
- [ ] **Step 1: Failing tests** in `workflows.test.ts`:
  - `superpowers is built in with spec, plan, build, review, merge`
  - `superpowers build takes skills from execution and has fresh_base`
  - `a choice whose default is not among its values is rejected` (`validation`)
  - `skills_from naming an undeclared choice is rejected`
  - `the config can override superpowers` (eigene Definition ersetzt die eingebaute)
- [ ] **Step 2:** `pnpm vitest run src/loop/workflows.test.ts` → FAIL
- [ ] **Step 3:** Schema, `BUILTIN_WORKFLOWS`, `CLOSE_PHASE`, Querprüfung in `validate` (neue Meldungen `choiceDefaultUnknown`, `skillsFromUnknown` en + de).
- [ ] **Step 4:** `pnpm gen:schemas`, dann `pnpm vitest run src/loop` → PASS (bisherige Tests, die `superpowers` als unbekannt erwarten, auf einen wirklich unbekannten Namen umstellen)
- [ ] **Step 5: Commit** `feat(loop): eingebauter Workflow superpowers mit Prozessfragen nach backstube.md §2.5.2, §2.5.6`

### Task 3: Prozessfragen und Skills einer Phase auflösen

**Files:**
- Create: `src/loop/choices.ts`, `src/loop/choices.test.ts`
- Modify: `src/loop/issue-view.ts`, `src/loop/workflows.ts` (`StartPlan`, `HoldReason`, `resolveStart`), `src/loop/backlog-texts.ts` (`holdText`), `src/loop/execute.ts` (`startPhase` nutzt `plan.skills`)

**Interfaces:**
- Consumes: `ChoiceDef`, `CLOSE_PHASE` (Task 2).
- Produces:
  - `BackstubeView` zusätzlich `choices?: Record<string, unknown>` (nur ein JSON-Objekt, sonst fehlt es), `plan?: string`, `gate?: string`.
  - `type ChoiceState = { name: string; value?: string; source: 'issue' | 'fixed' | 'recommended' | 'ask'; default: string; note?: string }`
  - `resolveChoices(wf: WorkflowDef, view: BackstubeView): ChoiceState[] | Hold` — Hold `unknown_choice` mit `{ choice, value }` für einen Wert am Issue, den `values` nicht kennt.
  - `phaseSkills(wf: WorkflowDef, phase: PhaseDef, view: BackstubeView, choices: ChoiceState[]): string[]` — `phase.skills`, dann die Skills des Werts aus `skills_from` (Wert am Issue, sonst `default`), dann bei `view.proposal` `phase.proposal_skills`; ohne Duplikate, Reihenfolge stabil.
  - `StartPlan` zusätzlich `skills: string[]` und `choices: ChoiceState[]`.
  - `resolveStart` löst `close` über `CLOSE_PHASE` auf, wenn der Workflow `merge` hat.
- [ ] **Step 1: Failing tests** in `choices.test.ts`:
  - `a value on the issue wins and is reported as source issue`
  - `fixed takes the default with its note`
  - `recommended without a value reports the default`
  - `an unknown value on the issue holds with unknown_choice`
  - `backstube.choices that is not an object counts as absent`
  - `build of superpowers gets subagent-driven-development by default and executing-plans for inline`
  - `proposal_skills only with backstube.proposal`
- [ ] **Step 2:** Lauf → FAIL
- [ ] **Step 3:** Implementieren; `resolveStart` ruft `resolveChoices` für jede Phase, `holdText` kennt `unknown_choice`.
- [ ] **Step 4:** Test in `workflows.test.ts`: `close resolves to CLOSE_PHASE in a workflow with merge and is unknown without`. `pnpm vitest run src/loop` → PASS
- [ ] **Step 5: Commit** `feat(loop): Prozessfragen und Skills je Phase nach backstube.md §2.5.6`

### Task 4: Workflow wechseln — unbekannte Phase setzt zurück

**Files:**
- Modify: `src/loop/workflows.ts`, `src/loop/actions.ts`, `src/loop/plan.ts` (`afterBooking`), `src/loop/rules/continue.ts`, `src/loop/execute.ts` (Handler, `startAfterClaim`), `src/loop/preview.ts`, `src/loop/backlog-texts.ts`, Tests daneben

**Interfaces:**
- Produces: `resolveStart` gibt für eine unbekannte Phase `{ reset: { from: string; to: string } }` statt Hold `unknown_phase` zurück (`type Reset`); Aktion `{ kind: 'reset_phase'; issue: string; from: string; to: string }` (Regel `'3.1'` bzw. `'3.2'`), in `afterBooking` ohne Buchung. Der Handler schreibt `backstube.phase: <to>`, entfernt `backstube.status` und kommentiert `phaseResetComment(from, to, workflow)`; der nächste Tick startet.
- [ ] **Step 1: Failing tests:** `plan.test.ts` `a phase unknown to the new workflow is reset to its first phase`; `execute.test.ts` `reset_phase writes the first phase, clears the status and comments`; `preview.test.ts` `an unknown phase is no obstacle in the preview`.
- [ ] **Step 2:** Lauf → FAIL
- [ ] **Step 3:** Implementieren; die Vorschau zeigt das Issue mit der ersten Phase, ohne Hindernis.
- [ ] **Step 4:** `pnpm vitest run src/loop` → PASS
- [ ] **Step 5: Commit** `feat(loop): Workflow-Wechsel setzt eine unbekannte Phase zurück nach backstube.md §2.5.1`

### Task 5: Start-Prompt für `superpowers`

**Files:**
- Modify: `src/loop/prompt.ts`, `src/loop/prompt.test.ts`, `src/loop/execute.ts` (`startPhase`)

**Interfaces:**
- Consumes: `StartPlan.skills`, `StartPlan.choices` (Task 3).
- Produces:
  - `phaseTransitions(wf, phase, returnTo?: string)`: für `integrate` mit `returnTo` → `{ next: returnTo, stateAfter: 'in_progress' }`; für `close` → `{ next: 'merge', stateAfter: 'review' }`.
  - `startPrompt` zusätzlich `choices?: ChoiceState[]`, `split?: { planTasks: number; parts: number }`, `gate?: string`; Format exakt nach Task 1, Steps 2 und 3.
  - `integrateReturnKey = (issue: string) => \`integrate_return:${issue}\`` in `merge/integrate.ts` (geschrieben in Task 7).
  - `planGateActive(phase: PhaseDef, view: BackstubeView, cfg: LoopConfig): boolean` in `choices.ts` (`view.gate === 'none'` → aus; `view.gate === phase.gate` → an; sonst `phase.gate === 'plan' && cfg.gates.plan`).
- [ ] **Step 1: Failing tests** in `prompt.test.ts`, je mit dem vollständigen erwarteten String:
  - `build of superpowers names the skills and the process choices with notes`
  - `plan names the split limits and, with an active gate, gate plan`
  - `review and integrate name no process choices`
  - `integrate after a fresh-base conflict returns to build with state in_progress`
  - `close leads to merge with state review`
- [ ] **Step 2:** Lauf → FAIL
- [ ] **Step 3:** Implementieren; `startPhase` reicht `plan.skills`, `plan.choices`, Split-Grenzen (Phasen `plan`, `intake`), Gate und `kv` `integrate_return:<issue>` durch.
- [ ] **Step 4:** `pnpm vitest run src/loop` → PASS
- [ ] **Step 5: Commit** `feat(loop): Start-Prompt mit Prozessfragen, Split-Grenzen und Plan-Gate nach backstube.md §2.8`

### Task 6: Proposal-Bezug prüfen

**Files:**
- Create: `src/loop/proposal.ts`, `src/loop/proposal.test.ts`
- Modify: `src/loop/workflows.ts` (`HoldReason`), `src/loop/backlog-texts.ts`, `src/loop/execute.ts` (`startPhase`), `src/loop/preview.ts`, `src/loop/start.ts`, Tests daneben

**Interfaces:**
- Produces:
  - `parseProposalStatus(text: string): string | undefined` — erste Zeile des Kopfs (vor der ersten `## `-Überschrift) mit `Status:`; liefert den normierten Wert aus `PROPOSAL_STATUSES = ['pre-proposal','entwurf','spezifiziert','in umsetzung','gebaut','verworfen']` oder `undefined`.
  - `proposalHold(status: string | undefined, path: string, exists: boolean): HoldReason | undefined` — `spezifiziert`, `in umsetzung` → `undefined`; sonst Codes `proposal_not_specified` (`pre-proposal`, `entwurf`), `proposal_built`, `proposal_rejected`, `proposal_missing`, `proposal_unreadable`, Detail `{ path, status }`.
  - `checkProposal(i: { clone: string; canonical?: string; defaultRef: string; path: string }): Promise<HoldReason | undefined>` — `resolveBase`, dann `git show <base>:<path>`; ein gescheiterter Fetch ist kein Hold (wie §2.5.3), dann gilt der lokale Stand.
  - `buildPreview` bekommt `proposals: Map<string, HoldReason>` (Issue-ID → Hindernis); `start.ts` füllt es per `checkProposal` für Issues mit `backstube.proposal`.
- [ ] **Step 1: Failing tests** in `proposal.test.ts` (tabellengetrieben, `backstube.md` §5 »Proposal-Bezug«): jeder der sechs Status, `> **Status: in Umsetzung.** Gebaut ist …`, fehlende Zeile, unbekannter Wert, fehlende Datei; `checkProposal` gegen ein echtes Git-Repo mit Bare-Remote liest den Stand des Remote-Ziel-Branches, nicht den des lokalen Branches.
- [ ] **Step 2:** Lauf → FAIL
- [ ] **Step 3:** Implementieren. `startPhase` prüft vor `prepareCounted`, wenn `backstube.proposal` gesetzt ist und `listRuns` für das Issue leer ist (Task 1, Step 7); ein Hold geht über den vorhandenen Weg (`hold`, Kommentar, `on_hold`).
- [ ] **Step 4:** Tests: `execute.test.ts` `a draft proposal holds the issue on its first start with the hint to specify it`, `a later phase does not check the proposal again`; `preview.test.ts` `the preview announces a draft proposal as obstacle`.
- [ ] **Step 5:** `pnpm vitest run src/loop` → PASS
- [ ] **Step 6: Commit** `feat(loop): Proposal-Bezug vor dem Start prüfen nach backstube.md §2.5.7`

### Task 7: Frischer Stand vor dem Build

**Files:**
- Modify: `src/loop/execute.ts` (`startPhase`), `src/loop/db/tables.ts` (falls `insertFailure` noch kein `merge_job_id: null` erlaubt), `src/loop/merge/integrate.ts` (Feedback ohne Job: `base` aus der Spitze des Ziel-Branches), `src/loop/execute.test.ts`, `src/loop/merge/integrate.test.ts`

**Interfaces:**
- Consumes: `resolveBase`, `mergeTargetInto` (`src/loop/merge/git.ts`), `integrateHeadKey`, `integrateReturnKey` (Task 5).
- Produces: `startPhase` für eine Phase mit `fresh_base` im Modus `worktree`, ohne früheren Run dieser Phase: Fetch, Merge des Ziel-Branches in den Issue-Branch. Konflikt → `git merge --abort`, Zeile in `failures` (`kind: conflict`, Fingerprint wie in der Queue, `merge_job_id: null`, `round` = `backstube.round + 1`), `kv` `integrate_return:<issue>` = Phase, Issue auf `backstube.phase: integrate` ohne Status; kein Run, keine Session. Der Start der zurückgeführten Phase löscht den Schlüssel.
- [ ] **Step 1: Failing tests** in `execute.test.ts` gegen echte Git-Repos (`mergeFixture`):
  - `build after plan merges the target into the issue branch before the session`
  - `a restarted build does not merge again`
  - `a fresh-base conflict books a failure without job and sets phase integrate` (Review Focus 5)
  - `after integrate the build starts and integrate_return is gone`
- [ ] **Step 2:** Lauf → FAIL
- [ ] **Step 3:** Implementieren; ein gescheiterter Fetch hält nichts an (der Build startet ohne Merge, `backstube.md` §2.5.3).
- [ ] **Step 4:** `pnpm vitest run src/loop` → PASS
- [ ] **Step 5: Commit** `feat(loop): frischer Stand vor dem Build nach backstube.md §2.6.1`

### Task 8: Regel 2.6 — `close`

**Files:**
- Create: `src/loop/rules/close.ts`
- Modify: `src/loop/actions.ts`, `src/loop/plan.ts` (`RULES`: nach `unblocked`, vor `timeout`; `afterBooking`), `src/loop/execute.ts`, `src/loop/backlog-texts.ts`, `src/loop/plan.test.ts`, `src/loop/execute.test.ts`

**Interfaces:**
- Produces:
  - Aktionen `{ kind: 'close_issue'; issue: string }` (ohne Proposal-Bezug), `{ kind: 'claim_close'; issue: string; slot: string; plan: StartPlan }` (mit Proposal-Bezug, Regel `'2.6'`), beide ohne Buchung in `afterBooking`; ein gekippter Teil plant `hold` mit `closePartStoppedText(part, state)`.
  - Regel 2.6: Issue auf `backstube.phase: close`, State `todo`, ohne Assignee, nicht `skip`, mit mindestens einem Sub-Issue im Snapshot, alle Sub-Issues erledigt (`done`, `cancelled`, `rejected`). Ein Teil auf `cancelled`/`rejected` → `hold`. Sonst ohne Proposal `close_issue`, mit Proposal `claim_close` für den ersten freien Slot (`busyIdentities`, Notbremse wie Regel 3.2).
  - `closeComment(parts: { id: string; title: string; sha?: string }[]): string` in `backlog-texts.ts` (je Teil ID, Titel, Merge-Commit aus `repos`).
  - Handler `close_issue`: `claimIssue` als `backstube` (`sync: 'always'`), dann ein Batch: Kommentar, `backstube.phase`/`backstube.status` entfernt, Move nach `done` (bei `workflow.strict` über `review`). Handler `claim_close`: `claimIssue` als Slot, dann Start wie `start_phase` mit `plan` (Phase `close`).
- [ ] **Step 1: Failing tests** in `plan.test.ts`: `a split parent with open parts gets nothing`, `all parts done without proposal: close_issue`, `all parts done with proposal: claim_close in a free slot`, `no free slot: nothing`, `a cancelled part holds the parent once` (Review Focus 3), `paused dispatch: nothing`.
- [ ] **Step 2:** Lauf → FAIL
- [ ] **Step 3:** Implementieren.
- [ ] **Step 4:** Tests in `execute.test.ts`: `close_issue claims as backstube, comments every part with its merge commit and moves to done`, `close_issue in strict mode moves via review`, `claim_close claims as the slot and starts phase close`.
- [ ] **Step 5:** `pnpm vitest run src/loop` → PASS
- [ ] **Step 6: Commit** `feat(loop): Regel 2.6 schließt aufgeteilte Issues ab nach backstube.md §2.5.5, §2.9.3`

### Task 9: Manifest und Split-Operationen

**Files:**
- Create: `src/loop/split.ts`, `src/loop/split.test.ts`
- Modify: `src/loop/backlog-texts.ts`

**Interfaces:**
- Produces (alles rein bis auf `plansInBranch`):
  - `type SplitPart = { key: string; title: string; plan?: string; body?: string; depends_on: string[]; repo?: string; workflow?: string }`; `type Manifest = { source: 'plans' | 'intake'; parts: SplitPart[] }`.
  - `parseManifest(json: unknown, limits: { split_parts: number }): Manifest | { invalid: string }` — zod-Schema nach §2.5.5; Keys eindeutig, `depends_on` nur auf vorhandene Keys, ohne Zyklus, `plan` Pflicht bei `plans`, `body` Pflicht bei `intake`, höchstens `split_parts` Teile; bei `plans` ohne jedes `depends_on` wird die Liste eine Kette.
  - `plansInBranch(clone: string, branch: string, paths: string[]): Promise<string[]>` — fehlende Pläne (`git cat-file -e <branch>:<path>`).
  - `splitOps(issue: Issue, m: Manifest, sha?: string): Operation[]` — je Teil `issue.create` mit `ref: '$p<n>'`, `parent`, `projects`, `sprints`, `repos` des Issues, `rank` aufsteigend in Manifest-Reihenfolge, `depends_on` als Platzhalter, Props nach §2.5.5 Schritt 3 (bei `plans` `backstube.phase: build`, `backstube.plan`); für das Issue: `issue.link` auf `sha` (falls gesetzt), Assignee entfernt, Move nach `todo`, `backstube.phase: close`, `backstube.status: done`, `attach.rm` `split.json`, Kommentar `splitComment(parts)`.
  - `SPLIT_FILE = 'split.json'`.
- [ ] **Step 1: Failing tests** in `split.test.ts` (`backstube.md` §5 »Split«): `duplicate keys`, `unknown dependency`, `cycle`, `plans without plan`, `intake without body`, `too many parts`, `exactly one part is valid and reported as single`, `plans without depends_on become a chain`, `explicit depends_on stays`, `splitOps inherits choices, target, merge, harness, dir, proposal and sets build and plan`, `splitOps moves the parent to todo without assignee on phase close`, `parts are ranked in manifest order` (gegen `applyBatch` auf einem Test-Backlog, `listIssues --sort rank` liefert p1, p2, p3).
- [ ] **Step 2:** Lauf → FAIL
- [ ] **Step 3:** Implementieren.
- [ ] **Step 4:** `pnpm vitest run src/loop/split.test.ts` → PASS
- [ ] **Step 5: Commit** `feat(loop): Split-Manifest prüfen und Batch bauen nach backstube.md §2.5.5`

### Task 10: Split in der Schleife

**Files:**
- Modify: `src/loop/actions.ts`, `src/loop/plan.ts`, `src/loop/rules/continue.ts`, `src/loop/execute.ts`, `src/loop/split.ts`, `src/loop/backlog-texts.ts`, `src/loop/plan.test.ts`, `src/loop/execute.test.ts`

**Interfaces:**
- Consumes: Task 9.
- Produces:
  - Regel 3.1: gehaltenes Issue ohne Session, `backstube.status: done`, Anhang `split.json`, Phase nicht `merge`, `integrate`, `close`, kein offener Merge-Job → `{ kind: 'split'; issue: string }` statt Start (ohne Buchung in `afterBooking`; Notbremse hält ihn an).
  - `splitGateKey = (issue: string) => \`split_gate:${issue}\``; `askSplitApproval(deps, target, m: Manifest): Promise<string>` nach dem Muster von `askMergeApproval` (Titel `splitApprovalTitle(issue)`, Body mit Teilen, Abhängigkeiten, je einem Satz Inhalt und den Optionen `approve`, `revise`, `cancel`; `blocked_by`); `splitApprovalOf(decision): 'none' | 'pending' | 'approve' | 'revise' | 'cancel'`.
  - Handler `split`, in dieser Reihenfolge: Manifest lesen (`getAttachment`) und prüfen, dazu `plansInBranch` → ungültig: ein Batch mit Kommentar, `attach.rm`, `backstube.phase` = Phase des letzten Runs, `backstube.status: failed`, `attempts + 1`. Ein Teil → Batch mit `attach.rm`, Kommentar, bei `plans` `backstube.plan`; weiter im Issue. Freigabe nötig (`gates.split` oder `planGateActive` der teilenden Phase) und keine Antwort in `split_gate` → `askSplitApproval`. `revise` → Batch: Phase des letzten Runs, Status entfernt, `attach.rm`; `cancel` → `on_hold` mit Kommentar; beide löschen `split_gate`. Freigegeben bzw. ohne Gate: Commits im Branch über dem Ziel-Branch → `backstube.phase: merge` (Status bleibt `done`); ohne Commits → `splitOps` ohne `sha` direkt, danach `workdirs.cleanup`.
  - `startPhase` nimmt `attach.rm` `split.json` in den Start-Batch, wenn der Anhang hängt (Review Focus 4).
- [ ] **Step 1: Failing tests** in `plan.test.ts`: `a done plan phase with split.json plans split instead of build`, `split waits while a merge job is open`, `no split on phase merge or integrate`.
- [ ] **Step 2: Failing tests** in `execute.test.ts`:
  - `an invalid manifest fails the plan phase with a comment and removes split.json`
  - `a missing plan in the branch is invalid`
  - `a single part continues in the issue with backstube.plan`
  - `with gates.split the split asks once and blocks the issue`
  - `revise returns to plan, removes split.json and forgets the gate; the next manifest asks again` (Review Focus 2)
  - `cancel holds the issue`
  - `approved with commits sets phase merge`
  - `an intake split without commits writes the split batch directly`
  - `a phase start removes a stale split.json in the start batch` (Review Focus 4)
- [ ] **Step 3:** Lauf → FAIL
- [ ] **Step 4:** Implementieren.
- [ ] **Step 5:** `pnpm vitest run src/loop` → PASS
- [ ] **Step 6: Commit** `feat(loop): Split mit Freigabe in der Schleife nach backstube.md §2.5.5, §2.9.3 Punkt 3.1`

### Task 11: Doku-Job in der Merge-Queue

**Files:**
- Modify: `src/loop/execute.ts` (`enqueueMerge`), `src/loop/merge/runner.ts`, `src/loop/rules/merge-queues.ts`, `src/loop/backlog-texts.ts`, `src/loop/merge/runner.test.ts`, `src/loop/rules/*.test.ts` bzw. `plan.test.ts`

**Interfaces:**
- Consumes: `splitOps`, `closeComment`, `SPLIT_FILE`.
- Produces:
  - `enqueueMerge`: `kind: 'docs'`, wenn `split.json` am Issue hängt oder das Issue Sub-Issues hat; sonst `issue`.
  - Runner für `docs`: Commit-Titel `docsTitle(issue, title, split: boolean)` (»Spec und Pläne: <Titel>« bzw. »Doku: <Titel>«, Trailer `Backe-Issue: <id>`); Gate-Schritt prüft nur `gates.paths`; ein leerer Branch endet ohne Commit mit demselben Abschluss-Batch; `finish` schreibt bei `split.json` `splitOps(issue, manifest, sha)`, sonst `issue.link`, `closeComment`, Status entfernt, `done`; steht `split.json` nicht mehr und hat das Issue Kinder, schreibt `finish` nichts (Wiederaufnahme nach dem Batch).
  - Regel 3.3: `backstube.merge: manual` hält einen `docs`-Job nicht an.
- [ ] **Step 1: Failing tests** in `runner.test.ts` gegen echte Git-Repos:
  - `a docs job squashes spec and plans with the docs title and splits in the same batch`
  - `a docs job after close moves the parent to done with the close comment`
  - `an empty docs job finishes without a commit`
  - `gates.paths gates a docs job, backstube.merge manual does not`
  - `a crash after publish resumes via the trailer and creates the parts once` (Review Focus 1)
  - `a conflicting docs job records a failure like an issue job` (§2.6.4 gilt)
- [ ] **Step 2:** Lauf → FAIL
- [ ] **Step 3:** Implementieren; Worktree und Branch räumt `finish` wie bisher ab.
- [ ] **Step 4:** `pnpm vitest run src/loop` → PASS
- [ ] **Step 5: Commit** `feat(loop): Doku-Job mit Split im Abschluss-Batch nach backstube.md §2.5.5, §2.6.3`

### Task 12: Aufträge mit `level: top`

**Files:**
- Modify: `src/loop/execute.ts` (`claimIn`), `src/loop/execute.test.ts`

**Interfaces:**
- Produces: In Aufträgen mit `level: top` (Sprint, Projekt) versucht `claimIn` vor `nextClaim` die aufgeteilten Issues im Umfang (Phase `close`, nach `rank`) und je davon `listIssues({ parent, mode: 'ready', sort: 'rank' })`; der erste claimbare Teil per `claimIssue` (blockierend) gewinnt. Ohne solchen Teil wie bisher `nextClaim`.
- [ ] **Step 1: Failing tests:** `level top claims the first ready part of a split issue`, `level top falls back to next when no part is ready`, `a part with an open dependency is skipped`.
- [ ] **Step 2:** Lauf → FAIL
- [ ] **Step 3:** Implementieren.
- [ ] **Step 4:** `pnpm vitest run src/loop` → PASS
- [ ] **Step 5: Commit** `feat(loop): Teile aufgeteilter Issues in Aufträgen mit level top nach backstube.md §2.5.5`

### Task 13: Skills — `backstube-intake` und Worker-Vertrag für `superpowers`

**Files:**
- Create: `skills/backstube-intake/SKILL.md`
- Modify: `skills/backstube-worker/SKILL.md`, `src/loop/skills.ts` (`LOOP_SKILLS`), `src/loop/skills.test.ts`, `src/loop/setup.test.ts`, `src/loop/doctor.test.ts`

Englisch wie die übrigen Skills; Inhalt aus der Spec, nicht neu erfunden:

- [ ] **Step 1: `backstube-intake`** nach §2.5.4: drei Ergebnisse `proceed`, `split`, `ask` mit ihren Writes; Manifest-Format `source: intake` aus §2.5.5; Split-Grenzen aus dem Prompt; `ask` erst nach `backstube-clarify`.
- [ ] **Step 2: `backstube-worker`**, neue Abschnitte: »Process choices« (§2.5.6: Prompt-Klausel lesen, Wahl nach Policy, im Abschluss-Batch nach `backstube.choices`, Frage/Wahl/Herkunft im Kommentar); »Workflow superpowers« (§2.5.2: »Constraints« vor dem Brainstorming mit Verweis je Punkt, `brainstorming` reicht nicht weiter, Phase endet mit der committeten Spec; Overrides `worktree`/`finish`); »Plan or plan set« (§2.5.5, §2.8 Punkt 9: Kriterium mit den Grenzen aus dem Prompt, `split.json` per `attachment_add` vor dem Batch, kein Plan-Gate bei einem Plansatz); »Plan gate« (Task 1, Step 9); »Proposal« (§2.5.7: Status `in Umsetzung` mit Status-Satz im Build, Abschluss bei einem einzigen Plan bzw. in `close`, Grenzen); »Phase close« (Docs nachziehen, Ablage unter `docs/superpowers/` des Issues löschen, nächste Phase `merge`). Review: Belege der »Constraints« und das nachgezogene Ist prüfen (§2.5.2 »Review-Unabhängigkeit«).
- [ ] **Step 3:** `LOOP_SKILLS` um `backstube-intake`; Tests `the packaged skills include backstube-intake`, Einrichtung und `doctor` bieten ihn an.
- [ ] **Step 4:** `pnpm vitest run src/loop/skills.test.ts src/loop/setup.test.ts src/loop/doctor.test.ts` → PASS
- [ ] **Step 5: Commit** `feat(loop): Skill backstube-intake und Worker-Vertrag für superpowers nach backstube.md §2.5, §2.8`

### Task 14: E2E und Properties

**Files:**
- Modify: `test/loop/engine.e2e.test.ts`, `src/loop/plan.property.test.ts`, `test/helpers/loop-arbitraries.ts`

- [ ] **Step 1: E2E** gegen echtes `backe` mit lokalem Hub und Fake-Worker (`FakeRuntime`, Writes per Service-Layer; Commits per `git` im `spec.cwd`):
  - `a plan set with three plans runs as a chain to close`: Issue mit `backstube.workflow: superpowers`, `spec` committet eine Spec, `plan` drei Pläne und hängt `split.json` an; die Frage »Plansatz freigeben?« beantwortet der Mensch per CLI mit `approve`; ein Doku-Commit, dann drei Sub-Issues in Kette mit je `build` → `review` → `merge`, drei Squash-Commits in dieser Reihenfolge; der Parent wird `done` mit dem Kommentar aller Teile. Prüft auch: die Sub-Issues starten erst nach dem Doku-Commit, jedes erst nach seinem Vorgänger.
  - `a proposal issue closes through a close session and a docs job`: wie oben mit `backstube.proposal` auf ein spezifiziertes Proposal; `close` läuft als Session, ihr Commit geht als Doku-Job in den Ziel-Branch, dann `done`.
  - `a draft proposal holds the issue on its first start`.
  - `a single plan with an active plan gate waits for the human and builds after approve`.
- [ ] **Step 2: Properties:** `no part of a plan set exists before the docs job of its parent is merged` (Snapshots mit Split-Parent), `split is planned at most once per issue and tick and never next to a start of the same issue`.
- [ ] **Step 3:** `mise run check` (lint, build, test; Coverage `src/loop/**` lines 90, branches 90) → PASS
- [ ] **Step 4: Commit** `test(loop): Plansatz als Kette bis close nach backstube.md §5`

### Task 15: Doku nach Modul 6

**Files:**
- Modify: `docs/proposals/backstube.md` (Kopf, §1), `ROADMAP.md`, `docs/superpowers/plans/2026-11-28-backstube-gesamtplan.md` (Modul 6 als gebaut)

- [ ] **Step 1:** Status-Satz »Gebaut sind die Module 1 bis 6« samt Inhalt von Modul 6; aus §1 die Sätze »Ein Proposal-Bezug erscheint bis Modul 6 als unbekannter Workflow«, »`backstube-intake` folgt mit Modul 6« und »kommt mit Modul 6« (frischer Stand) ins Ist umschreiben. Offenes: Modul 7, `kick`, Ziel `sprint`, `github-pr`, Triage hinter ihrer Bedingung, Rückfrage-Sessions, Modus `auto` mit Hook.
- [ ] **Step 2:** Roadmap »Stand«: als Nächstes Modul 7 (Ende eines Auftrags).
- [ ] **Step 3: Commit** `docs: backstube.md und Roadmap nach Modul 6`
