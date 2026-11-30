/**
 * Die Engine gegen echtes `backe` mit Fake-Runtime (`backstube.md §2.9`): Sprint-Auftrag, Claim,
 * Session, Abschluss, Absturz, Eskalation, Neustart und Verlust der `state.db`, Tick für Tick und
 * ohne Zeit. Der Fake-Worker liest sein Issue nach einem Sync seiner Arbeitskopie (wie `backe mcp`
 * vor einem Read) und schreibt den Abschluss-Batch aus `backstube.md §2.8` Punkt 4 als sein Slot;
 * gepusht wird der erst vom Sync des Slots, den die Backstube anstößt.
 */
import { existsSync } from 'node:fs';
import { readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { ResolvedContext } from '../../src/context/resolve.ts';
import { BackeError } from '../../src/core/errors.ts';
import type { Issue } from '../../src/core/schemas.ts';
import { git } from '../../src/git/exec.ts';
import { parseCommitMessage, TRAILER_ACTOR } from '../../src/git/message.ts';
import type { Action } from '../../src/loop/actions.ts';
import { SCHEMA_VERSION } from '../../src/loop/db/schema.ts';
import { kvGet, kvSet, listRuns } from '../../src/loop/db/tables.ts';
import { type Engine, startEngine, type TickResult } from '../../src/loop/engine.ts';
import { instanceStatus } from '../../src/loop/instance.ts';
import { readJournal } from '../../src/loop/journal.ts';
import type { SpawnSpec } from '../../src/loop/runtime/types.ts';
import { backstubeView } from '../../src/loop/workflows.ts';
import { runBatch } from '../../src/services/batch.ts';
import { addComment } from '../../src/services/comments.ts';
import { editIssue, moveIssue } from '../../src/services/issues.ts';
import { openSnapshot } from '../../src/services/read.ts';
import { createSprint } from '../../src/services/sprints.ts';
import { syncNow } from '../../src/services/sync.ts';
import { cli } from '../e2e/cli.ts';
import { tempDir } from '../helpers/backlog.ts';
import { addCodeRepo, type LoopFixture, loopFixture } from '../helpers/loop.ts';
import type { FakeStep } from '../helpers/loop-runtime.ts';

const noSpawn = { sleep: async () => {}, spawn: () => {} };
/** Die Instanz-Prüfung ohne Boot-Grenze: Die Testuhr liegt vor dem echten Boot. */
const lock = { bootTime: 0 };
const TASK = 'backstube.workflow=task';

let f: LoopFixture;
let clock: number;
let engines: Engine[];

const now = () => new Date(clock);

beforeEach(() => {
  clock = Date.parse('2026-06-01T10:00:00.000Z');
  engines = [];
});

afterEach(async () => {
  for (const e of engines) await e.stop();
  await f.runtime.settle();
  expect(f.runtime.errors).toEqual([]);
});

// --- Fake-Worker ------------------------------------------------------------------------------

/**
 * Abschluss einer Phase als ein Batch (`backstube.md §2.8` Punkt 4): Ergebnis-Kommentar,
 * `backstube.status: done` und, weil `task` nur die Phase `run` mit `state_after: done` hat, der
 * State-Move nach `done`; eine nächste Phase gibt es nicht. Die Vorbedingungen stammen aus der
 * frisch gesyncten Arbeitskopie des Slots.
 */
async function complete(ctx: ResolvedContext, spec: SpawnSpec): Promise<void> {
  await syncNow(ctx, noSpawn);
  const { snapshot } = await openSnapshot(ctx);
  const issue = snapshot.issues.get(spec.issue)?.data as Issue;
  const status = issue.props?.['backstube.status'] ?? null;
  const ops = [
    {
      op: 'comment.add',
      id: spec.issue,
      body: `Phase ${spec.phase} done. Harness ${spec.harness}, model fake.`,
    },
    {
      op: 'issue.edit',
      id: spec.issue,
      props: { 'backstube.status': { from: status, to: 'done' } },
    },
    { op: 'issue.move', id: spec.issue, from: issue.state, to: 'done' },
  ];
  await runBatch(ctx, `${ops.map((op) => JSON.stringify(op)).join('\n')}\n`);
}

const finish: FakeStep = { kind: 'finish', write: complete };

/** Je Spawn der nächste Schritt aus `steps`, danach immer `finish`. */
function steps(...list: ('crash' | 'hang' | 'finish')[]): (spec: SpawnSpec) => FakeStep {
  let n = 0;
  return () => {
    const kind = list[n++] ?? 'finish';
    return kind === 'finish' ? finish : { kind };
  };
}

// --- Aufbau -----------------------------------------------------------------------------------

async function fixture(
  script: (spec: SpawnSpec) => FakeStep,
  slots: string[] = ['bs-w1'],
): Promise<void> {
  f = await loopFixture({ slots, script });
}

/** Sprint `s1` als Auftrag mit `count` bereiten `task`-Issues; gepusht, damit die Rollen sie sehen. */
async function sprintOrder(count = 1): Promise<string[]> {
  const owner = await f.b.context();
  await createSprint(owner, { slug: 's1' });
  const ids: string[] = [];
  for (let i = 1; i <= count; i++) {
    ids.push(await f.issue({ title: `bake ${i}`, state: 'todo', sprints: ['s1'], props: [TASK] }));
  }
  await syncNow(owner, noSpawn);
  f.order('sprint', 's1');
  return ids;
}

/** Ein Issue, das `bs-w1` ohne Auftrag hält; gepusht, damit `backstube` es sieht. */
async function heldIssue(props: string[] = [TASK]): Promise<string> {
  const id = await f.issue({ title: 'held', assignee: 'bs-w1', state: 'in_progress', props });
  await syncNow(await f.b.context(), noSpawn);
  return id;
}

/** Ein Write des Menschen (`spw`) auf dem neuesten Stand, danach gepusht; liefert den Remote-Stand. */
async function byHuman(write: (human: ResolvedContext) => Promise<unknown>): Promise<string> {
  const human = await f.b.context();
  await syncNow(human, noSpawn);
  await write(human);
  await syncNow(human, noSpawn);
  return remoteHead();
}

async function start(): Promise<Engine> {
  const engine = await startEngine({
    homes: f.b.homes,
    env: f.b.env,
    backlog: 'acme',
    runtimes: { acp: f.runtime },
    now,
    lock,
    sync: noSpawn,
  });
  engines.push(engine);
  return engine;
}

async function stop(engine: Engine): Promise<void> {
  await engine.stop();
  engines = engines.filter((e) => e !== engine);
}

/** Ein Tick eine Sekunde nach dem letzten; danach sind Writes und Abstürze der Sessions zugestellt. */
async function tick(engine: Engine): Promise<TickResult> {
  clock += 1_000;
  const t = await engine.tick();
  await f.runtime.settle();
  return t;
}

/** Ticks, bis `done` passt; höchstens `max`. Liefert alle Aktionen in Reihenfolge. */
async function ticksUntil(
  engine: Engine,
  done: () => Promise<boolean>,
  max = 8,
): Promise<Action[]> {
  const all: Action[] = [];
  for (let i = 0; i < max; i++) {
    all.push(...(await tick(engine)).actions);
    if (await done()) return all;
  }
  throw new Error(`not done after ${max} ticks: ${all.map(label).join(', ')}`);
}

/** Ticks, bis das Issue erledigt ist und kein Run mehr läuft. */
function runThrough(engine: Engine, id: string): Promise<Action[]> {
  return ticksUntil(engine, async () => {
    const running = listRuns(engine.deps.db, { status: ['running'] });
    return (await seen('backstube', id)).state === 'done' && running.length === 0;
  });
}

const label = (a: Action) => `${a.rule} ${a.kind}`;
const labels = (t: TickResult) => t.actions.map(label);

/** Das Issue, wie es die Arbeitskopie der Rolle sieht. */
async function seen(role: string, id: string): Promise<Issue> {
  const { snapshot } = await openSnapshot(await f.as(role));
  return snapshot.issues.get(id)?.data as Issue;
}

const view = async (id: string) => backstubeView(await seen('backstube', id));

const journal = (e: Engine) => readJournal(e.deps.db, { limit: 500 }).events.reverse();

/** `state.db` weg, wie nach einem Verlust (`backstube.md §2.9.4`). */
async function loseStateDb(): Promise<void> {
  for (const suffix of ['', '-wal', '-shm']) await rm(f.paths.stateDb + suffix, { force: true });
}

/** Commits auf dem Remote nach `since`, die `actor` geschrieben hat und die `id` nennen. */
async function commitsBy(actor: string, id: string, since: string): Promise<string[]> {
  const { stdout } = await git(['log', '--format=%B%x00', `${since}..main`], {
    cwd: f.b.remote as string,
  });
  return stdout
    .split('\0')
    .map((raw) => raw.replace(/^\n/, ''))
    .filter((raw) => raw.trim() !== '' && raw.includes(id))
    .filter((raw) => parseCommitMessage(raw).trailers.get(TRAILER_ACTOR)?.[0] === actor);
}

async function remoteHead(): Promise<string> {
  const { stdout } = await git(['rev-parse', 'main'], { cwd: f.b.remote as string });
  return stdout.trim();
}

// --- Szenarien --------------------------------------------------------------------------------

describe('a task issue in a sprint order', () => {
  test('bs-w1 claims, the session completes, the issue is done and the reaper removes scratch', async () => {
    await fixture(steps('finish'));
    const [id] = (await sprintOrder()) as [string];
    const engine = await start();

    const t1 = await tick(engine);
    expect(labels(t1)).toEqual(['3.2 claim']);
    expect(f.runtime.spawned).toMatchObject([{ issue: id, slot: 'bs-w1', phase: 'run' }]);
    const spec = f.runtime.spawned[0] as SpawnSpec;
    expect(spec.cwd).toBe(join(f.paths.scratch, id));
    expect(spec.env.BACKE_USER).toBe('bs-w1');
    expect(journal(engine).map((e) => `${e.action} ${e.status}`)).toEqual(
      expect.arrayContaining(['claim succeeded', 'start_phase succeeded']),
    );

    const rest = await runThrough(engine, id);
    expect(rest.map(label)).toEqual(['2.3 sync_slot', '2.2 close_run', '3.2 claim']);
    const issue = await seen('backstube', id);
    expect(issue).toMatchObject({ state: 'done', assignee: 'bs-w1' });
    expect(backstubeView(issue)).toMatchObject({ status: 'done', attempts: 0 });
    expect(listRuns(engine.deps.db).map((r) => r.status)).toEqual(['done']);
    expect(f.runtime.spawned).toHaveLength(1);

    expect(existsSync(spec.cwd)).toBe(true);
    // Ein eben beendeter Run hält sein Verzeichnis noch 60 s (Frist nach `SIGTERM`, `reaper.ts`).
    clock += 60_000;
    kvSet(engine.deps.db, 'tick', '9');
    expect((await tick(engine)).tick).toBe(10);
    expect(existsSync(spec.cwd)).toBe(false);
    const cleanup = journal(engine).filter((e) => e.action === 'cleanup');
    expect(cleanup.map((e) => [e.rule, e.status, e.issue_id])).toEqual([
      ['reaper', 'started', id],
      ['reaper', 'succeeded', id],
    ]);
  });

  test('two slots run two issues in parallel, never more than two sessions at once', async () => {
    // Je Issue ein Tor: Die Session schreibt ihren Abschluss erst, wenn der Test es öffnet.
    type Gate = { promise: Promise<void>; resolve: () => void };
    const gates = new Map<string, Gate>();
    const gate = (issue: string): Gate => {
      let g = gates.get(issue);
      if (g === undefined) {
        let resolve = () => {};
        const promise = new Promise<void>((r) => {
          resolve = r;
        });
        g = { promise, resolve };
        gates.set(issue, g);
      }
      return g;
    };
    let live = 0;
    let peak = 0;
    await fixture(() => {
      live += 1;
      peak = Math.max(peak, live);
      return {
        kind: 'finish',
        write: async (ctx, spec) => {
          await gate(spec.issue).promise;
          await complete(ctx, spec);
        },
      };
    }, ['bs-w1', 'bs-w2']);
    f.runtime.onExit(() => {
      live -= 1;
    });
    const ids = await sprintOrder(3);
    const engine = await start();

    clock += 1_000;
    expect((await engine.tick()).actions.map(label)).toEqual(['3.2 claim', '3.2 claim']);
    clock += 1_000;
    expect((await engine.tick()).actions).toEqual([]);
    const first = f.runtime.spawned.map((s) => [s.issue, s.slot]);
    expect(first).toHaveLength(2);
    expect(new Set(first.map(([, slot]) => slot))).toEqual(new Set(['bs-w1', 'bs-w2']));
    expect(await f.runtime.list()).toHaveLength(2);

    for (const [issue] of first) gate(issue as string).resolve();
    await f.runtime.settle();
    const third = ids.find((id) => !first.some(([issue]) => issue === id)) as string;
    gate(third).resolve();
    for (const id of ids) await runThrough(engine, id);

    expect(f.runtime.spawned.map((s) => s.issue).sort()).toEqual([...ids].sort());
    expect(peak).toBe(2);
    for (const id of ids) expect((await seen('backstube', id)).state).toBe('done');
  });
});

describe('crashes and escalation', () => {
  test('a crashed session books attempts 1, restarts and succeeds', async () => {
    await fixture(steps('crash', 'finish'));
    const [id] = (await sprintOrder()) as [string];
    const engine = await start();

    expect(labels(await tick(engine))).toEqual(['3.2 claim']);
    const t2 = await tick(engine);
    expect(t2.actions).toMatchObject([{ rule: '2.3', kind: 'book_crash', issue: id, attempts: 1 }]);
    expect(await view(id)).toMatchObject({ status: 'failed', attempts: 1 });

    const rest = await runThrough(engine, id);
    expect(rest.map(label)).toEqual([
      '3.1 start_phase',
      '2.3 sync_slot',
      '2.2 close_run',
      '3.2 claim',
    ]);
    expect(rest[0]).toMatchObject({ resetAttempts: false });
    expect(await view(id)).toMatchObject({ status: 'done', attempts: 1 });
    expect(listRuns(engine.deps.db).map((r) => r.status)).toEqual(['failed', 'done']);
    expect(f.runtime.spawned).toHaveLength(2);
  });

  test('two crashes escalate to the human; the answer resumes with attempts 0 and the phase runs through', async () => {
    await fixture(steps('crash', 'crash', 'finish'));
    const [id] = (await sprintOrder()) as [string];
    const engine = await start();

    await tick(engine);
    await tick(engine);
    expect(labels(await tick(engine))).toEqual(['3.1 start_phase']);
    // Der zweite Fehlversuch und die Eskalation im selben Tick: `escalate` erwartet den Stand,
    // den `book_crash` davor schreibt, und trifft ihn an.
    const t4 = await tick(engine);
    expect(t4.actions).toMatchObject([
      { rule: '2.3', kind: 'book_crash', issue: id, attempts: 2 },
      {
        rule: '2.4',
        kind: 'escalate',
        issue: id,
        reason: 'attempts',
        count: 2,
        expect: { state: 'in_progress', status: 'failed', attempts: 2 },
      },
    ]);
    const t4Events = journal(engine).filter((e) => e.tick === t4.tick);
    expect(t4Events.map((e) => `${e.action} ${e.status}`)).toEqual([
      'book_crash started',
      'book_crash succeeded',
      'escalate started',
      'escalate succeeded',
    ]);
    const blocked = await seen('backstube', id);
    expect(blocked).toMatchObject({ state: 'blocked', assignee: 'bs-w1' });
    const [decision] = blocked.blocked_by as [string];
    expect(await seen('backstube', decision)).toMatchObject({
      assignee: 'spw',
      creator: 'backstube',
      props: { kind: 'decision' },
    });

    // Der nächste Tick pusht die Eskalation und merkt sie in `ask_seen` vor, ohne zu melden
    // (§2.7.4: Eskalationen melden sich als `escalated`); solange sie offen ist, geschieht sonst nichts.
    const t5 = await tick(engine);
    expect(labels(t5)).toEqual(['2.12 announce_questions', '3.2 claim']);
    expect(t5.actions[0]).toMatchObject({ notify: false });
    const human = await f.b.context();
    await syncNow(human, noSpawn);
    await addComment(human, decision, 'Go on, the flaky runner is fixed.');
    await editIssue(human, decision, { props: ['decision.chosen=continue'] });
    await moveIssue(human, decision, { to: 'done', force: true });
    await syncNow(human, noSpawn);

    const t6 = await tick(engine);
    expect(t6.actions).toMatchObject([
      { rule: '2.5', kind: 'resume', issue: id, resetAttempts: true, resetRound: false },
    ]);
    expect(await seen('backstube', id)).toMatchObject({ state: 'in_progress' });
    expect(await view(id)).toMatchObject({ status: 'failed', attempts: 0 });

    // Ohne die Rücksetzung eskalierte Regel 2.4 hier erneut; so startet Regel 3.1 die Phase neu.
    const rest = await runThrough(engine, id);
    expect(rest.map(label)).toEqual([
      '2.12 forget_questions',
      '3.1 start_phase',
      '2.3 sync_slot',
      '2.2 close_run',
      '3.2 claim',
    ]);
    expect(await view(id)).toMatchObject({ status: 'done', attempts: 0 });
    expect(
      journal(engine).filter((e) => e.action === 'escalate' && e.status === 'succeeded'),
    ).toHaveLength(1);
    expect(f.runtime.spawned).toHaveLength(3);
  });
});

describe('restart of the Backstube', () => {
  test('a restart mid-phase kills the run and starts the phase again, attempts unchanged', async () => {
    await fixture(steps('crash', 'hang', 'finish'));
    const [id] = (await sprintOrder()) as [string];
    const first = await start();
    await tick(first);
    await tick(first);
    expect(labels(await tick(first))).toEqual(['3.1 start_phase']);
    const hung = listRuns(first.deps.db).at(-1);
    expect(await view(id)).toMatchObject({ status: 'running', attempts: 1, session: hung?.id });
    await stop(first);
    expect(f.runtime.killed).toEqual([hung?.handle]);

    clock += 60_000;
    const second = await start();
    const t = await tick(second);
    expect(t.actions).toMatchObject([{ rule: '2.8', kind: 'restart', issue: id, run: hung?.id }]);
    expect(listRuns(second.deps.db).find((r) => r.id === hung?.id)?.status).toBe('killed');
    expect(await view(id)).toMatchObject({ status: 'running', attempts: 1 });

    await runThrough(second, id);
    expect(await view(id)).toMatchObject({ status: 'done', attempts: 1 });
    const sinceRestart = journal(second).filter((e) => e.tick >= t.tick);
    expect(sinceRestart.map((e) => e.action)).not.toContain('book_crash');
    expect(f.runtime.spawned).toHaveLength(3);
  });

  test('a crash after the pushed claim starts the claimed issue once, without a second claim', async () => {
    await fixture(steps('finish'));
    const [id] = (await sprintOrder()) as [string];
    const first = await start();
    first.deps.hooks = {
      crashPoint: (_a, point) => {
        if (point === 'claimed') throw new Error('crash');
      },
    };
    clock += 1_000;
    await expect(first.tick()).rejects.toThrow('crash');
    expect(await seen('bs-w1', id)).toMatchObject({ state: 'in_progress', assignee: 'bs-w1' });
    expect(f.runtime.spawned).toEqual([]);
    await stop(first);

    const second = await start();
    const t = await tick(second);
    expect(labels(t)).toEqual(['3.1 start_phase']);
    await runThrough(second, id);
    expect(journal(second).filter((e) => e.action === 'claim' && e.tick === t.tick)).toEqual([]);
    expect(f.runtime.spawned).toHaveLength(1);
    expect(await view(id)).toMatchObject({ status: 'done', attempts: 0 });
  });

  test('a crash between the start props and the spawn restarts without an attempt', async () => {
    await fixture(steps('finish'));
    const [id] = (await sprintOrder()) as [string];
    const first = await start();
    first.deps.hooks = {
      crashPoint: (a, point) => {
        if (a.kind === 'start_phase' && point === 'props_written') throw new Error('crash');
      },
    };
    clock += 1_000;
    await expect(first.tick()).rejects.toThrow('crash');
    const [orphan] = listRuns(first.deps.db);
    expect(orphan).toMatchObject({ status: 'running', handle: null });
    expect(f.runtime.spawned).toEqual([]);
    await stop(first);

    clock += 60_000;
    const second = await start();
    const t = await tick(second);
    expect(t.actions).toMatchObject([{ rule: '2.8', kind: 'restart', issue: id, run: orphan?.id }]);
    await runThrough(second, id);
    expect(f.runtime.spawned).toHaveLength(1);
    expect(await view(id)).toMatchObject({ status: 'done', attempts: 0 });
  });

  test('state.db lost between two engines: the phase restarts and attempts survive', async () => {
    await fixture(steps('crash', 'hang', 'finish'));
    const [id] = (await sprintOrder()) as [string];
    const first = await start();
    await tick(first);
    await tick(first);
    await tick(first);
    expect(await view(id)).toMatchObject({ status: 'running', attempts: 1 });
    const session = (await view(id)).session;
    await stop(first);
    f.db.close();
    await loseStateDb();

    clock += 60_000;
    const second = await start();
    expect(listRuns(second.deps.db)).toMatchObject([
      { id: session, issue_id: id, slot: 'bs-w1', handle: null, status: 'running' },
    ]);
    expect(kvGet(second.deps.db, 'reconstruct_runs')).toBeUndefined();
    const t = await tick(second);
    expect(t.actions).toMatchObject([{ rule: '2.8', kind: 'restart', issue: id, run: session }]);

    await runThrough(second, id);
    expect(await view(id)).toMatchObject({ status: 'done', attempts: 1 });
    expect(journal(second).map((e) => e.action)).not.toContain('book_crash');
    expect(f.runtime.spawned).toHaveLength(3);
  });

  test('a broken state.db is rebuilt on start; the phase restarts and attempts survive', async () => {
    await fixture(steps('crash', 'hang', 'finish'));
    const [id] = (await sprintOrder()) as [string];
    const first = await start();
    await tick(first);
    await tick(first);
    await tick(first);
    const session = (await view(id)).session;
    await stop(first);
    f.db.close();
    await loseStateDb();
    await writeFile(f.paths.stateDb, 'this is not an SQLite file, just garbage bytes\n'.repeat(64));

    clock += 60_000;
    const second = await start();
    const aside = (await readdir(dirname(f.paths.stateDb))).filter((n) => n.includes('.corrupt-'));
    expect(aside).toHaveLength(1);
    expect(listRuns(second.deps.db)).toMatchObject([
      { id: session, issue_id: id, handle: null, status: 'running' },
    ]);
    const t = await tick(second);
    expect(t.actions).toMatchObject([{ rule: '2.8', kind: 'restart', issue: id, run: session }]);

    await runThrough(second, id);
    expect(await view(id)).toMatchObject({ status: 'done', attempts: 1 });
    expect(journal(second).map((e) => e.action)).not.toContain('book_crash');
  });

  test('a state.db with a newer schema version aborts the start and stays untouched', async () => {
    await fixture(steps('hang'));
    await heldIssue();
    kvSet(f.db, 'schema_version', String(SCHEMA_VERSION + 1));
    f.db.close();
    const before = await readFile(f.paths.stateDb);

    const error = await start().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BackeError);
    expect((error as BackeError).code).toBe('unexpected');
    expect(await readFile(f.paths.stateDb)).toEqual(before);
    expect(f.runtime.spawned).toEqual([]);
  });

  test('a failing push of the start props spawns nothing and books nothing; then the phase runs through', async () => {
    await fixture(steps('finish'));
    const id = await heldIssue();
    const engine = await start();
    let offline = true;
    engine.deps.sync = {
      ...noSpawn,
      hooks: {
        beforePush: async () => {
          if (offline) throw new BackeError('unexpected', 'offline');
        },
      },
    };

    const t1 = await tick(engine);
    expect(labels(t1)).toEqual(['3.1 start_phase']);
    expect(f.runtime.spawned).toEqual([]);
    const failed = journal(engine).filter((e) => e.action === 'start_phase');
    expect(failed.map((e) => e.status)).toEqual(['started', 'failed']);
    expect(JSON.parse(failed[1]?.payload_json ?? '')).toMatchObject({
      error: { message: 'offline' },
    });
    expect(await view(id)).toMatchObject({ attempts: 0 });

    offline = false;
    const t2 = await tick(engine);
    expect(t2.actions).toMatchObject([{ rule: '2.8', kind: 'restart', issue: id }]);
    await runThrough(engine, id);
    expect(await view(id)).toMatchObject({ status: 'done', attempts: 0 });
    expect(journal(engine).map((e) => e.action)).not.toContain('book_crash');
    expect(f.runtime.spawned).toHaveLength(1);
  });
});

