# Backstube Modul 5 — Rückfragen: Implementierungsplan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Eine Frage blockiert nur ihr Issue, nicht ihren Slot: Der Worker beantwortet Belegbares selbst (`backstube-clarify`), legt den Rest als Entscheidungen an und wartet auf `blocked`; die Backstube meldet das Bündel, der Mensch antwortet per CLI oder im Tab Loop, und die Backstube setzt danach dieselbe Phase fort (`backstube.md` §6, Modul 5).

**Architecture:** Rückfragen laufen nur über das Backlog (`backstube.md` §3.31, Entscheidung nach Probe (c)): keine Rückfrage-Session, keine Runtime `remote-control`. Meldungen laufen über `src/loop/notify.ts`, das nie wirft und nie länger als 10 s wartet. Die neue Regel 2.12 meldet je neuem Bündel offener Entscheidungen einmal `question` und merkt sich das Bündel in `kv`. Der Wiedereinstieg nach der Antwort nutzt die vorhandene Regel 2.5 (`resume`) und Regel 3.1 (Start der Phase aus `backstube.phase`).

**Tech Stack:** TypeScript strict/ESM, Node 26 (`node:sqlite`, `node:child_process`), Vitest + Fake Timers + fast-check. Keine neue Runtime-Abhängigkeit.

**Spec:** `docs/proposals/backstube.md` §2.3.4, §2.8 (Punkte 1, 7), §2.9.3 (Punkte 2.2, 2.5, 2.12, 3.1), §2.10 (ohne §2.10.3 Triage), §2.11.4, §2.13 (`doctor`), §2.14 (Skills im Paket), §3.6–§3.8, §3.31, §5 »Meldungen«, »E2E«, »Property-Based«. Status: siehe Kopf von `backstube.md`. Gesamtplan: `docs/superpowers/plans/2026-11-28-backstube-gesamtplan.md`.

## Global Constraints

Alle aus dem Gesamtplan, dazu:

- Rückfrage-Sessions über Remote Control, `backe loop ask`, der Skill `backstube-ask` und die Runtime `remote-control` sind späterer Ausbau (`backstube.md` §4.2); `questions.via: remote-control` weist das Laden der Config mit `validation` ab.
- Triage (§2.10.3), `backe loop stats` und das Veto (Regel 2.10) gehören nicht zu Modul 5; sie stehen hinter ihrer Bedingung in §6. Plan-Gate und `gates.split` kommen mit Modul 6; Modul 5 liefert nur den Kanal, den sie nutzen (§3.8).
- Die Ereignisse `stuck` und `done` kommen mit Modul 7; `notify.ts` kennt alle fünf Namen aus §2.3.4, Modul 5 sendet `question`, `escalated` und `stalled`.
- Meldungstexte stehen im Katalog (sie gehen an den Menschen, nicht ins Backlog); Env-Werte und Ereignisnamen sind englisch und fest.

## Review Focus

1. **Der Mensch beantwortet nur eine von zwei Entscheidungen** → das Issue bleibt `blocked`, keine zweite Meldung `question`; nach der zweiten Antwort genau ein `resume` und genau ein Neustart der Phase. Test in Task 7 und Task 11.
2. **Eine neue Entscheidung kommt zu einem schon gemeldeten Bündel** (etwa eine Eskalation oder eine zweite Fragerunde nach dem Wiedereinstieg) → eine neue Meldung `question`, nur wenn darunter eine mit `backstube.asked_by` ist. Test in Task 7.
3. **Neustart der Backstube, während ein Issue auf Entscheidungen wartet** → `ask_seen` in `kv` verhindert eine zweite Meldung; nach einem Verlust der `state.db` kommt die Meldung genau einmal neu. Test in Task 7.
4. **Worker setzt `waiting`, ohne sein Issue nach `blocked` zu bewegen** (Vertragsbruch) → Regel 2.2 bucht einen Fehlversuch statt ewig zu warten; nach `limits.attempts` eskaliert Regel 2.4. Test in Task 5.
5. **Meldungskommando hängt, fehlt oder endet mit Exit-Code ≠ 0** → nach höchstens 10 s beendet, Fehler im Journal, der Tick läuft weiter. Test in Task 3.

---

## Dateien

