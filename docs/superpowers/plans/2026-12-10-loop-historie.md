# Loop-Historie Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Der Tab Loop zeigt je Schicht (UUID) einen Graphen, der nichts verliert, an jedem Issue seinen Verlauf in Durchgängen und Schritten, und Start, Merge und Entscheidungen als eigene Knotenformen.

**Architecture:** Die Engine schreibt je Tick eine Schicht und ihre Mitglieder in zwei neue Tabellen von `state.db`; sie liest sie nie für Entscheidungen. Das Lesemodell liefert Schicht, Mitglieder und Merge-Jobs; eine reine Funktion in `src/loop/` leitet aus Läufen und Merge-Jobs den Verlauf ab; der Client nutzt sie, das CLI kann es später. Die Graph-Fläche behält die Ansicht bei wachsender Struktur und lernt Knotenarten mit eigener Größe.

**Tech Stack:** TypeScript, `node:sqlite`, vitest, React, `@xyflow/react`, `@dagrejs/dagre`, `@spearwolf/signalize`, Tailwind.

**Spec:** `docs/superpowers/specs/2026-12-10-loop-historie-design.md`. Abschnitte der Spec sind unten als »Spec §n« zitiert.

## Global Constraints

- SQL steht nur in `src/loop/db/`; die UI liest `state.db` nur über das Lesemodell (`docs/adr/003-…`).
- Planer und Regeln (`planTick`, `src/loop/rules/`) bekommen die Schicht-Tabellen nie zu sehen.
- `src/loop/read-model-types.ts` und `src/loop/course.ts` bleiben ohne Importe mit `node:`; `web/` importiert sie über `@backe/loop/…`.
- Neue Texte englisch und deutsch im jeweiligen `*.messages.ts`; Testnamen englisch wie im Bestand.
- Tests ohne Timing: gesetzte Uhr (`now`), Fake Timers; keine Wartezeiten, keine Last auf der Maschine.
- Code, Tests und Commits schreiben `backstube.md §…` bzw. `ui.md §…`, nie die Kürzel BS/UI; keine Laufnummern aus Reviews.
- Jede Aufgabe führt ihr Proposal im selben Commit nach (genannt je Aufgabe); ADRs bleiben unberührt.
- Der Graph-Chunk bleibt eigener Chunk: nichts außerhalb von `web/src/components/loop/LoopGraph.tsx` und `web/src/components/deps/` importiert `@xyflow/react` statisch.
- Einzeltest: `pnpm vitest run <datei>`; vor jedem Abschnittsende `pnpm run lint && pnpm test && pnpm run build`.
- Commits: `feat(loop): …` / `feat(ui): …` mit Abschnittsbezug in Klammern, wie im Log; gearbeitet wird auf einem Branch, nicht auf `main`.

## Review Focus

1. **Mitglied fehlt im Backlog** (gelöschtes Issue): Knoten nur mit ID, keine Nummer, kein Absturz in Graph, Liste, Schnellansicht. Test in Aufgabe 6.
2. **`/loop/<uuid>` und die UUID gibt es nicht (mehr)**, etwa nach ersetzter `state.db`: Hinweis mit Link zur aktuellen Schicht statt leerer Seite. Tests in Aufgabe 4 (`not_found`) und 7 (Ansicht).
3. **Gleiche Zeitstempel**: zwei Läufe mit gleichem `started_at`, zwei Mitglieder mit gleichem `settled_at` (derselbe Tick): Reihenfolge und Nummern sind stabil, Gleichstand bricht die ID. Tests in Aufgabe 6 und 11.
4. **Läufe ohne bekannten Workflow** (Issue ohne Eintrag in `workflows`, Phase außerhalb der Liste): Der Verlauf zeigt die Schritte in Zeitfolge in einem Durchgang, statt je Schritt einen neuen zu eröffnen. Test in Aufgabe 11.
5. **Mehr als 150 Mitglieder**: Sammelknoten zählt richtig, Start- und Merge-Kanten zeigen nur auf Knoten im Bild, kein Merge-Kreis ohne sein Issue. Tests in Aufgabe 6 und 15.

---

# Abschnitt 1: Schicht und Historie (Spec §4, §5)

### Task 1: Schema-Version 3 und Tabellenzugriff

**Files:**
- Modify: `src/loop/db/schema.ts` (`SCHEMA_VERSION = 3`, dritte Migration)
- Modify: `src/loop/db/tables.ts` (Zeilentypen und Funktionen)
- Modify: `src/loop/db/open.ts` (`hasShiftTables`)
- Test: `src/loop/db/tables.test.ts`, `src/loop/db/open.test.ts`
- Proposal: `docs/proposals/backstube.md` §2.9.1 (DDL der Version 3, Absatz zur Schicht)

**Interfaces:**
- Produces:
  ```ts
  export type ShiftRow = { id: string; started_at: string; ended_at: string | null };
  export type ShiftIssueRow = { shift_id: string; issue_id: string; seen_at: string; settled_at: string | null };
  export function insertShift(db: DatabaseSync, id: string, startedAt: string): ShiftRow;
  export function openShift(db: DatabaseSync): ShiftRow | undefined;        // ended_at IS NULL
  export function getShift(db: DatabaseSync, id: string): ShiftRow | undefined;
  export function listShifts(db: DatabaseSync): ShiftRow[];                 // neueste zuerst
  export function endShift(db: DatabaseSync, id: string, endedAt: string): void;
  export function insertShiftIssue(db: DatabaseSync, shiftId: string, issueId: string, seenAt: string): boolean; // false: war schon Mitglied
  export function setShiftIssueSettled(db: DatabaseSync, shiftId: string, issueId: string, settledAt: string | null): void;
  export function listShiftIssues(db: DatabaseSync, shiftId: string): ShiftIssueRow[]; // nach seen_at, issue_id
  // open.ts
  export function hasShiftTables(db: DatabaseSync): boolean;
  ```

- [ ] **Step 1: Failing Tests schreiben**

```ts
// tables.test.ts
test('at most one shift is open', () => {
  insertShift(db, 'a', T0);
  expect(() => insertShift(db, 'b', T1)).toThrow();
  endShift(db, 'a', T1);
  insertShift(db, 'b', T1);
  expect(openShift(db)?.id).toBe('b');
  expect(listShifts(db).map((s) => s.id)).toEqual(['b', 'a']);
});

test('a shift issue is inserted once and keeps its first seen_at', () => {
  insertShift(db, 'a', T0);
  expect(insertShiftIssue(db, 'a', 'bk-1', T0)).toBe(true);
  expect(insertShiftIssue(db, 'a', 'bk-1', T1)).toBe(false);
  setShiftIssueSettled(db, 'a', 'bk-1', T1);
  expect(listShiftIssues(db, 'a')).toEqual([
    { shift_id: 'a', issue_id: 'bk-1', seen_at: T0, settled_at: T1 },
  ]);
  setShiftIssueSettled(db, 'a', 'bk-1', null);
  expect(listShiftIssues(db, 'a')[0]?.settled_at).toBeNull();
});

// open.test.ts
test('a state.db on version 2 migrates to 3 and keeps its rows', …); // nach dem Muster des vorhandenen 1→2-Tests
test('hasShiftTables is false on a version-2 file opened read-only', …);
```

