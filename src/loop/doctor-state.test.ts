import { readFile, rm, writeFile } from 'node:fs/promises';
import { type LoopFixture, loopFixture } from '../../test/helpers/loop.ts';
import type { DoctorCheck } from '../services/doctor.ts';
import { createIssue, moveIssue } from '../services/issues.ts';
import {
  getShift,
  insertMergeJob,
  insertRun,
  insertShift,
  kvSet,
  listMergeJobs,
  listRuns,
  updateMergeJob,
} from './db/tables.ts';
import { checkState } from './doctor-state.ts';
import { acquireInstance } from './instance.ts';
import { journalEvent, readJournal } from './journal.ts';
import { setPaused } from './pause.ts';

let f: LoopFixture;

const NOW = '2026-12-10T12:00:00.000Z';
const alive = { host: 'h1', isAlive: () => true, bootTime: 0 };

const state = async (over: { fix?: boolean; lock?: typeof alive } = {}) =>
  checkState({
    ctx: await f.b.context(),
    homes: f.b.homes,
    cfg: f.cfg,
    now: () => new Date(NOW),
    ...over,
  });

const byId = (checks: DoctorCheck[], id: string) => checks.find((c) => c.id === id) as DoctorCheck;

/** Ein Run auf `running`; `handle: null` ist einer, dessen Session nie gestartet ist. */
const run = (issue: string, handle: string | null = 'h') =>
  insertRun(f.db, {
    issue_id: issue,
    phase: 'build',
    slot: 'bs-w1',
    harness: 'fake',
    cwd: '/x',
    handle,
    status: 'running',
    started_at: '2026-12-06T09:00:00.000Z',
    heartbeat_at: '2026-12-06T09:00:00.000Z',
  }).id;

const runningJob = (issue: string) => {
  const { id } = insertMergeJob(f.db, {
    issue_id: issue,
    repo: 'webapp',
    target: 'default',
    branch: 'b',
  });
  updateMergeJob(f.db, id, { status: 'running', step: 'verify' });
  return id;
};

const heldIssue = (props: string[] = [], title = 'Held') =>
  f.issue({ title, state: 'in_progress', assignee: 'bs-w1', props });

const instance = () => acquireInstance(f.db, { host: 'h1', pid: 4711, started_at: NOW }, alive);

beforeEach(async () => {
  f = await loopFixture({ slots: ['bs-w1', 'bs-w2'], remote: false });
});

