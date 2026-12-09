import { readFile, rm, writeFile } from 'node:fs/promises';
import { collect, fakeTimers, settle as settleLive } from '../../test/helpers/live.ts';
import { type LoopFixture, loopFixture } from '../../test/helpers/loop.ts';
import { OPTIONS } from '../../test/helpers/loop-arbitraries.ts';
import { type FakeWatcher, fakeWatcher } from '../../test/helpers/watch.ts';
import type { ResolvedContext } from '../context/resolve.ts';
import { openStateDb } from '../loop/db/open.ts';
import { kvSet } from '../loop/db/tables.ts';
import { journalSkip } from '../loop/journal.ts';
import { decideIssue, moveIssue } from '../services/issues.ts';
import { openSnapshot, requireRoot } from '../services/read.ts';
import { type BacklogSnapshot, loadSnapshot } from '../store/snapshot.ts';
import type { LoopJournalJson, LoopJson, ServerEvent } from './api.ts';
import { LIVE_TIMING, LiveBacklog } from './live.ts';
import { LOOP_DEBOUNCE_MS, LoopWatch } from './live-loop.ts';

// Durchreichender Spy: zeigt, ob die Watch das Backlog selbst lädt.
vi.mock('../services/read.ts', async (original) => {
  const mod = await original<typeof import('../services/read.ts')>();
  return { ...mod, openSnapshot: vi.fn(mod.openSnapshot) };
});

const noSpawn = { sleep: async () => {}, spawn: () => {} };
const TICK = '2026-11-28T10:00:00.000Z';

let f: LoopFixture;
let owner: ResolvedContext;
let fw: FakeWatcher;
let events: ServerEvent[];
const watches: LoopWatch[] = [];
const lives: LiveBacklog[] = [];
/** Lebende PIDs der Instanz-Prüfung (Muster aus `src/loop/instance.test.ts`), ohne Boot-Grenze. */
const alive = new Set<number>();
const lock = { host: 'h1', bootTime: 0, isAlive: (pid: number) => alive.has(pid) };

beforeEach(async () => {
  f = await loopFixture({ slots: ['bs-w1'] });
  owner = await f.b.context();
  fw = fakeWatcher();
  events = [];
  alive.clear();
  fakeTimers();
});
afterEach(async () => {
  for (const w of watches.splice(0)) {
    w.stop();
    await w.idle();
  }
  for (const l of lives.splice(0)) await l.stop();
  vi.useRealTimers();
  if (f.db.isOpen) f.db.close();
});

/** Startet die Watch und vergisst, was der Start selbst gemeldet hat. */
async function start(
  ctx: () => Promise<ResolvedContext> = async () => owner,
  snapshot?: () => BacklogSnapshot | undefined,
): Promise<LoopWatch> {
  const w = await LoopWatch.start({
    homes: f.b.homes,
    backlog: owner.backlog.value,
    ctx,
    ...(snapshot === undefined ? {} : { snapshot }),
    watch: fw.watch,
    emit: (e) => events.push(e),
    lock,
  });
  watches.push(w);
  events.length = 0;
  return w;
}

/** Meldet, was sich im Loop-Verzeichnis geändert hat, und lässt Entprellung und Lesen laufen. */
async function settle(w: LoopWatch): Promise<void> {
  fw.flush();
  await w.idle();
  await vi.advanceTimersByTimeAsync(LOOP_DEBOUNCE_MS);
  await w.idle();
}

const names = () => events.map((e) => e.event);
const loops = () => events.filter((e) => e.event === 'loop').map((e) => e.data as LoopJson);
/** Die Einträge je `loop_journal`, in der Reihenfolge der Ereignisse. */
const journals = () =>
  events.filter((e) => e.event === 'loop_journal').map((e) => (e.data as LoopJournalJson).entries);

/** `restart` je `loop_journal`; `undefined` ohne Neustart. */
const restarts = () =>
  events.filter((e) => e.event === 'loop_journal').map((e) => (e.data as LoopJournalJson).restart);

