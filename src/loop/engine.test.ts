import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tempDir } from '../../test/helpers/backlog.ts';
import {
  type LoopFixture,
  loopFixture,
  type MergeFixture,
  mergeFixture,
} from '../../test/helpers/loop.ts';
import { OPTIONS } from '../../test/helpers/loop-arbitraries.ts';
import { askless, type FakeStep } from '../../test/helpers/loop-runtime.ts';
import { BackeError } from '../core/errors.ts';
import type { Issue } from '../core/schemas.ts';
import { setLocale } from '../i18n/locale.ts';
import { decideIssue, editIssue, moveIssue, resumeIssue } from '../services/issues.ts';
import { openSnapshot } from '../services/read.ts';
import { createSprint } from '../services/sprints.ts';
import { type SyncDeps, syncNow } from '../services/sync.ts';
import {
  insertMergeJob,
  kvGet,
  kvSet,
  listMergeJobs,
  listRuns,
  listShiftIssues,
  listShifts,
  type MergeJobPatch,
  openShift,
  updateMergeJob,
} from './db/tables.ts';
import { type Engine, planOnce, startEngine, type TickResult } from './engine.ts';
import { instanceStatus, releaseInstance } from './instance.ts';
import { readJournal } from './journal.ts';
import type { JobPoint } from './merge/runner.ts';
import { setPaused } from './pause.ts';
import { tickOnce } from './run-loop.ts';
import type { HarnessRuntime, Runtimes, SpawnSpec } from './runtime/types.ts';
import { backstubeView } from './workflows.ts';

const noSpawn = { sleep: async () => {}, spawn: () => {} };
/** Die Instanz-Prüfung ohne Boot-Grenze: Die Testuhr liegt vor dem echten Boot. */
const lock = { bootTime: 0 };
const TASK = 'backstube.workflow=task';

let f: LoopFixture;
let clock: number;
let engines: Engine[];

const now = () => new Date(clock);
const advance = (ms: number) => {
  clock += ms;
};

async function fixture(
  script?: (spec: SpawnSpec) => FakeStep,
  slots: string[] = ['bs-w1'],
): Promise<void> {
  f = await loopFixture({
    slots,
    script: script ?? (() => ({ kind: 'hang' })),
  });
}

beforeEach(async () => {
  clock = Date.parse('2026-06-01T10:00:00.000Z');
  engines = [];
  await fixture();
});

afterEach(async () => {
  for (const e of engines) await e.stop();
  await f.runtime.settle();
  expect(f.runtime.errors).toEqual([]);
});

async function start(over: { sync?: SyncDeps; runtimes?: Runtimes } = {}): Promise<Engine> {
  const engine = await startEngine({
    homes: f.b.homes,
    env: f.b.env,
    backlog: 'acme',
    runtimes: { acp: f.runtime },
    now,
    lock,
    sync: noSpawn,
    ...over,
  });
  engines.push(engine);
  return engine;
}

async function stop(engine: Engine): Promise<void> {
  await engine.stop();
  engines = engines.filter((e) => e !== engine);
}

/** Ein Issue, das `bs-w1` hält, im Workflow `task`; danach gepusht, damit `backstube` es sieht. */
async function heldIssue(props: string[] = []): Promise<string> {
  const id = await f.issue({
    title: 'held',
    assignee: 'bs-w1',
    state: 'in_progress',
    props: [TASK, ...props],
  });
  await syncNow(await f.b.context(), noSpawn);
  return id;
}

async function seen(role: string, id: string): Promise<Issue> {
  const { snapshot } = await openSnapshot(await f.as(role));
  return snapshot.issues.get(id)?.data as Issue;
}

/** `state.db` weg, wie nach einem Verlust (`backstube.md §2.9.4`). */
async function loseStateDb(): Promise<void> {
  f.db.close();
  for (const suffix of ['', '-wal', '-shm']) await rm(f.paths.stateDb + suffix, { force: true });
}

const journal = (e: Engine) => readJournal(e.deps.db, { limit: 100 }).events.reverse();

function updateMergeJobRow(m: MergeFixture, p: MergeJobPatch): void {
  updateMergeJob(m.db, m.jobId, p);
}

describe('startEngine', () => {
  test('a second start on the same backlog conflicts; stop releases the instance', async () => {
    const first = await start();
    const error = await start().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BackeError);
    expect((error as BackeError).code).toBe('conflict');
    expect(instanceStatus(first.deps.db, lock)).toMatchObject({ running: true, pid: process.pid });

    await stop(first);
    expect(instanceStatus(f.db, lock).running).toBe(false);
    await start();
  });

  test('without config.jsonc it fails with not_found and points to backe loop init', async () => {
    setLocale('en');
    await rm(f.paths.config);
    const error = (await start().catch((e: unknown) => e)) as BackeError;
    expect(error.code).toBe('not_found');
    expect(error.message).toContain(f.paths.config);
    expect(error.hint).toContain('backe loop init');
    expect(instanceStatus(f.db, lock).running).toBe(false);
  });

  test('merge jobs on running go back to pending, journalled as recovery', async () => {
    insertMergeJob(f.db, {
      issue_id: 'bk-x',
      repo: 'r',
      target: 'default',
      branch: 'b',
      status: 'running',
    });
    const engine = await start();
    expect(listMergeJobs(engine.deps.db)[0]?.status).toBe('pending');
    expect(
      journal(engine)
        .filter((e) => e.action === 'requeue_job')
        .map((e) => [e.rule, e.status]),
    ).toEqual([
      ['recovery', 'started'],
      ['recovery', 'succeeded'],
    ]);
  });

  test('a merge job on gated in an existing state.db goes back to pending like one on running (backstube.md §3.30)', async () => {
    const job = insertMergeJob(f.db, {
      issue_id: 'bk-x',
      repo: 'r',
      target: 'default',
      branch: 'b',
    });
    f.db.prepare("UPDATE merge_jobs SET status = 'gated' WHERE id = ?").run(job.id);
    const engine = await start();
    expect(listMergeJobs(engine.deps.db)[0]).toMatchObject({ status: 'pending', step: null });
    expect(
      journal(engine)
        .filter((e) => e.action === 'requeue_job')
        .map((e) => [e.rule, e.status]),
    ).toEqual([
      ['recovery', 'started'],
      ['recovery', 'succeeded'],
    ]);
  });

  test('a failure during recovery releases the instance; the next start still reconstructs', async () => {
    const id = await heldIssue(['backstube.status=running']);
    await loseStateDb();
    const boom = new Error('boom');
    const error = await start({
      sync: {
        ...noSpawn,
        hooks: {
          afterFetch: async () => {
            throw boom;
          },
        },
      },
    }).catch((e: unknown) => e);
    expect(error).toBe(boom);
    const engine = await start();
    expect(listRuns(engine.deps.db).map((r) => r.issue_id)).toEqual([id]);
  });
});

