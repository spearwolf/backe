/**
 * Tab Loop gegen einen Fake-Loop (ui.md §2.18, §5): Der Test spielt die Engine und schreibt
 * `state.db` selbst; die Seite muss jeden Commit live zeigen (Slot wechselt, Job rückt vor), und die
 * Notbremse muss in `state.db` ankommen. Gewartet wird auf Zustände, nie auf Zeit.
 */
import type { Page } from '@playwright/test';
import {
  insertMergeJob,
  insertOrder,
  insertRun,
  insertStepEvent,
  kvGet,
  kvSet,
  listRuns,
  updateMergeJob,
  updateRun,
} from '../../src/loop/db/tables.ts';
import { test as base, expect, type FakeLoop, fakeLoop } from './fixture.ts';

type Loop = FakeLoop & {
  /**
   * Drei Issues in `acme`: `first` hält `bs-w1`, `next` folgt ihm, `merging` steht in der Queue.
   * Das Journal hat schon vor dem Start der Seite einen Eintrag (`hold` für `merging`).
   */
  ids: { first: string; next: string; merging: string };
  /** ID des laufenden Merge-Jobs. */
  job: number;
};

const REPO = 'webapp';

const test = base.extend<{ loop: Loop }>({
  // Vor `ui`: Der Server sieht die Loop-Config schon beim Start.
  loop: async ({ home }, use) => {
    const id = async (title: string) => (await home.cli(['new', '-t', title])).trim();
    const ids = {
      first: await id('First run'),
      next: await id('Next run'),
      merging: await id('Merging'),
    };
    const loop = await fakeLoop(home, 'acme');
    try {
      const now = new Date().toISOString();
      for (const ref of Object.values(ids)) insertOrder(loop.db, { kind: 'issue', ref });
      insertRun(loop.db, {
        issue_id: ids.first,
        phase: 'build',
        slot: 'bs-w1',
        harness: null,
        cwd: loop.paths.scratch,
        handle: null,
        status: 'running',
        started_at: now,
        heartbeat_at: now,
      });
      const job = insertMergeJob(loop.db, {
        issue_id: ids.merging,
        repo: REPO,
        target: 'main',
        branch: `backstube/${ids.merging}`,
        status: 'running',
        step: 'apply',
      });
      insertStepEvent(loop.db, {
        tick: 1,
        issue_id: ids.merging,
        run_id: null,
        action: 'hold',
        rule: '2.1',
        status: 'skipped',
        payload_json: null,
      });
      await use({ ...loop, ids, job: job.id });
    } finally {
      loop.close();
    }
  },
  // `loop` vor `ui`: Playwright baut die Fixtures in der Reihenfolge der Parameter auf.
  ui: async ({ loop, ui }, use) => {
    void loop;
    await use(ui);
  },
});

const region = (page: Page, name: string) => page.getByRole('region', { name, exact: true });

async function openLoopTab(page: Page): Promise<void> {
  await page.getByRole('tab', { name: 'Loop' }).click();
  await expect(page).toHaveURL(/\/b\/acme\/loop$/);
  await expect(region(page, 'Loop status')).toContainText('Loop running');
}

const pausedIn = (loop: FakeLoop) => JSON.parse(kvGet(loop.db, 'paused') ?? 'null') as unknown;

