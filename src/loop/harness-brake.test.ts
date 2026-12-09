import type { DatabaseSync } from 'node:sqlite';
import { openMemoryStateDb } from './db/open.ts';
import { insertRun, type RunRow } from './db/tables.ts';
import { harnessFailed, harnessTurned, readHarnessPause } from './harness-brake.ts';
import { journalEvent } from './journal.ts';
import { readPaused } from './snapshot.ts';

const T = '2026-06-01T10:00:00.000Z';

let db: DatabaseSync;

beforeEach(() => {
  db = openMemoryStateDb();
});

afterEach(() => db.close());

function run(harness: string | null = 'claude'): RunRow {
  return insertRun(db, {
    issue_id: 'bk-1',
    phase: 'build',
    slot: 'bs-w1',
    harness,
    cwd: '/x',
    handle: null,
    status: 'running',
    started_at: T,
    heartbeat_at: T,
  });
}

function turned(r: RunRow): void {
  journalEvent(
    db,
    { tick: 1, action: 'turn', rule: 'runtime', run_id: r.id, issue_id: r.issue_id, payload: {} },
    'succeeded',
  );
}

describe('brake on systemic harness failures (backstube.md §2.6.5)', () => {
  test('the third session of a harness in a row without a completed turn pauses everything', () => {
    const [a, b, c] = [run(), run(), run()];

    expect(harnessFailed(db, a)).toBeUndefined();
    expect(harnessFailed(db, b)).toBeUndefined();
    expect(readPaused(db)).toEqual({ all: false, repos: [] });

    expect(harnessFailed(db, c)).toEqual({ harness: 'claude', runs: [a.id, b.id, c.id] });
    expect(readPaused(db)).toEqual({ all: true, repos: [] });
    expect(readHarnessPause(db)).toEqual({ harness: 'claude', runs: [a.id, b.id, c.id] });
  });

  test('a completed turn of the harness starts the count anew', () => {
    harnessFailed(db, run());
    harnessFailed(db, run());
    harnessTurned(db, run());

    expect(harnessFailed(db, run())).toBeUndefined();
    expect(harnessFailed(db, run())).toBeUndefined();
    expect(readPaused(db).all).toBe(false);
  });

  test('a failed session that had completed a turn does not count, and starts the count anew', () => {
    harnessFailed(db, run());
    harnessFailed(db, run());
    const worked = run();
    turned(worked);

    expect(harnessFailed(db, worked)).toBeUndefined();
    expect(harnessFailed(db, run())).toBeUndefined();
    expect(readPaused(db).all).toBe(false);
  });

  test('each harness counts on its own; a run without harness counts nowhere', () => {
    harnessFailed(db, run('claude'));
    harnessFailed(db, run('opencode'));
    harnessFailed(db, run('claude'));
    harnessFailed(db, run(null));
    harnessFailed(db, run('opencode'));

    expect(readPaused(db).all).toBe(false);
  });

  test('pausing keeps repos paused before and does not count on from the old runs', () => {
    db.exec(`INSERT INTO kv (key, value) VALUES ('paused', '{"all":false,"repos":["api"]}')`);
    for (let i = 0; i < 3; i++) harnessFailed(db, run());

    expect(readPaused(db)).toEqual({ all: true, repos: ['api'] });
    const next = run();
    expect(harnessFailed(db, next)).toBeUndefined();
  });
});