- [ ] **Step 2: Fehlschlag prüfen** — `pnpm vitest run src/loop/db/tables.test.ts src/loop/db/open.test.ts`, erwartet: `insertShift is not a function` bzw. Version 2.

- [ ] **Step 3: Migration und Funktionen schreiben**

Das DDL, wörtlich (Index 2 in `MIGRATIONS`):

```sql
CREATE TABLE shifts (             -- eine Zeile je Schicht (§2.9.1); höchstens eine offen
  id          TEXT PRIMARY KEY,   -- UUID
  started_at  TEXT NOT NULL,
  ended_at    TEXT                -- NULL: offen
);
CREATE UNIQUE INDEX shifts_open ON shifts ((1)) WHERE ended_at IS NULL;

CREATE TABLE shift_issues (       -- Issues, die in der Schicht offen im Bereich standen
  shift_id    TEXT NOT NULL REFERENCES shifts(id),
  issue_id    TEXT NOT NULL,
  seen_at     TEXT NOT NULL,      -- Tick, in dem das Issue zuerst offen im Bereich stand
  settled_at  TEXT,               -- Tick, in dem es zuerst erledigt gesehen wurde
  PRIMARY KEY (shift_id, issue_id)
);
```

`insertShiftIssue` ist `INSERT OR IGNORE` und meldet `changes > 0`. `hasShiftTables` fragt `sqlite_master` wie das vorhandene `hasKvTable`.

- [ ] **Step 4: Tests grün** — derselbe Befehl, erwartet PASS.
- [ ] **Step 5: Commit** — `feat(loop): Schema 3 mit Schichten und ihren Mitgliedern (backstube.md §2.9.1)`

### Task 2: Schicht führen (`src/loop/shift.ts`)

**Files:**
- Create: `src/loop/shift.ts`
- Test: `src/loop/shift.test.ts`

**Interfaces:**
- Consumes: Funktionen aus Task 1; `listOrders`, `listRuns`, `listMergeJobs`, `LIVE_ORDER` aus `db/tables.ts`; `isSettled` aus `src/core/state.ts`.
- Produces:
  ```ts
  /** Ein Auftrag active|stuck oder ein Run oder Merge-Job auf running. */
  export function hasWork(db: DatabaseSync): boolean;
  /** Tick-Anfang: öffnet bei Arbeit eine Schicht, nimmt offene Issues auf, führt settled_at nach. */
  export function recordShift(
    db: DatabaseSync,
    issues: ReadonlyMap<string, { state: string }>,
    now: Date,
    newId?: () => string, // Default crypto.randomUUID
  ): void;
  /** Tick-Ende und `stop`: schließt die offene Schicht, wenn hasWork falsch ist. */
  export function closeShiftIfIdle(db: DatabaseSync, now: Date): void;
  ```

- [ ] **Step 1: Failing Tests schreiben** (In-Memory-DB über `openMemoryStateDb`, Aufträge mit `insertOrder` wie in `orders.test.ts`)

```ts
const issues = (o: Record<string, string>) => new Map(Object.entries(o).map(([id, state]) => [id, { state }]));

test('without work no shift opens', () => {
  recordShift(db, issues({ 'bk-1': 'todo' }), at(0), () => 'u1');
  expect(openShift(db)).toBeUndefined();
});

test('with a live order a shift opens and takes only open issues', () => {
  order('sprint', 'w50');
  recordShift(db, issues({ 'bk-1': 'todo', 'bk-2': 'done' }), at(0), () => 'u1');
  expect(openShift(db)).toEqual({ id: 'u1', started_at: iso(0), ended_at: null });
  expect(listShiftIssues(db, 'u1').map((r) => r.issue_id)).toEqual(['bk-1']);
});

test('settled_at is set when a member settles and cleared when it reopens', () => {
  order('sprint', 'w50');
  recordShift(db, issues({ 'bk-1': 'todo' }), at(0), () => 'u1');
  recordShift(db, issues({ 'bk-1': 'done' }), at(1));
  expect(listShiftIssues(db, 'u1')[0]?.settled_at).toBe(iso(1));
  recordShift(db, issues({ 'bk-1': 'done' }), at(2));
  expect(listShiftIssues(db, 'u1')[0]?.settled_at).toBe(iso(1)); // erste Beobachtung bleibt
  recordShift(db, issues({ 'bk-1': 'in_progress' }), at(3));
  expect(listShiftIssues(db, 'u1')[0]?.settled_at).toBeNull();
});

test('a member that left the scope stays a member', () => {
  order('sprint', 'w50');
  recordShift(db, issues({ 'bk-1': 'todo' }), at(0), () => 'u1');
  recordShift(db, issues({}), at(1));
  expect(listShiftIssues(db, 'u1')).toHaveLength(1);
});

test('an unchanged tick writes nothing', () => {
  order('sprint', 'w50');
  recordShift(db, issues({ 'bk-1': 'todo' }), at(0), () => 'u1');
  const before = changes(db); // SELECT total_changes()
  recordShift(db, issues({ 'bk-1': 'todo' }), at(1));
  closeShiftIfIdle(db, at(1));
  expect(changes(db)).toBe(before);
});

test('closeShiftIfIdle closes once no order is live and nothing runs', () => {
  const o = order('sprint', 'w50');
  recordShift(db, issues({ 'bk-1': 'todo' }), at(0), () => 'u1');
  closeShiftIfIdle(db, at(1));
  expect(openShift(db)?.id).toBe('u1');           // Auftrag noch active
  setOrderState(db, o.id, 'stuck', undefined, LIVE_ORDER);
  closeShiftIfIdle(db, at(2));
  expect(openShift(db)?.id).toBe('u1');           // stuck hält offen
  setOrderState(db, o.id, 'done', iso(3), LIVE_ORDER);
  closeShiftIfIdle(db, at(3));
  expect(getShift(db, 'u1')?.ended_at).toBe(iso(3));
});

test('a running run or merge job keeps the shift open without an order', …); // je ein Fall
```

- [ ] **Step 2: Fehlschlag prüfen** — `pnpm vitest run src/loop/shift.test.ts`, erwartet: Modul fehlt.
- [ ] **Step 3: `shift.ts` schreiben.** Beide Funktionen laufen in `BEGIN IMMEDIATE … COMMIT`; `recordShift` vergleicht gegen `listShiftIssues` und schreibt nur Unterschiede. Mitglieder, die in `issues` fehlen, bleiben unberührt.
- [ ] **Step 4: Tests grün.**
- [ ] **Step 5: Commit** — `feat(loop): Schicht öffnen, Mitglieder führen, bei Leerlauf schließen (backstube.md §2.9.3)`

### Task 3: Schicht im Tick, im Vordergrund und bei `stop`

**Files:**
- Modify: `src/loop/engine.ts` (`runTick`, um Zeile 353)
- Modify: `src/loop/start.ts` (`foregroundDone` um Zeile 343, `stopOrder` um Zeile 573)
- Test: `src/loop/engine.test.ts`, `src/loop/start.test.ts`
- Proposal: `docs/proposals/backstube.md` §2.9.3 (zwei Stellen im Tick), §2.3.1 (Ende im Vordergrund und `stop` schließen die Schicht), neuer Punkt in §3 »Schicht als Einheit der Historie« mit den verworfenen Wegen aus Spec §3

**Interfaces:**
- Consumes: `hasWork`, `recordShift`, `closeShiftIfIdle` aus Task 2.
- Produces: keine neuen Namen. `foregroundDone(db)` ist danach `!hasWork(db)`.