describe('checkState: Befunde', () => {
  test('ruhiger Zustand: jeder Check ok, in fester Reihenfolge', async () => {
    const checks = await state();

    expect(checks.map((c) => [c.id, c.status])).toEqual([
      ['loop.state.instance', 'ok'],
      ['loop.state.orders', 'ok'],
      ['loop.state.runs', 'ok'],
      ['loop.state.merges', 'ok'],
      ['loop.state.shift', 'ok'],
      ['loop.state.paused', 'ok'],
      ['loop.state.held', 'ok'],
    ]);
  });

  test('ohne state.db: eine Zeile loop.state, nichts wird angelegt', async () => {
    f.db.close();
    for (const suffix of ['', '-wal', '-shm'])
      await rm(`${f.paths.stateDb}${suffix}`, { force: true });

    const checks = await state({ fix: true });

    expect(checks).toMatchObject([{ id: 'loop.state', status: 'ok' }]);
    expect(checks).toHaveLength(1);
    await expect(rm(f.paths.stateDb)).rejects.toThrow();
  });

  test('eine unlesbare state.db: eine Warnung loop.state', async () => {
    f.db.close();
    for (const suffix of ['-wal', '-shm']) await rm(`${f.paths.stateDb}${suffix}`, { force: true });
    await writeFile(f.paths.stateDb, 'kein sqlite');

    const checks = await state({ fix: true });

    expect(checks).toMatchObject([{ id: 'loop.state', status: 'warn' }]);
    expect(checks).toHaveLength(1);
  });

  test('instance nennt die laufende Instanz, sonst den letzten Tick', async () => {
    kvSet(f.db, 'last_tick', '2026-12-06T10:35:47.021Z');
    expect(byId(await state(), 'loop.state.instance').detail).toContain('2026-12-06T10:35:47.021Z');

    instance();

    const check = byId(await state({ lock: alive }), 'loop.state.instance');
    expect(check.status).toBe('ok');
    expect(check.detail).toContain('4711');
  });

  test('Aufträge ohne Instanz warnen und nennen start, stop und --clear; mit Instanz sind sie ok', async () => {
    const order = f.order('sprint', 's1');

    const check = byId(await state(), 'loop.state.orders');

    expect(check.status).toBe('warn');
    expect(check.detail).toContain(`${order} (sprint s1`);
    for (const cmd of ['backe loop start', 'backe loop stop', '--clear']) {
      expect(check.hint).toContain(cmd);
    }

    instance();
    expect(byId(await state({ lock: alive }), 'loop.state.orders').status).toBe('ok');
  });

  test('Runs und Merge-Jobs auf running ohne Instanz warnen mit --fix; mit Instanz sind sie ok', async () => {
    const id = await heldIssue();
    const runId = run(id);
    const jobId = runningJob(id);

    const checks = await state();

    expect(byId(checks, 'loop.state.runs')).toMatchObject({ status: 'warn' });
    expect(byId(checks, 'loop.state.runs').detail).toContain(runId);
    expect(byId(checks, 'loop.state.runs').hint).toContain('--fix');
    expect(byId(checks, 'loop.state.merges')).toMatchObject({ status: 'warn' });
    expect(byId(checks, 'loop.state.merges').detail).toContain(String(jobId));
    expect(byId(checks, 'loop.state.merges').hint).toContain('--fix');

    instance();
    const live = await state({ lock: alive });
    expect(byId(live, 'loop.state.runs').status).toBe('ok');
    expect(byId(live, 'loop.state.merges').status).toBe('ok');
  });

  test('eine offene Schicht ohne Arbeit warnt; mit einem Auftrag ist sie ok', async () => {
    insertShift(f.db, 'shift-1', '2026-12-06T08:00:00.000Z');

    const check = byId(await state(), 'loop.state.shift');
    expect(check.status).toBe('warn');
    expect(check.hint).toContain('--fix');

    f.order('sprint', 's1');
    expect(byId(await state(), 'loop.state.shift').status).toBe('ok');
  });

  test('die Notbremse warnt mit resume', async () => {
    await setPaused({ homes: f.b.homes, backlog: 'acme', pause: true, repo: 'webapp' });

    const check = byId(await state(), 'loop.state.paused');

    expect(check.status).toBe('warn');
    expect(check.detail).toContain('webapp');
    expect(check.hint).toContain('backe loop resume');
  });

  test('ein gehaltenes Issue außerhalb jedes laufenden Auftrags warnt; im Auftrag ist es ok', async () => {
    const id = await heldIssue();
    const settled = await heldIssue([], 'Settled');
    await moveIssue(await f.b.context(), settled, { to: 'cancelled' });

    const check = byId(await state(), 'loop.state.held');

    expect(check.status).toBe('warn');
    expect(check.detail).toContain(id);
    expect(check.detail).not.toContain(settled);
    expect(check.hint).toContain('--reset');

    f.order('issue', id);
    expect(byId(await state(), 'loop.state.held').status).toBe('ok');
  });

  test('on_hold: der Hinweis nennt resume und --reset', async () => {
    const id = await heldIssue();
    await moveIssue(await f.b.context(), id, { to: 'on_hold' });

    const check = byId(await state(), `loop.state.issue.${id}`);

    expect(check.status).toBe('warn');
    expect(check.hint).toContain(`backe issue resume ${id}`);
    expect(check.hint).toContain(`backe loop doctor --reset ${id}`);
  });

  test('eskaliert: der Hinweis nennt decide mit der Entscheidung', async () => {
    const id = await heldIssue();
    const decision = await createIssue(await f.as('backstube'), {
      title: 'Issue kommt nicht weiter',
      type: 'decision',
      decision: {
        options: [
          { key: 'continue', title: 'Weiter', consequence: 'Es geht weiter.' },
          { key: 'hold', title: 'Anhalten', consequence: 'Das Issue ruht.' },
        ],
      },
      assignee: f.b.handle,
    });
    await moveIssue(await f.as('backstube'), id, {
      to: 'blocked',
      blockedBy: [decision.id as string],
    });

    const check = byId(await state(), `loop.state.issue.${id}`);

    expect(check.detail).toContain('Issue kommt nicht weiter');
    expect(check.hint).toContain(`backe issue decide ${decision.id}`);
    expect(check.hint).toContain(`--reset ${id}`);
  });

  test('an der Allowlist: der Befund nennt die abgelehnten Anfragen, der Hinweis die Allowlist', async () => {
    const id = await heldIssue(['backstube.workflow=task', 'backstube.status=failed']);
    const runId = run(id);
    journalEvent(
      f.db,
      {
        tick: 1,
        issue_id: id,
        run_id: runId,
        action: 'permission',
        rule: 'runtime',
        payload: { view: { kind: 'execute', command: 'pnpm run build' }, reason: 'not_listed' },
      },
      'skipped',
    );

    // Ablehnen kann nur eine eigene Allowlist, die Vorgabe erlaubt alles außer der Sperrliste.
    const raw = JSON.parse(await readFile(f.paths.config, 'utf8'));
    await writeFile(
      f.paths.config,
      JSON.stringify({ ...raw, harnesses: { fake: { ...raw.harnesses.fake, allow: ['read'] } } }),
    );
    const check = byId(await state(), `loop.state.issue.${id}`);

    expect(check.status).toBe('warn');
    expect(check.detail).toContain('pnpm run build');
    expect(check.hint).toContain('allow');
    expect(check.hint).toContain(f.paths.config);
    expect(check.hint).toContain(`--reset ${id}`);
  });
});