async function removeStateDb(): Promise<void> {
  for (const suffix of ['', '-wal', '-shm'])
    await rm(`${f.paths.stateDb}${suffix}`, { force: true });
}

test('a commit in state.db reported by the watcher is exactly one loop event', async () => {
  const w = await start();
  kvSet(f.db, 'last_tick', TICK);
  await settle(w);
  expect(names()).toEqual(['loop']);
  expect(loops()[0]?.instance.last_tick).toBe(TICK);
  expect(w.current()?.instance.last_tick).toBe(TICK);
});

test('an event that arrives before its commit is visible still reads the commit', async () => {
  const w = await start();
  // inotify meldet die WAL-Frames, bevor SQLite den Commit im `-shm` sichtbar macht; das geht per
  // mmap und meldet sich nie. Danach kommt kein Ereignis mehr.
  f.db.exec('BEGIN IMMEDIATE');
  kvSet(f.db, 'last_tick', TICK);
  fw.emit(f.paths.dir, 'state.db-wal');
  f.db.exec('COMMIT');
  await w.idle();
  await vi.advanceTimersByTimeAsync(LOOP_DEBOUNCE_MS);
  await w.idle();
  expect(loops().map((l) => l.instance.last_tick)).toEqual([TICK]);
});

test('an event without a changed data_version reads nothing, a patch reads again', async () => {
  const w = await start();
  // Der Umfang hängt am Backlog: Ein Lesen nach diesem Write sähe das neue Issue.
  const id = await f.issue({ title: 'scoped', state: 'todo', assignee: 'bs-w1' });
  fw.emit(f.paths.dir, 'state.db-wal');
  fw.emit(f.paths.dir, null);
  await settle(w);
  expect(names()).toEqual([]);

  w.afterPatch();
  await settle(w);
  expect(names()).toEqual(['loop']);
  expect(loops()[0]?.scope).toEqual([id]);
});

test('new journal rows are one loop_journal with exactly these, oldest first', async () => {
  const issue = await f.issue({ title: 'Task', state: 'todo' });
  journalSkip(f.db, { tick: 1, issue_id: issue, action: 'hold', rule: '2.1' }, 'before');
  const w = await start();
  for (const n of [2, 3]) {
    journalSkip(f.db, { tick: n, issue_id: issue, action: 'hold', rule: '2.1' }, `reason ${n}`);
  }
  await settle(w);
  expect(journals().map((entries) => entries.map((e) => [e.tick, e.payload]))).toEqual([
    [
      [2, { reason: 'reason 2' }],
      [3, { reason: 'reason 3' }],
    ],
  ]);

  // Ohne neue Zeilen kein zweites.
  kvSet(f.db, 'last_tick', TICK);
  await settle(w);
  expect(journals()).toHaveLength(1);
});

test('a dead instance turns into running: false on the next tick, without a commit', async () => {
  alive.add(4242);
  kvSet(f.db, 'instance', JSON.stringify({ host: 'h1', pid: 4242, started_at: TICK }));
  const w = await start();
  expect(w.current()?.instance).toMatchObject({ running: true, pid: 4242 });

  alive.delete(4242);
  // Ein Datei-Ereignis prüft nur data_version; erst der Takt fragt nach der Instanz.
  fw.emit(f.paths.dir, 'state.db-wal');
  await settle(w);
  expect(names()).toEqual([]);

  w.poke();
  await settle(w);
  expect(names()).toEqual(['loop']);
  expect(loops()[0]?.instance).toEqual({ running: false, host: null, pid: null, last_tick: null });
});