- [ ] **Step 1: Failing Tests schreiben**

```ts
// engine.test.ts
describe('shift', () => {
  test('the first tick with a live order opens a shift and records the open issue', async () => {
    const id = await heldIssue();
    insertOrder(f.db, { kind: 'issue', ref: id }); // Felder wie in `orders.test.ts`
    const engine = await start();
    await engine.tick();
    const shift = openShift(engine.deps.db);
    expect(shift?.started_at).toBe(now().toISOString());
    expect(listShiftIssues(engine.deps.db, shift!.id).map((r) => r.issue_id)).toContain(id);
  });

  test('a restart of the engine continues the open shift', async () => {
    …tick, stop(engine), advance(60_000), start(), tick…
    expect(listShifts(second.deps.db)).toHaveLength(1);
  });

  test('the tick that finishes the last order closes the shift', async () => {
    …Auftrag, dessen einziges Issue erledigt ist; ein Tick…
    expect(openShift(engine.deps.db)).toBeUndefined();
    expect(listShifts(engine.deps.db)[0]?.ended_at).toBe(now().toISOString());
  });
});

// start.test.ts
test('stop without a running instance closes the shift when nothing is left', async () => {
  …Schicht offen, ein Auftrag active, keine Instanz…
  await stopOrder({ … });
  expect(openShift(db)).toBeUndefined();
});
test('foreground start ends with the shift closed', …); // am vorhandenen Vordergrund-Test
```

- [ ] **Step 2: Fehlschlag prüfen** — `pnpm vitest run src/loop/engine.test.ts src/loop/start.test.ts`.
- [ ] **Step 3: Einbauen.** In `runTick`: `recordShift(deps.db, built.issues, deps.now())` direkt nach `buildSnapshot`, `closeShiftIfIdle(deps.db, deps.now())` nach `kvSet(deps.db, 'last_tick', …)`. In `stopOrder`: nach `withdrawOrder` `closeShiftIfIdle(db, new Date())`. `planTick` bekommt nichts Neues.
- [ ] **Step 4: Tests grün; dazu `pnpm vitest run src/loop/plan.test.ts src/loop/plan.property.test.ts`** (unverändert grün).
- [ ] **Step 5: Commit** — `feat(loop): Tick führt die Schicht, Vordergrund und stop schließen sie (backstube.md §2.9.3, §2.3.1)`

### Task 4: Lesemodell mit `shift` und `shifts`

**Files:**
- Modify: `src/loop/read-model-types.ts`, `src/loop/read-model.ts`
- Create: `src/loop/read-model.messages.ts` (falls es die Datei nicht gibt; sonst ergänzen)
- Test: `src/loop/read-model.test.ts`
- Proposal: `docs/proposals/backstube.md` §2.14 (Felder, Regel für `runs`/`rounds`/`issue_workflows`, Datenbank der Version 2)

**Interfaces:**
- Consumes: Task 1.
- Produces:
  ```ts
  // read-model-types.ts, in LoopState
  shift?: { id: string; started_at: string; ended_at?: string;
            issues: { id: string; seen_at: string; settled_at?: string }[] };
  shifts: { id: string; started_at: string; ended_at?: string; issues: number; orders: number[] }[];
  // read-model.ts
  export type ReadModelInput = { …; /** Schicht statt der offenen bzw. jüngsten. */ shift?: string };
  ```
  `shifts[].orders`: IDs der Aufträge mit `created_at <= (shift.ended_at ?? ∞)` und `(order.ended_at ?? ∞) >= shift.started_at`.

- [ ] **Step 1: Failing Tests schreiben**

```ts
test('shift is the open shift with its members; shifts lists newest first with their orders', …
  expect(state.shift).toEqual({ id: 'u2', started_at: T2, issues: [{ id, seen_at: T2 }] });
  expect(state.shifts).toEqual([
    { id: 'u2', started_at: T2, issues: 1, orders: [order2.id] },
    { id: 'u1', started_at: T0, ended_at: T1, issues: 0, orders: [order1.id] },
  ]);
);
test('without an open shift, shift is the latest ended one', …);
test('runs, rounds and issue_workflows keep covering a settled member after its order is done', …
  // Auftrag done, Issue done und Mitglied: state.scope enthält es nicht, state.runs schon
);
test('input.shift returns that shift with its runs; an unknown id is not_found', …
  await expect(readLoopState({ …, shift: 'nope' })).rejects.toMatchObject({ code: 'not_found' });
);
test('a member that no longer exists in the backlog stays in shift.issues', …);
test('a state.db on version 2 yields shifts: [] and no shift', …); // Datei von Hand auf Version 2 bauen wie in open.test.ts
```

- [ ] **Step 2: Fehlschlag prüfen** — `pnpm vitest run src/loop/read-model.test.ts`.
- [ ] **Step 3: Lesemodell erweitern.** Die Menge für `runs`, `rounds`, `issue_workflows` ist `scope ∪ Mitglieder von shift` (für `issue_workflows` nur IDs, die im Backlog stehen). `hasShiftTables(db) === false` verhält sich wie »keine Schicht«. Fehlertext `unknownShift(id)` en/de.
- [ ] **Step 4: Tests grün.**
- [ ] **Step 5: Commit** — `feat(loop): Lesemodell trägt Schicht und Schichtenliste (backstube.md §2.14)`

### Task 5: `GET …/loop?shift=` und Zeile in `backe loop status`

**Files:**
- Modify: `src/ui/routes.ts` (um Zeile 84), `src/ui/loop-api.ts` (`sendLoop`), `src/cli/commands/loop.ts` (`statusText`), `src/cli/commands/loop.messages.ts`
- Test: `src/ui/routes.test.ts`, der vorhandene Test der Loop-Endpunkte, `src/cli/commands/loop.test.ts`
- Proposal: `docs/proposals/ui.md` §2.3.1, `docs/proposals/backstube.md` §2.13

**Interfaces:**
- Consumes: `ReadModelInput.shift` aus Task 4.
- Produces: `ReadRoute` `{ kind: 'loop'; backlog: string; shift?: string }`; `sendLoop(res, ctx, snapshot?, shift?)`.

- [ ] **Step 1: Failing Tests schreiben**

```ts
expect(readRoute('GET', url('/api/b/main/loop?shift=u1'))).toEqual({ kind: 'loop', backlog: 'main', shift: 'u1' });
expect(readRoute('GET', url('/api/b/main/loop'))).toEqual({ kind: 'loop', backlog: 'main' });
// Endpunkt: unbekannte Schicht → 404 mit code not_found
// CLI, Text: enthält `shift: u1, since 2026-06-01T10:00:00.000Z` bzw. `…, ended <iso>`; de: `Schicht: …, seit …` / `beendet …`
// CLI, --format json: state.shift.id und state.shifts vorhanden
```

- [ ] **Step 2: Fehlschlag prüfen.** — die drei Testdateien.
- [ ] **Step 3: Einbauen.** `sendLoop` reicht `shift` an `readLoopState` durch; sonst ändert sich an ihm nichts. Die Status-Zeile steht in `head` nach der Instanz, fehlt ohne Schicht.
- [ ] **Step 4: Tests grün.**
- [ ] **Step 5: Commit** — `feat(ui): Loop-Zustand einer Schicht abrufen, loop status nennt die Schicht (ui.md §2.3.1, backstube.md §2.13)`