test('shows a slot change and a merge step from state.db live', async ({ app, loop }) => {
  await openLoopTab(app);
  const w1 = region(app, 'Slots').getByRole('listitem').filter({ hasText: 'bs-w1' });
  await expect(w1.getByRole('link', { name: loop.ids.first })).toBeVisible();
  const queue = region(app, 'Merge queues')
    .getByRole('listitem')
    .filter({ hasText: `${REPO} → main` });
  await expect(queue).toContainText('2/6 apply');

  // Run-Wechsel in einer Transaktion: Der alte Lauf endet, der neue beginnt, das Journal meldet ihn.
  const now = new Date().toISOString();
  loop.db.exec('BEGIN IMMEDIATE');
  for (const old of listRuns(loop.db, { issues: [loop.ids.first] })) {
    updateRun(loop.db, old.id, { status: 'done', ended_at: now });
  }
  const run = insertRun(loop.db, {
    issue_id: loop.ids.next,
    phase: 'spec',
    slot: 'bs-w1',
    harness: null,
    cwd: loop.paths.scratch,
    handle: null,
    status: 'running',
    started_at: now,
    heartbeat_at: now,
  });
  insertStepEvent(loop.db, {
    tick: 2,
    issue_id: loop.ids.next,
    run_id: run.id,
    action: 'spawn',
    rule: 'dispatch',
    status: 'succeeded',
    payload_json: null,
  });
  loop.db.exec('COMMIT');

  await expect(w1.getByRole('link', { name: loop.ids.next })).toBeVisible();
  await expect(w1).toContainText('phase: spec');
  await expect(w1.getByRole('link', { name: loop.ids.first })).toHaveCount(0);
  const journal = region(app, 'Journal');
  await expect(journal.getByRole('row').filter({ hasText: 'spawn' })).toContainText(loop.ids.next);

  updateMergeJob(loop.db, loop.job, { step: 'verify', verify_started_at: now });
  await expect(queue).toContainText('4/6 verify');
});

test('shows journal entries written before the page opened', async ({ app, loop }) => {
  await openLoopTab(app);
  // Der Server schickt nur neue Einträge; den alten holt die erste Seite des Journals.
  const row = region(app, 'Journal').getByRole('row').filter({ hasText: 'hold' });
  await expect(row).toContainText(loop.ids.merging);
  await expect(row).toContainText('2.1');
});

test('pauses at once and resumes after the dialog', async ({ app, loop }) => {
  await openLoopTab(app);
  const status = region(app, 'Loop status');

  await status.getByRole('button', { name: 'Pause' }).click();
  await expect(status.getByText('paused', { exact: true })).toBeVisible();
  expect(pausedIn(loop)).toEqual({ all: true, repos: [] });

  await status.getByRole('button', { name: 'Resume', exact: true }).click();
  const dialog = app.getByRole('dialog', { name: 'Resume the loop?' });
  await dialog.getByRole('button', { name: 'Resume', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(status.getByText('paused', { exact: true })).toHaveCount(0);
  await expect(status.getByRole('button', { name: 'Pause' })).toBeVisible();
  expect(pausedIn(loop)).toEqual({ all: false, repos: [] });
});

test('pauses a merge queue on its own, without a dialog', async ({ app, loop }) => {
  await openLoopTab(app);
  const queue = region(app, 'Merge queues')
    .getByRole('listitem')
    .filter({ hasText: `${REPO} → main` });

  await queue.getByRole('button', { name: `Pause ${REPO}` }).click();
  await expect(queue.getByRole('button', { name: `Resume ${REPO}` })).toBeVisible();
  await expect(queue.getByRole('button', { name: `Pause ${REPO}` })).toHaveCount(0);
  await expect(app.getByRole('dialog')).toHaveCount(0);
  expect(pausedIn(loop)).toEqual({ all: false, repos: [REPO] });
});

test('resumes a paused merge queue on its own', async ({ app, loop }) => {
  kvSet(loop.db, 'paused', JSON.stringify({ all: false, repos: [REPO] }));
  await openLoopTab(app);
  const queue = region(app, 'Merge queues')
    .getByRole('listitem')
    .filter({ hasText: `${REPO} → main` });
  await expect(region(app, 'Loop status')).toContainText(`paused: ${REPO}`);

  await queue.getByRole('button', { name: `Resume ${REPO}` }).click();
  const dialog = app.getByRole('dialog', { name: `Resume ${REPO}?` });
  await dialog.getByRole('button', { name: 'Resume', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(queue.getByRole('button', { name: `Resume ${REPO}` })).toHaveCount(0);
  expect(pausedIn(loop)).toEqual({ all: false, repos: [] });
});