describe('a push that keeps failing', () => {
  test('never-spawned starts book attempts after limits.attempts in a row and end in an escalation', async () => {
    await fixture(steps('finish'));
    const id = await heldIssue();
    const engine = await start();
    engine.deps.sync = {
      ...noSpawn,
      hooks: {
        beforePush: async () => {
          throw new BackeError('unexpected', 'offline');
        },
      },
    };

    const all: string[] = [];
    for (let i = 0; i < 6; i++) all.push(...labels(await tick(engine)));

    expect(all).toEqual([
      '3.1 start_phase',
      '2.8 restart',
      '2.8 book_crash',
      '3.1 start_phase',
      '2.8 restart',
      '2.8 book_crash',
      '2.4 escalate',
    ]);
    expect(f.runtime.spawned).toEqual([]);
    const issue = await seen('backstube', id);
    expect(issue).toMatchObject({ state: 'blocked', assignee: 'bs-w1' });
    expect(backstubeView(issue)).toMatchObject({ status: 'failed', attempts: 2 });
    expect(
      journal(engine)
        .filter((e) => e.action === 'escalate')
        .map((e) => e.status),
    ).toEqual(['started', 'succeeded']);
  });
});

describe('the backlog wins', () => {
  test('a completion only in the working copy of bs-w1 is synced, not booked as a crash', async () => {
    await fixture(steps('finish'));
    const [id] = (await sprintOrder()) as [string];
    const engine = await start();
    await tick(engine);

    expect(backstubeView(await seen('bs-w1', id)).status).toBe('done');
    expect(await view(id)).toMatchObject({ status: 'running' });
    expect(await f.runtime.list()).toEqual([]);

    const t2 = await tick(engine);
    expect(t2.actions).toMatchObject([
      { rule: '2.3', kind: 'sync_slot', issue: id, slot: 'bs-w1' },
    ]);
    expect(t2.again).toBe(true);
    const t3 = await tick(engine);
    expect(t3.actions[0]).toMatchObject({ rule: '2.2', kind: 'close_run', runStatus: 'done' });
    expect(t3.actions[0]).not.toHaveProperty('attempts');
    expect(await view(id)).toMatchObject({ status: 'done', attempts: 0 });
    expect(journal(engine).map((e) => e.action)).not.toContain('book_crash');
  });

  test('on_hold by the human ends the session, the Backstube writes nothing after it; resumed, the phase restarts', async () => {
    await fixture(steps('hang'));
    const [id] = (await sprintOrder()) as [string];
    const engine = await start();
    await tick(engine);
    await tick(engine);
    const [run] = listRuns(engine.deps.db);

    const human = await f.b.context();
    await syncNow(human, noSpawn);
    await moveIssue(human, id, { to: 'on_hold', reason: 'Needs a rethink.' });
    await syncNow(human, noSpawn);
    const held = await remoteHead();

    const t = await tick(engine);
    expect(t.actions).toMatchObject([
      { rule: '2.1', kind: 'kill', issue: id, run: run?.id, runStatus: 'killed' },
    ]);
    expect(t.actions[0]).not.toHaveProperty('attempts');
    expect(f.runtime.killed).toEqual([run?.handle]);
    expect(listRuns(engine.deps.db).map((r) => r.status)).toEqual(['killed']);

    for (let i = 0; i < 3; i++) {
      const later = await tick(engine);
      expect(later.actions.filter((a) => 'issue' in a && a.issue === id)).toEqual([]);
    }
    await syncNow(await f.as('backstube'), noSpawn);
    expect(await commitsBy('backstube', id, held)).toEqual([]);
    expect(await seen('backstube', id)).toMatchObject({ state: 'on_hold', assignee: 'bs-w1' });
    expect(f.runtime.spawned).toHaveLength(1);

    // Und zurück: Der Mensch nimmt das Issue wieder auf; die Phase startet neu, attempts bleibt.
    await byHuman((human) => moveIssue(human, id, { to: 'in_progress' }));
    const back = await tick(engine);
    expect(back.actions).toMatchObject([{ rule: '2.8', kind: 'restart', issue: id, run: run?.id }]);
    expect(await view(id)).toMatchObject({ status: 'running', attempts: 0 });
    await runThrough(engine, id);
    expect(f.runtime.spawned.map((s) => s.phase)).toEqual(['run', 'run']);
    expect(await view(id)).toMatchObject({ status: 'done', attempts: 0 });
    expect(journal(engine).map((e) => e.action)).not.toContain('book_crash');
  });
});

