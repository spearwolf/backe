import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { tempDir } from '../../../test/helpers/backlog.ts';
import { openStateDb } from './open.ts';
import {
  countShiftIssues,
  endShift,
  getRun,
  insertFailure,
  insertMergeJob,
  insertOrder,
  insertRun,
  insertShift,
  insertShiftIssue,
  insertStepEvent,
  kvDelete,
  kvGet,
  kvIncr,
  kvSet,
  listFailures,
  listMergeJobs,
  listOrders,
  listRuns,
  listShiftIssues,
  listShifts,
  openShift,
  setOrderState,
  setShiftIssueSettled,
  updateMergeJob,
  updateRun,
} from './tables.ts';

const T0 = new Date('2026-01-02T03:04:05.000Z');
const T1 = new Date('2026-01-02T03:10:00.000Z');

async function open(): Promise<DatabaseSync> {
  return openStateDb(join(await tempDir(), 'state.db')).db;
}

const runInput = (issue: string, phase = 'build') => ({
  issue_id: issue,
  phase,
  slot: 'bs-w1',
  harness: 'claude',
  cwd: '/tmp/x',
  handle: null,
  status: 'running' as const,
  started_at: T0.toISOString(),
  heartbeat_at: T0.toISOString(),
});

describe('runs', () => {
  test('insertRun speichert resumed_from; ohne Angabe sind die Wiederaufnahme-Spalten null', async () => {
    const db = await open();
    const first = insertRun(db, runInput('bk-7f3k2'));
    expect(first).toMatchObject({ acp_session: null, resumed_from: null, asking_since: null });
    const next = insertRun(db, { ...runInput('bk-7f3k2'), resumed_from: first.id });
    expect(getRun(db, next.id)?.resumed_from).toBe(first.id);
  });

  test('updateRun schreibt parked, acp_session und asking_since', async () => {
    const db = await open();
    const first = insertRun(db, runInput('bk-7f3k2'));
    updateRun(db, first.id, { status: 'parked', asking_since: null, acp_session: 's-1' });
    expect(getRun(db, first.id)).toMatchObject({
      status: 'parked',
      asking_since: null,
      acp_session: 's-1',
    });
  });

  test('insertRun vergibt bs-<issue>-<phase>-<n> mit kleinstem freiem n', async () => {
    const db = await open();
    expect(insertRun(db, runInput('bk-7f3k2')).id).toBe('bs-bk-7f3k2-build-1');
    expect(insertRun(db, runInput('bk-7f3k2')).id).toBe('bs-bk-7f3k2-build-2');
    expect(insertRun(db, runInput('bk-7f3k2', 'review')).id).toBe('bs-bk-7f3k2-review-1');
    db.prepare("DELETE FROM runs WHERE id = 'bs-bk-7f3k2-build-1'").run();
    expect(insertRun(db, runInput('bk-7f3k2')).id).toBe('bs-bk-7f3k2-build-1');
    expect(insertRun(db, runInput('bk-7f3k2')).id).toBe('bs-bk-7f3k2-build-3');
  });

  test('insertRun liefert die Zeile mit ended_at null', async () => {
    const db = await open();
    expect(insertRun(db, runInput('bk-a'))).toEqual({
      ...runInput('bk-a'),
      id: 'bs-bk-a-build-1',
      ended_at: null,
      acp_session: null,
      resumed_from: null,
      asking_since: null,
    });
  });

  test('insertRun übernimmt eine vorgegebene ID', async () => {
    const db = await open();
    expect(insertRun(db, { ...runInput('bk-a'), id: 'bs-bk-a-build-7' }).id).toBe(
      'bs-bk-a-build-7',
    );
    expect(listRuns(db).map((r) => r.id)).toEqual(['bs-bk-a-build-7']);
    expect(insertRun(db, runInput('bk-a')).id).toBe('bs-bk-a-build-1');
  });

  test('listRuns filtert nach Status und Issue', async () => {
    const db = await open();
    const a = insertRun(db, runInput('bk-a'));
    insertRun(db, runInput('bk-b'));
    updateRun(db, a.id, { status: 'done', ended_at: T1.toISOString() });
    expect(listRuns(db).map((r) => r.id)).toEqual(['bs-bk-a-build-1', 'bs-bk-b-build-1']);
    expect(listRuns(db, { status: ['running'] }).map((r) => r.id)).toEqual(['bs-bk-b-build-1']);
    expect(listRuns(db, { issues: ['bk-a'] })[0]).toMatchObject({
      status: 'done',
      ended_at: T1.toISOString(),
    });
    expect(listRuns(db, { issues: ['bk-a'], status: ['running'] })).toEqual([]);
    expect(listRuns(db, { issues: [] })).toEqual([]);
  });

  test('listRuns mit endedSince liefert nur Runs, die ab dann endeten', async () => {
    const db = await open();
    const a = insertRun(db, runInput('bk-a'));
    const b = insertRun(db, runInput('bk-b'));
    insertRun(db, runInput('bk-c'));
    updateRun(db, a.id, { status: 'done', ended_at: T0.toISOString() });
    updateRun(db, b.id, { status: 'failed', ended_at: T1.toISOString() });
    expect(listRuns(db, { endedSince: T1.toISOString() }).map((r) => r.id)).toEqual([b.id]);
    expect(listRuns(db, { endedSince: T0.toISOString() }).map((r) => r.id)).toEqual([a.id, b.id]);
    expect(listRuns(db, { issues: ['bk-a'], endedSince: T1.toISOString() })).toEqual([]);
  });

  test('updateRun mit leerem Patch ändert nichts', async () => {
    const db = await open();
    const run = insertRun(db, runInput('bk-a'));
    updateRun(db, run.id, {});
    expect(listRuns(db)).toEqual([run]);
  });

  test('updateRun setzt handle und heartbeat_at', async () => {
    const db = await open();
    const run = insertRun(db, runInput('bk-a'));
    updateRun(db, run.id, { handle: 'tmux-1', heartbeat_at: T1.toISOString() });
    expect(listRuns(db)[0]).toMatchObject({ handle: 'tmux-1', heartbeat_at: T1.toISOString() });
  });
});

