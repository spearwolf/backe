# Backstube Modul 7 — Ende eines Auftrags: Implementierungsplan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ein Auftrag endet von selbst: Ist keins seiner Issues mehr offen, schließt die Backstube den Sprint, meldet `done` mit Bericht und beendet den Auftrag; kommt nichts mehr voran, weil alles auf den Menschen wartet, meldet sie `stuck` einmal je Menge hängender Issues (`backstube.md` §6, Modul 7: »fertig und hängt, `sprint close`, Bericht«).

**Architecture:** Regel 2.11 ist rein und liest nur den Snapshot: Ein Modul `src/loop/order-end.ts` entscheidet je Auftrag »fertig«, »hängt« (mit Grund je Issue) oder »läuft«. Der Planer erzeugt daraus drei Aktionen ohne Issue (`finish_order`, `order_stuck`, `order_active`); der Executor schließt den Sprint, baut den Bericht, schreibt `orders` und `kv` und meldet. Die Gründe des Hängens nutzen dieselbe Funktion wie `attention` im Lesemodell, nach `src/loop/attention.ts` herausgezogen; das Lesemodell selbst ändert sich nicht.

**Tech Stack:** TypeScript strict/ESM, Node 26 (`node:sqlite`, `node:crypto`), Vitest + fast-check. Keine neue Runtime-Abhängigkeit.

**Spec:** `docs/proposals/backstube.md` §2.3.1 (»Vordergrund oder Dienst«), §2.3.3, §2.3.4, §2.9.1 (`orders`, `kv`), §2.9.3 Punkt 2.11, §2.14 (`attention`), §3.20, §5 »Aufträge tabellengetrieben« (Ende eines Auftrags), »E2E« (»ein Sprint bis zur Meldung `done` samt `sprint close`«). Status: siehe Kopf von `backstube.md`. Gesamtplan: `docs/superpowers/plans/2026-11-28-backstube-gesamtplan.md`.

## Global Constraints

Alle aus dem Gesamtplan, dazu:

- Ziel `sprint` bleibt ungebaut; `--target sprint` weist `start` weiter ab (§2.3.1). Der Sprint-Merge vor dem Abschluss (§2.3.3) entfällt damit in Modul 7.
- `sprint close` läuft als `backstube` über `closeSprint` aus `src/services/sprints.ts`, nie über `ops/` (§2.14). `sprint.close` ist idempotent (`src/ops/entity-ops.ts` `sprintClose`).
- Der Kommentar am Issue ist fester englischer Text in `src/loop/backlog-texts.ts`; die Meldungen `done` und `stuck` und die Ausgabe von `start` sind zweisprachig in `src/loop/notify.messages.ts` bzw. `start.messages.ts`.
- `attention` im Lesemodell (`LoopState['attention']`, `AttentionKind`) bleibt unverändert: `web/` hängt daran (`AttentionPanel.tsx`, `loop-badges.tsx`).
- Meldungen sind höchstens einmal: Wie bei `question` (`execute.ts` `announceQuestions`) steht der Zustand in `state.db`, bevor gemeldet wird; eine gescheiterte oder durch Absturz verlorene Meldung wird nicht wiederholt (§2.3.4).

## Review Focus

1. **Absturz mitten im Abschluss** (Sprint geschlossen, Auftrag noch `active`) → der nächste Tick plant `finish_order` erneut; `sprint.close` ist idempotent, Bericht und Meldung entstehen genau einmal, weil `orders.state = done` vor Kommentar und Meldung steht. Test in Task 5.
2. **Der Mensch antwortet, während der Auftrag `stuck` ist** → derselbe Tick claimt wieder aus dem Auftrag, ohne einen Tick Verzögerung, und der Auftrag geht auf `active`. Test in Task 3.
3. **Ein Issue wartet nur auf ein Issue, das selbst hängt** (`depends_on` auf ein `on_hold`-Issue, oder auf ein Issue außerhalb des Umfangs, das kein Slot hält) → zählt als hängend mit Grund `waiting`; sonst entstünde genau der stille Stillstand, den §3.20 verhindern soll. Test in Task 2.
4. **Ein Merge-Job wartet auf die Freigabe »Mergen?«** (`gated`) → das ist Warten auf den Menschen, kein laufender Job: Der Auftrag hängt. Ein `pending`- oder `running`-Job dagegen hält »hängt« und »fertig« auf. Test in Task 2.
5. **Leerer Umfang** (Sprint ohne Issues) → »fertig« im ersten Tick: Sprint geschlossen, Bericht mit null Issues. Bei `--no-close` bleibt der Sprint offen. Test in Task 2 und 5.