### Task 6: Client-Modell: Mitglieder bleiben im Bild

**Files:**
- Modify: `web/src/data/loop-store.ts` (Signale `shift`, `shifts`; `toJson`; `apply`)
- Modify: `web/src/app/loop-model.ts` (`scopeIds`, `pick`, `loopNode`, `loopRows`, `sortLoopRows`)
- Modify: `web/src/test/loop-fixtures.ts`
- Test: `web/src/app/loop-model.test.ts`, `web/src/data/loop-store.test.ts`

**Interfaces:**
- Consumes: `LoopState['shift']`, `['shifts']` aus Task 4.
- Produces:
  ```ts
  export type LoopScopeOpts = { order?: number; activeOnly: boolean; me: string | null;
    /** Nur die Mitglieder von `loop.shift` (eine per UUID gewählte Schicht). */ pinned?: boolean };
  // an LoopNode
  /** Kein Mitglied: erledigte direkte Voraussetzung eines Mitglieds. */ context: boolean;
  /** Erledigt: State aus dem Store, Zeit und Nummer aus der Mitgliedschaft. */
  settled?: { state: string; at?: string; seq?: number };
  // an LoopRow
  settledAt?: string; seq?: number;
  export type LoopSortKey = 'id' | 'title' | 'phase' | 'status' | 'slot' | 'round' | 'settled';
  ```

Regeln (Spec §5.4): Mit `loop.shift` sind im Bild die Mitglieder, ohne `pinned` zusätzlich die offenen IDs aus `scope`; mit `order` der Schnitt mit `orders[].issues`. Ohne `loop.shift` gilt die heutige Regel. Kontext sind erledigte direkte Voraussetzungen *irgendeines* Knotens im Bild, die kein Mitglied sind. Reihenfolge für die Grenze: offene wie heute, dann erledigte Mitglieder nach `settled_at` absteigend (ohne Zeit zuletzt, Gleichstand nach ID), dann Kontext. `seq` zählt über alle erledigten Mitglieder der Schicht mit `settled_at`, die keine Entscheidung sind, aufsteigend nach `settled_at`, Gleichstand nach ID, ab 1.

- [ ] **Step 1: Failing Tests schreiben**

```ts
const shift = (...issues: { id: string; settled_at?: string }[]) =>
  ({ id: 'u1', started_at: T(0), issues: issues.map((i) => ({ seen_at: T(0), ...i })) });

test('a settled member stays in the graph, numbered by settled_at', () => {
  const s = snapshot(testIssue(T1, { state: 'done' }), testIssue(T2, { state: 'done' }), testIssue(T3));
  const g = loopGraph(s, loop({ scope: [T3], shift: shift({ id: T1, settled_at: T(2) }, { id: T2, settled_at: T(1) }, { id: T3 }) }), opts);
  expect(g.nodes.map((n) => [n.id, n.settled?.seq])).toEqual([[T3, undefined], [T1, 2], [T2, 1]]);
});
test('equal settled_at breaks the tie by id', …);                       // Review Focus 3
test('a settled decision member has a time but no number', …);
test('a settled member without settled_at is settled without number and time', …);
test('a member missing from the store is a node with only its id', …);   // Review Focus 1
test('a settled prerequisite of a settled member stays as context without number', …);
test('default view adds open scope issues that are not members yet; pinned shows members only', …);
test('without a shift the graph is the open scope as before', …);
test('over the limit the oldest settled members go to the collective node', () => {
  // DEP_NODE_LIMIT + 5 Mitglieder, 10 offen: nodes enthält alle offenen, more === 5,
  // die fünf mit dem ältesten settled_at fehlen
});                                                                       // Review Focus 5
test('the order filter intersects with the members', …);
test('rows carry settledAt and seq; sorting by settled puts open rows last', …);
// loop-store.test.ts
test('apply keeps shift and shifts; toJson carries them', …);
```

- [ ] **Step 2: Fehlschlag prüfen** — `pnpm vitest run web/src/app/loop-model.test.ts web/src/data/loop-store.test.ts`.
- [ ] **Step 3: Store und Modell erweitern.** `node.faded` bleibt »erledigt«; `context` ist neu und unabhängig davon.
- [ ] **Step 4: Tests grün; `pnpm vitest run web/src`** (Bestand grün, `loop()`-Fixtures um `shifts: []` ergänzt).
- [ ] **Step 5: Commit** — `feat(ui): Graph und Liste zeigen alle Mitglieder der Schicht (ui.md §2.18)`

### Task 7: Route, Schicht-Auswahl, Marke

**Files:**
- Modify: `web/src/app/routes.ts`, `web/src/data/api.ts` (bzw. die Datei mit `loopState`), `web/src/data/loop-store.ts` (`fetchShift`)
- Modify: `web/src/views/LoopView.tsx`, `web/src/components/loop/StatusLine.tsx`, `web/src/views/loop.messages.ts`, `web/src/components/App.tsx` (Route → `shift`-Prop)
- Test: `web/src/app/routes.test.ts`, `web/src/views/LoopView.test.tsx`, `web/src/components/App-loop.test.tsx`
- Proposal: `docs/proposals/ui.md` §2.6 (Route), §2.18 (Auswahl, Marke, Standardansicht)

**Interfaces:**
- Consumes: Task 5 (`?shift=`), Task 6 (`pinned`).
- Produces:
  ```ts
  // routes.ts
  | { kind: 'loop'; backlog: string; shift?: string }      // /b/<b>/loop/<uuid>
  // loop-store.ts
  /** Zustand einer Schicht per ID; `undefined` bei 404. */
  fetchShift(id: string): Promise<LoopJson | undefined>;
  // LoopView
  type Props = { backlog: string; loop: LoopStore; shift?: string; clock?: Clock };
  ```

Verhalten (Spec §5.4): Ohne `shift` zeigt die Ansicht den Live-Zustand (`pinned: false`). Mit `shift` holt sie den Zustand einmal und rechnet Graph und Liste aus `{ ...live, shift, runs, rounds, issue_workflows }` der Antwort mit `pinned: true`; Seitenleiste, Journal und Statuszeile bleiben live. Die Auswahl »Schicht« nennt je Eintrag Startzeit, Aufträge (`kind ref`) und die ersten acht Zeichen der UUID; die Wahl navigiert auf die Route. Über jeder beendeten Schicht steht die Marke mit von–bis; der Link »zur aktuellen« nur, wenn `shifts[0].id` eine andere ist. Unbekannte UUID: Hinweis und derselbe Link. Die Statuszeile nennt die gekürzte UUID der offenen Schicht.

- [ ] **Step 1: Failing Tests schreiben**

```ts
expect(parseRoute('/b/main/loop/3f9a1c2e-…')).toEqual({ kind: 'loop', backlog: 'main', shift: '3f9a1c2e-…' });
expect(routeHref({ kind: 'loop', backlog: 'main', shift: 'u1' })).toBe('/b/main/loop/u1');
// '/b/main/loop/extra' ist nicht mehr not-found: den vorhandenen Fall in routes.test.ts auf zwei Segmente ('/b/main/loop/a/b') umstellen

test('the shift select lists shifts newest first and navigates to the chosen one', …);
test('an ended shift shows the marker; the link to the current one only when a newer exists', …);
test('a chosen shift shows only its members while the sidebar stays live', …);
test('an unknown shift shows a hint with a link to the current shift', …);   // Review Focus 2
test('the status line names the short id of the open shift', …);
```