describe('step_events', () => {
  test('insertStepEvent liefert die id und speichert die Zeile', async () => {
    const db = await open();
    const run = insertRun(db, runInput('bk-a'));
    const id = insertStepEvent(
      db,
      {
        tick: 1,
        issue_id: 'bk-a',
        run_id: run.id,
        action: 'spawn',
        rule: '2.3',
        status: 'started',
        payload_json: '{"x":1}',
      },
      T0,
    );
    expect(id).toBe(1);
    expect(db.prepare('SELECT * FROM step_events WHERE id = ?').get(id)).toMatchObject({
      rule: '2.3',
      payload_json: '{"x":1}',
      created_at: T0.toISOString(),
    });
  });

  test('unbekannte run_id scheitert am Fremdschlüssel', async () => {
    const db = await open();
    expect(() =>
      insertStepEvent(db, {
        tick: 1,
        issue_id: null,
        run_id: 'bs-nope-build-1',
        action: 'spawn',
        rule: '2.3',
        status: 'started',
        payload_json: null,
      }),
    ).toThrow(/FOREIGN KEY/);
  });
});

describe('orders', () => {
  test('listOrders liefert aufsteigend nach id, Defaults greifen', async () => {
    const db = await open();
    insertOrder(db, { kind: 'issue', ref: 'bk-b' }, T0);
    insertOrder(db, { kind: 'sprint', ref: 'fix', level: 'leaf', close: 0 }, T0);
    const orders = listOrders(db);
    expect(orders.map((o) => o.ref)).toEqual(['bk-b', 'fix']);
    expect(orders[0]).toMatchObject({
      level: null,
      workflow: null,
      target: null,
      close: 1,
      state: 'active',
      created_at: T0.toISOString(),
      ended_at: null,
    });
    expect(orders[1]).toMatchObject({ level: 'leaf', close: 0 });
  });

  test('setOrderState und Filter nach Zustand', async () => {
    const db = await open();
    const a = insertOrder(db, { kind: 'issue', ref: 'bk-a' });
    insertOrder(db, { kind: 'issue', ref: 'bk-b' });
    setOrderState(db, a.id, 'done', T1.toISOString());
    expect(listOrders(db, { state: ['active'] }).map((o) => o.ref)).toEqual(['bk-b']);
    expect(listOrders(db, { state: ['done', 'stopped'] })[0]).toMatchObject({
      ref: 'bk-a',
      ended_at: T1.toISOString(),
    });
    setOrderState(db, a.id, 'stuck');
    expect(listOrders(db, { state: ['stuck'] })[0]?.ended_at).toBeNull();
  });

  test('setOrderState mit from ändert nur aus diesen Zuständen', async () => {
    const db = await open();
    const a = insertOrder(db, { kind: 'issue', ref: 'bk-a' });
    expect(setOrderState(db, a.id, 'stopped', T1.toISOString(), ['active', 'stuck'])).toBe(true);
    expect(setOrderState(db, a.id, 'done', T1.toISOString(), ['active', 'stuck'])).toBe(false);
    expect(listOrders(db)[0]?.state).toBe('stopped');
  });
});

