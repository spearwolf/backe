# Sprint-Ziel bearbeiten und weitergeben: Implementierungsplan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Titel, Daten und Ziel eines Sprints lassen sich im CLI und in der UI nachträglich ändern, und Worker wie Triage der Backstube bekommen das Ziel des Sprints, den ihr Auftrag umsetzt.

**Architecture:** Das Ziel bleibt der Body von `sprints/<slug>.md`. Bearbeitet wird über die vorhandene Operation `entity.edit` (`kind: sprint`), die ein neuer Service `editSprint` baut; CLI und UI-Tool sind dünne Adapter darüber. Die Backstube nennt in den Start-Prompts den Slug des Sprints, wenn der Auftrag des Issues ein Sprint-Auftrag mit Ziel ist; die Skills laden das Ziel per `sprint_get` und führen es als Quelle 6 der Vorab-Klärung.

**Tech Stack:** TypeScript strict/ESM, Node 26, commander, zod, Vitest, React mit Testing Library. Keine neue Abhängigkeit.

**Spec:** `docs/superpowers/specs/2026-12-10-sprint-ziel-design.md`. Verbindlich sind die Proposals, die dieser Plan nachzieht: `docs/proposals/backe.md` (BK) §2.10, §2.17; `ui.md` (UI) §2.3.2, §2.10; `backstube.md` (BS) §2.8, §2.10.3, §2.10.4; `rueckfragen.md` (RF) §2.7.

## Global Constraints

- Kein neues Feld, kein neues Dateiformat, keine neue Operation: `entity.edit` trägt jede Änderung.
- Kein MCP-Tool für Sprint-Writes; `sprint_update` gibt es nur in der UI (`surfaces: UI_ONLY`).
- `sprint_get` bleibt unverändert.
- Start-Prompts sind fest englisch (BS §3.27); Ausgaben von CLI und UI zweisprachig in den `*.messages.ts` (en + de).
- Kürzel (BK, BS, RF, UI) nur in `docs/` und `ROADMAP.md`; Code, Tests und Commits schreiben den Dateinamen (`backe.md §2.10`).
- Jede Proposal-Änderung steht im selben Commit wie der Code, den sie beschreibt, als Aussage über das, was gilt (keine Historie, kein »neu«).
- Tests ohne Timing: keine Fristen, keine echten Wartezeiten.
- Commit-Messages deutsch im Stil des Repos (`feat(cli): … (backe.md §2.10)`), am Ende die Attributionszeilen der Session.
- Review-Befunde einschließlich Minors werden im selben Lauf behoben.

## Review Focus

1. **Ein neuer Beginn nach dem bestehenden Ende** (`--start 2026-12-01` bei `end: 2026-11-22`): Der Befehl scheitert als Validierungsfehler, der Sprint bleibt unverändert. Test in Task 1.
2. **Sprint-Auftrag, dessen Sprint kein Ziel hat, nur Leerraum als Ziel hat oder als Datei fehlt:** Der Prompt nennt keinen Sprint, nichts wirft. Test in Task 5.
3. **Ein Issue im Umfang zweier Aufträge**, der ältere ein Issue-Auftrag, der jüngere ein Sprint-Auftrag: Es gilt der ältere wie überall (`orderOf`), der Prompt nennt keinen Sprint. Test in Task 5.
4. **Leeren im Dialog:** Ein geleertes Datum geht als `null`, ein geleertes Ziel als `body: ''`; ein unberührtes Feld geht nicht mit. Test in Task 4.
5. **Der Sprint verschwindet per Patch, während sein Dialog »Bearbeiten« offen ist:** Der Dialog schließt sich wie der zum Schließen. Test in Task 4.

---

### Task 1: Service `editSprint`

**Files:**
- Modify: `src/services/sprints.ts`
- Modify: `src/services/sprints.messages.ts`
- Test: `src/services/sprints.test.ts`

**Interfaces:**
- Consumes: `writeOp` (`src/services/outcome.ts`), `bodyEdit` (`src/services/issues.ts`), `OpOf<'entity.edit'>`.
- Produces:
  ```ts
  export type SprintEditInput = {
    title?: string;
    start?: string | null; // null entfernt das Feld
    end?: string | null;
    body?: string; // '' leert das Ziel
  };
  export function editSprint(
    ctx: ResolvedContext,
    slug: string,
    input: SprintEditInput,
    deps?: WriteDeps,
  ): Promise<WriteOutcome>;
  ```