describe('restart of the Backstube', () => {
  test('stop ends the sessions, the runs stay running and the next start restarts the phase', async () => {
    const id = await heldIssue();
    const first = await start();
    const t1 = await first.tick();
    expect(t1.actions.map((a) => [a.rule, a.kind])).toEqual([['3.1', 'start_phase']]);
    const [run] = listRuns(first.deps.db);
    await stop(first);

    expect(f.runtime.killed).toEqual([run?.handle]);
    // Erst beenden, dann die Frist bis zum SIGKILL abwarten, bevor die Instanz frei wird.
    expect(f.runtime.calls).toEqual([`kill:${run?.handle}`, 'drain']);
    expect(listRuns(f.db)[0]?.status).toBe('running');

    advance(60_000);
    const second = await start();
    const t2 = await second.tick();
    expect(t2.actions).toMatchObject([{ rule: '2.8', kind: 'restart', issue: id, run: run?.id }]);
    expect(f.runtime.spawned).toHaveLength(2);
    const runs = listRuns(second.deps.db);
    expect(runs.map((r) => r.status)).toEqual(['killed', 'running']);
    expect(backstubeView(await seen('backstube', id)).attempts).toBe(0);
  });

  test('stop releases the instance although a kill fails; a second stop does nothing', async () => {
    await heldIssue();
    const boom = new Error('kill failed');
    const runtime: HarnessRuntime = {
      ...askless,
      spawn: (spec) => f.runtime.spawn(spec),
      alive: (handle) => f.runtime.alive(handle),
      kill: async () => {
        throw boom;
      },
      link: (handle) => f.runtime.link(handle),
      list: () => f.runtime.list(),
      onExit: (listener) => f.runtime.onExit(listener),
    };
    const engine = await start({ runtimes: { acp: runtime } });
    await engine.tick();
    engines = [];

    await expect(engine.stop()).rejects.toBe(boom);
    expect(instanceStatus(f.db, lock).running).toBe(false);
    await expect(engine.stop()).resolves.toBeUndefined();
    await f.runtime.kill((await f.runtime.list())[0] as string);
  });

  test('stop kills a session whose agent is dead but whose group lives: kill checks for itself', async () => {
    await heldIssue();
    const killed: string[] = [];
    const runtime: HarnessRuntime = {
      ...askless,
      spawn: (spec) => f.runtime.spawn(spec),
      alive: async () => false,
      kill: async (handle) => {
        killed.push(handle);
        await f.runtime.kill(handle);
      },
      link: (handle) => f.runtime.link(handle),
      list: async () => [],
      onExit: (listener) => f.runtime.onExit(listener),
    };
    const engine = await start({ runtimes: { acp: runtime } });
    // Ohne lebende Session sähe Regel 2.3 einen Absturz; hier geht es nur um das Ende.
    await engine.tick();
    const [run] = listRuns(engine.deps.db);
    await stop(engine);
    expect(killed).toEqual([run?.handle]);
  });

  test('a run of an earlier instance whose group still lives is killed at the start, then restarted', async () => {
    const id = await heldIssue();
    const first = await start();
    await first.tick();
    const [run] = listRuns(first.deps.db);
    // Die Instanz endet ohne `stop`: Die Gruppe der Session lebt weiter.
    releaseInstance(first.deps.db, process.pid);
    first.deps.db.close();
    engines = [];

    advance(60_000);
    const second = await start();
    expect(f.runtime.killed).toEqual([run?.handle]);
    const t = await second.tick();
    expect(t.actions).toMatchObject([{ rule: '2.8', kind: 'restart', issue: id, run: run?.id }]);
    expect(backstubeView(await seen('backstube', id)).attempts).toBe(0);
  });

  test('a tick woken during stop books nothing; ticks after stop do nothing', async () => {
    await heldIssue();
    const engine = await start();
    await engine.tick();
    const woken: Promise<TickResult>[] = [];
    engine.onExit(() => woken.push(engine.tick()));
    // So wie Task 12 wecken könnte: direkt an der Runtime, an der Engine vorbei.
    const off = f.runtime.onExit(() => woken.push(engine.tick()));
    await stop(engine);
    off();

    expect(woken).toHaveLength(1);
    expect(await Promise.all(woken)).toEqual([{ tick: 1, actions: [], done: [], again: false }]);
    expect(await engine.tick()).toEqual({ tick: 1, actions: [], done: [], again: false });
    expect(listRuns(f.db).map((r) => r.status)).toEqual(['running']);
    expect(readJournal(f.db, { limit: 100 }).events.map((e) => e.action)).not.toContain(
      'book_crash',
    );
  });

  test('after a lost state.db the first tick restarts a running phase without booking an attempt', async () => {
    const id = await heldIssue([
      'backstube.phase=run',
      'backstube.status=running',
      'backstube.session=bs-lost-run-3',
      'backstube.attempts:=1',
    ]);
    await loseStateDb();

    const engine = await start();
    expect(listRuns(engine.deps.db)).toMatchObject([
      {
        id: 'bs-lost-run-3',
        issue_id: id,
        phase: 'run',
        slot: 'bs-w1',
        harness: 'fake',
        handle: null,
        status: 'running',
        started_at: '1970-01-01T00:00:00.000Z',
      },
    ]);

    const t = await engine.tick();
    expect(t.actions).toMatchObject([{ rule: '2.8', kind: 'restart', run: 'bs-lost-run-3' }]);
    expect(f.runtime.spawned).toHaveLength(1);
    const issue = backstubeView(await seen('backstube', id));
    expect(issue.attempts).toBe(1);
    expect(issue.status).toBe('running');
    expect(listRuns(engine.deps.db).map((r) => r.status)).toEqual(['killed', 'running']);
  });

  test('the reconstruction takes the identity and phase of the current phase', async () => {
    const review = await f.issue({
      title: 'in review',
      assignee: 'bs-w1',
      state: 'review',
      props: ['backstube.workflow=direct', 'backstube.phase=review', 'backstube.status=running'],
    });
    const lost = await f.issue({
      title: 'unknown workflow',
      assignee: 'bs-w1',
      state: 'in_progress',
      props: ['backstube.workflow=nope', 'backstube.status=running'],
    });
    await f.issue({
      title: 'not running',
      assignee: 'bs-w1',
      state: 'in_progress',
      props: [TASK, 'backstube.status=done'],
    });
    await f.issue({ title: 'not held', state: 'in_progress', props: ['backstube.status=running'] });
    await syncNow(await f.b.context(), noSpawn);
    await loseStateDb();

    const engine = await start();
    const runs = listRuns(engine.deps.db);
    expect(runs.map((r) => [r.id, r.issue_id, r.phase, r.slot, r.harness])).toEqual(
      expect.arrayContaining([
        [`bs-${review}-review-1`, review, 'review', 'bs-review', 'fake'],
        [`bs-${lost}--1`, lost, '', 'bs-w1', null],
      ]),
    );
    expect(runs).toHaveLength(2);
    expect(
      journal(engine)
        .filter((e) => e.action === 'reconstruct_run' && e.status === 'succeeded')
        .map((e) => e.rule),
    ).toEqual(['recovery', 'recovery']);

    const t = await engine.tick();
    expect(t.actions).toEqual(
      expect.arrayContaining([expect.objectContaining({ rule: '2.8', kind: 'hold', issue: lost })]),
    );
  });
});