- [ ] **Step 2: Fehlschlag prüfen.**
- [ ] **Step 3: Einbauen.** Texte: `shift`, `shiftLabel(start, orders, short)`, `shiftRunningSince`, `shiftEnded(from, to)`, `shiftCurrent`, `shiftUnknown` en/de.
- [ ] **Step 4: Tests grün.**
- [ ] **Step 5: Commit** — `feat(ui): Schicht per Route und Auswahl, Marke an beendeten Schichten (ui.md §2.18)`

### Task 8: Erledigte Knoten und Spalte »Erledigt«

**Files:**
- Modify: `web/src/components/loop/LoopNode.tsx`, `web/src/components/loop/LoopList.tsx`, `web/src/views/loop.messages.ts`
- Test: `web/src/components/loop/LoopNode.test.tsx`, `web/src/components/loop/LoopList.test.tsx`

**Interfaces:**
- Consumes: `LoopNode.settled`, `LoopNode.context`, `LoopRow.settledAt`, `LoopRow.seq`, Sortierschlüssel `'settled'` aus Task 6.

- [ ] **Step 1: Failing Tests schreiben**

```ts
test('a settled member shows outcome, number and time', …);        // »✓ erledigt  #2 · 10:02«, cancelled → »abgebrochen«, rejected → »abgelehnt«
test('a context prerequisite shows neither number nor time', …);
test('the list has a sortable column for settled', …);             // Kopf »Erledigt«/»Settled«, Zelle »#2 · 10:02«
```

- [ ] **Step 2–4:** Fehlschlag prüfen, rendern (Uhrzeit über den vorhandenen Zeitformatierer aus `loop-format.ts`, volle Zeit als `title`), Tests grün.
- [ ] **Step 5: Commit** — `feat(ui): erledigte Knoten mit Nummer und Zeit, Spalte Erledigt (ui.md §2.18)`

### Task 9: Ansicht bleibt stehen, Anker, Gleiten

**Files:**
- Modify: `web/src/components/deps/DepGraph.tsx` (`FlowGraph`, `StartView`), `web/src/components/loop/LoopGraph.tsx`, `web/src/views/LoopView.tsx` (reicht `viewKey` durch)
- Test: `web/src/components/deps/DepGraph.test.tsx`, `web/src/components/loop/LoopGraph.test.tsx`
- Proposal: `docs/proposals/ui.md` §2.18 (Ansicht), §2.9.5 (unverändert, ein Satz zur Abgrenzung), neuer Punkt in §3 »Die Ansicht folgt dem Menschen, nicht der Struktur«

**Interfaces:**
- Produces:
  ```ts
  // FlowGraph, neue Props
  /** Startansicht nur bei neuem Wert; Default `graph.key` (heutiges Verhalten). */ viewKey?: string;
  /** Bei neuer Struktur und gleichem `viewKey` die Ansicht am Anker halten. */ anchor?: boolean;
  // DepGraph.tsx, exportiert und für sich getestet
  export function anchoredViewport(
    before: Positions, after: Positions, viewport: Viewport,
    size: NodeSize, width: number, height: number,
  ): Viewport;
  // LoopGraph, neue Prop
  viewKey: string;   // LoopView: `${shiftId ?? ''}|${order ?? ''}|${activeOnly}`
  ```

`anchoredViewport`: Anker ist der Knoten aus `before`, der auch in `after` steht und dessen Mitte der Bildmitte in Flusskoordinaten am nächsten liegt; die Ansicht verschiebt sich um dessen Versatz mal Zoom, der Zoom bleibt. Ohne gemeinsamen Knoten bleibt die Ansicht unverändert.

- [ ] **Step 1: Failing Tests schreiben**

```ts
test('anchoredViewport keeps the node nearest the centre at its screen position', () => {
  const before = new Map([['a', { x: 0, y: 0 }], ['b', { x: 400, y: 0 }]]);
  const after = new Map([['a', { x: 0, y: 180 }], ['b', { x: 400, y: 180 }], ['c', { x: 0, y: 0 }]]);
  const vp = { x: 100, y: 50, zoom: 0.5 };
  expect(anchoredViewport(before, after, vp, SIZE, 800, 600)).toEqual({ x: 100, y: 50 - 180 * 0.5, zoom: 0.5 });
});
test('anchoredViewport leaves the viewport alone without a common node', …);
test('FlowGraph with a stable viewKey does not reset the viewport on a new structure', …); // Muster der vorhandenen StartView-Tests
test('FlowGraph resets the viewport when viewKey changes', …);
test('DepGraph still resets on every new structure', …);
test('LoopGraph marks its frame for gliding nodes unless motion is reduced', …);           // Klasse am Rahmen
```

- [ ] **Step 2: Fehlschlag prüfen.**
- [ ] **Step 3: Einbauen.** Gleiten: am Rahmen von `LoopGraph` eine Klasse, die `.react-flow__node` `transition: transform 200ms` gibt, mit `motion-reduce:` aus. Fake Timers in den Tests, keine echten Wartezeiten.
- [ ] **Step 4: Tests grün.**
- [ ] **Step 5: Abschnitt prüfen** — `pnpm run lint && pnpm test && pnpm run build`, alles grün.
- [ ] **Step 6: Commit** — `feat(ui): Graph des Loops hält die Ansicht bei wachsender Struktur (ui.md §2.18)`

---

# Abschnitt 2: Verlauf (Spec §6)

### Task 10: `merges` im Lesemodell und im Store

**Files:**
- Modify: `src/loop/read-model-types.ts` (Typ `MergeJobStatus` hierher, `tables.ts` re-exportiert ihn wie `RunStatus`), `src/loop/read-model.ts`, `web/src/data/loop-store.ts`
- Test: `src/loop/read-model.test.ts`, `web/src/data/loop-store.test.ts`
- Proposal: `docs/proposals/backstube.md` §2.14

**Interfaces:**
- Produces:
  ```ts
  merges: { id: number; issue: string; kind: MergeJobKind; repo: string; target: string;
            status: MergeJobStatus; step?: string; started_at?: string; new_sha?: string;
            created_at: string; updated_at: string }[];   // nach id; Issues aus scope ∪ Mitglieder
  // LoopStore
  readonly merges: EntityTable<Merge>;   // Schlüssel String(id); toJson trägt `merges`
  ```

- [ ] **Step 1: Failing Tests** — `merges lists every merge job of scope and shift members, ended ones too`; `a job of an issue outside both is left out`; Store: `apply syncs merges`.
- [ ] **Step 2–4:** Fehlschlag, Einbau, grün.
- [ ] **Step 5: Commit** — `feat(loop): Merge-Jobs der Issues im Lesemodell (backstube.md §2.14)`

### Task 11: Verlaufsfunktion `src/loop/course.ts`

**Files:**
- Create: `src/loop/course.ts`
- Test: `src/loop/course.test.ts`
- Proposal: `docs/proposals/backstube.md` §2.14 (Begriffe Schritt, Ausgang, Durchgang, ausstehend; Spec §6.1 wörtlich übernehmen)