- [ ] **Step 1: Failing tests** in `describe('sprints')`:

```ts
test('sprint edit changes title, dates and goal in one commit', async () => {
  await createSprint(ctx, { slug: 's1', title: 'S1', start: '2026-11-16', body: 'Alt.' });
  const r = await editSprint(ctx, 's1', { title: 'Sprint 1', start: null, end: '2026-11-22', body: 'Neu.' });
  expect(r.commit).toBeDefined();
  expect(r.op).toMatchObject({ op: 'entity.edit', kind: 'sprint', key: 's1' });
  const shown = await showSprint(ctx, 's1');
  expect(shown.sprint).toEqual({ title: 'Sprint 1', end: '2026-11-22' });
  expect(shown.body.trim()).toBe('Neu.');
});

test('sprint edit with an empty body clears the goal, other fields stay', async () => {
  await createSprint(ctx, { slug: 's1', title: 'S1', body: 'Ziel.' });
  await editSprint(ctx, 's1', { body: '' });
  const shown = await showSprint(ctx, 's1');
  expect(shown.body).toBe('');
  expect(shown.sprint.title).toBe('S1');
});

test('sprint edit without effect writes no commit', async () => {
  await createSprint(ctx, { slug: 's1', title: 'S1', body: 'Ziel.' });
  expect((await editSprint(ctx, 's1', { title: 'S1', body: 'Ziel.' })).commit).toBeUndefined();
});

test('sprint edit rejects nothing to change, an unknown slug and a start after the end', async () => {
  await createSprint(ctx, { slug: 's1', title: 'S1', end: '2026-11-22' });
  expect(await catchErrAsync(() => editSprint(ctx, 's1', {}))).toMatchObject({ code: 'usage' });
  expect(await catchErrAsync(() => editSprint(ctx, 'nope', { title: 'x' }))).toMatchObject({ code: 'not_found' });
  expect(await catchErrAsync(() => editSprint(ctx, 's1', { start: '2026-12-01' }))).toMatchObject({ code: 'validation' });
  expect((await showSprint(ctx, 's1')).sprint).toEqual({ title: 'S1', end: '2026-11-22' });
});

test('a closed sprint can still be edited', async () => {
  await createSprint(ctx, { slug: 's1', title: 'S1' });
  await closeSprint(ctx, 's1', {});
  await editSprint(ctx, 's1', { body: 'Nachtrag.' });
  expect((await showSprint(ctx, 's1')).sprint.closed).toBe(true);
});
```

- [ ] **Step 2:** `pnpm vitest run src/services/sprints.test.ts` → FAIL (`editSprint` fehlt).
- [ ] **Step 3: `editSprint` in `src/services/sprints.ts`.** Alle Felder `undefined` → `BackeError('usage', m.nothingToChange)` vor dem Write. Im `derive` von `writeOp`: Sprint aus `s.sprints.get(slug)`, fehlt er → `not_found` mit `m.sprintNotFound(slug)`. Je angegebenem Feld `set.<feld> = { from: <Ist oder null>, to: <Eingabe> }`, auch wenn Ist und Eingabe gleich sind (`settle` macht daraus einen No-op); `body` über `bodyEdit(current.body, input.body)`. Neue Meldung `nothingToChange` (en »Nothing to change«, de »Nichts zu ändern«) in `sprints.messages.ts`. Kopfkommentar der Datei um »bearbeiten« ergänzen.
- [ ] **Step 4:** `pnpm vitest run src/services/sprints.test.ts` → PASS.
- [ ] **Step 5: Commit** `feat(sprint): editSprint ändert Titel, Daten und Ziel über entity.edit (backe.md §2.10)`.

### Task 2: CLI `backe sprint edit`

**Files:**
- Modify: `src/cli/commands/sprint.ts`, `src/cli/commands/sprint.messages.ts`
- Modify: `docs/proposals/backe.md` (§2.10, §2.17), `README.md` (Beispielblock mit `backe sprint create`)
- Test: `test/e2e/entities.test.ts`

**Interfaces:**
- Consumes: `editSprint`, `SprintEditInput` aus Task 1; `bodyArg` (`src/cli/options.ts`).
- Produces: `backe sprint edit <slug> [-t <titel>] [--start <datum> | --no-start] [--end <datum> | --no-end] [-d <md|-> | -F <datei>]`.