describe('tickOnce (backe loop tick)', () => {
  test('waits after its pass until the session it started ends, and kills nothing', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let spawned: () => void = () => {};
    const started = new Promise<void>((resolve) => {
      spawned = resolve;
    });
    await fixture(() => {
      spawned();
      return { kind: 'finish', write: () => gate };
    });
    await heldIssue();
    const engine = await start();
    let returned = false;
    let passed: (r: TickResult) => void = () => {};
    const pass = new Promise<TickResult>((resolve) => {
      passed = resolve;
    });
    const done = tickOnce(engine, { onPass: passed }).then((r) => {
      returned = true;
      return r;
    });
    await started;
    // `onPass` kommt vor dem Warten; die Session lebt noch, `tickOnce` wartet.
    expect((await pass).actions).toHaveLength(1);
    expect(returned).toBe(false);
    release();
    const result = await done;
    expect(result).toBe(await pass);
    expect(result.actions.map((a) => [a.rule, a.kind])).toEqual([['3.1', 'start_phase']]);
    // Ohne Warten hätte `stop` die lebende Session beendet.
    expect(f.runtime.killed).toEqual([]);
    // Schließen ist Sache des nächsten Ticks.
    expect(listRuns(f.db).map((r) => r.status)).toEqual(['running']);
  });

  test('at the deadline of one session it ticks once: 2.7 stalls only that one, the younger runs to its end', async () => {
    const limitMs = f.cfg.limits.phase_timeout_min * 60_000;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const order: string[] = [];
    // Jeder Run trägt die Zeit vor seinem Spawn: Der erste startet um T0, der zweite eine Stunde
    // später. Nach dem zweiten Spawn ist die Frist des ersten um, die des zweiten nicht.
    await fixture(
      (spec) => {
        order.push(spec.issue);
        if (order.length === 1) {
          advance(60 * 60_000);
          return { kind: 'hang' };
        }
        advance(limitMs - 60 * 60_000 + 60_000);
        return { kind: 'finish', write: () => gate };
      },
      ['bs-w1', 'bs-w2'],
    );
    await heldIssue();
    await f.issue({
      title: 'held 2',
      assignee: 'bs-w2',
      state: 'in_progress',
      props: [TASK],
    });
    await syncNow(await f.b.context(), noSpawn);
    // Endet die überfällige Session, endet danach auch die jüngere: Sonst wartete der Test
    // bis zu ihrer Frist.
    const off = f.runtime.onExit(() => release());
    const engine = await start();
    const pass = await tickOnce(engine);
    off();

    expect(pass.actions.map((a) => [a.rule, a.kind])).toEqual([
      ['3.1', 'start_phase'],
      ['3.1', 'start_phase'],
    ]);
    const [old = '', young = ''] = order;
    const runs = listRuns(f.db);
    const oldRun = runs.find((r) => r.issue_id === old);
    const youngRun = runs.find((r) => r.issue_id === young);
    expect(f.runtime.killed).toEqual([oldRun?.handle]);
    expect([oldRun?.status, youngRun?.status]).toEqual(['stalled', 'running']);
    expect(
      readJournal(f.db, { limit: 100 })
        .events.filter((e) => e.action === 'stall' && e.status === 'succeeded')
        .map((e) => [e.rule, e.issue_id]),
    ).toEqual([['2.7', old]]);
    expect(backstubeView(await seen('backstube', old))).toMatchObject({
      status: 'stalled',
      attempts: 1,
    });
  });

  test('the deadline tick dispatches nothing although a slot is free and an issue is ready', async () => {
    const limitMs = f.cfg.limits.phase_timeout_min * 60_000;
    const order: string[] = [];
    // Die zuerst gestartete Session schließt ihr Issue ab und pusht, ihr Slot ist danach frei; die
    // zweite hängt. Nach ihrem Spawn ist die Frist beider um.
    await fixture(
      (spec) => {
        order.push(spec.issue);
        if (order.length === 1) {
          return {
            kind: 'finish',
            write: async (ctx) => {
              await editIssue(ctx, spec.issue, { props: ['backstube.status=done'] });
              await moveIssue(ctx, spec.issue, { to: 'done' });
              await syncNow(ctx, noSpawn);
            },
          };
        }
        advance(limitMs + 1);
        return { kind: 'hang' };
      },
      ['bs-w1', 'bs-w2'],
    );
    await heldIssue();
    await f.issue({ title: 'held 2', assignee: 'bs-w2', state: 'in_progress', props: [TASK] });
    await createSprint(await f.b.context(), { slug: 's1' });
    const ready = await f.issue({ title: 'ready', state: 'todo', sprints: ['s1'], props: [TASK] });
    f.order('sprint', 's1');
    await syncNow(await f.b.context(), noSpawn);
    const engine = await start();
    // Der Tick zur Frist läuft erst, wenn die erste Session geendet hat: Ihr Slot ist dann frei.
    const firstEnded = new Promise<void>((resolve) => {
      const off = f.runtime.onExit(() => {
        off();
        resolve();
      });
    });
    const deadlineTicks: TickResult[] = [];
    const tick = engine.tick.bind(engine);
    engine.tick = async (opts) => {
      if (opts?.dispatch !== false) return tick(opts);
      await firstEnded;
      const r = await tick(opts);
      deadlineTicks.push(r);
      return r;
    };

    await tickOnce(engine);

    expect(deadlineTicks).toHaveLength(1);
    const kinds = deadlineTicks[0]?.actions.map((a) => a.kind) ?? [];
    expect(kinds).toContain('stall');
    expect(kinds.filter((k) => ['start_phase', 'restart', 'claim'].includes(k))).toEqual([]);
    expect(f.runtime.spawned).toHaveLength(2);
    expect((await seen('backstube', ready)).assignee).toBeUndefined();
    // Gegenprobe: Ein gewöhnlicher Tick danach startet wieder.
    const next = await start();
    const dispatched = (await next.tick()).actions.map((a) => a.kind);
    expect(dispatched.some((k) => ['start_phase', 'restart', 'claim'].includes(k))).toBe(true);
  });

  test('a failing deadline tick is journalled and retried once; a second failure ends the wait', async () => {
    await fixture(() => {
      advance(f.cfg.limits.phase_timeout_min * 60_000 + 1);
      return { kind: 'hang' };
    });
    await heldIssue();
    const engine = await start();
    const tick = engine.tick.bind(engine);
    let failing = 1;
    engine.tick = async (opts) => {
      if (opts?.dispatch === false && failing-- > 0) throw new Error('tick broke');
      return tick(opts);
    };
    await tickOnce(engine);
    const [run] = listRuns(f.db);
    // Der Wiederholung gelang der Tick: Regel 2.7 hat gebucht.
    expect(run?.status).toBe('stalled');
    const failed = readJournal(f.db, { limit: 100 }).events.filter((e) => e.action === 'tick');
    expect(failed.map((e) => [e.rule, e.status])).toEqual([['recovery', 'failed']]);

    await fixture(() => {
      advance(f.cfg.limits.phase_timeout_min * 60_000 + 1);
      return { kind: 'hang' };
    });
    await heldIssue();
    const second = await start();
    const tick2 = second.tick.bind(second);
    second.tick = async (opts) => {
      if (opts?.dispatch === false) throw new Error('tick broke');
      return tick2(opts);
    };
    await tickOnce(second);
    const [kept] = listRuns(f.db);
    expect(kept?.status).toBe('running');
    expect(f.runtime.killed).toEqual([kept?.handle]);
    expect(
      readJournal(f.db, { limit: 100 }).events.filter((e) => e.action === 'tick'),
    ).toHaveLength(2);
  });

  test('a session the tick at its deadline cannot end ends the wait; stop kills it', async () => {
    await fixture(() => {
      advance(f.cfg.limits.phase_timeout_min * 60_000 + 1);
      return { kind: 'hang' };
    });
    await heldIssue();
    // Der Kill von Regel 2.7 scheitert, der Run bleibt `running`; erst der Kill von `stop` wirkt.
    // Ohne die Sperre tickte `tickOnce` zur selben Frist immer wieder.
    let kills = 0;
    const runtime: HarnessRuntime = {
      ...askless,
      spawn: (spec) => f.runtime.spawn(spec),
      alive: (handle) => f.runtime.alive(handle),
      kill: async (handle) => {
        if (kills++ === 0) throw new BackeError('unexpected', 'kill failed');
        await f.runtime.kill(handle);
      },
      link: (handle) => f.runtime.link(handle),
      list: () => f.runtime.list(),
      onExit: (listener) => f.runtime.onExit(listener),
    };
    const engine = await start({ runtimes: { acp: runtime } });
    await tickOnce(engine);
    const [run] = listRuns(f.db);
    expect(run?.status).toBe('running');
    expect(f.runtime.killed).toEqual([run?.handle]);
    expect(kills).toBe(2);
  });

  test('an aborted signal stops without waiting and kills the session', async () => {
    const ac = new AbortController();
    await fixture(() => {
      ac.abort();
      return { kind: 'hang' };
    });
    await heldIssue();
    const engine = await start();
    await tickOnce(engine, { signal: ac.signal });
    expect(f.runtime.killed).toEqual([listRuns(f.db)[0]?.handle]);
  });

  test('an abort while waiting ends the wait and kills the session', async () => {
    const ac = new AbortController();
    let spawned: () => void = () => {};
    const started = new Promise<void>((resolve) => {
      spawned = resolve;
    });
    await fixture(() => {
      spawned();
      return { kind: 'hang' };
    });
    await heldIssue();
    const engine = await start();
    const done = tickOnce(engine, { signal: ac.signal });
    await started;
    ac.abort();
    await done;
    expect(f.runtime.killed).toEqual([listRuns(f.db)[0]?.handle]);
  });

  test('without a live session it returns right after its pass', async () => {
    await syncNow(await f.b.context(), noSpawn);
    const engine = await start();
    expect(await tickOnce(engine)).toMatchObject({ tick: 1, actions: [] });
    expect(f.runtime.killed).toEqual([]);
  });
});