describe('checkState: --fix', () => {
  test('schließt Runs mit Handle, stellt Merge-Jobs zurück und beendet die verwaiste Schicht', async () => {
    const id = await heldIssue();
    const spawned = run(id);
    const jobId = runningJob(id);
    insertShift(f.db, 'shift-1', '2026-12-06T08:00:00.000Z');

    const checks = await state({ fix: true });

    expect(listRuns(f.db).find((r) => r.id === spawned)).toMatchObject({
      status: 'killed',
      ended_at: NOW,
    });
    expect(listMergeJobs(f.db).find((j) => j.id === jobId)).toMatchObject({
      status: 'pending',
      step: null,
    });
    expect(getShift(f.db, 'shift-1')?.ended_at).toBe(NOW);
    for (const check of ['runs', 'merges', 'shift']) {
      expect(byId(checks, `loop.state.${check}`).status).toBe('ok');
    }
    expect(byId(checks, 'loop.state.runs').detail).toContain(spawned);
    expect(byId(checks, 'loop.state.merges').detail).toContain(String(jobId));
    expect(readJournal(f.db, { limit: 10 }).events).toMatchObject([
      { rule: 'doctor', action: 'close_run', status: 'succeeded', run_id: spawned, issue_id: id },
    ]);
  });

  test('ein Run ohne Handle bleibt stehen: Der nächste Start erkennt ihn nur auf running als nie gestartet', async () => {
    const id = await heldIssue();
    const unspawned = run(id, null);

    const check = byId(await state({ fix: true }), 'loop.state.runs');

    expect(listRuns(f.db).find((r) => r.id === unspawned)?.status).toBe('running');
    expect(check.status).toBe('warn');
    expect(check.detail).toContain(unspawned);
    expect(check.hint).toContain('backe loop start');
  });

  test('lebt eine Instanz, bleibt der Zustand unberührt', async () => {
    const id = await heldIssue();
    const runId = run(id);
    const jobId = runningJob(id);
    instance();

    await state({ fix: true, lock: alive });

    expect(listRuns(f.db).find((r) => r.id === runId)?.status).toBe('running');
    expect(listMergeJobs(f.db).find((j) => j.id === jobId)?.status).toBe('running');
  });

  test('eine state.db mit älterem Schema migriert der Doctor nicht und repariert sie nicht', async () => {
    const id = await heldIssue();
    const runId = run(id);
    kvSet(f.db, 'schema_version', '2');

    await state({ fix: true });

    expect(listRuns(f.db).find((r) => r.id === runId)?.status).toBe('running');
  });

  test('ohne --fix schreibt der Zustandsteil nichts', async () => {
    const id = await heldIssue();
    const runId = run(id);
    insertShift(f.db, 'shift-1', '2026-12-06T08:00:00.000Z');

    await state();

    expect(listRuns(f.db).find((r) => r.id === runId)?.status).toBe('running');
    expect(getShift(f.db, 'shift-1')?.ended_at).toBeNull();
    expect(readJournal(f.db, { limit: 10 }).events).toEqual([]);
  });
});