---

## Dateien

| Datei | Verantwortung |
| --- | --- |
| `docs/proposals/backstube.md` | Präzisierungen (Task 1), Ist nach dem Bau (Task 7) |
| `src/loop/attention.ts` (neu) | `attentionOf` aus `read-model.ts`, unverändert, exportiert |
| `src/loop/order-end.ts` (neu) | `orderEnd` (fertig / hängt / läuft), `hangingHash`, `buildOrderReport` |
| `src/loop/snapshot.ts` | `stuckSeen` aus `kv` |
| `src/loop/rules/order-end.ts` (neu) | Regel 2.11 |
| `src/loop/actions.ts`, `src/loop/plan.ts`, `src/loop/rules/claim.ts` | drei Aktionen, Regel in `RULES`, Claim auch aus `stuck` |
| `src/loop/execute.ts` | Handler `finish_order`, `order_stuck`, `order_active` |
| `src/loop/notify.messages.ts`, `src/loop/backlog-texts.ts` | Texte `done`, `stuck`, Kommentar |
| `src/loop/start.ts`, `src/loop/orders.ts`, `src/cli/commands/loop.ts` | Bericht im Vordergrund, `kv` bei `stop` räumen |
| `test/loop/engine.e2e.test.ts`, `src/loop/plan.property.test.ts` | E2E, Property |
| `ROADMAP.md` | Stand |

---

### Task 1: Spec-Präzisierungen

**Files:**
- Modify: `docs/proposals/backstube.md` §2.3.3, §2.9.1 (Kommentar `kv`), §2.9.3 Punkt 2.11

Präzisierungen, die der Code dieses Plans umsetzt; als Gegenwart formuliert, ohne »präzisiert gegenüber«:

- [ ] **Step 1: §2.3.3 »Hängt« nachziehen**
  - Offen-und-hängend ist ein Issue auch, wenn es nur auf Issues wartet (`depends_on`, `blocked_by` ohne `kind: decision`), die selbst hängen oder außerhalb des Umfangs liegen, ohne dass eine Rolle sie hält; Grund »wartet auf <IDs>«.
  - Ein Merge-Job auf `gated` ist Warten auf den Menschen; `pending` und `running` halten das Hängen auf.
  - Während ein Auftrag hängt, steht er auf `stuck`; sobald er nicht mehr hängt, wieder auf `active`. Der Dispatch zieht aus beiden.
  - `kv` `stuck_seen:<order>` hält den Hash der sortierten IDs der zuletzt gemeldeten Menge; er fällt mit dem Ende oder `stop` des Auftrags weg.
- [ ] **Step 2: §2.3.3 »Abschluss« nachziehen**
  - Reihenfolge: `sprint close`, dann in einer Transaktion `orders.state = done` mit `ended_at` und Bericht im Journal, dann Kommentar (Issue-Auftrag) und Meldung `done`. Ein Absturz vor der Transaktion wiederholt den Abschluss; danach gehen Kommentar und Meldung höchstens einmal hinaus.
  - Bericht: je Repo die Issues mit dem `new_sha` ihres jüngsten gemergten Jobs (`issue` oder `docs`), erledigte Issues ohne Commit gesondert, `cancelled` und `rejected` gesondert; Rückfragen sind Issues mit `kind: decision` und `backstube.asked_by` auf ein Issue im Umfang, sie stehen nur als Zahl im Bericht; `predecided` ist die Summe von `backstube.predecided` im Umfang; Dauer von `orders.created_at` bis zum Abschluss.
  - »Fertig« verlangt zusätzlich: kein Run auf `running` und kein offener Merge-Job für ein Issue im Umfang.
- [ ] **Step 3: Commit**

```bash
git add docs/proposals/backstube.md
git commit -m "docs(loop): Ende eines Auftrags präzisiert nach backstube.md §2.3.3"
```

---

### Task 2: `orderEnd` — fertig, hängt, läuft