describe('merge jobs in the background (backstube.md §2.9.3 Punkt 3.3)', () => {
  let mf: MergeFixture;

  /** Merge-Fixture mit einem Issue, das `bs-w1` hält; `f` zeigt darauf (für `start` und `afterEach`). */
  async function merging(opts: Parameters<typeof mergeFixture>[0] = {}): Promise<void> {
    mf = await mergeFixture({ assignee: 'bs-w1', ...opts });
    f = mf;
  }

  /** Haken, der den Job an `point` anhält, bis der Test ihn freigibt. */
  function holdAt(point: JobPoint) {
    let reached: () => void = () => {};
    let release: () => void = () => {};
    const at = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    return {
      at,
      release: () => release(),
      jobPoint: async (_job: number, p: JobPoint) => {
        if (p !== point) return;
        reached();
        await gate;
      },
    };
  }

  const queueKinds = (r: TickResult) =>
    r.actions
      .filter((a) => ['start_job', 'requeue_job', 'abort_job'].includes(a.kind))
      .map((a) => [a.rule, a.kind]);

  test('start_job runs in the background: the tick returns before the job ends, its end wakes the loop', async () => {
    await merging();
    const engine = await start();
    const hold = holdAt('applied');
    engine.deps.hooks = { jobPoint: hold.jobPoint };
    const woken = vi.fn();
    engine.onJobEnd(woken);

    const first = await engine.tick();

    expect(first.actions).toContainEqual(
      expect.objectContaining({ rule: '3.3', kind: 'start_job', job: mf.jobId, issue: mf.id }),
    );
    await hold.at;
    expect(mf.job()).toMatchObject({ status: 'running' });
    expect(engine.deps.activeJobs).toEqual(new Set([mf.jobId]));
    // Ein Tick, während der Job läuft, startet ihn nicht noch einmal und stellt ihn nicht zurück.
    expect(queueKinds(await engine.tick())).toEqual([]);
    expect(woken).not.toHaveBeenCalled();

    hold.release();
    await engine.jobs();

    expect(woken).toHaveBeenCalledTimes(1);
    expect(engine.deps.activeJobs.size).toBe(0);
    expect(mf.job()).toMatchObject({ status: 'merged', step: null });
    expect((await mf.read(mf.id)).state).toBe('done');
  });

  test('stop during verify aborts the job and waits for it; the next start merges it', async () => {
    const dir = await tempDir();
    const fifo = join(dir, 'verify.fifo');
    const ok = join(dir, 'ok');
    execFileSync('mkfifo', [fifo]);
    // Meldet den Start über die FIFO und läuft, bis er abgebrochen wird; mit `ok` gleich grün.
    await merging({
      repo: { verify: [`test -e '${ok}' || { echo up > '${fifo}'; exec sleep 600; }`] },
    });
    const engine = await start();
    await engine.tick();
    expect(await readFile(fifo, 'utf8')).toBe('up\n');
    expect(mf.job()).toMatchObject({ status: 'running', step: 'verify' });

    await stop(engine);

    // Abgebrochen vor dem Veröffentlichen: zurück in die Queue, ohne Fehler, nichts gemerged.
    expect(mf.job()).toMatchObject({ status: 'pending', step: null });
    expect((await mf.read(mf.id)).state).toBe('review');

    await writeFile(ok, '');
    const next = await start();
    expect(journal(next).filter((e) => e.action === 'requeue_job')).toEqual([]);
    expect(queueKinds(await next.tick())).toEqual([['3.3', 'start_job']]);
    await next.jobs();
    expect(mf.job()).toMatchObject({ status: 'merged' });
  });

  test('a job left running by a dead runner goes back to pending at the next start, then runs', async () => {
    await merging();
    updateMergeJobRow(mf, { status: 'running', step: 'verify' });
    const engine = await start();
    expect(mf.job()).toMatchObject({ status: 'pending', step: null });
    expect(queueKinds(await engine.tick())).toEqual([['3.3', 'start_job']]);
    await engine.jobs();
    expect(mf.job()).toMatchObject({ status: 'merged' });
  });

  test('an unexpected throw of the runner is journalled as failed; the job is pending again, the tick survives', async () => {
    await merging();
    const engine = await start();
    const boom = new Error('runner broke');
    engine.deps.hooks = {
      jobPoint: (_job, p) => {
        if (p === 'applied') throw boom;
      },
    };
    const woken = vi.fn();
    engine.onJobEnd(woken);

    await engine.tick();
    await engine.jobs();

    expect(mf.job()).toMatchObject({ status: 'pending', step: null });
    expect(engine.deps.activeJobs.size).toBe(0);
    const failed = journal(engine).filter((e) => e.action === 'merge_job');
    expect(failed.map((e) => [e.rule, e.status, e.issue_id])).toEqual([['3.3', 'failed', mf.id]]);
    expect(failed[0]?.payload_json).toContain('runner broke');
    // Kein Weckruf: Ein Job, der jedes Mal wirft, liefe sonst ohne Pause im Kreis.
    expect(woken).not.toHaveBeenCalled();
    engine.deps.hooks = {};
    expect(queueKinds(await engine.tick())).toEqual([['3.3', 'start_job']]);
    await engine.jobs();
    expect(mf.job()).toMatchObject({ status: 'merged' });
  });

  test('the human puts the issue on hold while its job runs: 2.1 aborts it, the job ends pending', async () => {
    await merging();
    const engine = await start();
    const hold = holdAt('applied');
    engine.deps.hooks = { jobPoint: hold.jobPoint };
    await engine.tick();
    await hold.at;
    await moveIssue(await mf.b.context(), mf.id, { to: 'on_hold' });

    const aborting = await engine.tick();
    hold.release();
    await engine.jobs();

    expect(queueKinds(aborting)).toEqual([['2.1', 'abort_job']]);
    expect(mf.job()).toMatchObject({ status: 'pending', step: null });
    expect(queueKinds(await engine.tick())).toEqual([]);

    // Fortgesetzt startet die Queue den Job wieder.
    await resumeIssue(await mf.b.context(), mf.id);
    expect(queueKinds(await engine.tick())).toEqual([['3.3', 'start_job']]);
    await engine.jobs();
    expect(mf.job()).toMatchObject({ status: 'merged' });
  });

  test('a throwing end listener neither rejects the job strand nor stops the other listeners', async () => {
    await merging();
    const engine = await start();
    const after = vi.fn();
    engine.onJobEnd(() => {
      throw new Error('listener broke');
    });
    engine.onJobEnd(after);

    await engine.tick();
    await engine.jobs();

    // Eine unbehandelte Ablehnung ließe den Lauf scheitern (Vitest meldet sie als Fehler).
    expect(after).toHaveBeenCalledTimes(1);
    expect(mf.job()).toMatchObject({ status: 'merged' });
  });

  test('tickOnce waits for the merge job it started instead of aborting it', async () => {
    await merging();
    const engine = await start();
    const result = await tickOnce(engine);
    engines = engines.filter((e) => e !== engine);
    expect(queueKinds(result)).toEqual([['3.3', 'start_job']]);
    expect(mf.job()).toMatchObject({ status: 'merged' });
  });
});