- [ ] **Step 1: Failing e2e test** in `test/e2e/entities.test.ts`, nach dem Muster des Tests `sprint create, list, show grouped, close --carry-over` (Sandbox, `run`, `ok`, `fails`):

```ts
test('sprint edit setzt Titel, Daten und Ziel und leert sie wieder', async () => {
  // Sandbox wie im Nachbartest
  ok(await run(s, ['sprint', 'create', 'auth', '-t', 'Auth', '--start', '2026-11-16', '-d', 'Alt.']));
  ok(await run(s, ['sprint', 'edit', 'auth', '-t', 'Auth 2', '--no-start', '--end', '2026-12-01', '-d', 'Login stabil.']));
  const shown = JSON.parse(ok(await run(s, ['sprint', 'show', 'auth', '--json'])));
  expect(shown).toMatchObject({ title: 'Auth 2', end: '2026-12-01', body: 'Login stabil.\n' });
  expect(shown.start).toBeUndefined();
  ok(await run(s, ['sprint', 'edit', 'auth', '-d', '']));
  expect(JSON.parse(ok(await run(s, ['sprint', 'show', 'auth', '--json']))).body).toBeUndefined();
  await fails(s, ['sprint', 'edit', 'auth'], 2, 'usage');
  await fails(s, ['sprint', 'edit', 'nope', '-t', 'x'], 3, 'not_found');
  await fails(s, ['sprint', 'edit', 'auth', '--start', '2026-12-24'], 2, 'validation');
});
```

Den Wert von `body` (mit oder ohne Zeilenende) an das anpassen, was `sprint show --json` für einen per `create -d` gesetzten Body liefert; der Test prüft Gleichheit mit diesem Format, nicht ein eigenes.

- [ ] **Step 2:** `pnpm vitest run test/e2e/entities.test.ts -t 'sprint edit'` → FAIL (unbekannter Befehl).
- [ ] **Step 3: Subcommand `edit <slug>`** in `sprintCommands`, zwischen `show` und `close`, mit `{ write: true }`. Flags wie bei `create` (`m.titleFlags`, `m.startFlags`, `m.endFlags`, `-d`, `m.fileFlags`), dazu `--no-start` und `--no-end` nach dem Muster von `issue edit --no-parent`; commander liefert dann `start: false`, das wird `null`. Ausgabe über `emitOutcome(env, r, 'other')`. Neue Meldungen en + de: `editDescription`, `noStartOption`, `noEndOption`; `description` nennt auch das Bearbeiten.
- [ ] **Step 4:** `pnpm vitest run test/e2e/entities.test.ts` → PASS.
- [ ] **Step 5: Docs.** BK §2.10: Punkt »`backe sprint edit <slug>` ändert `title`, `start`, `end` und das Ziel; `--no-start` und `--no-end` entfernen ein Datum, `-d ''` leert das Ziel. Aufgezeichnet wird `entity.edit` wie bei einem Hand-Edit (§2.16); ein geschlossener Sprint bleibt bearbeitbar.« BK §2.17: Zeile `backe sprint   create | list | show | edit | close`. README: eine Zeile `backe sprint edit 2026-w47 -d "…"` unter dem `sprint create`-Beispiel.
- [ ] **Step 6: Commit** `feat(cli): backe sprint edit (backe.md §2.10)`.

### Task 3: UI-Tool `sprint_update`

**Files:**
- Modify: `src/tools/admin.ts`, `src/ui/api.ts` (`ToolArgs`)
- Modify: `docs/proposals/ui.md` (§2.3.2, Tabelle der UI-Tools)
- Test: `src/tools/admin.test.ts`, `src/tools/catalog.test.ts`, `src/ui/tool-args.test.ts`

**Interfaces:**
- Consumes: `editSprint` aus Task 1.
- Produces: Tool `sprint_update`, `kind: 'write'`, `surfaces: UI_ONLY`, Eingabe
  ```ts
  z.strictObject({
    slug: z.string(),
    title: z.string().optional(),
    start: z.string().nullable().optional(),
    end: z.string().nullable().optional(),
    body: z.string().optional(),
  })
  ```
  und in `ToolArgs`: `sprint_update: { slug: string; title?: string; start?: string | null; end?: string | null; body?: string }`. Ergebnis `outcomeJson(...)` wie `sprint_create`.