**Files:**
- Create: `src/loop/attention.ts`, `src/loop/order-end.ts`, `src/loop/order-end.test.ts`
- Modify: `src/loop/read-model.ts` (importiert `attentionOf` statt es zu definieren)

**Interfaces:**
- Produces:
  - `attentionOf(issue: Issue, all: Map<string, Issue>, gates: ReadonlySet<string>): LoopState['attention']` (unverändert verschoben)
  - `type HangKind = Exclude<AttentionKind, 'stalled'> | 'skip' | 'assigned' | 'waiting'`
  - `type Hanging = { issue: string; title: string; kind: HangKind; reason: string }`
  - `type OrderEnd = { kind: 'finished' } | { kind: 'stuck'; hanging: Hanging[] } | { kind: 'running' }`
  - `orderEnd(s: LoopSnapshot, cfg: LoopConfig, touched: ReadonlySet<string>, order: number): OrderEnd`
  - `hangingHash(hanging: readonly Hanging[]): string` — sha256 hex über die sortierten Issue-IDs, durch `\n` getrennt

- [ ] **Step 1: `attentionOf` verschieben**, `read-model.test.ts` muss unverändert grün bleiben: `npx vitest run src/loop/read-model.test.ts`.

- [ ] **Step 2: Tabellentest `order-end.test.ts`** mit den Helfern aus `test/helpers/loop-arbitraries.ts` (`snapshot`, `issue`, `held`, `decision`, `run`, `mergeJob`, `planConfig`). Fälle → erwartetes `kind` (und bei `stuck` die `[issue, kind]`-Paare):

| Fall | Erwartet |
| --- | --- |
| alle Issues `done`/`cancelled`/`rejected`, keine Runs, keine Jobs | `finished` |
| leerer Umfang (`orderIssues: { 1: [] }`) | `finished` |
| alle `done`, aber `run(A)` auf `running` mit lebender Session | `running` |
| alle `done`, aber `mergeJob(1, A, 'pending')` | `running` |
| ein Issue `todo` ohne Hindernis | `running` |
| A `on_hold` | `stuck` `[A, on_hold]` |
| A mit `bs: { skip: true }` | `stuck` `[A, skip]` |
| A `in_progress`, `assignee: 'spw'` | `stuck` `[A, assigned]` |
| A `blocked` auf `decision(D, A)` | `stuck` `[A, decision]` |
| A `blocked` auf Eskalation (Entscheidung von `backstube` ohne `asked_by`) | `stuck` `[A, escalated]` |
| A `blocked` auf Freigabe, `mergeJob(1, A, 'gated')` | `stuck` `[A, merge_approval]` |
| A `on_hold`, B `todo` mit `depends_on: [A]` | `stuck` `[A, on_hold], [B, waiting]` |
| B `todo` mit `depends_on: [X]`, X außerhalb des Umfangs, `todo`, ohne Assignee | `stuck` `[B, waiting]` |
| B `todo` mit `depends_on: [X]`, X außerhalb des Umfangs, gehalten von `bs-w1` | `running` |
| A `on_hold`, B `held` mit lebender Session | `running` |
| A `on_hold`, aber `touched` enthält A | `running` |
| A `held` mit `status: 'stalled'` und Restbudget | `running` |

- [ ] **Step 3: Test ausführen**, erwartet FAIL (`orderEnd` fehlt): `npx vitest run src/loop/order-end.test.ts`

- [ ] **Step 4: `orderEnd` implementieren.** Offen ist, was nicht `done`/`cancelled`/`rejected` ist. Sessions über `hasSession` aus `rules/shared.ts`, Jobs über `OPEN_JOB` ohne `gated`. Rollen: `roles(cfg)` plus `backstube`. Gründe in dieser Reihenfolge, der erste gewinnt: `attentionOf` ohne `stalled` (mit `all` = `s.issues` ∪ `s.blockers`, `gates` = IDs aus `s.gates.values()`), `skip`, `assigned`; danach `waiting` als Fixpunkt über die übrigen offenen Issues: Ein Issue hängt, wenn jedes seiner offenen Ziele aus `depends_on` und `blocked_by` (ohne `kind: decision`) schon hängt oder außerhalb des Umfangs liegt und von keiner Rolle gehalten wird (`isHeld`). Bleibt danach ein offenes Issue ohne Grund, ist der Auftrag `running`. `reason` ist ein fester englischer Datentext wie bei `attention` (`Waiting for bck-x, bck-y`, `Skipped by backstube.skip`, `Assigned to <handle>`).