describe('tick', () => {
  test('done holds what took effect: a claim without a candidate is left out, one that claims comes with its start', async () => {
    await createSprint(await f.b.context(), { slug: 's1' });
    // Ein Issue des Menschen hält den Auftrag offen, ohne dass es etwas zu claimen gibt.
    await f.issue({
      title: 'mine',
      state: 'todo',
      sprints: ['s1'],
      assignee: f.b.handle,
      props: [TASK],
    });
    f.order('sprint', 's1');
    await syncNow(await f.b.context(), noSpawn);
    const engine = await start();

    const empty = await engine.tick();
    expect(empty.actions.map((a) => a.kind)).toContain('claim');
    expect(empty.done.map((a) => a.kind)).not.toContain('claim');

    const ready = await f.issue({ title: 'ready', state: 'todo', sprints: ['s1'], props: [TASK] });
    await syncNow(await f.b.context(), noSpawn);
    const claimed = await engine.tick();
    expect(claimed.done.filter((a) => a.rule === '3.2' || a.kind === 'start_phase')).toMatchObject([
      { kind: 'claim', slot: 'bs-w1' },
      { kind: 'start_phase', issue: ready },
    ]);
  });

  test('counts the tick, writes heartbeat and last_tick for live runs', async () => {
    await heldIssue();
    const engine = await start();
    expect((await engine.tick()).tick).toBe(1);
    advance(5_000);
    const t2 = await engine.tick();
    expect(t2).toEqual({ tick: 2, actions: [], done: [], again: false });
    expect(listRuns(engine.deps.db)[0]?.heartbeat_at).toBe(now().toISOString());
    expect(kvGet(engine.deps.db, 'tick')).toBe('2');
    expect(kvGet(engine.deps.db, 'last_tick')).toBe(now().toISOString());
  });

  test('a BackeError from the sync is journalled and the tick goes on with the local state', async () => {
    const id = await heldIssue();
    let calls = 0;
    const engine = await start({
      sync: {
        ...noSpawn,
        hooks: {
          afterFetch: async () => {
            calls += 1;
            if (calls === 1) throw new BackeError('unexpected', 'offline');
          },
        },
      },
    });
    const t = await engine.tick();
    expect(t.actions).toMatchObject([{ rule: '3.1', kind: 'start_phase', issue: id }]);
    expect(f.runtime.spawned).toHaveLength(1);
    const sync = journal(engine).filter((e) => e.action === 'sync');
    expect(sync.map((e) => [e.rule, e.status])).toEqual([['recovery', 'failed']]);
    expect(JSON.parse(sync[0]?.payload_json ?? '{}')).toEqual({
      error: { code: 'unexpected', message: 'offline' },
    });
  });

  test('any other error from the sync stops the tick', async () => {
    await heldIssue();
    const boom = new Error('boom');
    const engine = await start({
      sync: {
        ...noSpawn,
        hooks: {
          afterFetch: async () => {
            throw boom;
          },
        },
      },
    });
    await expect(engine.tick()).rejects.toBe(boom);
    expect(f.runtime.spawned).toEqual([]);
  });

  test('again is set when the tick ended a session; the exit only notifies', async () => {
    await fixture((spec) => ({
      kind: 'finish',
      write: async (ctx) => {
        await editIssue(ctx, spec.issue, { props: ['backstube.status=done'] });
      },
    }));
    await heldIssue();
    const engine = await start();
    const exits: string[] = [];
    engine.onExit((handle) => exits.push(handle));

    expect((await engine.tick()).again).toBe(false);
    await f.runtime.settle();
    const [run] = listRuns(engine.deps.db);
    expect(exits).toEqual([run?.handle]);
    expect(run?.status).toBe('running');

    advance(1_000);
    const t = await engine.tick();
    expect(t.again).toBe(true);
    expect(t.actions.map((a) => a.kind)).toEqual(expect.arrayContaining(['close_run']));
  });

  test('again is set when the tick booked a crash: the restart by 3.1 follows next tick', async () => {
    await fixture(() => ({ kind: 'crash' }));
    await heldIssue();
    const engine = await start();
    await engine.tick();
    await f.runtime.settle();

    advance(1_000);
    const t = await engine.tick();
    expect(t.actions.map((a) => a.kind)).toEqual(['book_crash']);
    expect(t.again).toBe(true);
  });

  test('every tenth tick runs the reaper', async () => {
    // Der Owner pusht die Rollen, wie `backe loop init` es tut.
    await syncNow(await f.b.context(), noSpawn);
    const engine = await start();
    const orphan = await f.runtime.spawn({
      run: 'gone',
      issue: 'bk-gone',
      phase: 'run',
      slot: 'bs-w1',
      harness: 'fake',
      prompt: '',
      cwd: '/x',
      mode: 'worktree',
      addDirs: [],
      env: {},
      mcpServers: [],
      allow: [],
    });
    kvSet(engine.deps.db, 'tick', '8');
    await engine.tick();
    expect(f.runtime.killed).toEqual([]);
    await engine.tick();
    expect(f.runtime.killed).toEqual([orphan]);
    expect(journal(engine).find((e) => e.action === 'kill')?.rule).toBe('reaper');
  });

  test('the start runs the reaper once', async () => {
    const orphan = await f.runtime.spawn({
      run: 'gone',
      issue: 'bk-gone',
      phase: 'run',
      slot: 'bs-w1',
      harness: 'fake',
      prompt: '',
      cwd: '/x',
      mode: 'worktree',
      addDirs: [],
      env: {},
      mcpServers: [],
      allow: [],
    });
    await start();
    expect(f.runtime.killed).toEqual([orphan]);
  });
});