| Datei | Verantwortung |
| --- | --- |
| `scripts/loop-probes/remote-control.ts`, `scripts/loop-probes/README.md` | Vorab-Prüfung (c) |
| `docs/proposals/backstube.md` | Probe-Ergebnis und Entscheidung (§3.31, §4.2), Präzisierungen (Task 2), Ist nach dem Bau (Task 12) |
| `src/loop/config.ts` | `questions.via` nur `backlog` |
| `src/loop/notify.ts` (+ `.messages.ts`) | Meldungskommando mit Timeout, Filter `events`, Journal |
| `src/loop/rules/questions.ts` | Regel 2.12 |
| `src/loop/rules/phase-ended.ts`, `rules/unblocked.ts`, `plan.ts`, `actions.ts` | `waiting` ohne `blocked`, `resume` löscht `waiting`, Aktion `announce_questions` |
| `src/loop/snapshot.ts` | `askSeen` aus `kv` |
| `src/loop/execute.ts`, `engine.ts` | Handler `announce_questions`; Meldungen an `escalate` und `stall` |
| `src/loop/prompt.ts` | `, human <handle>` im Start-Prompt |
| `src/loop/setup.ts`, `doctor.ts`, `skills.ts` | Einrichtung und doctor ohne Remote Control, Skill-Liste |
| `skills/backstube-clarify/SKILL.md`, `skills/backstube-worker/SKILL.md` | Vorab-Klärung, Abschnitt »Questions« im Worker-Vertrag |
| `test/loop/engine.e2e.test.ts`, `test/fixtures/notify-*.sh` | E2E, Fixtures für Meldungen |

---

### Task 1: Vorab-Prüfung (c) — Remote Control aus einem Skript

Erledigt: Skript `scripts/loop-probes/remote-control.ts`, Lauf mit dem Menschen am 2026-11-30, Entscheidung »nur Backlog«, eingetragen in `backstube.md` §3.31 und §4.2 samt Folgeänderungen.

### Task 2: Spec-Präzisierungen

**Files:**
- Modify: `docs/proposals/backstube.md` §2.3.4, §2.8, §2.9.1 (Kommentar `kv`), §2.9.3 (Punkte 2.2, 2.5, 2.12), §2.10.1

- [ ] **Step 1: Offene Entscheidungen eines Arbeits-Issues** in §2.10.1: Blocker aus `blocked_by` mit `kind: decision`, Assignee `human`, State weder `done` noch `cancelled` noch `rejected`. Das umfasst Rückfragen, Merge-Freigaben und Eskalationen.
- [ ] **Step 2: Bündel und Meldung** in §2.9.3 Punkt 2.12 und §2.9.1: `kv` `ask_seen:<issue>` hält die sortierten IDs der offenen Entscheidungen, die die letzte Meldung `question` abgedeckt hat. Neu ist ein Bündel, sobald die offenen Entscheidungen eine ID außerhalb davon enthalten. Die Meldung `question` geht nur hinaus, wenn unter den neuen eine mit `backstube.asked_by` ist; Eskalationen melden sich als `escalated` (§2.7.4). `ask_seen` wird auch ohne Meldung fortgeschrieben, damit eine Eskalation kein späteres `question` auslöst. Ist das Issue nicht mehr `blocked`, fällt der Schlüssel weg.
- [ ] **Step 3: Wiedereinstieg** in §2.9.3 Punkt 2.5 und 2.2: `resume` eines Issues mit `backstube.status: waiting` entfernt im selben Batch `backstube.status`, damit Regel 3.1 die Phase aus `backstube.phase` neu startet, ohne Fehlversuch. `waiting` an einem Issue, das nicht auf `blocked` steht, ist ein Fehlversuch der Phase: Run `failed`, `attempts + 1`, `backstube.status: failed`.
- [ ] **Step 4: Start-Prompt** in §2.8: Er nennt nach `state after <state_after>` zusätzlich `, human <handle>` (`human` der Host-Config), weil der Worker Entscheidungen diesem Menschen zuweist und `backe mcp` den Operator seiner Identität nicht liefert.
- [ ] **Step 5: Meldungen** in §2.3.4: Das Kommando läuft in einer eigenen Prozessgruppe; nach 10 s `SIGKILL` an die Gruppe. `BACKE_LOOP_ISSUE` bzw. `BACKE_LOOP_ORDER` fehlen, wenn es kein Issue bzw. keinen Auftrag gibt (der Auftrag mit der kleinsten ID unter den aktiven und hängenden, wie `issue_workflows` in §2.14). Journal: `action: notify`, Regel der auslösenden Aktion, Status `succeeded` oder `failed` mit `{event, exit_code | error}`.
- [ ] **Step 6: Commit** `docs: Präzisierungen der Rückfragen vor Modul 5 nach backstube.md §2.3.4, §2.8, §2.9.3, §2.10.1` (Body nennt jede Stelle).