describe('merge_jobs', () => {
  const job = { issue_id: 'bk-a', repo: '/r', target: 'main', branch: 'bs/bk-a' };

  test('insertMergeJob setzt Defaults und Zeitstempel', async () => {
    const db = await open();
    const row = insertMergeJob(db, job, T0);
    expect(row).toMatchObject({
      ...job,
      kind: 'issue',
      status: 'pending',
      step: null,
      push_attempts: 0,
      created_at: T0.toISOString(),
      updated_at: T0.toISOString(),
    });
    expect(listMergeJobs(db)).toEqual([row]);
  });

  test('updateMergeJob setzt updated_at, lässt created_at stehen', async () => {
    const db = await open();
    const row = insertMergeJob(db, job, T0);
    updateMergeJob(db, row.id, { status: 'running', step: 'base', push_attempts: 2 }, T1);
    expect(listMergeJobs(db)[0]).toMatchObject({
      status: 'running',
      step: 'base',
      push_attempts: 2,
      created_at: T0.toISOString(),
      updated_at: T1.toISOString(),
    });
  });

  test('listMergeJobs filtert nach Status und Issue', async () => {
    const db = await open();
    const a = insertMergeJob(db, job, T0);
    insertMergeJob(db, { ...job, issue_id: 'bk-b', kind: 'docs' }, T0);
    updateMergeJob(db, a.id, { status: 'merged' }, T1);
    expect(listMergeJobs(db, { status: ['pending'] }).map((j) => j.issue_id)).toEqual(['bk-b']);
    expect(listMergeJobs(db, { issues: ['bk-a'] }).map((j) => j.status)).toEqual(['merged']);
  });

  test('updateMergeJob lehnt unbekannte Spalten ab', async () => {
    const db = await open();
    const row = insertMergeJob(db, job, T0);
    expect(() => updateMergeJob(db, row.id, { 'id = 1; --': 'x' } as never)).toThrow(/column/);
  });
});

describe('failures', () => {
  test('listFailures liefert aufsteigend nach round, nur für das Issue', async () => {
    const db = await open();
    const mj = insertMergeJob(
      db,
      { issue_id: 'bk-a', repo: '/r', target: 'main', branch: 'b' },
      T0,
    );
    insertFailure(db, { issue_id: 'bk-a', round: 2, kind: 'verify_failed', fingerprint: 'f2' }, T0);
    insertFailure(
      db,
      { issue_id: 'bk-a', round: 1, kind: 'conflict', fingerprint: 'f1', merge_job_id: mj.id },
      T0,
    );
    insertFailure(db, { issue_id: 'bk-b', round: 1, kind: 'conflict', fingerprint: 'g' }, T0);
    const rows = listFailures(db, 'bk-a');
    expect(rows.map((r) => r.round)).toEqual([1, 2]);
    expect(rows[0]).toMatchObject({
      merge_job_id: mj.id,
      feedback: null,
      created_at: T0.toISOString(),
    });
    expect(rows[1]?.merge_job_id).toBeNull();
  });
});

describe('kv', () => {
  test('get, set, delete', async () => {
    const db = await open();
    expect(kvGet(db, 'k')).toBeUndefined();
    kvSet(db, 'k', 'a');
    kvSet(db, 'k', 'b');
    expect(kvGet(db, 'k')).toBe('b');
    kvDelete(db, 'k');
    expect(kvGet(db, 'k')).toBeUndefined();
  });

  test('kvIncr zählt ab 1', async () => {
    const db = await open();
    expect(kvIncr(db, 'tick')).toBe(1);
    expect(kvIncr(db, 'tick')).toBe(2);
    expect(kvGet(db, 'tick')).toBe('2');
  });
});