describe('shift (backstube.md §2.9.3)', () => {
  test('the first tick with a live order opens a shift and records the open issue', async () => {
    const id = await heldIssue();
    f.order('issue', id);
    const engine = await start();
    await engine.tick();
    const shift = openShift(engine.deps.db);
    expect(shift?.started_at).toBe(now().toISOString());
    expect(listShiftIssues(engine.deps.db, shift?.id ?? '').map((r) => r.issue_id)).toContain(id);
  });

  test('a restart of the engine continues the open shift', async () => {
    const id = await heldIssue();
    f.order('issue', id);
    const first = await start();
    await first.tick();
    await stop(first);
    advance(60_000);
    const second = await start();
    await second.tick();
    expect(listShifts(second.deps.db)).toHaveLength(1);
    expect(openShift(second.deps.db)).toBeDefined();
  });

  test('an open decision in blocked_by of an issue order becomes a member and settles with its answer', async () => {
    const owner = await f.b.context();
    // Eine Rückfrage an den Menschen ohne Parent: Sie liegt außerhalb des Teilbaums des Auftrags.
    const question = await f.issue({
      title: 'which storage?',
      type: 'decision',
      decision: { options: OPTIONS },
      assignee: f.b.handle,
    });
    const work = await f.issue({ title: 'work', state: 'todo', props: [TASK] });
    await moveIssue(owner, work, { to: 'blocked', blockedBy: [question] });
    await syncNow(owner, noSpawn);
    f.order('issue', work);
    const engine = await start();
    await engine.tick();
    const shift = openShift(engine.deps.db)?.id ?? '';
    const member = () =>
      listShiftIssues(engine.deps.db, shift).find((r) => r.issue_id === question);
    expect(member()).toMatchObject({ seen_at: now().toISOString(), settled_at: null });

    advance(60_000);
    await decideIssue(owner, question, { choice: ['a'] });
    await syncNow(owner, noSpawn);
    await engine.tick();
    expect(member()?.settled_at).toBe(now().toISOString());
  });

  test('a failing recorder does not stop the tick; the journal names the error', async () => {
    const id = await heldIssue();
    const engine = await start();
    // Ohne die Tabellen der Schicht scheitern Aufzeichnung und Prüfung auf Leerlauf.
    engine.deps.db.exec('DROP TABLE shift_issues; DROP TABLE shifts;');
    const result = await engine.tick();
    expect(result.actions.some((a) => 'issue' in a && a.issue === id)).toBe(true);
    expect(listRuns(engine.deps.db, { issues: [id] })).toHaveLength(1);
    const failed = journal(engine).filter((e) => e.status === 'failed');
    expect(failed.map((e) => [e.action, e.rule])).toEqual([
      ['record_shift', 'recovery'],
      ['close_shift', 'recovery'],
    ]);
    expect(failed[0]?.payload_json).toMatch(/no such table/);
  });

  test('the tick that finishes the last order closes the shift', async () => {
    const id = await f.issue({ title: 'finished', state: 'done', props: [TASK] });
    await syncNow(await f.b.context(), noSpawn);
    f.order('issue', id);
    const engine = await start();
    await engine.tick();
    expect(openShift(engine.deps.db)).toBeUndefined();
    expect(listShifts(engine.deps.db)).toHaveLength(1);
    expect(listShifts(engine.deps.db)[0]?.ended_at).toBe(now().toISOString());
  });
});