test('a deleted and recreated state.db (new inode) is followed by its next commit', async () => {
  const issue = await f.issue({ title: 'Task', state: 'todo' });
  for (const n of [1, 2]) {
    journalSkip(f.db, { tick: n, issue_id: issue, action: 'hold', rule: '2.1' }, 'old');
  }
  const w = await start();
  f.db.close();
  await removeStateDb();
  const { db } = openStateDb(f.paths.stateDb);
  try {
    kvSet(db, 'last_tick', TICK);
    journalSkip(db, { tick: 9, issue_id: issue, action: 'hold', rule: '2.1' }, 'new');
    await settle(w);
    expect(loops().map((s) => s.instance.last_tick)).toEqual([TICK]);
    // Die neue Datenbank zählt ihr Journal von vorn; ihr erster Eintrag ist neu, und das
    // Ereignis sagt den Clients, dass die alten Einträge nicht mehr gelten.
    expect(journals().map((entries) => entries.map((e) => e.tick))).toEqual([[9]]);
    expect(restarts()).toEqual([true]);

    events.length = 0;
    kvSet(db, 'last_tick', '2026-11-28T11:00:00.000Z');
    journalSkip(db, { tick: 10, issue_id: issue, action: 'hold', rule: '2.1' }, 'next');
    await settle(w);
    expect(names()).toEqual(['loop', 'loop_journal']);
    // Nur das erste Ereignis nach dem Ersetzen trägt den Neustart.
    expect(restarts()).toEqual([undefined]);
  } finally {
    db.close();
  }
});

test('a recreated state.db without journal rows still sends loop_journal with restart', async () => {
  const issue = await f.issue({ title: 'Task', state: 'todo' });
  journalSkip(f.db, { tick: 1, issue_id: issue, action: 'hold', rule: '2.1' }, 'old');
  const w = await start();
  f.db.close();
  await removeStateDb();
  const { db } = openStateDb(f.paths.stateDb);
  try {
    kvSet(db, 'last_tick', TICK);
    await settle(w);
    expect(events.filter((e) => e.event === 'loop_journal').map((e) => e.data)).toEqual([
      { entries: [], restart: true },
    ]);
  } finally {
    db.close();
  }
});

test('garbage in state.db is no event and no throw; the next valid state is a loop', async () => {
  const w = await start();
  f.db.close();
  await removeStateDb();
  await writeFile(f.paths.stateDb, 'garbage, not a database, but long enough to be read as one');
  await settle(w);
  // Auch ein Takt und ein Patch lesen erneut, scheitern und lassen den Stand stehen.
  w.poke();
  w.afterPatch();
  await settle(w);
  expect(names()).toEqual([]);
  expect(w.current()?.instance.last_tick).toBeNull();

  // Die Engine legt die kaputte Datei in Quarantäne und beginnt neu.
  const { db } = openStateDb(f.paths.stateDb);
  try {
    kvSet(db, 'last_tick', TICK);
    await settle(w);
    expect(loops().map((s) => s.instance.last_tick)).toEqual([TICK]);
  } finally {
    db.close();
  }
});

test('an event during the first read runs no second read beside it', async () => {
  let calls = 0;
  let entered!: () => void;
  const inFirstRead = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const starting = start(async () => {
    calls += 1;
    if (calls === 1) {
      entered();
      await gate;
    }
    return owner;
  });
  await inFirstRead;
  kvSet(f.db, 'last_tick', TICK);
  fw.flush();
  await vi.advanceTimersByTimeAsync(LOOP_DEBOUNCE_MS);
  expect(calls).toBe(1);

  release();
  const w = await starting;
  await w.idle();
  // Das erste Lesen und genau ein Nachlauf, nacheinander; der Stand ist der neueste.
  expect(calls).toBe(2);
  expect(w.current()?.instance.last_tick).toBe(TICK);
});

test('a failed read keeps the last state and is retried on the next tick', async () => {
  let fail = false;
  const w = await start(async () => {
    if (fail) throw new Error('unreadable');
    return owner;
  });
  const issue = await f.issue({ title: 'Task', state: 'todo' });
  fail = true;
  // Eine Journal-Zeile ändert weder `instance` noch den übrigen Stand: Nur das Wiederholen holt sie.
  journalSkip(f.db, { tick: 1, issue_id: issue, action: 'hold', rule: '2.1' }, 'late');
  await settle(w);
  expect(names()).toEqual([]);

  fail = false;
  w.poke();
  await settle(w);
  expect(names()).toEqual(['loop_journal']);
});

