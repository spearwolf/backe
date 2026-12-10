import type { DatabaseSync } from 'node:sqlite';
import type { State } from '../core/state.ts';
import { openMemoryStateDb } from './db/open.ts';
import {
  getShift,
  insertMergeJob,
  insertOrder,
  insertRun,
  LIVE_ORDER,
  listShiftIssues,
  type OrderRow,
  openShift,
  setOrderState,
  updateMergeJob,
  updateRun,
} from './db/tables.ts';
import { closeShiftIfIdle, hasWork, recordShift } from './shift.ts';

let db: DatabaseSync;

beforeEach(() => {
  db = openMemoryStateDb();
});

afterEach(() => db.close());

const at = (minutes: number): Date => new Date(Date.UTC(2026, 0, 1, 0, minutes));
const iso = (minutes: number): string => at(minutes).toISOString();
const order = (kind: 'sprint' | 'issue' | 'project', ref: string): OrderRow =>
  insertOrder(db, { kind, ref });
const changes = (d: DatabaseSync): number =>
  Number((d.prepare('SELECT total_changes() AS n').get() as { n: number }).n);
const issues = (o: Record<string, State>) =>
  new Map(Object.entries(o).map(([id, state]) => [id, { state }]));

describe('recordShift (backstube.md §2.9.3)', () => {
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

  test('without an open shift and without work it takes no write lock', () => {
    const exec = vi.spyOn(db, 'exec');
    recordShift(db, issues({ 'bk-1': 'todo' }), at(0), () => 'u1');
    expect(exec).not.toHaveBeenCalled();
  });

  test('an unchanged tick writes nothing', () => {
    order('sprint', 'w50');
    recordShift(db, issues({ 'bk-1': 'todo' }), at(0), () => 'u1');
    const before = changes(db);
    recordShift(db, issues({ 'bk-1': 'todo' }), at(1));
    closeShiftIfIdle(db, at(1));
    expect(changes(db)).toBe(before);
  });
});

describe('closeShiftIfIdle', () => {
  test('closes once no order is live and nothing runs', () => {
    const o = order('sprint', 'w50');
    recordShift(db, issues({ 'bk-1': 'todo' }), at(0), () => 'u1');
    closeShiftIfIdle(db, at(1));
    expect(openShift(db)?.id).toBe('u1'); // Auftrag noch active
    setOrderState(db, o.id, 'stuck', undefined, LIVE_ORDER);
    closeShiftIfIdle(db, at(2));
    expect(openShift(db)?.id).toBe('u1'); // stuck hält offen
    setOrderState(db, o.id, 'done', iso(3), LIVE_ORDER);
    closeShiftIfIdle(db, at(3));
    expect(getShift(db, 'u1')?.ended_at).toBe(iso(3));
  });

  test('without an open shift it takes no write lock', () => {
    const exec = vi.spyOn(db, 'exec');
    closeShiftIfIdle(db, at(0));
    expect(exec).not.toHaveBeenCalled();
  });

  test('a running run keeps the shift open without an order', () => {
    const o = order('sprint', 'w50');
    const run = insertRun(db, {
      issue_id: 'bk-1',
      phase: 'build',
      slot: 'bs-w1',
      harness: 'claude',
      cwd: '/x',
      handle: null,
      status: 'running',
      started_at: iso(0),
      heartbeat_at: iso(0),
    });
    recordShift(db, issues({ 'bk-1': 'todo' }), at(0), () => 'u1');
    setOrderState(db, o.id, 'done', iso(1), LIVE_ORDER);
    closeShiftIfIdle(db, at(1));
    expect(openShift(db)?.id).toBe('u1');
    updateRun(db, run.id, { status: 'done', ended_at: iso(2) });
    closeShiftIfIdle(db, at(2));
    expect(getShift(db, 'u1')?.ended_at).toBe(iso(2));
  });

  test('a running merge job keeps the shift open without an order', () => {
    const o = order('sprint', 'w50');
    const job = insertMergeJob(db, { issue_id: 'bk-1', repo: 'r', target: 'main', branch: 'b' });
    updateMergeJob(db, job.id, { status: 'running' });
    recordShift(db, issues({ 'bk-1': 'todo' }), at(0), () => 'u1');
    setOrderState(db, o.id, 'done', iso(1), LIVE_ORDER);
    closeShiftIfIdle(db, at(1));
    expect(openShift(db)?.id).toBe('u1');
    updateMergeJob(db, job.id, { status: 'merged' });
    closeShiftIfIdle(db, at(2));
    expect(getShift(db, 'u1')?.ended_at).toBe(iso(2));
  });
});

describe('hasWork', () => {
  test('is false on an empty database', () => {
    expect(hasWork(db)).toBe(false);
  });
});