describe('runtime events', () => {
  test('an event lands in the journal with rule runtime, its run, the issue and the current tick', async () => {
    const id = await heldIssue();
    const engine = await start();
    await engine.tick();
    const [run] = listRuns(engine.deps.db);
    engine.runtimeEvent({
      run: run?.id as string,
      kind: 'permission',
      status: 'skipped',
      payload: { reason: 'not_listed' },
    });
    const [event] = journal(engine).filter((e) => e.rule === 'runtime');
    expect(event).toMatchObject({
      tick: 1,
      rule: 'runtime',
      run_id: run?.id,
      issue_id: id,
      action: 'permission',
      status: 'skipped',
      created_at: now().toISOString(),
    });
    expect(JSON.parse(event?.payload_json ?? '')).toEqual({ reason: 'not_listed' });
  });

  test('before the first tick an event of an unknown run keeps its run in the payload', async () => {
    const engine = await start();
    engine.runtimeEvent({ run: 'bs-x-1', kind: 'session', status: 'failed', payload: { a: 1 } });
    const [event] = journal(engine).filter((e) => e.rule === 'runtime');
    expect(event).toMatchObject({ tick: 0, run_id: null, issue_id: null, action: 'session' });
    expect(JSON.parse(event?.payload_json ?? '')).toEqual({ run: 'bs-x-1', payload: { a: 1 } });
  });

  test('a session event with session_id stores it as acp_session of the run (rueckfragen.md §2.5)', async () => {
    await heldIssue();
    const engine = await start();
    await engine.tick();
    const [run] = listRuns(engine.deps.db);
    engine.runtimeEvent({
      run: run?.id as string,
      kind: 'session',
      status: 'succeeded',
      payload: { handle: 'fake-1', session_id: 's-1' },
    });
    expect(listRuns(engine.deps.db)[0]?.acp_session).toBe('s-1');
  });

  test('a turn event starts the count of the brake on harness failures anew (backstube.md §2.6.5)', async () => {
    await heldIssue();
    const engine = await start();
    await engine.tick();
    const [run] = listRuns(engine.deps.db);
    kvSet(engine.deps.db, `harness_dry:${run?.harness}`, JSON.stringify(['a', 'b']));
    engine.runtimeEvent({ run: run?.id as string, kind: 'turn', status: 'succeeded', payload: {} });
    expect(kvGet(engine.deps.db, `harness_dry:${run?.harness}`)).toBeUndefined();
  });

  test('after stop an event is dropped without an error', async () => {
    const engine = await start();
    await stop(engine);
    expect(() =>
      engine.runtimeEvent({ run: 'bs-x-1', kind: 'turn_end', status: 'failed', payload: null }),
    ).not.toThrow();
  });
});

describe('questions of a session (rueckfragen.md §2.3)', () => {
  const form = {
    questions: [
      {
        field: 'question_1',
        question: 'Which storage?',
        multi: false,
        options: [{ label: 'SQLite' }, { label: 'Postgres' }],
      },
    ],
    context: 'At the schema.',
  };

  test('a question of a running phase becomes a decision; the session stays asking', async () => {
    await fixture(() => ({ kind: 'ask', form }));
    const id = await heldIssue();
    const engine = await start();
    f.runtime.onAsk = (spec, asked) => engine.askQuestions(spec, asked);

    await engine.tick();
    await f.runtime.settle();

    const [run] = listRuns(engine.deps.db);
    expect(f.runtime.asking(run?.handle as string)).toBe(true);
    expect(run?.asking_since).toBe(now().toISOString());
    const work = await seen('backstube', id);
    expect(work.state).toBe('blocked');
    expect(work.props?.['backstube.status']).toBe('asking');
    expect(work.blocked_by).toHaveLength(1);
  });

  test('after stop the engine takes no question: it rejects, so the runtime declines', async () => {
    const id = await heldIssue();
    const engine = await start();
    await engine.tick();
    const [spec] = f.runtime.spawned;
    await stop(engine);

    await expect(
      engine.askQuestions(spec as SpawnSpec, { toolCallId: 't-1', ...form }),
    ).rejects.toBeInstanceOf(BackeError);
    expect((await seen('backstube', id)).state).toBe('in_progress');
  });
});