**Interfaces:**
- Consumes: `LoopState['runs'][number]` (`Run`), `LoopState['merges'][number]` (`Merge`) als Typen.
- Produces:
  ```ts
  export type RunEnd = 'running' | 'asking' | 'done' | 'failed' | 'stalled' | 'killed' | 'asked' | 'parked';
  export type StepOutcome =
    | 'running' | 'asking' | 'done' | 'rejected' | 'failed' | 'stalled' | 'killed'
    | 'queued' | 'merged' | 'conflict' | 'verify_failed' | 'push_rejected' | 'todo';
  export type CourseRun = { id: string; slot: string; harness: string | null; started_at: string; ended_at?: string; end: RunEnd };
  export type CourseStep = { phase: string; outcome: StepOutcome; started_at?: string; ended_at?: string;
                             runs: CourseRun[]; merges: Merge[] };
  export type CoursePass = { n: number; steps: CourseStep[] };
  export function issueCourse(input: {
    runs: readonly Run[];            // nur die des Issues; Läufe von `triage` werden übergangen
    merges: readonly Merge[];        // nur die des Issues
    phases: readonly string[];       // Phasen des Workflows; leer, wenn unbekannt
    open: boolean;                   // Issue nicht erledigt
    phase?: string;                  // backstube.phase, für ein Issue ohne Läufe
    triage?: string;                 // Handle der Triage
  }): CoursePass[];
  /** Je Phase des Workflows die Ausgänge über die Durchgänge, in Reihenfolge. */
  export function phaseMarks(course: readonly CoursePass[], phases: readonly string[]): { phase: string; marks: StepOutcome[] }[];
  /** Laufender bzw. letzter Schritt und sein Durchgang. */
  export function currentStep(course: readonly CoursePass[]): { pass: number; step: CourseStep } | undefined;
  ```

Regeln (Spec §6.1), soweit Signatur und Tests sie nicht festlegen:
- Zeitfolge aus `runs` (`started_at`) und `merges` (`created_at`), Gleichstand nach ID.
- `RunEnd`: Status `running` mit `asking_until` → `asking`; `waiting` → `asked`; `parked` → `parked`; sonst der Status.
- Ausgang eines Lauf-Schritts aus dem letzten Lauf: `asked`/`parked` ohne späteren Schritt → `asking`; `done`, auf das ein Rücksprung folgt (kein `integrate`) → `rejected`. Ausgang von `merge` aus dem letzten Job: `pending` → `queued`, `running` → `running`, sonst der Status.
- Rang einer Phase: ihr Index in `phases`, `merge` ohne Eintrag und `close` hinter allen, unbekannte vor allen. Ein neuer Durchgang beginnt bei `integrate` oder wenn der Rang nicht über dem des vorigen Schritts liegt; folgt der Schritt auf `integrate`, nie. Mit leerem `phases` gibt es genau einen Durchgang.
- Ausstehend: bei `open` die Phasen aus `phases` hinter der des letzten Schritts als `todo` am letzten Durchgang; ohne Schritte ein Durchgang mit `todo` ab `phase ?? phases[0]`. Ein Schritt mit Ausgang `merged` hat nichts Ausstehendes.

- [ ] **Step 1: Failing Tests schreiben**

```ts
const P = ['build', 'review', 'merge'];
const r = (n: number, phase: string, status: Run['status'], slot = phase === 'review' ? 'bs-review' : 'bs-w2') =>
  ({ id: `r${n}`, issue: 'bk-1', phase, slot, harness: 'claude-acp', status,
     started_at: T(n * 10), heartbeat_at: T(n * 10), ...(status === 'running' ? {} : { ended_at: T(n * 10 + 5) }) });

test('the screenshot case: three passes, a continued build, two rejected reviews', () => {
  const course = issueCourse({ runs: [r(1, 'build', 'done'), r(2, 'review', 'done'), r(3, 'build', 'waiting'),
    r(4, 'build', 'done'), r(5, 'review', 'done'), r(6, 'build', 'running')], merges: [], phases: P, open: true });
  expect(course.map((p) => p.steps.map((s) => [s.phase, s.outcome]))).toEqual([
    [['build', 'done'], ['review', 'rejected']],
    [['build', 'done'], ['review', 'rejected']],
    [['build', 'running'], ['review', 'todo'], ['merge', 'todo']],
  ]);
  expect(course[1]?.steps[0]?.runs.map((x) => x.end)).toEqual(['asked', 'done']);
  expect(phaseMarks(course, P)).toEqual([
    { phase: 'build', marks: ['done', 'done', 'running'] },
    { phase: 'review', marks: ['rejected', 'rejected', 'todo'] },
    { phase: 'merge', marks: ['todo'] },
  ]);
  expect(currentStep(course)).toMatchObject({ pass: 3, step: { phase: 'build' } });
});
test('a waiting last run is an open question', …);                        // outcome 'asking'
test('a failed run followed by a retry is one step', …);
test('a conflict leads to a new pass starting with integrate', …);        // merges: [conflict], dann run integrate, review, merges: [merged]
test('consecutive merge jobs are one merge step with its attempts', …);
test('a merged issue has nothing pending', …);
test('an issue without runs has one pass of todo steps from its phase', …);
test('triage runs are skipped', …);
test('equal started_at orders by id', …);                                 // Review Focus 3
test('with unknown phases every step stays in one pass', …);              // Review Focus 4: phases []
```

- [ ] **Step 2–4:** `pnpm vitest run src/loop/course.test.ts` rot, schreiben, grün.
- [ ] **Step 5: Commit** — `feat(loop): Verlauf eines Issues aus Läufen und Merge-Jobs (backstube.md §2.14)`

### Task 12: Stepper mit Durchgängen im Knoten und in der Liste

**Files:**
- Modify: `web/src/app/loop-model.ts` (`loopNode`, `loopRows`), `web/src/components/loop/loop-badges.tsx` (`Stepper`), `web/src/components/loop/LoopNode.tsx`, `web/src/components/loop/LoopList.tsx`, `web/src/views/loop.messages.ts`
- Test: `web/src/app/loop-model.test.ts`, `web/src/components/loop/LoopNode.test.tsx`, `web/src/components/loop/LoopList.test.tsx`
- Proposal: `docs/proposals/ui.md` §2.18 (Punkt »Knoten«, »Liste«)

**Interfaces:**
- Consumes: `issueCourse`, `phaseMarks`, `currentStep` aus Task 11; `loop.merges` aus Task 10.
- Produces:
  ```ts
  export type StepperPhase = { phase: string; state: 'done' | 'current' | 'todo'; status?: PhaseStatus;
    /** Ausgang je Durchgang; leer ohne Verlauf (dann zählt `state` wie bisher). */ marks: StepOutcome[] };
  // an LoopNode
  /** Laufender Durchgang und seine Phase; fehlt ohne Läufe. */ pass?: { n: number; phase: string };
  // an LoopRow
  pass?: number;
  ```

Darstellung (Spec §6.3): je Phase ihr Name und ein Zeichen je Durchgang (`done` ●, `rejected` ↩, `failed`/`stalled`/`killed` ✕, `asking` ?, `running` ◐, `todo` ○, die Merge-Ausgänge wie `done`/`failed`/`running`); ab fünf Zeichen die Zahl und das letzte (`5×◐`). Die Tonzeile hängt `· <phase>, Durchgang <n>` an, sobald `pass` steht. Je Phase ein Satz für Screenreader. Die aktuelle Phase wird nicht abgeschnitten; `LOOP_NODE_SIZE.width` wächst auf 320.