- [ ] **Step 5: Tests grün:** `npx vitest run src/loop/order-end.test.ts src/loop/read-model.test.ts`

- [ ] **Step 6: Commit** `feat(loop): fertig und hängt je Auftrag nach backstube.md §2.3.3`

---

### Task 3: Regel 2.11 im Planer

**Files:**
- Create: `src/loop/rules/order-end.ts`
- Modify: `src/loop/actions.ts`, `src/loop/plan.ts`, `src/loop/rules/claim.ts`, `src/loop/snapshot.ts`, `test/helpers/loop-arbitraries.ts` (`stuckSeen` im `SnapInput`), `src/loop/plan.test.ts`

**Interfaces:**
- Consumes: `orderEnd`, `hangingHash`, `Hanging` (Task 2)
- Produces (Varianten von `Action`, alle `rule: '2.11'`, ohne `issue`):
  - `{ kind: 'finish_order'; order: number; scope: string[] }`
  - `{ kind: 'order_stuck'; order: number; hanging: Hanging[]; hash: string; notify: boolean }`
  - `{ kind: 'order_active'; order: number }`
  - `LoopSnapshot.stuckSeen: Map<number, string>` aus `kv` `stuck_seen:<order>`; Konstante `STUCK_SEEN_PREFIX = 'stuck_seen:'` in `snapshot.ts`

- [ ] **Step 1: Tests in `plan.test.ts`, `describe('2.11 end of an order')`:**
  - `finished` → genau `{ rule: '2.11', kind: 'finish_order', order: 1, scope: [A, B] }`.
  - `stuck`, `stuckSeen` leer → `order_stuck` mit `notify: true` und `hash === hangingHash(hanging)`.
  - `stuck`, `stuckSeen.get(1)` gleich dem Hash, Auftrag schon `stuck` → keine Aktion.
  - `stuck`, gleicher Hash, Auftrag noch `active` (Neustart nach Absturz) → `order_stuck` mit `notify: false`.
  - `stuck` mit anderer Menge als gemeldet → `order_stuck` mit `notify: true`.
  - Auftrag `stuck`, jetzt `running` → `order_active`.
  - Auftrag `stuck`, die Entscheidung ist beantwortet und A `todo` → im selben Tick `order_active` **und** ein `claim` mit `orders: [1]` (Review Focus 2).
  - Ein `stopped`- oder `done`-Auftrag steht nicht im Snapshot und bekommt nichts (`buildSnapshot` lädt nur `active`/`stuck`).
- [ ] **Step 2: FAIL prüfen:** `npx vitest run src/loop/plan.test.ts -t "2.11"`
- [ ] **Step 3: Implementieren.** Regel `orderEnd` in `rules/order-end.ts` je Auftrag aus `s.orders`, mit `p.touched`. In `RULES` nach `mergeAbandoned` (2.9/2.10) und vor `questions` (2.12) einsortieren, Kommentar über `RULES` anpassen. `afterBooking` listet die drei neuen Arten bei `return e`. Claim nimmt Aufträge mit `active` und `stuck` (Kommentar in `claim.ts` mit Grund: Ein hängender Auftrag hat nichts Bereites, aber eine Antwort im selben Tick soll sofort wirken).
- [ ] **Step 4: Grün:** `npx vitest run src/loop/plan.test.ts src/loop/plan.property.test.ts`
- [ ] **Step 5: Commit** `feat(loop): Regel 2.11 plant Abschluss und Hängen nach backstube.md §2.9.3`

---

### Task 4: Bericht und Texte

**Files:**
- Modify: `src/loop/order-end.ts`, `src/loop/order-end.test.ts`, `src/loop/notify.messages.ts`, `src/loop/backlog-texts.ts`, `src/loop/backlog-texts.test.ts`