- [ ] **Step 1: Failing tests.** `admin.test.ts`: im Test `sprint_create and sprint_close match the cli` bzw. einem eigenen Test daneben `parity(t, 'sprint_update', { slug: '2026-w47', title: 'KW 47', end: null, body: 'Ziel.' }, () => editSprint(t.ctx, '2026-w47', { title: 'KW 47', end: null, body: 'Ziel.' }))`, und `sprint_update: { slug: 'a', title: 'A' }` in der Tabelle der Minimal-Argumente (Zeile bei `sprint_create: { slug: 'a' }`). `catalog.test.ts`: `'sprint_update'` in die Liste nach `'sprint_create'`. `tool-args.test.ts`: `sprint_update: { slug: '2026-w47', title: 'KW 47', start: null, end: '2026-11-22', body: 'Ziel.' }`.
- [ ] **Step 2:** `pnpm vitest run src/tools src/ui/tool-args.test.ts` → FAIL.
- [ ] **Step 3: Tool** in `src/tools/admin.ts` nach `sprint_create`, Beschreibung »Edit a sprint (like backe sprint edit): title, start and end as dates or null to remove them, body is the sprint goal«; Eintrag in `ToolArgs`.
- [ ] **Step 4:** `pnpm vitest run src/tools src/ui/tool-args.test.ts test/e2e/tools.test.ts test/e2e/ui.test.ts` → PASS.
- [ ] **Step 5: Docs.** UI §2.3.2: Tabellenzeile `sprint_create`, `sprint_update`, `sprint_close` ↔ `sprint create`, `sprint edit`, `sprint close`.
- [ ] **Step 6: Commit** `feat(ui): Tool sprint_update (ui.md §2.3.2)`.

### Task 4: Dialog »Bearbeiten« in Settings → Sprints

**Files:**
- Modify: `web/src/components/settings/sprint-dialogs.tsx`, `web/src/components/settings/SprintsSection.tsx`, `web/src/views/settings.messages.ts`
- Modify: `docs/proposals/ui.md` (§2.10)
- Test: `web/src/components/settings/SprintsSection.test.tsx`

**Interfaces:**
- Consumes: Tool `sprint_update` und `ToolArgs['sprint_update']` aus Task 3.
- Produces: `EditSprintDialog({ section, sprint, focus, onOpenChange })` mit `sprint: SprintJson`; Meldungen `editSprint` (en »Edit«, de »Bearbeiten«), `editSprintOf(slug)` (en »Edit sprint <slug>«, de »Sprint <slug> bearbeiten«, als `aria-label` des Knopfs), `editSprintTitle(slug)` (Dialogtitel), `saveSprint` (en »Save«, de »Speichern«).

- [ ] **Step 1: Failing tests** nach dem Muster von `creating a sprint sends dates and goal` (`view`, `call`, `submitForm`, `item`):

```ts
test('editing a sprint is prefilled and sends only what changed', async () => {
  // w47: title W47, 2026-11-16 – 2026-11-22, body 'Das **Ziel**'
  // Bearbeiten öffnen; Slug-Feld ist gesperrt, Titel/Start/Ende/Ziel sind vorbelegt.
  // Ziel auf 'Login stabil.' ändern, absenden:
  expect(call).toHaveBeenCalledWith('sprint_update', { slug: 'w47', body: 'Login stabil.' });
});

test('clearing a date sends null, clearing the goal an empty body', async () => {
  // Ende und Ziel leeren, absenden:
  expect(call).toHaveBeenCalledWith('sprint_update', { slug: 'w47', end: null, body: '' });
});

test('an untouched edit form cannot be saved, an end before the start neither', async () => {
  // Knopf »Speichern« ist disabled; nach Ende < Start ebenso, mit m.endBeforeStart am Feld.
});

test('closed sprints can be edited too, and without write access there is no edit', async () => {});

test('the edit dialog closes when its sprint vanishes by a patch', async () => {
  // wie 'lists follow patches and the close dialog of a closed sprint closes', mit remove statt close
});
```