- [ ] **Step 1: Failing Tests** — Modell: `the node of the screenshot case carries the marks per phase and pass 3`; `without runs the stepper falls back to state and has no marks`. Knoten: `renders one mark per pass`, `from the fifth pass on a count`, `the tone line names phase and pass`, `each phase has a sentence for screen readers`. Liste: `the phase column names the pass` (`build 3`).
- [ ] **Step 2–4:** rot, einbauen, grün.
- [ ] **Step 5: Commit** — `feat(ui): Stepper zeigt Durchgänge je Phase (ui.md §2.18)`

### Task 13: Verlauf in der Schnellansicht

**Files:**
- Create: `web/src/components/loop/Course.tsx`
- Modify: `web/src/components/loop/QuickView.tsx` (ersetzt `Runs` und `RunRow`, Kopfzeile), `web/src/views/loop.messages.ts`
- Test: `web/src/components/loop/QuickView.test.tsx`
- Proposal: `docs/proposals/ui.md` §2.18 (Punkt »Schnellansicht«: Verlauf statt Tabelle der Läufe, Namen beendeter Läufe)

**Interfaces:**
- Consumes: `issueCourse`, `currentStep` (Task 11), `loop.runs`, `loop.merges`.
- Produces: `export function Course(props: { backlog: string; loop: LoopStore; issue: string; clock: Clock }): JSX.Element`.

Inhalt (Spec §6.4): Kopf `<phase> · Durchgang <n> · <slot> seit <Zeit>`; Abschnitt »Verlauf« aufgeklappt, je Durchgang eine Überschrift, je Schritt Zeichen, Phase, Worker (Harness als `title`), Zeitspanne, Dauer, Ausgang; bei mehreren Läufen eingerückt je Lauf Zeitspanne und Ende. Texte für `RunEnd`: `asked` → »Rückfrage gestellt« / »asked a question«, `parked` → »geparkt« / »parked«, `done` nach `asked`/`parked` im selben Schritt → »fortgesetzt, erledigt« / »resumed, done«. Die Frage ist verlinkt, wenn ein offenes oder erledigtes Issue mit `backstube.ask.run === <run-id>` im Store steht. `merge` nennt Ziel, Zahl der Versuche und beim Erfolg `new_sha` (12 Zeichen). »Runden«, »Prozessfragen« und die Session bleiben.

- [ ] **Step 1: Failing Tests**

```ts
test('the course of the screenshot case reads as three passes', …);   // Überschriften Durchgang 1–3, Schritt build im Durchgang 2 mit zwei Läufen
test('an ended run on waiting reads "Rückfrage gestellt", never "wartet"', …);
test('the head names phase, pass and worker', …);
test('pending steps of the running pass are listed without times', …);
test('a merge step names target, attempts and commit', …);
test('without runs the section says there is no course yet', …);
```

- [ ] **Step 2–4:** rot, bauen, grün.
- [ ] **Step 5: Abschnitt prüfen** — `pnpm run lint && pnpm test && pnpm run build`.
- [ ] **Step 6: Commit** — `feat(ui): Verlauf nach Durchgängen in der Schnellansicht (ui.md §2.18)`

---

# Abschnitt 3: Knotenarten (Spec §7)

### Task 14: Graph-Fläche mit Knotenarten

**Files:**
- Modify: `web/src/components/deps/DepGraph.tsx` (`FlowGraph`), `web/src/components/deps/dep-layout.ts` (`layoutDeps`), `web/src/app/dep-graph.ts` (`DepEdgeKind`), `web/src/views/deps.messages.ts`
- Test: `web/src/components/deps/dep-layout.test.ts` (anlegen, falls es sie nicht gibt), `web/src/components/deps/DepGraph.test.tsx`
- Proposal: `docs/proposals/ui.md` §2.9.5 (ein Satz: die Fläche kennt Knotenarten), §3.8

**Interfaces:**
- Produces:
  ```ts
  // dep-graph.ts
  export type DepEdgeKind = 'depends_on' | 'blocked_by' | 'parent' | 'start' | 'merge';
  // dep-layout.ts
  export function layoutDeps(graph: …, size: NodeSize | ((id: string) => NodeSize) = DEP_NODE_SIZE): ReadonlyMap<string, { x: number; y: number }>;
  // FlowGraph: Knoten dürfen `kind?: string` tragen; neue Prop
  /** Renderer und Größe je Art; ohne Eintrag gelten `renderer` und `size`. */
  kinds?: Record<string, { size: NodeSize; renderer: ComponentType<NodeProps<FlowIssueNode<D>>> }>;
  ```

- [ ] **Step 1: Failing Tests** — `layoutDeps with sizes per node keeps nodes of one rank from overlapping` (ein 320×124-Knoten neben einem 96×96-Knoten: Rechtecke disjunkt); `FlowGraph renders a node of a kind with its renderer and its measures`; `the legend lists start and merge edges only when present`; `DepGraph is unchanged` (Bestand grün).
- [ ] **Step 2–4:** rot, einbauen (Legende und `m.edge` um die zwei Arten, en/de), grün.
- [ ] **Step 5: Commit** — `feat(ui): Graph-Fläche mit Knotenarten eigener Größe (ui.md §2.9.5)`

### Task 15: Graph-Modell mit Start, Merge und Entscheidung

**Files:**
- Modify: `web/src/app/loop-model.ts` (`loopGraph`)
- Test: `web/src/app/loop-model.test.ts`

**Interfaces:**
- Consumes: `loop.shift`, `loop.merges`, `loop.runs`, `triageHandle`.
- Produces:
  ```ts
  export const START_ID = '…start';
  export const mergeNodeId = (issue: string) => `${issue}…merge`;
  export type StartNode = { kind: 'start'; id: string; at: string; shift: string; orders: string[] };
  export type MergeNode = { kind: 'merge'; id: string; issue: string;
    state: 'queued' | 'running' | 'merged' | 'conflict' | 'verify_failed' | 'push_rejected';
    position?: number; step?: string; target: string; sha?: string; at?: string; attempts: number };
  export type DecisionStand = 'triage' | 'triaged' | 'invalid' | 'answer' | 'escalated' | 'other' | 'answered' | 'vetoed';
  export type DecisionNode = { kind: 'decision'; id: string; title?: string; question: boolean;
    stand: DecisionStand; who?: string; chosen?: string; at?: string; since?: string; faded: boolean };
  export type IssueNode = LoopNode & { kind: 'issue' };
  export type LoopGraphNode = IssueNode | DecisionNode | StartNode | MergeNode;
  export function loopGraph(s, loop, opts): { nodes: LoopGraphNode[]; edges: DepEdge[]; more: number };
  ```