### Task 3: Meldungen

**Files:**
- Create: `src/loop/notify.ts`, `src/loop/notify.messages.ts`, `src/loop/notify.test.ts`, `test/fixtures/notify-capture.sh`
- Modify: `src/loop/engine.ts` (`EngineDeps.notify`), `src/loop/execute.ts` (`escalate`, `stall`), `src/loop/execute.test.ts`

**Interfaces:**
- Produces: `type NotifyEvent = 'question' | 'escalated' | 'stalled' | 'stuck' | 'done'`; `type Notice = { event: NotifyEvent; rule: RuleId; issue?: string; order?: number; text: string }`; `type Notifier = (n: Notice) => Promise<void>`; `createNotifier(i: { cfg: LoopConfig; db: DatabaseSync; env: Env; tick(): number; spawn?: typeof spawn; kill?: typeof process.kill; setTimeout?: typeof setTimeout }): Notifier`; `EngineDeps.notify: Notifier`; Katalog `m.escalated(id, title, reason)`, `m.stalled(id, title, phase)`, `m.question(id, title, decisions)`.

- [ ] **Step 1: Failing tests** in `notify.test.ts`:
  - mit echtem Prozess (`notify-capture.sh` schreibt stdin und `BACKE_LOOP_*` in eine Datei): `passes text on stdin and event, issue, order as env`, `omits BACKE_LOOP_ISSUE and BACKE_LOOP_ORDER when absent`, `journals a non-zero exit as failed with exit_code and resolves`, `journals a missing command as failed and resolves`
  - ohne Prozess: `skips events not listed in notify.events` (kein Spawn, kein Journal), `without notify config does nothing`
  - Timeout mit injiziertem `spawn` (Fake-Kind ohne `exit`), injiziertem `kill` und Fake Timers: `kills the process group after 10 s` (`kill(-pid, 'SIGKILL')` nach `advanceTimersByTime(10_000)`, nicht vorher; Journal `failed` mit `error: 'timeout'`; das Promise löst auf)
- [ ] **Step 2:** `pnpm vitest run src/loop/notify.test.ts` → FAIL (Modul fehlt)
- [ ] **Step 3: `createNotifier`** mit `spawn(cmd[0], cmd.slice(1), { detached: true, stdio: ['pipe', 'ignore', 'ignore'] })`, Env = Env der Engine ohne geerbte `BACKE_LOOP_*` plus die drei Variablen; ein Promise, das bei `exit`, `error` oder Timeout auflöst, nie verwirft.
- [ ] **Step 4: Verdrahten:** `escalate` meldet nach dem Batch `escalated`, `stall` nach dem Write `stalled`; Order über `orderOf`. Tests in `execute.test.ts`: `escalate notifies escalated once after the batch`, `stall notifies stalled`, `a failing notify does not fail the action`.
- [ ] **Step 5:** `pnpm vitest run src/loop` → PASS
- [ ] **Step 6: Commit** `feat(loop): Meldungen über ein Kommando nach backstube.md §2.3.4`

### Task 4: entfällt

Rückfrage-Runs im Snapshot gibt es ohne Rückfrage-Session nicht (`backstube.md` §3.31).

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

### Task 6: entfällt

Die Runtime `remote-control` ist späterer Ausbau (`backstube.md` §4.2).

### Task 7: Regel 2.12 — Meldung je Bündel

**Files:**
- Create: `src/loop/rules/questions.ts`
- Modify: `src/loop/actions.ts`, `src/loop/plan.ts` (`RULES` nach `mergeAbandoned`, vor `continuePhases`; `afterBooking`), `src/loop/snapshot.ts` (`askSeen`), `src/loop/execute.ts`, `src/loop/plan.test.ts`, `src/loop/execute.test.ts`, `src/loop/snapshot.test.ts`, `test/helpers/snapshot.ts`

**Interfaces:**
- Consumes: `Notifier` (Task 3).
- Produces:
  - `openDecisions(issue: Issue, blockers: Map<string, Issue>, human: string): Issue[]` in `rules/questions.ts` (Reihenfolge von `blocked_by`).
  - `LoopSnapshot.askSeen: Map<string, string[]>` aus `kv` `ask_seen:<issue>`; ein kaputter Wert gilt als leer.
  - Aktionen `{ kind: 'announce_questions'; issue: string; decisions: string[]; notify: boolean }` (`decisions` = alle offenen, sortiert; `notify` = unter den neuen ist eine mit `backstube.asked_by`) und `{ kind: 'forget_questions'; issue: string }`, beide Regel `'2.12'`, beide in `afterBooking` ohne Buchung.