describe('the human changes the issue by hand', () => {
  test('a new assignee ends the session, the Backstube writes nothing after it; given back, the phase restarts', async () => {
    await fixture(steps('hang'));
    const id = await heldIssue();
    const engine = await start();
    await tick(engine);
    const [run] = listRuns(engine.deps.db);

    const moved = await byHuman((human) => editIssue(human, id, { assignee: 'spw' }));

    const t = await tick(engine);
    expect(t.actions).toMatchObject([
      { rule: '2.1', kind: 'kill', issue: id, run: run?.id, runStatus: 'killed' },
    ]);
    expect(f.runtime.killed).toEqual([run?.handle]);
    for (let i = 0; i < 3; i++) {
      const later = await tick(engine);
      expect(later.actions.filter((a) => 'issue' in a && a.issue === id)).toEqual([]);
    }
    await syncNow(await f.as('backstube'), noSpawn);
    expect(await commitsBy('backstube', id, moved)).toEqual([]);
    expect(await seen('backstube', id)).toMatchObject({ state: 'in_progress', assignee: 'spw' });
    expect(f.runtime.spawned).toHaveLength(1);

    // Und zurück: Der Mensch gibt das Issue dem Slot zurück; die Phase startet neu, attempts bleibt.
    await byHuman((human) => editIssue(human, id, { assignee: 'bs-w1' }));
    const back = await tick(engine);
    expect(back.actions).toMatchObject([{ rule: '2.8', kind: 'restart', issue: id, run: run?.id }]);
    expect(await view(id)).toMatchObject({ status: 'running', attempts: 0 });
    await runThrough(engine, id);
    expect(f.runtime.spawned).toHaveLength(2);
    expect(await view(id)).toMatchObject({ status: 'done', attempts: 0 });
    expect(journal(engine).map((e) => e.action)).not.toContain('book_crash');
  });

  test('backstube.phase set by hand ends the session; the next start runs that phase', async () => {
    await fixture(steps('hang', 'finish'));
    const raw = JSON.parse(await readFile(f.paths.config, 'utf8'));
    raw.workflows = {
      two: {
        repo: 'none',
        cwd: 'scratch',
        phases: [
          { name: 'a', role: 'slot', skills: [] },
          { name: 'b', role: 'slot', skills: [], state_after: 'done' },
        ],
      },
    };
    await writeFile(f.paths.config, JSON.stringify(raw, null, 2));
    const id = await heldIssue(['backstube.workflow=two']);
    const engine = await start();
    expect(labels(await tick(engine))).toEqual(['3.1 start_phase']);
    expect(f.runtime.spawned.map((s) => s.phase)).toEqual(['a']);
    const [run] = listRuns(engine.deps.db);

    const moved = await byHuman((human) => editIssue(human, id, { props: ['backstube.phase=b'] }));

    const t2 = await tick(engine);
    expect(t2.actions).toMatchObject([
      { rule: '2.1', kind: 'kill', issue: id, run: run?.id, runStatus: 'killed' },
    ]);
    expect(f.runtime.killed).toEqual([run?.handle]);
    await syncNow(await f.as('backstube'), noSpawn);
    expect(await commitsBy('backstube', id, moved)).toEqual([]);

    const t3 = await tick(engine);
    expect(t3.actions).toMatchObject([
      { rule: '2.8', kind: 'restart', issue: id, run: run?.id, plan: { phase: { name: 'b' } } },
    ]);
    expect(f.runtime.spawned.map((s) => s.phase)).toEqual(['a', 'b']);

    await runThrough(engine, id);
    expect(await view(id)).toMatchObject({ phase: 'b', status: 'done', attempts: 0 });
    expect(journal(engine).map((e) => e.action)).not.toContain('book_crash');
  });
});