Regeln (Spec §7): 
- `decision`: jedes Issue vom Typ `decision` (auch mit der Triage als Assignee). `question`: `backstube.asked_by` gesetzt. Stand, erste zutreffende Zeile: offen mit laufendem Triage-Lauf an ihr oder an der ersten Frage ihres Bündels (gleiches `asked_by`) → `triage` (`who` Slot, `since` Start); offen und `backstube.vetoed` → `vetoed`; offen, Assignee `me`, `backstube.route === 'escalated'` → `escalated`; offen, Assignee `me` → `answer`; offen sonst → `other` (`who` Assignee); erledigt mit Route `answered` ohne Veto → `triaged` (`chosen` aus `answer`); erledigt mit Route `invalid` → `invalid`; erledigt sonst → `answered` (`who` aus der Antwort, `chosen`). `at` ist `settled_at` der Mitgliedschaft.
- `merge`: ein Knoten je Issue mit mindestens einem Eintrag in `loop.merges`; Stand aus dem jüngsten Job, `position` aus `queues[].pending`, `step` über `mergeStepLabel`, `attempts` die Zahl der Jobs. Kante `{ from: issue, to: mergeNodeId(issue), kind: 'merge' }`; `depends_on`-Kanten, deren Quelle einen Merge-Knoten hat, beginnen an ihm. Die Marken `queued` und `merging` bleiben in `IssueNode.marks` (die Liste braucht sie).
- `start`: nur mit `loop.shift` und ohne `activeOnly`; Kante der Art `start` zu jedem Issue- und Entscheidungsknoten im Bild ohne eingehende Kante.
- Die Grenze zählt Issue- und Entscheidungsknoten; Merge-Knoten gibt es nur zu Issues im Bild.

- [ ] **Step 1: Failing Tests**

```ts
test('the start node points at every node without a prerequisite in view', …);
test('no start node without a shift or under activeOnly', …);
test('an issue with a merge job gets a merge node; its dependents hang on it', () => {
  // T2 depends_on T1, merges: [{ issue: T1, status: 'merged', new_sha: 'abc…', … }]
  expect(g.edges).toContainEqual({ from: T1, to: mergeNodeId(T1), kind: 'merge' });
  expect(g.edges).toContainEqual({ from: mergeNodeId(T1), to: T2, kind: 'depends_on' });
  expect(g.edges).not.toContainEqual({ from: T1, to: T2, kind: 'depends_on' });
});
test('parent and blocked_by edges stay on the issue', …);
test('merge node states: queued with position, running with step, merged with sha, failed with attempts', …); // it.each
test('decision stands', …);                                                 // it.each über die acht Zeilen oben
test('a question to the triage is a decision node, not an issue node', …);
test('beyond the limit no merge node and no start edge points at a dropped issue', …);  // Review Focus 5
```

- [ ] **Step 2–4:** rot, einbauen, grün.
- [ ] **Step 5: Commit** — `feat(ui): Graph-Modell mit Start, Merge und Entscheidung als eigene Knoten (ui.md §2.18)`

### Task 16: Renderer der neuen Knoten

**Files:**
- Create: `web/src/components/loop/LoopStartNode.tsx`, `web/src/components/loop/LoopMergeNode.tsx`, `web/src/components/loop/LoopDecisionNode.tsx`
- Modify: `web/src/components/loop/LoopGraph.tsx` (`kinds`, `structureKey`, `centre`), `web/src/components/loop/LoopNode.tsx` (zeigt im Graphen keine Marken `queued`/`merging` mehr), `web/src/views/loop.messages.ts`
- Test: je Datei `*.test.tsx`, `web/src/components/loop/LoopGraph.test.tsx`
- Proposal: `docs/proposals/ui.md` §2.18 (neuer Punkt »Knotenarten«, Punkt »Knoten« um die entfallenen Marken), §2.17 (Messwert mit vollem Graphen), neuer Punkt in §3 »Start, Merge und Entscheidung als eigene Formen«

**Interfaces:**
- Consumes: Knotentypen aus Task 15, `kinds` aus Task 14.
- Produces:
  ```ts
  export const LOOP_START_SIZE: NodeSize = { width: 160, height: 56 };
  export const LOOP_MERGE_SIZE: NodeSize = { width: 224, height: 56 };
  export const LOOP_DECISION_SIZE: NodeSize = { width: 288, height: 84 };
  ```

Darstellung (Spec §7.1–§7.3): Start und Merge als Kreis mit Icon, Text daneben im selben Knoten; Entscheidung abgerundet (`rounded-2xl`) mit Fragezeichen, Art (»Rückfrage«/»Entscheidung«), ID, Titel und der Zeile ihres Standes mit Icon, Text und Farbe (Lila für `triage`, Bernstein für `answer`/`escalated`, gedämpft für `other`, abgeschwächt für erledigte). Jeder Knoten ist ein Knopf: Merge und Entscheidung öffnen die Schnellansicht ihres Issues, der Start hat keinen Klick. Farbe nie ohne Icon und Text (ui.md §2.13).

- [ ] **Step 1: Failing Tests** — Start: `shows the start time; title carries date, orders and uuid`. Merge: `it.each` über die sechs Stände mit ihrem Text (`queue 2`, `3/5 verify`, `main · 3e1f9a2 · 10:20`, `conflict, attempt 2`, …; de entsprechend); `a click selects the issue`. Entscheidung: `it.each` über die acht Stände mit ihrem Text aus der Tabelle in Spec §7.3; `a question is labelled Rückfrage, any other decision Entscheidung`. Graph: `passes the kinds to the flow graph`; `an issue node in the graph shows no queue or merge mark`.
- [ ] **Step 2–4:** rot, bauen, grün.
- [ ] **Step 5: Performance nachmessen** — den vorhandenen Messweg aus `docs/proposals/ui.md` §2.17 mit 150 Issues, 150 Merge-Kreisen und dem Start laufen lassen; den Wert in §2.17 eintragen. Liegt er über dem Ziel, hier anhalten und melden.
- [ ] **Step 6: Commit** — `feat(ui): Kreise für Start und Merge, eigener Knoten für Entscheidungen (ui.md §2.18)`

### Task 17: Verlauf einer Entscheidung in der Schnellansicht

**Files:**
- Modify: `web/src/components/loop/QuickView.tsx`, `web/src/components/loop/Course.tsx` (oder eigene `DecisionCourse.tsx` daneben), `web/src/views/loop.messages.ts`
- Test: `web/src/components/loop/QuickView.test.tsx`
- Proposal: `docs/proposals/ui.md` §2.18 (Punkt »Schnellansicht«)

**Interfaces:**
- Consumes: `DecisionNode` und seine Regeln (Task 15), `loop.runs`, `currentStep` (für »gestellt in welchem Schritt«).

Inhalt (Spec §7.3), über dem Antwort-Block: gestellt (Zeit aus `created`, fragendes Issue verlinkt, Schritt und Durchgang, wenn `backstube.ask.run` einen Lauf nennt); Lauf der Triage (Worker, Zeitspanne, Ergebnis: beantwortet mit Option, ungültig, an dich weitergegeben); Veto; Antwort (wer, Option, Zeit aus `settled_at`).

- [ ] **Step 1: Failing Tests** — `a question decided by the triage lists asked, triage run and its answer`; `an escalated question lists the hand-over to you`; `a vetoed question lists the veto`; `a decision without triage lists asked and answered only`.
- [ ] **Step 2–4:** rot, bauen, grün.
- [ ] **Step 5: Abschluss prüfen** — `pnpm run lint && pnpm test && pnpm run build`; danach `backe ui` gegen ein Backlog mit laufendem Loop starten und in Chromium prüfen: Graph wächst ohne Sprung, erledigte Knoten bleiben, `/b/<backlog>/loop/<uuid>` einer beendeten Schicht lädt, Schnellansicht zeigt den Verlauf.
- [ ] **Step 6: Commit** — `feat(ui): Verlauf einer Entscheidung in der Schnellansicht (ui.md §2.18)`