- [ ] **Step 2:** `pnpm vitest run web/src/components/settings/SprintsSection.test.tsx` → FAIL.
- [ ] **Step 3: Formular teilen.** Die Felder Titel, Start, Ende, Ziel samt Ende-vor-Start-Prüfung aus `AddSprintDialog` in eine Komponente derselben Datei ziehen, die beide Dialoge nutzen; `AddSprintDialog` behält sein Verhalten und seine Tests. `EditSprintDialog` zeigt den Slug als gesperrtes Feld, belegt aus `sprint` vor und sendet `sprint_update` mit `slug` und nur den geänderten Feldern: Titel getrimmt und nur, wenn nicht leer und anders; Datum geleert → `null`; Ziel geändert → `body` (auch `''`). Ohne Änderung ist »Speichern« gesperrt.
- [ ] **Step 4: Abschnitt.** In `SprintItem` ein Knopf »Bearbeiten« (`variant="outline" size="sm"`) vor »Schließen«, für offene und geschlossene Sprints, nur mit Schreibrecht. `SprintsSection` hält `editing: string | undefined` wie `closing` und schließt den Dialog, wenn der Sprint nicht mehr in `open` oder `closed` steht; Fokus über `useDialogFocus` wie beim Schließen-Dialog.
- [ ] **Step 5:** `pnpm vitest run web/src/components/settings` → PASS.
- [ ] **Step 6: Docs.** UI §2.10: Tabellenzeile Sprints, Spalte Writes: `sprint_create`, `sprint_update`, `sprint_close` (mit `carry_over`); im Absatz »Listen« oder »Bestätigung« ein Satz: »Bearbeiten öffnet das Formular des Anlegens mit gesperrtem Slug, für offene wie geschlossene Sprints; gesendet wird nur, was sich geändert hat.«
- [ ] **Step 7: Commit** `feat(ui): Sprints in den Settings bearbeiten (ui.md §2.10)`.

### Task 5: Start-Prompts nennen den Sprint mit Ziel

**Files:**
- Modify: `src/loop/snapshot.ts`, `src/loop/prompt.ts`, `src/loop/execute.ts` (`startPhase`), `src/loop/triage.ts` (`startTriage`)
- Modify: `docs/proposals/backstube.md` (§2.8, §2.10.3), `docs/proposals/rueckfragen.md` (§2.7 »Kontext«)
- Test: `src/loop/snapshot.test.ts`, `src/loop/prompt.test.ts`, `src/loop/triage.test.ts`, `src/loop/execute.test.ts`, `test/loop/engine.e2e.test.ts`

**Interfaces:**
- Consumes: `orderOfIssue` (`src/loop/snapshot.ts`), `openSnapshot` (`src/services/read.ts`).
- Produces:
  ```ts
  /** Slug des Sprints, dessen Ziel eine Session für `id` bekommt (backstube.md §2.8). */
  export function goalSprintOf(
    ctx: ResolvedContext,
    db: DatabaseSync,
    snapshot: BacklogSnapshot,
    id: string,
  ): string | undefined;
  ```
  `startPrompt` und `triagePrompt` nehmen zusätzlich `sprint?: string`.

- [ ] **Step 1: Failing tests für `goalSprintOf`** in `src/loop/snapshot.test.ts`, mit dem dortigen Aufbau für Aufträge:
  - Sprint-Auftrag `s1`, Sprint mit Body `Ziel.`, Issue im Sprint → `'s1'`.
  - derselbe Aufbau, Body leer bzw. `' \n'` → `undefined`.
  - Sprint-Auftrag auf einen Slug, dessen Datei fehlt → `undefined`, kein Wurf.
  - Issue-Auftrag auf ein Issue, das `s1` angehört → `undefined`.
  - älterer Issue-Auftrag und jüngerer Sprint-Auftrag decken dasselbe Issue → `undefined`.
  - Issue ohne Auftrag → `undefined`.
- [ ] **Step 2: Failing tests für die Prompts** in `src/loop/prompt.test.ts`:

```ts
test('a sprint with a goal is named after triage and before the phase clauses', () => {
  expect(startPrompt({ ...base, triage: 'bs-triage', sprint: '2026-w47' })).toContain(
    'human `spw`, triage `bs-triage`, sprint `2026-w47`',
  );
  expect(startPrompt(base)).not.toContain('sprint');
});

test('the triage prompt names the sprint after the human', () => {
  expect(triagePrompt({ questions: ['bk-q1'], askedBy: 'bk-a', human: 'spw', sprint: '2026-w47' })).toBe(
    'Backstube triage. Questions `bk-q1` asked by `bk-a`, human `spw`, sprint `2026-w47`. Load the skill `backstube-triage`.',
  );
});
```