describe('shifts', () => {
  const t0 = T0.toISOString();
  const t1 = T1.toISOString();

  test('at most one shift is open', async () => {
    const db = await open();
    insertShift(db, 'a', t0);
    expect(() => insertShift(db, 'b', t1)).toThrow();
    endShift(db, 'a', t1);
    insertShift(db, 'b', t1);
    expect(openShift(db)?.id).toBe('b');
    expect(listShifts(db).map((s) => s.id)).toEqual(['b', 'a']);
    db.close();
  });

  test('a shift issue is inserted once and keeps its first seen_at', async () => {
    const db = await open();
    insertShift(db, 'a', t0);
    expect(insertShiftIssue(db, 'a', 'bk-1', t0)).toBe(true);
    expect(insertShiftIssue(db, 'a', 'bk-1', t1)).toBe(false);
    setShiftIssueSettled(db, 'a', 'bk-1', t1);
    expect(listShiftIssues(db, 'a')).toEqual([
      { shift_id: 'a', issue_id: 'bk-1', seen_at: t0, settled_at: t1 },
    ]);
    setShiftIssueSettled(db, 'a', 'bk-1', null);
    expect(listShiftIssues(db, 'a')[0]?.settled_at).toBeNull();
    db.close();
  });

  test('countShiftIssues counts the members of the given shifts in one query', async () => {
    const db = await open();
    insertShift(db, 'a', t0);
    endShift(db, 'a', t1);
    insertShift(db, 'b', t1);
    endShift(db, 'b', t1);
    insertShift(db, 'c', t1);
    insertShiftIssue(db, 'a', 'bk-1', t0);
    insertShiftIssue(db, 'a', 'bk-2', t0);
    insertShiftIssue(db, 'b', 'bk-1', t1);
    expect(countShiftIssues(db, ['a', 'b', 'c'])).toEqual(
      new Map([
        ['a', 2],
        ['b', 1],
      ]),
    );
    // Eine Schicht, nach der niemand fragt, wird nicht gezählt.
    expect(countShiftIssues(db, ['b'])).toEqual(new Map([['b', 1]]));
    expect(countShiftIssues(db, [])).toEqual(new Map());
    db.close();
  });

  test('listShifts breaks a tie of started_at by insertion, newest first', async () => {
    const db = await open();
    // Die UUIDs sortieren gegen die Reihenfolge der Anlage.
    insertShift(db, 'z', t0);
    endShift(db, 'z', t0);
    insertShift(db, 'a', t0);
    expect(listShifts(db).map((s) => s.id)).toEqual(['a', 'z']);
    db.close();
  });

  test('listShifts with a limit returns only the newest', async () => {
    const db = await open();
    insertShift(db, 'a', t0);
    endShift(db, 'a', t0);
    insertShift(db, 'b', t1);
    endShift(db, 'b', t1);
    insertShift(db, 'c', t1);
    expect(listShifts(db, 2).map((s) => s.id)).toEqual(['c', 'b']);
    db.close();
  });
});

describe('id lists longer than one statement may bind', () => {
  // Über der Grenze von SQLite (32766 Variablen je Anweisung in node:sqlite).
  const many = Array.from({ length: 40_000 }, (_, i) => `bk-${String(i).padStart(5, '0')}`);

  test('listMergeJobs filters by them and keeps the id order across chunks', async () => {
    const db = await open();
    const late = insertMergeJob(
      db,
      { issue_id: 'bk-39999', repo: '/r', target: 'main', branch: 'b' },
      T0,
    );
    const early = insertMergeJob(
      db,
      { issue_id: 'bk-00000', repo: '/r', target: 'main', branch: 'b' },
      T0,
    );
    insertMergeJob(db, { issue_id: 'other', repo: '/r', target: 'main', branch: 'b' }, T0);
    expect(listMergeJobs(db, { issues: many }).map((j) => j.id)).toEqual([late.id, early.id]);
    db.close();
  });

  test('listFailures takes them in one call, by issue, then round', async () => {
    const db = await open();
    insertFailure(db, { issue_id: 'bk-39999', round: 1, kind: 'conflict', fingerprint: 'z' }, T0);
    insertFailure(db, { issue_id: 'bk-00000', round: 2, kind: 'conflict', fingerprint: 'b' }, T0);
    insertFailure(db, { issue_id: 'bk-00000', round: 1, kind: 'conflict', fingerprint: 'a' }, T0);
    insertFailure(db, { issue_id: 'other', round: 1, kind: 'conflict', fingerprint: 'x' }, T0);
    expect(listFailures(db, many).map((f) => f.fingerprint)).toEqual(['a', 'b', 'z']);
    expect(listFailures(db, [])).toEqual([]);
    db.close();
  });
});