**Interfaces:**
- Produces:
  - `type OrderReport = { order: number; kind: OrderKind; ref: string; repos: { repo: string; issues: { issue: string; title: string; commit: string }[] }[]; without_commit: { issue: string; title: string }[]; dropped: { issue: string; title: string; state: 'cancelled' | 'rejected' }[]; questions: number; predecided: number; duration_s: number; sprint_closed: boolean }`
  - `buildOrderReport(i: { order: OrderRow; scope: Issue[]; questions: Issue[]; jobs: MergeJobRow[]; sprintClosed: boolean; now: Date }): OrderReport`
  - `notifyText.done(r: OrderReport): string`, `notifyText.stuck(order: { kind: OrderKind; ref: string }, hanging: Hanging[]): string` (en + de)
  - `orderReportComment(r: OrderReport): string` (englisch, fest)

- [ ] **Step 1: Tests `buildOrderReport`:** zwei Repos, je Issue der `new_sha` des jüngsten `merged`-Jobs mit `new_sha` (ein früherer `merged`-Job desselben Issues zählt nicht); Doku-Job (`kind: 'docs'`) zählt als Commit des Parents; `done` ohne Job → `without_commit`; `cancelled` und `rejected` → `dropped`; Issues mit `props.kind === 'decision'` erscheinen in keiner Liste; `questions` zählt nur Entscheidungen mit `backstube.asked_by` aus dem Umfang; `predecided` summiert `backstube.predecided` (fehlend = 0); `duration_s` aus `created_at` bis `now`; Listen nach Issue-ID, Repos nach Name sortiert.
- [ ] **Step 2: Tests Texte:** `notifyText.done` nennt Auftrag, Zahl der Issues je Repo samt Kurz-SHA (7 Zeichen), Abgebrochene, Rückfragen, vorab entschiedene Fragen, Dauer; `stuck` listet je Issue `id »title« (reason)`. Je ein Fall unter `setLocale('en')` und unter `de`. `orderReportComment` als Golden-String.
- [ ] **Step 3: FAIL prüfen, implementieren, grün:** `npx vitest run src/loop/order-end.test.ts src/loop/backlog-texts.test.ts src/loop/notify.test.ts`
- [ ] **Step 4: Commit** `feat(loop): Bericht und Meldungen zum Ende eines Auftrags nach backstube.md §2.3.3`

---

### Task 5: Executor

**Files:**
- Modify: `src/loop/execute.ts`, `src/loop/execute.test.ts`, `src/loop/engine.ts` (`EngineInput.onReport?`)

**Interfaces:**
- Consumes: Aktionen aus Task 3, `buildOrderReport`, Texte aus Task 4, `closeSprint` (`src/services/sprints.ts`), `addComment` (`src/services/comments.ts`), `setOrderState`, `kvSet`, `kvDelete` (`db/tables.ts`)
- Produces: `EngineDeps.onReport?: (r: OrderReport) => void`; das Journal von `finish_order` trägt `{ report }` als Ergebnis.

- [ ] **Step 1: Tests in `execute.test.ts`:**
  - Sprint-Auftrag mit `close: 1` → Sprint im Backlog `closed: true`, geschrieben von `backstube`; Auftrag `done` mit `ended_at`; `stuck_seen:1` weg; Notifier bekam genau eine Meldung `done` mit `order: 1`; `onReport` einmal aufgerufen.
  - `close: 0` (`--no-close`) → Sprint bleibt offen, `sprint_closed: false`.
  - Projekt-Auftrag → kein `sprint close`, kein Kommentar.
  - Issue-Auftrag → Kommentar `orderReportComment` am Issue als `backstube`.
  - Absturz nach `sprint close` (Test-Hook wirft nach dem Write) → zweiter Lauf von `finish_order` schließt ab, genau eine Meldung, genau ein Bericht (Review Focus 1).
  - Notifier wirft → Auftrag trotzdem `done`, Aktion `succeeded`.
  - `order_stuck` mit `notify: true` → Auftrag `stuck`, `stuck_seen:1 = hash`, eine Meldung `stuck`; mit `notify: false` → Zustand gleich, keine Meldung.
  - `order_active` → Auftrag `active`, `stuck_seen` bleibt.