describe('two processes on the same backlog', () => {
  test('backe loop tick is turned away while an engine holds the instance; status reads beside it', async () => {
    await fixture(steps('hang'));
    await sprintOrder();
    const cwd = await tempDir();
    const env = { ...f.b.env, BACKE_USER: 'spw', BACKE_LANG: 'en' } as Record<string, string>;
    expect(
      (await cli(['config', 'set', 'backlogs.acme.sync.mode', 'manual'], { env, cwd })).code,
    ).toBe(0);
    // Echte Uhr und echte Boot-Grenze: Der Kindprozess prüft die Instanz nach denselben Regeln.
    const engine = await startEngine({
      homes: f.b.homes,
      env: f.b.env,
      backlog: 'acme',
      runtimes: { acp: f.runtime },
      sync: noSpawn,
    });
    engines.push(engine);
    expect(instanceStatus(engine.deps.db).running).toBe(true);

    const tickCli = await cli(['loop', 'tick', '--format', 'json'], { env, cwd });
    expect(tickCli.code).toBe(4);
    expect(JSON.parse(tickCli.stderr)).toMatchObject({ error: { code: 'conflict' } });
    expect(tickCli.stderr).toContain(String(process.pid));

    // Die Engine hält die Schreibsperre; `loop status` liest über seine eigene Verbindung daneben.
    engine.deps.db.exec('BEGIN IMMEDIATE');
    const status = await cli(['loop', 'status', '--format', 'json'], { env, cwd });
    engine.deps.db.exec('ROLLBACK');
    expect(status.code).toBe(0);
    expect(JSON.parse(status.stdout).instance).toMatchObject({ running: true, pid: process.pid });

    await stop(engine);
    expect(instanceStatus(f.db).running).toBe(false);
    expect(f.runtime.spawned).toEqual([]);
  });
});