test('with a snapshot source every read takes the backlog from it and loads nothing', async () => {
  const id = await f.issue({ title: 'w', state: 'todo', assignee: 'bs-w1' });
  let held = await loadSnapshot(requireRoot(owner));
  vi.mocked(openSnapshot).mockClear();
  const w = await start(
    async () => owner,
    () => held,
  );
  // Der Stand der Arbeitskopie läuft dem gelieferten voraus; es gilt der gelieferte.
  await moveIssue(owner, id, { to: 'on_hold' });
  kvSet(f.db, 'last_tick', TICK);
  await settle(w);
  expect(loops().map((s) => s.attention)).toEqual([[]]);

  held = await loadSnapshot(requireRoot(owner));
  w.afterPatch();
  await settle(w);
  expect(loops().map((s) => s.attention)).toEqual([
    [],
    [{ issue: id, kind: 'on_hold', reason: 'On hold' }],
  ]);
  expect(vi.mocked(openSnapshot)).not.toHaveBeenCalled();
});

describe('inside LiveBacklog', () => {
  async function live(): Promise<LiveBacklog> {
    const l = await LiveBacklog.start(owner, {
      boot: '0123abcd',
      rev: 0,
      deps: { watch: fw.watch, sync: noSpawn },
      stderr: () => {},
    });
    lives.push(l);
    return l;
  }

  /** Ein Takt des Sicherheitsnetzes samt der Entprellung des Loops. */
  async function safetyNet(l: LiveBacklog): Promise<void> {
    await vi.advanceTimersByTimeAsync(LIVE_TIMING.safetyMs);
    await l.idle();
    await vi.advanceTimersByTimeAsync(LIVE_TIMING.loopMs);
    await l.idle();
  }

  test('a config.jsonc created while running is a loop event after one tick', async () => {
    const raw = await readFile(f.paths.config, 'utf8');
    await rm(f.paths.config);
    const l = await live();
    const c = collect(l);
    expect(c.names()).toEqual(['hello', 'sync']);

    await writeFile(f.paths.config, raw);
    await safetyNet(l);
    expect(c.names()).toEqual(['hello', 'sync', 'loop']);
    expect(collect(l).names()).toEqual(['hello', 'sync', 'loop']);
  });

  test('a commit in state.db reads the backlog from the watcher, not the working copy', async () => {
    const l = await live();
    const c = collect(l);
    vi.mocked(openSnapshot).mockClear();

    kvSet(f.db, 'last_tick', TICK);
    fw.flush();
    await l.idle();
    await vi.advanceTimersByTimeAsync(LIVE_TIMING.loopMs);
    await l.idle();

    const last = c.events.filter((e) => e.event === 'loop').at(-1)?.data as LoopJson;
    expect(last.instance.last_tick).toBe(TICK);
    expect(vi.mocked(openSnapshot)).not.toHaveBeenCalled();
  });

  test('a backlog patch that changes attention is a loop event without a commit', async () => {
    const decision = await f.issue({
      title: 'decision',
      state: 'todo',
      type: 'decision',
      decision: { options: OPTIONS },
    });
    const id = await f.issue({ title: 'w', state: 'todo', assignee: 'bs-w1' });
    await moveIssue(owner, id, { to: 'blocked', blockedBy: [decision] });
    const l = await live();
    const c = collect(l);
    const first = c.events.find((e) => e.event === 'loop')?.data as LoopJson;
    expect(first.attention).toEqual([expect.objectContaining({ issue: id, kind: 'decision' })]);

    await decideIssue(owner, decision, { choice: ['a'] });
    fw.flush();
    await settleLive(l);
    expect(c.patches()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(LIVE_TIMING.loopMs);
    await l.idle();
    const after = c.events.filter((e) => e.event === 'loop').map((e) => e.data as LoopJson);
    expect(after.map((s) => s.attention)).toEqual([first.attention, []]);
  });
});