- [ ] **Step 1: Failing tests** für Regel 2.12 in `plan.test.ts`:
  - `blocked issue with open decisions not in askSeen is announced with notify`
  - `nothing when askSeen already covers every open decision`
  - `a new asked_by decision next to an announced bundle is announced again`
  - `an escalation alone is recorded without notify`
  - `one of two decisions answered: nothing`
  - `issue no longer blocked with an askSeen entry is forgotten`
  - `issues outside orders and roles are ignored` (Umfang wie bei Regel 2.5)
  - `under the emergency brake it still announces` (Antworten sind keine Arbeit)
- [ ] **Step 2:** Lauf → FAIL
- [ ] **Step 3:** Regel 2.12 nach §2.9.3 Punkt 2.12 mit den Präzisierungen aus Task 2.
- [ ] **Step 4: Failing tests** für den Executor in `execute.test.ts` und `snapshot.test.ts`:
  - `announce_questions writes ask_seen and notifies question with the issue and its decisions`
  - `announce_questions without notify writes ask_seen only`
  - `ask_seen is written even when notify fails` (die Meldung wird nicht wiederholt)
  - `forget_questions deletes ask_seen`
  - `askSeen reads ask_seen keys, a broken value is empty`
- [ ] **Step 5:** Implementieren; der Meldungstext nennt Issue, Titel und die IDs der neuen Entscheidungen.
- [ ] **Step 6:** `pnpm vitest run src/loop` → PASS
- [ ] **Step 7: Commit** `feat(loop): Regel 2.12 meldet offene Entscheidungen je Bündel nach backstube.md §2.9.3, §2.10.1`

### Task 8: entfällt

`backe loop ask` ist späterer Ausbau (`backstube.md` §4.2).

### Task 9: Skills und Worker-Vertrag

**Files:**
- Create: `skills/backstube-clarify/SKILL.md`
- Modify: `skills/backstube-worker/SKILL.md` (§5 »Failing«, neuer Abschnitt »Questions«), `src/loop/prompt.ts`, `src/loop/prompt.test.ts`, `src/loop/skills.ts` (`LOOP_SKILLS`), `src/loop/skills.test.ts` (`package.json` `files` enthält `skills` schon)

Englisch wie `backstube-worker`; jeder Skill setzt den Skill `backe` voraus, statt ihn zu wiederholen (§2.14).

- [ ] **Step 1: `backstube-clarify`** aus §2.10.4 ohne Abstriche: die sechs Quellen in Suchreihenfolge samt Abfrage für Quelle 1, Ablage per `repos.<name>.sources` bzw. Projekt-Harness, »vorab entschieden« nur zwingend und belegt, die Liste »always open« samt beiden Pflicht-Eskalationen, `backstube.merge: manual` bei Eskalation wegen Scope, Schnittstellen und Formaten oder Sicherheit, Lizenzen und Kosten, der Block »Decided in advance« (Frage, Antwort, Beleg).
- [ ] **Step 2: Abschnitt »Questions« in `backstube-worker`** nach §2.10.2 und §2.8 Punkt 7: Vorab-Klärung mit `backstube-clarify` zuerst; Fragen sammeln; Zwischenstand committen (nicht im Modus `repo`) und als Kommentar zusammenfassen; ein Batch mit je Frage `issue.create` (`kind: decision`, Assignee = `human` aus dem Start-Prompt, `backstube.asked_by`, Projekte und Sprints des Arbeits-Issues, Body als Entscheidungsvorlage nach BK §2.25), dann `issue.move` nach `blocked` mit `blocked_by` auf die Refs und `issue.edit` mit `backstube.status: waiting` und dem addierten `backstube.predecided`. §5 »Failing« verliert den Satz »end the phase as failed« für Entscheidungen.
- [ ] **Step 3: Start-Prompt nennt den Menschen** (Präzisierung aus Task 2 Step 4): `startPrompt` (`src/loop/prompt.ts`) hängt nach `state after <state_after>` fest `, human <cfg.human>` an. Test `start prompt names the human` in `prompt.test.ts`; vorhandene Prompt-Tests ziehen den Zusatz nach.
- [ ] **Step 4:** `LOOP_SKILLS = ['backstube-worker', 'backstube-clarify']`; Tests `doctor reports a missing clarify skill`, `doctor --fix installs all loop skills`, `every loop skill ships in the package`.
- [ ] **Step 5:** `pnpm vitest run src/loop/skills.test.ts src/loop/doctor.test.ts src/loop/prompt.test.ts` → PASS
- [ ] **Step 6: Commit** `feat(loop): Skill backstube-clarify, Rückfragen im Worker-Vertrag nach backstube.md §2.8, §2.10`