// --- Rückfragen -------------------------------------------------------------------------------

describe('questions through the backlog', () => {
  const NOTIFY = join(process.cwd(), 'test/fixtures/notify-capture.sh');
  const COMMITTER = {
    GIT_AUTHOR_NAME: 'T',
    GIT_AUTHOR_EMAIL: 't@example.invalid',
    GIT_COMMITTER_NAME: 'T',
    GIT_COMMITTER_EMAIL: 't@example.invalid',
  };
  let remote: string;
  let captured: string;
  /** Das Issue, dessen erste `build`-Session fragt, statt zu bauen. */
  let asker: string;

  /**
   * Eine Phase von `direct` als Abschluss-Batch (`backstube.md §2.8` Punkt 4): Kommentar, Phase
   * und Status, bei `move` auch der State-Move. Ein Commit in der Arbeitskopie gehört zu `build`.
   */
  async function finishDirect(ctx: ResolvedContext, spec: SpawnSpec): Promise<void> {
    if (spec.phase === 'build') {
      await writeFile(join(spec.cwd, `${spec.issue}.txt`), `${spec.issue}\n`);
      await git(['add', `${spec.issue}.txt`], { cwd: spec.cwd, env: COMMITTER });
      await git(['commit', '-q', '-m', `build ${spec.issue}`], { cwd: spec.cwd, env: COMMITTER });
    }
    await syncNow(ctx, noSpawn);
    const { snapshot } = await openSnapshot(ctx);
    const issue = snapshot.issues.get(spec.issue)?.data as Issue;
    const next = spec.phase === 'build' ? 'review' : 'merge';
    const ops: object[] = [
      { op: 'comment.add', id: spec.issue, body: `Phase ${spec.phase} done (fake).` },
      {
        op: 'issue.edit',
        id: spec.issue,
        props: {
          'backstube.phase': { from: issue.props?.['backstube.phase'] ?? null, to: next },
          'backstube.status': { from: issue.props?.['backstube.status'] ?? null, to: 'done' },
        },
      },
    ];
    if (spec.phase === 'build') {
      ops.push({ op: 'issue.move', id: spec.issue, from: issue.state, to: 'review' });
    }
    await runBatch(ctx, `${ops.map((op) => JSON.stringify(op)).join('\n')}\n`);
  }

  /** Das Batch aus `skills/backstube-worker/SKILL.md` »6. Questions« mit zwei Entscheidungen. */
  async function ask(ctx: ResolvedContext, spec: SpawnSpec): Promise<void> {
    await syncNow(ctx, noSpawn);
    const { snapshot } = await openSnapshot(ctx);
    const issue = snapshot.issues.get(spec.issue)?.data as Issue;
    const decision = (ref: string, title: string) => ({
      op: 'issue.create',
      ref,
      title,
      body: `${title}\n\nProposal: the first option.`,
      assignee: f.cfg.human,
      props: { kind: 'decision', 'backstube.asked_by': spec.issue },
      ...((issue.projects ?? []).length > 0 ? { projects: issue.projects } : {}),
      ...((issue.sprints ?? []).length > 0 ? { sprints: issue.sprints } : {}),
    });
    const ops = [
      { op: 'comment.add', id: spec.issue, body: 'Two questions before I can build.' },
      decision('$q1', 'Which storage?'),
      decision('$q2', 'Which name?'),
      {
        op: 'issue.move',
        id: spec.issue,
        from: issue.state,
        to: 'blocked',
        blocked_by: ['$q1', '$q2'],
      },
      {
        op: 'issue.edit',
        id: spec.issue,
        props: {
          'backstube.status': { from: issue.props?.['backstube.status'] ?? null, to: 'waiting' },
        },
      },
    ];
    await runBatch(ctx, `${ops.map((op) => JSON.stringify(op)).join('\n')}\n`);
  }

  /** `direct`-Issues in Sprint `s1` als Auftrag; `slots` Slots, der erste Issue fragt einmal. */
  async function directFixture(count: number, slots: string[]): Promise<string[]> {
    let asked = false;
    captured = join(await tempDir(), 'notify.txt');
    f = await loopFixture({
      slots,
      remote: false,
      config: {
        repos: { webapp: { verify: ['true'] } },
        notify: { command: [NOTIFY, captured], events: ['question'] },
      },
      script: (spec) => {
        if (spec.phase === 'build' && spec.issue === asker && !asked) {
          asked = true;
          return { kind: 'finish', write: ask };
        }
        return { kind: 'finish', write: finishDirect };
      },
    });
    ({ remote } = (await addCodeRepo(f, 'webapp')) as { remote: string });
    const owner = await f.b.context();
    await createSprint(owner, { slug: 's1' });
    const ids: string[] = [];
    for (let i = 1; i <= count; i++) {
      ids.push(
        await f.issue({
          title: `bake ${i}`,
          state: 'todo',
          sprints: ['s1'],
          repos: ['webapp'],
          props: ['backstube.workflow=direct'],
        }),
      );
    }
    await syncNow(owner, noSpawn);
    f.order('sprint', 's1');
    asker = ids[0] as string;
    return ids;
  }

  /** Ein Tick, danach sind Sessions und Merge-Jobs durch. */
  async function round(engine: Engine): Promise<Action[]> {
    const t = await tick(engine);
    await engine.jobs();
    await f.runtime.settle();
    return t.actions;
  }

  const notices = (engine: Engine) =>
    journal(engine).filter((e) => e.action === 'notify' && e.status === 'succeeded');

  /** Der Mensch beantwortet eine Entscheidung wie in `backe.md §2.25`: Kommentar, Wahl, `done`. */
  async function answer(id: string): Promise<void> {
    const human = await f.b.context();
    await syncNow(human, noSpawn);
    await addComment(human, id, 'Take the first option.');
    await editIssue(human, id, { props: ['decision.chosen=first'] });
    await moveIssue(human, id, { to: 'done', force: true });
    await syncNow(human, noSpawn);
  }

  const landed = async (id: string): Promise<boolean> => {
    const { stdout } = await git(['ls-tree', '--name-only', 'main'], { cwd: remote });
    return stdout.split('\n').includes(`${id}.txt`);
  };

  test('a question blocks only its issue; the answers resume it into the target branch', async () => {
    const [a, b] = (await directFixture(2, ['bs-w1', 'bs-w2'])) as [string, string];
    const engine = await start();

    const seenActions: Action[] = [];
    for (let i = 0; i < 20; i++) {
      seenActions.push(...(await round(engine)));
      if ((await landed(b)) && (await seen('backstube', a)).state === 'blocked') break;
    }
    expect(await landed(b)).toBe(true);
    expect(await landed(a)).toBe(false);
    expect((await seen('backstube', b)).state).toBe('done');
    const blocked = await seen('backstube', a);
    const buildSession = f.runtime.spawned.find((s) => s.issue === a) as SpawnSpec;
    expect(blocked).toMatchObject({ state: 'blocked', assignee: buildSession.slot });
    expect(backstubeView(blocked)).toMatchObject({ status: 'waiting', attempts: 0 });
    const decisions = blocked.blocked_by as string[];
    expect(decisions).toHaveLength(2);
    for (const id of decisions) {
      expect(await seen('backstube', id)).toMatchObject({
        assignee: 'spw',
        props: { kind: 'decision', 'backstube.asked_by': a },
        sprints: ['s1'],
      });
    }

    // Genau eine Meldung `question`, mit beiden Entscheidungen.
    expect(notices(engine)).toHaveLength(1);
    const text = await readFile(captured, 'utf8');
    for (const id of [a, ...decisions]) expect(text).toContain(id);
    expect(text).toContain(`EVENT=question\nISSUE=${a}\n`);
    const spawnedBefore = f.runtime.spawned.length;

    // Die erste Antwort genügt nicht: Das Issue bleibt blockiert, nichts startet.
    await answer(decisions[0] as string);
    for (let i = 0; i < 3; i++) {
      const actions = await round(engine);
      expect(actions.filter((x) => 'issue' in x && x.issue === a)).toEqual([]);
    }
    expect((await seen('backstube', a)).state).toBe('blocked');
    expect(f.runtime.spawned).toHaveLength(spawnedBefore);
    expect(notices(engine)).toHaveLength(1);

    // Die zweite Antwort setzt das Issue fort: `build` startet erneut im selben Slot und Worktree.
    await answer(decisions[1] as string);
    const resumed: Action[] = [];
    for (let i = 0; i < 20 && !(await landed(a)); i++) resumed.push(...(await round(engine)));
    expect(resumed.map(label)).toEqual(expect.arrayContaining(['2.5 resume', '3.1 start_phase']));
    expect(resumed.find((x) => x.kind === 'resume')).toMatchObject({ resetAttempts: false });
    const again = f.runtime.spawned.filter((s) => s.issue === a && s.phase === 'build');
    expect(again).toHaveLength(2);
    expect(again[1]).toMatchObject({ slot: buildSession.slot, cwd: buildSession.cwd });
    expect(await landed(a)).toBe(true);
    expect((await seen('backstube', a)).state).toBe('done');
    expect(backstubeView(await seen('backstube', a))).toMatchObject({ attempts: 0 });
    expect(notices(engine)).toHaveLength(1);
    expect(seenActions.map(label)).toContain('2.12 announce_questions');
  });

  test('a restart of the Backstube does not announce the same bundle again', async () => {
    const [a] = (await directFixture(1, ['bs-w1'])) as [string];
    const first = await start();
    for (let i = 0; i < 10 && (await seen('backstube', a)).state !== 'blocked'; i++) {
      await round(first);
    }
    await round(first);
    expect(notices(first)).toHaveLength(1);
    await stop(first);

    clock += 60_000;
    const second = await start();
    const later: Action[] = [];
    for (let i = 0; i < 3; i++) later.push(...(await round(second)));
    expect(later.map((x) => x.kind)).not.toContain('announce_questions');
    expect(notices(second)).toHaveLength(1);
    expect(f.runtime.spawned.filter((s) => s.issue === a)).toHaveLength(1);
  });
});