`base` ist die Eingabe, die die Nachbartests der Datei schon bauen; `human` dort übernehmen.

- [ ] **Step 3:** `pnpm vitest run src/loop/snapshot.test.ts src/loop/prompt.test.ts` → FAIL.
- [ ] **Step 4: `goalSprintOf`** neben `orderOfIssue`: Auftrag über `orderOfIssue`; nur `kind === 'sprint'` und `snapshot.sprints.get(order.ref)?.body.trim()` nicht leer liefert `order.ref`. **Prompts:** in `startPrompt` die Klausel ``, sprint `<slug>` `` direkt nach `triage`, in `triagePrompt` direkt nach `human`.
- [ ] **Step 5: Verdrahten.** `startPhase`: Snapshot der Identität `backstube` (`openSnapshot(await deps.as('backstube'))`, wie `startTriage`) und `sprint: goalSprintOf(ctx, deps.db, snapshot, s.issue)` an `startPrompt`, nur wenn definiert. `startTriage`: mit dem dort schon geöffneten Snapshot `goalSprintOf(ctx, deps.db, snapshot, a.askedBy ?? a.issue)` an `triagePrompt`. Der Fortsetzungs-Prompt (`resumePrompt`) bleibt unberührt.
- [ ] **Step 6: Tests der Verdrahtung.** `triage.test.ts`: neben dem Test mit dem Prompt aus Zeile 133 ein zweiter mit Sprint-Auftrag und Ziel, erwarteter Prompt mit ``, sprint `<slug>` `` nach `human`; eine Frage ohne `backstube.asked_by` im Sprint bekommt ihn über die Frage selbst. `execute.test.ts`: Start einer Phase unter einem Sprint-Auftrag mit Ziel → Prompt des `spawn` enthält ``sprint `<slug>` ``; ohne Ziel nicht. `engine.e2e.test.ts`: bestehende Erwartungen bleiben grün (dort hat der Sprint kein Ziel); ein Lauf mit Ziel im Sprint prüft beide Prompts.
- [ ] **Step 7:** `pnpm vitest run src/loop test/loop` → PASS.
- [ ] **Step 8: Docs.** BS §2.8, erster Absatz: der Prompt-Wortlaut bekommt nach `triage` den Zusatz ``sprint `<slug>` (nur unter einem Sprint-Auftrag, dessen Sprint ein Ziel hat)``, dazu der Satz: »`sprint` nennt den Sprint des Auftrags, zu dem das Issue gehört (bei mehreren der älteste, wie für `--workflow` und `--target`); die Session lädt sein Ziel per `sprint_get` (Body, BK §2.10). Ein Sprint, dem das Issue nur angehört, wird nicht genannt.« Punkt 1 der Liste (»Kontext laden«) nennt das Sprint-Ziel. BS §2.10.3 »Start«: Prompt-Wortlaut mit `sprint`, maßgeblich ist das fragende Issue, ohne `backstube.asked_by` die erste Frage. RF §2.7 »Kontext«: »… das Arbeits-Issue mit Kommentaren, das Ziel des Sprints aus dem Start-Prompt, …«.
- [ ] **Step 9: Commit** `feat(loop): Start-Prompts nennen den Sprint des Auftrags, wenn er ein Ziel hat (backstube.md §2.8, §2.10.3)`.

### Task 6: Sprint-Ziel als Quelle 6 in den Skills

**Files:**
- Modify: `skills/backstube-clarify/SKILL.md`, `skills/backstube-triage/SKILL.md`, `skills/backstube-worker/SKILL.md`
- Modify: `docs/proposals/backstube.md` (§2.10.3 »Begründet«, §2.10.4 Quellen), `docs/proposals/rueckfragen.md` (§2.9, falls dort die Vorgaben der Phase `spec` ihre Quellen aufzählen)
- Test: `src/loop/skills.test.ts`

**Interfaces:**
- Consumes: Prompt-Klausel ``sprint `<slug>` `` aus Task 5; MCP-Tool `sprint_get` (liefert `body`).
- Produces: Quelle 6 in `backstube-clarify` §1.

- [ ] **Step 1: Failing test** in `describe('the packaged skills')`:

```ts
test('the sprint goal is a source the three contracts load (backstube.md §2.10.4)', async () => {
  const read = (name: string) => readFile(join(pkg, name, 'SKILL.md'), 'utf8');
  const clarify = await read('backstube-clarify');
  expect(clarify).toMatch(/^6\. The goal of the sprint/m);
  for (const name of ['backstube-clarify', 'backstube-triage', 'backstube-worker']) {
    expect(await read(name)).toContain('`sprint_get`');
  }
  // Richtung, kein Auftrag.
  expect(clarify).toContain('never widens the scope of the issue');
});
```

- [ ] **Step 2:** `pnpm vitest run src/loop/skills.test.ts` → FAIL.
- [ ] **Step 3: `backstube-clarify`.** §1, neue Quelle: »6. The goal of the sprint the start prompt names (`sprint … `): `sprint_get` with that slug, the goal is `body`. Without a sprint in the prompt there is no such source, whatever sprints the issue belongs to.« Der Satz zum fehlenden Harness nennt die Quellen 4 bis 6. Darunter ein Absatz: Das Sprint-Ziel nennt die Richtung des Sprints; es begründet einen Vorschlag wie das Ziel des Issues, ist nicht bindend (bindend bleiben 1 bis 3) und »never widens the scope of the issue«; widersprechen sich Issue und Sprint-Ziel, ist das eine Frage. §2 »Decided in advance«: als Beleg zählt auch der Sprint-Slug.
- [ ] **Step 4: `backstube-triage`.** Einleitung: der Start-Prompt nennt unter einem Sprint-Auftrag den Sprint. §1: Punkt »When the prompt names a sprint, `sprint_get` with its slug: `body` is the sprint goal.« §4 »Grounded«: die Aufzählung der Quellen um »or the goal of the sprint the prompt names (slug)« ergänzen. §5 bleibt: Scope, Antwort des Menschen und bindende Quellen gehen vor.
- [ ] **Step 5: `backstube-worker`.** Kopf (Beschreibung des Start-Prompts) und §1 »Load the context«: derselbe Punkt wie in der Triage, mit dem Zusatz, dass das Ziel Kontext ist und das Issue den Scope setzt. »Workflow superpowers«, Phase `spec`: Was zwingend aus dem Sprint-Ziel folgt, ist eine »Constraints«-Zeile mit dem Sprint-Slug als Beleg. §6 »Questions«: Das Sprint-Ziel entscheidet keine offene Frage; sie geht an die Triage.
- [ ] **Step 6:** `pnpm vitest run src/loop/skills.test.ts` → PASS (auch `names only tools that backe mcp registers`).
- [ ] **Step 7: Docs.** BS §2.10.4, Quellenliste: »6. Das Ziel des Sprints, den der Start-Prompt nennt (§2.8).«, der Satz »Fehlt ein Harness, bleiben die Quellen 4 und 5« nennt 4 bis 6; ein Satz zum Gewicht: nicht bindend, Richtung statt Auftrag, erweitert den Scope des Issues nie, Widerspruch zwischen Issue und Sprint-Ziel ist eine Rückfrage. BS §2.10.3 »Begründet«: Klammer um »Ziel des Sprints« ergänzen. BS §2.5.2, Zeile `spec`: unverändert, die »Vorgaben« verweisen auf §2.10.4.
- [ ] **Step 8: Commit** `feat(loop): Sprint-Ziel als Quelle der Vorab-Klärung für Worker und Triage (backstube.md §2.10.4)`.

### Task 7: Abschluss

**Files:**
- Delete: `docs/superpowers/specs/2026-12-10-sprint-ziel-design.md`, `docs/superpowers/plans/2026-12-10-sprint-ziel.md`

- [ ] **Step 1:** `pnpm run lint` → ohne Befund.
- [ ] **Step 2:** `pnpm test` → grün, Coverage-Schwellen gehalten.
- [ ] **Step 3: Drift-Probe.** `grep -n 'sprint' docs/proposals/*.md skills/*/SKILL.md README.md` gegenlesen: Keine Stelle zählt die Sprint-Befehle oder die Quellen der Vorab-Klärung noch ohne `edit` bzw. ohne Quelle 6 auf.
- [ ] **Step 4:** Arbeitsablage löschen (Spec und Plan), sobald nichts mehr auf sie verweist (`grep -rn 'sprint-ziel' docs src skills`).
- [ ] **Step 5: Commit** `docs: Arbeitsablage zum Sprint-Ziel entfernt`.