describe('planOnce', () => {
  test('against a live instance its running merge jobs count as active: no 2.9 requeue', async () => {
    await syncNow(await f.b.context(), noSpawn);
    const engine = await start();
    insertMergeJob(f.db, {
      issue_id: 'bk-x',
      repo: 'r',
      target: 'default',
      branch: 'b',
      status: 'running',
    });
    const input = { homes: f.b.homes, env: f.b.env, backlog: 'acme', now, sync: noSpawn, lock };
    const requeues = async () =>
      (await planOnce(input)).actions.filter((a) => a.kind === 'requeue_job');

    expect(await requeues()).toEqual([]);

    await stop(engine);
    expect(await requeues()).toEqual([{ rule: '2.9', kind: 'requeue_job', job: 1 }]);
  });

  test('plans without instance and without creating a missing state.db', async () => {
    const id = await heldIssue();
    await loseStateDb();
    const { actions } = await planOnce({
      homes: f.b.homes,
      env: f.b.env,
      backlog: 'acme',
      now,
      sync: noSpawn,
    });
    expect(actions).toMatchObject([{ rule: '3.1', kind: 'start_phase', issue: id }]);
    expect(existsSync(f.paths.stateDb)).toBe(false);
    expect(f.runtime.spawned).toEqual([]);
  });

  test('writes nothing into an existing state.db', async () => {
    await heldIssue();
    const { actions } = await planOnce({
      homes: f.b.homes,
      env: f.b.env,
      backlog: 'acme',
      runtimes: { acp: f.runtime },
      now,
      sync: noSpawn,
    });
    expect(actions.map((a) => a.kind)).toEqual(['start_phase']);
    expect(kvGet(f.db, 'tick')).toBeUndefined();
    expect(kvGet(f.db, 'instance')).toBeUndefined();
    expect(readJournal(f.db, { limit: 10 }).events).toEqual([]);
    expect(listRuns(f.db)).toEqual([]);
  });

  test('pause stops the dispatch it shows and resume brings it back (backstube.md §2.6.5)', async () => {
    const id = await heldIssue();
    const plan = () =>
      planOnce({ homes: f.b.homes, env: f.b.env, backlog: 'acme', now, sync: noSpawn });
    const pause = (on: boolean) => setPaused({ homes: f.b.homes, backlog: 'acme', pause: on });
    await pause(true);
    expect(await plan()).toEqual({ actions: [], paused: { all: true, repos: [] } });
    await pause(false);
    expect(await plan()).toMatchObject({
      actions: [{ rule: '3.1', kind: 'start_phase', issue: id }],
      paused: { all: false, repos: [] },
    });
  });

  test('goes on with the local state when the sync fails', async () => {
    const id = await heldIssue();
    const { actions } = await planOnce({
      homes: f.b.homes,
      env: f.b.env,
      backlog: 'acme',
      now,
      sync: {
        ...noSpawn,
        hooks: {
          afterFetch: async () => {
            throw new BackeError('unexpected', 'offline');
          },
        },
      },
    });
    expect(actions).toMatchObject([{ kind: 'start_phase', issue: id }]);
  });

  test('without config.jsonc it fails with not_found', async () => {
    await rm(f.paths.config);
    const error = (await planOnce({ homes: f.b.homes, env: f.b.env, backlog: 'acme' }).catch(
      (e: unknown) => e,
    )) as BackeError;
    expect(error.code).toBe('not_found');
  });

  const lostSession = [
    'backstube.phase=run',
    'backstube.status=running',
    'backstube.session=bs-lost-run-3',
    'backstube.attempts:=1',
  ];

  test('after a lost state.db it shows the 2.8 restart of a start, no crash booking', async () => {
    const id = await heldIssue(lostSession);
    await loseStateDb();
    const { actions } = await planOnce({
      homes: f.b.homes,
      env: f.b.env,
      backlog: 'acme',
      now,
      sync: noSpawn,
    });
    expect(actions).toMatchObject([
      { rule: '2.8', kind: 'restart', issue: id, run: 'bs-lost-run-3' },
    ]);
    expect(existsSync(f.paths.stateDb)).toBe(false);
  });

  test('pause after a lost state.db: the 2.8 restart waits without a crash, resume brings it', async () => {
    const id = await heldIssue(lostSession);
    const plan = async () =>
      (await planOnce({ homes: f.b.homes, env: f.b.env, backlog: 'acme', now, sync: noSpawn }))
        .actions;
    await loseStateDb();
    // Die Notbremse legt `state.db` neu an; die Runs bleiben trotzdem zu rekonstruieren.
    await setPaused({ homes: f.b.homes, backlog: 'acme', pause: true });
    expect(await plan()).toEqual([]);
    await setPaused({ homes: f.b.homes, backlog: 'acme', pause: false });
    expect(await plan()).toMatchObject([
      { rule: '2.8', kind: 'restart', issue: id, run: 'bs-lost-run-3' },
    ]);
  });

  test('with a pending reconstruction it plans on a copy and leaves state.db as it is', async () => {
    const id = await heldIssue(lostSession);
    kvSet(f.db, 'reconstruct_runs', '1');
    insertMergeJob(f.db, {
      issue_id: 'bk-x',
      repo: 'r',
      target: 'default',
      branch: 'b',
      status: 'running',
    });
    const { actions } = await planOnce({
      homes: f.b.homes,
      env: f.b.env,
      backlog: 'acme',
      now,
      sync: noSpawn,
    });
    expect(actions.map((a) => [a.rule, a.kind])).toEqual([
      ['2.8', 'restart'],
      ['2.9', 'requeue_job'],
    ]);
    expect(actions[0]).toMatchObject({ issue: id, run: 'bs-lost-run-3' });
    expect(listRuns(f.db)).toEqual([]);
    expect(kvGet(f.db, 'reconstruct_runs')).toBe('1');
    expect(readJournal(f.db, { limit: 10 }).events).toEqual([]);
  });
});