### Task 10: Config, Einrichtung und doctor ohne Remote Control

**Files:**
- Modify: `src/loop/config.ts` (+ `.test.ts`), `src/loop/setup.ts` (+ `.messages.ts`, `.test.ts`), `src/loop/doctor.ts` (+ `.messages.ts`, `.test.ts`)

- [ ] **Step 1: Failing tests:**
  - Config: `questions.via defaults to backlog`, `questions.via remote-control is rejected with validation and a hint to backstube.md §4.2` (Muster von `merge.strategy: rebase`).
  - Einrichtung: schreibt kein `questions.via: remote-control` und fragt nicht nach Remote Control; `bs-ask` wird weiter angelegt.
  - doctor: keine Prüfung auf tmux oder Remote Control für Rückfrage-Sessions; vorhandene Prüfung `remoteControlAtStartup: false` für Worker bleibt.
- [ ] **Step 2:** Lauf → FAIL
- [ ] **Step 3:** Implementieren. Die Einrichtung schreibt `questions` nicht (`src/loop/setup.ts` liest nur `cfg.questions.as`), vorhandene Configs tragen den Schlüssel also nur, wenn ein Mensch ihn gesetzt hat; für die übrigen wirkt der neue Default ohne Migration.
- [ ] **Step 4:** `pnpm vitest run src/loop/config.test.ts src/loop/setup.test.ts src/loop/doctor.test.ts` → PASS
- [ ] **Step 5: Commit** `feat(loop): Rückfragen nur über das Backlog in Config, Einrichtung und doctor nach backstube.md §2.3.5, §3.31`

### Task 11: E2E und Properties

**Files:**
- Modify: `test/loop/engine.e2e.test.ts`, `src/loop/plan.property.test.ts`

- [ ] **Step 1: E2E** gegen echtes `backe` mit lokalem Hub und Fake-Worker, `notify.command` = `notify-capture.sh`:
  - `a question blocks only its issue`: zwei `direct`-Issues, zwei Slots. Issue A fragt in `build` (Batch nach Task 9: zwei Entscheidungen, `blocked`, `waiting`); Issue B läuft parallel bis in den Ziel-Branch. Genau eine Meldung `question` mit beiden IDs. Der Mensch beantwortet die erste per CLI (Kommentar, `decision.chosen`, `done`): nichts passiert. Er beantwortet die zweite: A wird fortgesetzt, `build` startet erneut im selben Slot und Worktree, A landet im Ziel-Branch. `attempts` von A bleibt 0.
  - `a restart of the Backstube does not announce the same bundle again` (Review Focus 3).
- [ ] **Step 2: Properties:** `announce_questions only for blocked issues with an open decision outside askSeen`, `at most one announce_questions per issue and tick`.
- [ ] **Step 3:** `mise run check` (lint, build, test; Coverage `src/loop/**` lines 90, branches 90) → PASS
- [ ] **Step 4: Commit** `test(loop): Rückfrage per CLI beantwortet bis in den Ziel-Branch nach backstube.md §5`

### Task 12: Doku nach Modul 5

**Files:**
- Modify: `docs/proposals/backstube.md` (Kopf, §1), `ROADMAP.md`, `docs/superpowers/plans/2026-11-28-backstube-gesamtplan.md` (Modul 5 als gebaut, Rückfrage-Sessions nach §4.2)

- [ ] **Step 1:** Status-Satz »Gebaut sind die Module 1 bis 5« samt Inhalt von Modul 5; Offenes: Module 6 und 7, `kick`, Ziel `sprint`, `github-pr`, Triage hinter ihrer Bedingung, Rückfrage-Sessions (§4.2).
- [ ] **Step 2:** Roadmap »Stand«: als Nächstes Modul 6 (Superpowers).
- [ ] **Step 3: Commit** `docs: backstube.md und Roadmap nach Modul 5`