- [ ] **Step 2: FAIL prüfen:** `npx vitest run src/loop/execute.test.ts -t "order"`
- [ ] **Step 3: Implementieren** in dieser Reihenfolge (Task 1, Step 2): `closeSprint` als `backstube` bei `kind === 'sprint' && close === 1`; Issues des Umfangs und die Rückfragen (`listIssues` als `backstube` mit `hasProps: ['backstube.asked_by']`, alle States) lesen; Bericht bauen; in einer Transaktion `setOrderState(done, now)` und `kvDelete(stuck_seen:<id>)`; dann Kommentar (nur Issue-Auftrag), `tell(done)`, `onReport`. Ist der Auftrag bei Beginn nicht mehr `active`/`stuck` → `Skipped`.
- [ ] **Step 4: Grün:** `npx vitest run src/loop/execute.test.ts`
- [ ] **Step 5: Commit** `feat(loop): Abschluss und Meldung stuck im Executor nach backstube.md §2.3.3`

---

### Task 6: `start` im Vordergrund und `stop`

**Files:**
- Modify: `src/loop/start.ts` (+ `.messages.ts`), `src/loop/orders.ts`, `src/cli/commands/loop.ts`, `src/loop/start.test.ts`, `src/loop/orders.test.ts`

**Interfaces:**
- Consumes: `EngineDeps.onReport` (Task 5)
- Produces: `StartUi.showReport(r: OrderReport): void`

- [ ] **Step 1: Tests:**
  - `start` im Vordergrund mit Fake-Runtime auf einen Sprint aus einem `direct`-Issue → `showReport` genau einmal, danach endet `start`; im Text-Modus steht `notifyText.done` auf stdout, mit `--format json` ein Objekt `report` (snake_case wie `OrderReport`).
  - Ein Auftrag `stuck` hält den Vordergrund offen (`foregroundDone` bleibt `false`), bis Ctrl-C (`signal`).
  - `stop` auf einen hängenden Auftrag → `stopped`, `stuck_seen:<id>` weg.
- [ ] **Step 2: FAIL prüfen, implementieren, grün:** `npx vitest run src/loop/start.test.ts src/loop/orders.test.ts`
- [ ] **Step 3: Commit** `feat(loop): start gibt den Bericht aus, bevor er endet, nach backstube.md §2.3.1`

---

### Task 7: E2E, Property, Docs

**Files:**
- Modify: `test/loop/engine.e2e.test.ts`, `src/loop/plan.property.test.ts`, `docs/proposals/backstube.md` (Status, §6), `ROADMAP.md`, `docs/proposals/backe.md` §2.26 (Budget des E2E-Szenarios, falls es steigt)

- [ ] **Step 1: E2E** »a sprint runs to the notice done and is closed«: zwei `direct`-Issues, eines `depends_on` dem anderen, Fake-Runtime; erwartet: beide `done` mit Commit im Ziel-Branch, Sprint `closed: true`, eine Meldung `done` über ein Notify-Kommando, das in eine Datei schreibt, Auftrag `done`. Zweites Szenario »a stuck sprint is notified once«: ein Issue `on_hold`, zehn Ticks → genau eine Meldung `stuck`; danach `on_hold` → `todo` von Hand → Auftrag wieder `active`, Issue läuft bis `done`, Meldung `done`.
- [ ] **Step 2: Property** in `plan.property.test.ts`: Für beliebige Snapshots plant Regel 2.11 `finish_order` nur, wenn kein Issue im Umfang offen ist und kein Run und kein offener Merge-Job dazu läuft; `order_stuck` nie, wenn im selben Tick ein `start_phase`, `claim` oder `start_job` für ein Issue des Auftrags geplant ist.
- [ ] **Step 3: Volle Prüfung:** `npm run lint && npm test` — erwartet grün, Coverage für `src/loop/**` ≥ 90/90. Prozessbudget-Test des Backstube-Szenarios (`backe.md` §2.26): steigt die Zahl durch `sprint close`, das Budget in `backe.md` §2.26 und im Test auf den Ist-Wert setzen und im Commit nennen.
- [ ] **Step 4: Docs:** Kopf von `backstube.md`: Modul 7 gebaut (Regel 2.11, Bericht, `sprint close`, Meldungen `done` und `stuck`); »Offen sind« ohne Modul 7. `ROADMAP.md` »Stand«: Module 1–7 gebaut, als Nächstes die Abnahme nach BS §6. Danach Konsolidieren anbieten (Gesamtplan, letzter Absatz), nicht ungefragt starten.
- [ ] **Step 5: Commit** `test(loop): Sprint bis done und Hängen einmal gemeldet nach backstube.md §2.3.3`
