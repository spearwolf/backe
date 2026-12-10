/**
 * Die Engine gegen echtes `backe` mit Fake-Runtime (`backstube.md §2.9`): Sprint-Auftrag, Claim,
 * Session, Abschluss, Absturz, Eskalation, Neustart und Verlust der `state.db`, Tick für Tick und
 * ohne Zeit. Der Fake-Worker liest sein Issue nach einem Sync (wie `backe mcp` vor einem Read) und
 * schreibt den Abschluss-Batch aus `backstube.md §2.8` Punkt 4 als sein Slot in die Arbeitskopie,
 * die alle Rollen des Hosts teilen; der nächste Tick sieht ihn ohne eigenen Sync.
 */
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { ResolvedContext } from '../../src/context/resolve.ts';
import { BackeError } from '../../src/core/errors.ts';
import type { Issue } from '../../src/core/schemas.ts';
import { git } from '../../src/git/exec.ts';
import { parseCommitMessage, TRAILER_ACTOR } from '../../src/git/message.ts';
import type { Action } from '../../src/loop/actions.ts';
import { triageFallbackComment, vetoFollowUpText } from '../../src/loop/backlog-texts.ts';
import { updateLoopConfig } from '../../src/loop/config-write.ts';
import { SCHEMA_VERSION } from '../../src/loop/db/schema.ts';
import {
  getRun,
  kvGet,
  kvKeys,
  kvSet,
  listMergeJobs,
  listOrders,
  listRuns,
  type RunRow,
} from '../../src/loop/db/tables.ts';
import { type Engine, startEngine, type TickResult } from '../../src/loop/engine.ts';
import { instanceStatus } from '../../src/loop/instance.ts';
import { readJournal } from '../../src/loop/journal.ts';
import { readLoopState } from '../../src/loop/read-model.ts';
import type { SpawnSpec } from '../../src/loop/runtime/types.ts';
import { backstubeView } from '../../src/loop/workflows.ts';
import { addAttachment } from '../../src/services/attachments.ts';
import { runBatch } from '../../src/services/batch.ts';
import { listIssueComments } from '../../src/services/comments.ts';
import {
  decideIssue,
  editIssue,
  moveIssue,
  reopenIssue,
  resumeIssue,
} from '../../src/services/issues.ts';
import { openSnapshot } from '../../src/services/read.ts';
import { createSprint } from '../../src/services/sprints.ts';
import { syncNow } from '../../src/services/sync.ts';
import { verifyRange } from '../../src/services/verify.ts';
import { cli } from '../e2e/cli.ts';
import { tempDir } from '../helpers/backlog.ts';
import { logTrailers } from '../helpers/git.ts';
import { addCodeRepo, type LoopFixture, loopFixture } from '../helpers/loop.ts';
import type { FakeStep } from '../helpers/loop-runtime.ts';

const noSpawn = { sleep: async () => {}, spawn: () => {} };
/** Die Instanz-Prüfung ohne Boot-Grenze: Die Testuhr liegt vor dem echten Boot. */
const lock = { bootTime: 0 };
const TASK = 'backstube.workflow=task';
/** Feste Git-Identität der Fake-Worker und des Menschen im Code-Repo. */
const COMMITTER = {
  GIT_AUTHOR_NAME: 'T',
  GIT_AUTHOR_EMAIL: 't@example.invalid',
  GIT_COMMITTER_NAME: 'T',
  GIT_COMMITTER_EMAIL: 't@example.invalid',
};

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

/**
 * Zählt ab jetzt die git- und ssh-keygen-Prozesse des Tests samt seiner CLI-Aufrufe
 * (`BACKE_TRACE_SPAWN`, backe.md §2.26); der Rückgabewert liefert die Zahl bis dahin.
 */
async function traceSpawns(): Promise<() => Promise<number>> {
  const file = join(await tempDir(), 'spawns.tsv');
  process.env.BACKE_TRACE_SPAWN = file;
  onTestFinished(() => {
    delete process.env.BACKE_TRACE_SPAWN;
  });
  return async () => (await readFile(file, 'utf8')).split('\n').filter((l) => l !== '').length;
}

// --- Fake-Worker ------------------------------------------------------------------------------

/**
 * Abschluss einer Phase als ein Batch (`backstube.md §2.8` Punkt 4): Ergebnis-Kommentar,
 * `backstube.status: done` und, weil `task` nur die Phase `run` mit `state_after: done` hat, der
 * State-Move nach `done`; eine nächste Phase gibt es nicht. Die Vorbedingungen stammen aus der
 * frisch gesyncten Arbeitskopie.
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

async function revParseHead(): Promise<string> {
  const { stdout } = await git(['rev-parse', 'HEAD'], { cwd: f.b.root });
  return stdout.trim();
}

async function remoteHead(): Promise<string> {
  // Ohne Remote liefe `rev-parse` sonst im Arbeitsverzeichnis des Testprozesses.
  if (f.b.remote === undefined) throw new Error('the backlog has no remote');
  const { stdout } = await git(['rev-parse', 'main'], { cwd: f.b.remote });
  return stdout.trim();
}

// --- Szenarien --------------------------------------------------------------------------------

describe('a task issue in a sprint order', () => {
  test('bs-w1 claims, the session completes, the issue is done and the reaper removes scratch', async () => {
    await fixture(steps('finish'));
    const [id] = (await sprintOrder()) as [string];
    const engine = await start();
    // Alle Rollen schreiben in die eine Arbeitskopie des Hosts, jede mit eigener Identität.
    for (const role of ['backstube', 'bs-w1', 'bs-review', 'bs-ask']) {
      const ctx = await f.as(role);
      expect([ctx.backlog.workingCopy, ctx.user.value]).toEqual([f.b.root, role]);
    }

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
    expect(rest.map(label)).toEqual(['2.2 close_run', '3.2 claim']);
    const actors = (await logTrailers(f.b.root)).map((c) => c.actor);
    expect(new Set(actors)).toEqual(new Set(['spw', 'backstube', 'bs-w1']));
    expect((await verifyRange(f.b.root)).invalid).toEqual([]);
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
    expect(rest.map(label)).toEqual(['3.1 start_phase', '2.2 close_run', '3.2 claim']);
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
      type: 'decision',
    });

    // Der nächste Tick pusht die Eskalation und merkt sie in `ask_seen` vor, ohne zu melden
    // (§2.7.4: Eskalationen melden sich als `escalated`); solange sie offen ist, geschieht sonst nichts.
    const t5 = await tick(engine);
    // Der Sprint hängt an der Eskalation: Regel 2.11 setzt den Auftrag auf `stuck` (§2.3.3).
    expect(labels(t5)).toEqual(['2.11 order_stuck', '2.12 announce_questions', '3.2 claim']);
    expect(t5.actions[1]).toMatchObject({ notify: false });
    const human = await f.b.context();
    await syncNow(human, noSpawn);
    await decideIssue(human, decision, {
      choice: ['continue'],
      reason: 'Go on, the flaky runner is fixed.',
    });
    await syncNow(human, noSpawn);

    const t6 = await tick(engine);
    expect(t6.actions).toMatchObject([
      { rule: '2.5', kind: 'resume', issue: id, resetAttempts: true, resetRound: false },
      { rule: '2.11', kind: 'order_active' },
    ]);
    expect(await seen('backstube', id)).toMatchObject({ state: 'in_progress' });
    expect(await view(id)).toMatchObject({ status: 'failed', attempts: 0 });

    // Ohne die Rücksetzung eskalierte Regel 2.4 hier erneut; so startet Regel 3.1 die Phase neu.
    const rest = await runThrough(engine, id);
    expect(rest.map(label)).toEqual([
      '2.12 forget_questions',
      '3.1 start_phase',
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
    // Die neue Session schreibt ihren Abschluss in dieselbe Arbeitskopie, noch im selben Tick.
    expect(await view(id)).toMatchObject({ status: 'done', attempts: 1 });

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
});

describe('a push that keeps failing', () => {
  test('a failing push of the Backstube stops no phase; its commits follow with the next push', async () => {
    await fixture(steps('finish'));
    const id = await heldIssue();
    const engine = await start();
    const before = await remoteHead();
    let offline = true;
    engine.deps.sync = {
      ...noSpawn,
      hooks: {
        beforePush: async () => {
          if (offline) throw new BackeError('unexpected', 'offline');
        },
      },
    };

    await runThrough(engine, id);
    expect(f.runtime.spawned).toHaveLength(1);
    expect(await view(id)).toMatchObject({ status: 'done', attempts: 0 });
    expect(journal(engine).map((e) => e.action)).not.toContain('book_crash');

    offline = false;
    await tick(engine);
    expect(await commitsBy('bs-w1', id, before)).toHaveLength(1);
    expect(await commitsBy('backstube', id, before)).not.toEqual([]);
    expect(await remoteHead()).toBe(await revParseHead());
  });
});

describe('the backlog wins', () => {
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
    expect(back.actions).toMatchObject([
      { rule: '2.8', kind: 'restart', issue: id, run: run?.id },
      { rule: '2.11', kind: 'order_active' },
    ]);
    expect(await view(id)).toMatchObject({ status: 'done', attempts: 0 });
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
    expect(await view(id)).toMatchObject({ status: 'done', attempts: 0 });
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

  /** Wohin die Fragen gehen: an die Triage, wenn der Start-Prompt sie nennt, sonst an den Menschen. */
  const TRIAGE_CLAUSE = ', triage `bs-triage`';

  /** Das Batch aus `skills/backstube-worker/SKILL.md` »6. Questions« mit zwei Fragen. */
  async function ask(ctx: ResolvedContext, spec: SpawnSpec): Promise<void> {
    await syncNow(ctx, noSpawn);
    const { snapshot } = await openSnapshot(ctx);
    const issue = snapshot.issues.get(spec.issue)?.data as Issue;
    const triage = spec.prompt.includes(TRIAGE_CLAUSE);
    const decision = (ref: string, title: string) => ({
      op: 'issue.create',
      ref,
      title,
      body: `${title}\n\nTriggered by the spec; tipping point: none known.`,
      assignee: triage ? 'bs-triage' : f.cfg.human,
      type: 'decision',
      decision: {
        options: [
          { key: 'a', title: 'First', consequence: 'The first way.' },
          { key: 'b', title: 'Second', consequence: 'The second way.' },
        ],
        recommended: 'a',
        own: true,
      },
      props: { 'backstube.asked_by': spec.issue },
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

  type Outcome = 'answered' | 'escalated';

  /**
   * Die Fake-Triage nach `skills/backstube-triage/SKILL.md` »6. Write the outcomes«: je Frage aus
   * dem Start-Prompt, in dessen Reihenfolge, ein Ergebnis aus `outcomes`, alles in einem Batch.
   */
  function triage(outcomes: Outcome[]): FakeStep {
    return {
      kind: 'finish',
      write: async (ctx, spec) => {
        await syncNow(ctx, noSpawn);
        const { snapshot } = await openSnapshot(ctx);
        const ops = promptQuestions(spec).flatMap((id, n): object[] => {
          if (snapshot.issues.get(id)?.data.type !== 'decision') return [];
          if (outcomes[n] === 'answered') {
            return [
              {
                op: 'issue.edit',
                id,
                props: { 'backstube.route': { from: null, to: 'answered' } },
              },
              {
                op: 'issue.decide',
                id,
                answer: {
                  chosen: 'a',
                  reason: 'See docs/proposals/x.md §1 (fake).',
                  at: '2026-06-01T10:00:00Z',
                },
              },
            ];
          }
          return [
            { op: 'comment.add', id, body: 'No source decides this (fake).' },
            {
              op: 'issue.edit',
              id,
              set: { assignee: { from: 'bs-triage', to: f.cfg.human } },
              props: { 'backstube.route': { from: null, to: 'escalated' } },
            },
          ];
        });
        await runBatch(ctx, `${ops.map((op) => JSON.stringify(op)).join('\n')}\n`);
      },
    };
  }

  /** Die Fragen aus dem Start-Prompt einer Triage-Session, in seiner Reihenfolge. */
  const promptQuestions = (spec: SpawnSpec): string[] =>
    [...(/Questions (.*) asked by/.exec(spec.prompt)?.[1] ?? '').matchAll(/`([^`]+)`/g)].map(
      (m) => m[1] as string,
    );

  /** Was jede Triage-Session tut; ohne Angabe im Test beantwortet sie alle Fragen. */
  let triageStep: () => FakeStep;
  beforeEach(() => {
    triageStep = () => triage(['answered', 'answered']);
  });

  const triageSpawns = () => f.runtime.spawned.filter((x) => x.phase === 'triage');

  /**
   * `direct`-Issues in Sprint `s1` als Auftrag; `slots` Slots. Der erste Issue fragt einmal, außer
   * bei `ask: false`; mit `chain` hängt jedes Issue per `depends_on` am vorigen. `config` ergänzt
   * die Host-Config (`triage: null` schaltet die Triage ab).
   */
  async function directFixture(
    count: number,
    slots: string[],
    opts: {
      events?: string[];
      ask?: boolean;
      chain?: boolean;
      config?: Record<string, unknown>;
      goal?: string;
    } = {},
  ): Promise<string[]> {
    let asked = opts.ask === false;
    captured = join(await tempDir(), 'notify.txt');
    f = await loopFixture({
      slots,
      remote: false,
      config: {
        repos: { webapp: { verify: ['true'] } },
        notify: { command: [NOTIFY, captured], events: opts.events ?? ['question'] },
        ...opts.config,
      },
      script: (spec) => {
        if (spec.phase === 'triage') return triageStep();
        if (spec.phase === 'build' && spec.issue === asker && !asked) {
          asked = true;
          return { kind: 'finish', write: ask };
        }
        return { kind: 'finish', write: finishDirect };
      },
    });
    ({ remote } = (await addCodeRepo(f, 'webapp')) as { remote: string });
    const owner = await f.b.context();
    await createSprint(owner, {
      slug: 's1',
      ...(opts.goal === undefined ? {} : { body: opts.goal }),
    });
    const ids: string[] = [];
    for (let i = 1; i <= count; i++) {
      ids.push(
        await f.issue({
          title: `bake ${i}`,
          state: 'todo',
          sprints: ['s1'],
          repos: ['webapp'],
          props: ['backstube.workflow=direct'],
          ...(opts.chain === true && ids.length > 0 ? { deps: [ids.at(-1) as string] } : {}),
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

  /** Der Mensch beantwortet eine Entscheidung mit `issue.decide` (rueckfragen.md §2.11.3). */
  async function answer(id: string): Promise<void> {
    const human = await f.b.context();
    await syncNow(human, noSpawn);
    await decideIssue(human, id, { choice: ['a'], reason: 'Take the first option.' });
    await syncNow(human, noSpawn);
  }

  const landed = async (id: string): Promise<boolean> => {
    const { stdout } = await git(['ls-tree', '--name-only', 'main'], { cwd: remote });
    return stdout.split('\n').includes(`${id}.txt`);
  };

  test('a question blocks only its issue; the answers resume it into the target branch', async () => {
    // Ohne Triage gehen die Fragen direkt an den Menschen (`backstube.md §2.10.2`).
    const [a, b] = (await directFixture(2, ['bs-w1', 'bs-w2'], {
      config: { triage: null },
    })) as [string, string];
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
    expect(buildSession.prompt).not.toContain('triage');
    expect(blocked).toMatchObject({ state: 'blocked', assignee: buildSession.slot });
    expect(backstubeView(blocked)).toMatchObject({ status: 'waiting', attempts: 0 });
    const decisions = blocked.blocked_by as string[];
    expect(decisions).toHaveLength(2);
    for (const id of decisions) {
      expect(await seen('backstube', id)).toMatchObject({
        assignee: 'spw',
        type: 'decision',
        props: { 'backstube.asked_by': a },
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

  const events = (engine: Engine) =>
    notices(engine).map((e) => JSON.parse(e.payload_json ?? '{}').event as string);
  const orderState = (engine: Engine) => listOrders(engine.deps.db).map((o) => o.state);
  const sprintClosed = async () => {
    const { snapshot } = await openSnapshot(await f.as('backstube'));
    return snapshot.sprints.get('s1')?.data.closed === true;
  };

  test('a sprint runs to the notice done and is closed', async () => {
    const [a, b] = (await directFixture(2, ['bs-w1', 'bs-w2'], {
      events: ['question', 'stuck', 'done'],
      ask: false,
      chain: true,
    })) as [string, string];
    const engine = await start();

    for (let i = 0; i < 30 && orderState(engine)[0] !== 'done'; i++) await round(engine);

    expect(await landed(a)).toBe(true);
    expect(await landed(b)).toBe(true);
    expect(orderState(engine)).toEqual(['done']);
    expect(await sprintClosed()).toBe(true);
    expect(events(engine)).toEqual(['done']);
    const text = await readFile(captured, 'utf8');
    expect(text).toContain('Sprint s1');
    expect(text).toContain(`webapp@`);
    expect(text).toContain('EVENT=done\nISSUE=<unset>\nORDER=1\n');
  });

  test('a stuck sprint is notified once; released by the human, it runs to done', async () => {
    const [a] = (await directFixture(1, ['bs-w1'], {
      events: ['question', 'stuck', 'done'],
      ask: false,
    })) as [string];
    const human = await f.b.context();
    await moveIssue(human, a, { to: 'on_hold' });
    await syncNow(human, noSpawn);
    const engine = await start();

    for (let i = 0; i < 5; i++) await round(engine);
    expect(orderState(engine)).toEqual(['stuck']);
    expect(events(engine)).toEqual(['stuck']);
    expect(await readFile(captured, 'utf8')).toContain(`${a} »bake 1« (angehalten)`);
    expect(f.runtime.spawned).toEqual([]);

    await syncNow(human, noSpawn);
    await resumeIssue(human, a);
    await syncNow(human, noSpawn);
    for (let i = 0; i < 30 && orderState(engine)[0] !== 'done'; i++) await round(engine);

    expect(await landed(a)).toBe(true);
    expect(orderState(engine)).toEqual(['done']);
    expect(events(engine)).toEqual(['stuck', 'done']);
  });

  test('a restart of the Backstube does not announce the same bundle again', async () => {
    const [a] = (await directFixture(1, ['bs-w1'], { config: { triage: null } })) as [string];
    const first = await start();
    for (let i = 0; i < 10 && (await seen('backstube', a)).state !== 'blocked'; i++) {
      await round(first);
    }
    // Erst `close_run`, im Tick danach die Meldung.
    for (let i = 0; i < 3 && notices(first).length === 0; i++) await round(first);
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

  // --- Triage (`backstube.md §2.10.3`) ----------------------------------------------------------

  /** Die Fragen des Bündels, wie die erste Triage-Session sie bekam: älteste zuerst. */
  const bundleOf = () => promptQuestions(triageSpawns()[0] as SpawnSpec);

  async function roundsUntil(engine: Engine, done: () => Promise<boolean>, max = 30) {
    const all: Action[] = [];
    for (let i = 0; i < max && !(await done()); i++) all.push(...(await round(engine)));
    expect(await done()).toBe(true);
    return all;
  }

  test('under a sprint order with a goal, worker and triage prompts name the sprint', async () => {
    triageStep = () => triage(['answered', 'answered']);
    const [a] = (await directFixture(1, ['bs-w1'], { goal: 'Login stabil.' })) as [string];
    const engine = await start();

    await roundsUntil(engine, async () => triageSpawns().length > 0);
    const build = f.runtime.spawned.find((x) => x.issue === a) as SpawnSpec;
    expect(build.prompt).toContain(`human \`${f.cfg.human}\`${TRIAGE_CLAUSE}, sprint \`s1\``);
    // Der ganze Weg von der Regel bis zum Start der Triage, mit Fragen, die der Worker anlegt.
    expect(triageSpawns()[0]?.prompt).toContain(
      `asked by \`${a}\`, human \`${f.cfg.human}\`, sprint \`s1\`. Load the skill`,
    );
  });

  test('with triage the questions go to bs-triage; it answers one and escalates the other, only that one reaches the human', async () => {
    triageStep = () => triage(['answered', 'escalated']);
    const [a] = (await directFixture(1, ['bs-w1'])) as [string];
    const engine = await start();

    await roundsUntil(engine, async () => notices(engine).length > 0);
    const build = f.runtime.spawned.find((x) => x.issue === a) as SpawnSpec;
    expect(build.prompt).toContain(`human \`${f.cfg.human}\`${TRIAGE_CLAUSE}`);
    expect(triageSpawns()).toHaveLength(1);
    const [q1, q2] = bundleOf() as [string, string];
    expect([q1, q2].sort()).toEqual([...((await seen('backstube', a)).blocked_by ?? [])].sort());
    // Start-Prompt, Identität und Arbeitsverzeichnis des fragenden Issues, nur lesend.
    expect(triageSpawns()[0]).toMatchObject({
      slot: 'bs-triage',
      cwd: build.cwd,
      mode: 'repo',
      prompt: `Backstube triage. Questions \`${q1}\`, \`${q2}\` asked by \`${a}\`, human \`${f.cfg.human}\`. Load the skill \`backstube-triage\`.`,
    });
    // `answered` ist ein `issue.decide` der Triage-Identität (rueckfragen.md §2.11.4).
    expect(await seen('backstube', q1)).toMatchObject({
      state: 'done',
      assignee: 'bs-triage',
      answer: { chosen: 'a', by: 'bs-triage' },
      props: { 'backstube.route': 'answered' },
    });
    expect(await seen('backstube', q2)).toMatchObject({
      type: 'decision',
      assignee: f.cfg.human,
      props: { 'backstube.route': 'escalated', 'backstube.asked_by': a },
    });
    expect(listRuns(engine.deps.db, { issues: [q1] })).toMatchObject([
      { phase: 'triage', slot: 'bs-triage', status: 'done' },
    ]);
    // Den Menschen erreicht nur die eskalierte Frage.
    expect(notices(engine)).toHaveLength(1);
    expect(await readFile(captured, 'utf8')).toContain(q2);

    await answer(q2);
    await roundsUntil(engine, () => landed(a));
    expect(triageSpawns()).toHaveLength(1);
    expect(f.runtime.spawned.filter((x) => x.issue === a && x.phase === 'build')).toHaveLength(2);
  });

  test('a veto of a triage answer after the issue is done goes to the human, never back to the triage', async () => {
    const [a] = (await directFixture(1, ['bs-w1'])) as [string];
    const engine = await start();
    await roundsUntil(engine, () => landed(a));
    expect(notices(engine)).toEqual([]);
    const [q1] = bundleOf() as [string];

    const human = await f.b.context();
    await syncNow(human, noSpawn);
    await reopenIssue(human, q1);
    await syncNow(human, noSpawn);
    const actions = await roundsUntil(
      engine,
      async () => (await seen('backstube', q1)).props?.['backstube.vetoed'] === true,
      3,
    );

    expect(actions.map(label)).toContain('2.10 veto');
    const q = await seen('backstube', q1);
    expect(q).toMatchObject({
      type: 'decision',
      state: 'todo',
      assignee: f.cfg.human,
      props: { 'backstube.route': 'escalated', 'backstube.vetoed': true },
    });
    expect(q.answer).toBeUndefined();
    const { snapshot } = await openSnapshot(await f.as('backstube'));
    expect(snapshot.issues.get(q1)?.body).toContain(vetoFollowUpText(a));
    expect((await seen('backstube', a)).state).toBe('done');
    for (let i = 0; i < 3; i++) await round(engine);
    expect(triageSpawns()).toHaveLength(1);
  });

  test('a veto while the issue waits blocks it on the vetoed decision too; the answers resume it', async () => {
    triageStep = () => triage(['answered', 'escalated']);
    const [a] = (await directFixture(1, ['bs-w1'])) as [string];
    const engine = await start();
    await roundsUntil(engine, async () => notices(engine).length > 0);
    const [q1, q2] = bundleOf() as [string, string];

    const human = await f.b.context();
    await syncNow(human, noSpawn);
    await reopenIssue(human, q1);
    await syncNow(human, noSpawn);
    let vetoed: TickResult | undefined;
    for (let i = 0; i < 10 && vetoed === undefined; i++) {
      const t = await tick(engine);
      await engine.jobs();
      if (t.done.some((x) => x.kind === 'veto')) vetoed = t;
    }

    expect([...((await seen('backstube', a)).blocked_by ?? [])].sort()).toEqual([q1, q2].sort());
    // Ein neues Bündel offener Entscheidungen: Die zweite Meldung `question` folgt sofort.
    expect(vetoed?.again).toBe(true);
    expect((await tick(engine)).done.map((x) => x.kind)).toContain('announce_questions');
    expect(notices(engine)).toHaveLength(2);

    await answer(q1);
    await answer(q2);
    await roundsUntil(engine, () => landed(a));
    expect(triageSpawns()).toHaveLength(1);
  });

  test('a triage switched off with open questions hands them to the human; the notice follows at once', async () => {
    triageStep = () => ({ kind: 'hang' });
    const [a] = (await directFixture(1, ['bs-w1'])) as [string];
    const first = await start();
    await roundsUntil(first, async () => triageSpawns().length === 1);
    await stop(first);
    await updateLoopConfig(f.paths.config, [{ path: ['triage'], value: null }]);

    clock += 60_000;
    const second = await start();
    let orphaned: TickResult | undefined;
    for (let i = 0; i < 10 && orphaned === undefined; i++) {
      const t = await tick(second);
      await second.jobs();
      if (t.done.some((x) => x.kind === 'orphan_question')) orphaned = t;
    }

    expect(orphaned?.again).toBe(true);
    expect((await tick(second)).done.map((x) => x.kind)).toContain('announce_questions');
    for (const id of bundleOf()) {
      expect(await seen('backstube', id)).toMatchObject({
        assignee: f.cfg.human,
        props: { 'backstube.asked_by': a },
      });
    }
  });

  test('triage sessions that end without an outcome hand the questions to the human after limits.attempts', async () => {
    triageStep = () => ({ kind: 'crash' });
    const [a] = (await directFixture(1, ['bs-w1'])) as [string];
    const engine = await start();

    let escalated: TickResult | undefined;
    for (let i = 0; i < 30 && escalated === undefined; i++) {
      const t = await tick(engine);
      await engine.jobs();
      if (t.done.some((x) => x.kind === 'escalate_triage')) escalated = t;
    }
    // Die Meldung an den Menschen folgt sofort.
    expect(escalated?.again).toBe(true);
    await roundsUntil(engine, async () => notices(engine).length > 0, 1);

    expect(triageSpawns()).toHaveLength(f.cfg.limits.attempts);
    for (const id of bundleOf()) {
      expect(await seen('backstube', id)).toMatchObject({
        type: 'decision',
        assignee: f.cfg.human,
        props: { 'backstube.route': 'escalated', 'backstube.asked_by': a },
      });
      const comments = await listIssueComments(await f.as('backstube'), id);
      expect(comments.map((c) => c.body.trim())).toEqual([
        triageFallbackComment(f.cfg.limits.attempts),
      ]);
    }
    expect(kvKeys(engine.deps.db, 'triage_attempts:')).toEqual([]);
  });

  describe('live over ACP elicitation (rueckfragen.md §2.4, §2.5, §2.7)', () => {
    const FORM = {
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

    /**
     * Ein Slot, `task`-Issues; die erste Worker-Session fragt mit `FORM` und macht nach der Antwort
     * mit `then` weiter (ohne: sie lebt weiter), jede weitere schließt ihre Phase ab.
     */
    async function askFixture(config: Record<string, unknown> = {}, then?: FakeStep) {
      let asked = false;
      f = await loopFixture({
        slots: ['bs-w1'],
        config,
        script: (spec) => {
          if (spec.phase === 'triage') return triageStep();
          if (asked) return finish;
          asked = true;
          return { kind: 'ask', form: FORM, ...(then === undefined ? {} : { then }) };
        },
      });
    }

    /**
     * Rückfragen der Fake-Sessions gehen an `engine`. Davor meldet die Session ihre ID wie der
     * ACP-Adapter nach `session/new`; daran hängt die Wiederaufnahme (`rueckfragen.md §2.5`).
     */
    function connect(engine: Engine): Engine {
      f.runtime.onAsk = async (spec, form) => {
        engine.runtimeEvent({
          run: spec.run,
          kind: 'session',
          status: 'succeeded',
          payload: { session_id: `acp-${spec.run}` },
        });
        await engine.askQuestions(spec, form);
      };
      return engine;
    }

    const workerSpawns = () => f.runtime.spawned.filter((x) => x.phase === 'run');
    const askingRun = (engine: Engine) =>
      listRuns(engine.deps.db).find((r) => r.asking_since !== null) as RunRow;
    /** Ein Tick genau zur Zeit `ms`, statt eine Sekunde nach dem letzten wie `tick`. */
    async function tickAt(engine: Engine, ms: number): Promise<TickResult> {
      clock = ms;
      const t = await engine.tick();
      await f.runtime.settle();
      return t;
    }

    const loopState = async () =>
      readLoopState({ homes: f.b.homes, backlog: 'acme', ctx: await f.b.context(), lock });

    test('(a) the triage answers in the window: the answer reaches the session live, the phase ends', async () => {
      triageStep = () => triage(['answered']);
      await askFixture({}, finish);
      const [id] = (await sprintOrder()) as [string];
      const engine = connect(await start());

      await ticksUntil(engine, async () => (await view(id)).status === 'asking');
      const asked = askingRun(engine);
      expect(asked.asking_since).toBe(now().toISOString());
      const [q] = (await seen('backstube', id)).blocked_by as [string];
      expect(await seen('backstube', q)).toMatchObject({ type: 'decision', assignee: 'bs-triage' });

      // Die Triage startet im Tick nach dem Eingang, nicht erst nach dem Ende der Session.
      expect(labels(await tick(engine))).toContain('3.5 start_triage');
      expect(triageSpawns()).toHaveLength(1);
      expect(await seen('backstube', q)).toMatchObject({
        state: 'done',
        answer: { chosen: 'a', by: 'bs-triage' },
      });

      const answered = await tick(engine);
      expect(answered.actions).toContainEqual(
        expect.objectContaining({ rule: '2.5', kind: 'resume', issue: id }),
      );
      expect(f.runtime.answered).toEqual([
        {
          handle: asked.handle,
          content: {
            question_1: 'SQLite',
            question_1_custom: 'See docs/proposals/x.md §1 (fake).',
          },
        },
      ]);
      await runThrough(engine, id);
      expect(await view(id)).toMatchObject({ status: 'done', attempts: 0 });
      expect(f.runtime.parked).toEqual([]);
      expect(workerSpawns()).toHaveLength(1);
      expect(getRun(engine.deps.db, asked.id)).toMatchObject({ status: 'done' });
    });

    test('(b) without triage the window runs out: parked, the slot takes another issue, the answer resumes the session', async () => {
      await askFixture({ triage: null });
      const [a, b] = (await sprintOrder(2)) as [string, string];
      const engine = connect(await start());

      await ticksUntil(engine, async () => askingRun(engine) !== undefined);
      const asked = askingRun(engine);
      const asker = asked.issue_id;
      const other = asker === a ? b : a;
      const [q] = (await seen('backstube', asker)).blocked_by as [string];
      expect(await seen('backstube', q)).toMatchObject({ assignee: f.cfg.human });
      const until = new Date(
        Date.parse(asked.asking_since as string) + f.cfg.questions.live_wait_min * 60_000,
      ).toISOString();
      expect((await loopState())?.runs).toContainEqual(
        expect.objectContaining({ id: asked.id, status: 'running', asking_until: until }),
      );

      // Bis 1 ms vor dem Ende des Fensters hält die Session ihren Slot: Das zweite Issue wartet.
      const end = Date.parse(until);
      const inWindow = await tickAt(engine, end - 1);
      expect(inWindow.actions.filter((x) => x.kind === 'park')).toEqual([]);
      expect(f.runtime.parked).toEqual([]);
      expect(workerSpawns()).toHaveLength(1);

      const parked = await tickAt(engine, end);
      expect(parked.actions).toContainEqual(
        expect.objectContaining({ rule: '2.7', kind: 'park', issue: asker, run: asked.id }),
      );
      expect(f.runtime.parked).toEqual([asked.handle]);
      expect(getRun(engine.deps.db, asked.id)).toMatchObject({ status: 'parked' });
      expect(await view(asker)).toMatchObject({ status: 'waiting', attempts: 0 });
      const state = await loopState();
      expect(state?.runs.find((r) => r.id === asked.id)).toMatchObject({ status: 'parked' });
      expect(state?.runs.find((r) => r.id === asked.id)).not.toHaveProperty('asking_until');

      // Der freie Slot nimmt das andere Issue.
      await runThrough(engine, other);
      expect(workerSpawns()[1]).toMatchObject({ issue: other, slot: 'bs-w1' });
      expect(workerSpawns()[1]).not.toHaveProperty('resume');

      await answer(q);
      await ticksUntil(engine, async () => workerSpawns().length === 3);
      expect(workerSpawns()[2]).toMatchObject({
        issue: asker,
        slot: 'bs-w1',
        cwd: asked.cwd,
        resume: {
          session: `acp-${asked.id}`,
          prompt:
            'Backstube resume. Your questions were answered while the session was parked: 1. "Which storage?" → "SQLite" (by human), note: "Take the first option.". Continue the phase where you stopped. Do not ask these questions again.',
        },
      });
      expect(listRuns(engine.deps.db).at(-1)).toMatchObject({
        issue_id: asker,
        resumed_from: asked.id,
      });
      await runThrough(engine, asker);
      expect(await view(asker)).toMatchObject({ status: 'done', attempts: 0 });
    });

    test('(c) a restart of the Backstube while asking parks without an attempt; the answer resumes the session', async () => {
      await askFixture({ triage: null });
      const [id] = (await sprintOrder()) as [string];
      const first = connect(await start());
      await ticksUntil(first, async () => (await view(id)).status === 'asking');
      const asked = askingRun(first);
      const [q] = (await seen('backstube', id)).blocked_by as [string];
      await stop(first);

      clock += 60_000;
      const second = connect(await start());
      const t = await tick(second);
      expect(t.actions).toContainEqual(
        expect.objectContaining({ rule: '2.8', kind: 'park', issue: id, run: asked.id }),
      );
      expect(getRun(second.deps.db, asked.id)).toMatchObject({ status: 'parked' });
      expect(await view(id)).toMatchObject({ status: 'waiting', attempts: 0 });
      expect(journal(second).map((e) => e.action)).not.toContain('book_crash');

      await answer(q);
      await ticksUntil(second, async () => workerSpawns().length === 2);
      expect(workerSpawns()[1]).toMatchObject({
        issue: id,
        cwd: asked.cwd,
        resume: { session: `acp-${asked.id}` },
      });
      // Das Journal-Ereignis `session` mit `resumed` meldet erst die ACP-Runtime selbst
      // (`runtime/acp.ts`), die Fake-Runtime nicht; hier bleibt die Kette der Runs.
      expect(listRuns(second.deps.db).at(-1)).toMatchObject({
        issue_id: id,
        resumed_from: asked.id,
      });
      await runThrough(second, id);
      expect(await view(id)).toMatchObject({ status: 'done', attempts: 0 });
    });

    test('(d) a veto on a triage answer while the session runs parks it; the answer of the human resumes it with the veto sentence', async () => {
      triageStep = () => triage(['answered']);
      await askFixture();
      const [id] = (await sprintOrder()) as [string];
      const engine = connect(await start());

      await ticksUntil(engine, async () => f.runtime.answered.length === 1);
      const asked = listRuns(engine.deps.db).find((r) => r.phase === 'run') as RunRow;
      expect(await view(id)).toMatchObject({ status: 'running' });
      const [q] = promptQuestions(triageSpawns()[0] as SpawnSpec) as [string];

      await byHuman((human) => reopenIssue(human, q));
      const vetoed = await ticksUntil(engine, async () => f.runtime.parked.length === 1, 3);
      expect(vetoed.map(label)).toContain('2.10 veto');
      expect(f.runtime.parked).toEqual([asked.handle]);
      expect(getRun(engine.deps.db, asked.id)).toMatchObject({ status: 'parked' });
      expect(await seen('backstube', id)).toMatchObject({ state: 'blocked', blocked_by: [q] });
      expect(await view(id)).toMatchObject({ status: 'waiting', attempts: 0 });

      await byHuman((human) =>
        decideIssue(human, q, { choice: ['b'], reason: 'Take the second option.' }),
      );
      await ticksUntil(engine, async () => workerSpawns().length === 2);
      expect(workerSpawns()[1]).toMatchObject({
        issue: id,
        resume: {
          session: `acp-${asked.id}`,
          prompt:
            'Backstube resume. The human vetoed the answer to "Which storage?" ("SQLite") and decided "Postgres", note: "Take the second option.". Revise what you built on the old answer, then continue the phase.',
        },
      });
      await runThrough(engine, id);
      expect(await view(id)).toMatchObject({ status: 'done', attempts: 0 });
      // Ein Veto geht nie zurück an die Triage.
      expect(triageSpawns()).toHaveLength(1);
    });
  });
});

// --- Workflow superpowers ---------------------------------------------------------------------

describe('workflow superpowers', () => {
  const TITLE = 'Sessions with login';
  const PARTS = ['Session model', 'Session API', 'Login form'];
  const DOCS = `Spec und Pläne: ${TITLE}`;
  const PROPOSAL = 'docs/proposals/sessions.md';
  const proposalText = (status: string) => `# Sessions\n\n**Status:** ${status}\n\n## 1. Problem\n`;
  const planPath = (id: string, n: number) => `docs/superpowers/plans/2026-12-01-${id}-${n}.md`;

  let remote: string;
  /** Wie die `plan`-Session arbeitet: ein Plansatz mit drei Plänen oder ein Plan hinter dem Plan-Gate. */
  let planMode: 'set' | 'gated';
  /** Issues, deren `plan`-Session das Plan-Gate schon gefragt hat. */
  let asked: Set<string>;
  /** Je Issue die Commit-Subjects seines Worktrees beim Start von `build`, älteste zuerst. */
  let bases: Map<string, string[]>;

  /** Commit-Subjects von `ref` in `cwd`, älteste zuerst. */
  async function subjects(cwd: string, ref: string): Promise<string[]> {
    const { stdout } = await git(['log', '--reverse', '--format=%s', ref], { cwd });
    return stdout.split('\n').filter((line) => line !== '');
  }

  async function commitIn(cwd: string, files: Record<string, string>, message: string) {
    for (const [file, content] of Object.entries(files)) {
      await mkdir(dirname(join(cwd, file)), { recursive: true });
      await writeFile(join(cwd, file), content);
    }
    await git(['add', '-A'], { cwd, env: COMMITTER });
    await git(['commit', '-q', '-m', message], { cwd, env: COMMITTER });
  }

  async function issueIn(ctx: ResolvedContext, id: string): Promise<Issue> {
    const { snapshot } = await openSnapshot(ctx);
    return snapshot.issues.get(id)?.data as Issue;
  }

  async function batch(ctx: ResolvedContext, ops: object[]): Promise<void> {
    await runBatch(ctx, `${ops.map((op) => JSON.stringify(op)).join('\n')}\n`);
  }

  /**
   * Abschluss-Batch einer Phase (`backstube.md §2.8` Punkt 4): Kommentar, `backstube.phase` auf die
   * nächste Phase, `backstube.status: done` und, wo die Phase den State wechselt, der Move.
   */
  async function finishTo(
    ctx: ResolvedContext,
    spec: SpawnSpec,
    next: string,
    to?: string,
  ): Promise<void> {
    const issue = await issueIn(ctx, spec.issue);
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
    if (to !== undefined) ops.push({ op: 'issue.move', id: spec.issue, from: issue.state, to });
    await batch(ctx, ops);
  }

  /**
   * Die `plan`-Session: ein Plansatz committet drei Pläne und hängt `split.json` vor dem
   * Abschluss-Batch an (`backstube.md §2.5.5` »Manifest«). Hinter dem Plan-Gate committet sie einen
   * Plan und fragt (`backstube.md §2.5.2` »Plan-Gate«); beim Wiedereinstieg schließt sie mit `build` ab.
   */
  async function plan(ctx: ResolvedContext, spec: SpawnSpec): Promise<void> {
    const id = spec.issue;
    if (planMode === 'gated') {
      if (asked.has(id)) return finishTo(ctx, spec, 'build');
      asked.add(id);
      await commitIn(spec.cwd, { [planPath(id, 1)]: '# Plan\n\n**Goal:** Sessions.\n' }, 'plan');
      const issue = await issueIn(ctx, id);
      return batch(ctx, [
        { op: 'comment.add', id, body: 'The plan is written; asking for approval.' },
        {
          op: 'issue.create',
          ref: '$q1',
          title: `Approve the plan of ${id}?`,
          body: 'The plan is committed in the branch.',
          assignee: f.cfg.human,
          // Ein Plan-Gate nimmt nur seine Optionen (rueckfragen.md §2.11.4).
          type: 'decision',
          decision: {
            options: [
              { key: 'approve', title: 'Approve', consequence: '' },
              { key: 'revise', title: 'Revise', consequence: '' },
              { key: 'cancel', title: 'Cancel', consequence: '' },
            ],
            recommended: 'approve',
          },
          props: { 'backstube.asked_by': id },
          sprints: issue.sprints,
        },
        { op: 'issue.move', id, from: issue.state, to: 'blocked', blocked_by: ['$q1'] },
        {
          op: 'issue.edit',
          id,
          props: {
            'backstube.status': { from: issue.props?.['backstube.status'] ?? null, to: 'waiting' },
          },
        },
      ]);
    }
    const plans = PARTS.map((_, i) => planPath(id, i + 1));
    await commitIn(
      spec.cwd,
      Object.fromEntries(plans.map((p, i) => [p, `# Plan ${i + 1}\n\n**Goal:** ${PARTS[i]}.\n`])),
      'plans',
    );
    const manifest = {
      source: 'plans',
      parts: plans.map((p, i) => ({ key: `p${i + 1}`, title: PARTS[i], plan: p })),
    };
    await addAttachment(ctx, id, {
      name: 'split.json',
      source: { kind: 'json', text: JSON.stringify(manifest) },
    });
    return finishTo(ctx, spec, 'build');
  }

  /** Der Fake-Worker je Phase; er liest nach einem Sync seiner Arbeitskopie (wie `backe mcp`). */
  async function work(ctx: ResolvedContext, spec: SpawnSpec): Promise<void> {
    await syncNow(ctx, noSpawn);
    const id = spec.issue;
    switch (spec.phase) {
      case 'spec':
        await commitIn(spec.cwd, { [`docs/superpowers/specs/${id}.md`]: '# Spec\n' }, 'spec');
        return finishTo(ctx, spec, 'plan');
      case 'plan':
        return plan(ctx, spec);
      case 'build':
        bases.set(id, await subjects(spec.cwd, 'HEAD'));
        await commitIn(spec.cwd, { [`${id}.txt`]: `${id}\n` }, `build ${id}`);
        return finishTo(ctx, spec, 'review', 'review');
      case 'review':
        return finishTo(ctx, spec, 'merge');
      case 'close':
        // Doku-Nachpflege (`backstube.md §2.5.7` Punkt 4): Status `gebaut`, Ablage gelöscht.
        await rm(join(spec.cwd, 'docs/superpowers'), { recursive: true, force: true });
        await commitIn(spec.cwd, { [PROPOSAL]: proposalText('gebaut') }, 'docs');
        return finishTo(ctx, spec, 'merge', 'review');
      default:
        throw new Error(`unexpected phase ${spec.phase}`);
    }
  }

  /**
   * Ein Issue `TITLE` in Sprint `s1` als Auftrag, Repo `webapp` mit Bare-Remote und `verify`, ein
   * Slot; das Code-Repo trägt `files` im ersten Commit.
   */
  async function superFixture(
    props: string[],
    opts: { files?: Record<string, string>; config?: Record<string, unknown> } = {},
  ): Promise<string> {
    asked = new Set();
    bases = new Map();
    f = await loopFixture({
      slots: ['bs-w1'],
      remote: false,
      config: { repos: { webapp: { verify: ['true'] } }, ...opts.config },
      script: () => ({ kind: 'finish', write: work }),
    });
    ({ remote } = (await addCodeRepo(f, 'webapp', { files: opts.files ?? {} })) as {
      remote: string;
    });
    const owner = await f.b.context();
    await createSprint(owner, { slug: 's1' });
    const id = await f.issue({
      title: TITLE,
      state: 'todo',
      sprints: ['s1'],
      repos: ['webapp'],
      props,
    });
    await syncNow(owner, noSpawn);
    f.order('sprint', 's1');
    return id;
  }

  /** Ein Tick, danach sind Sessions und Merge-Jobs durch. */
  async function round(engine: Engine): Promise<Action[]> {
    const t = await tick(engine);
    await engine.jobs();
    await f.runtime.settle();
    return t.actions;
  }

  /** Runden, bis `done` passt; `each` prüft nach jeder Runde eine Invariante. */
  async function roundsUntil(
    engine: Engine,
    done: () => Promise<boolean>,
    opts: { max?: number; each?: () => Promise<void> } = {},
  ): Promise<Action[]> {
    const all: Action[] = [];
    for (let i = 0; i < (opts.max ?? 30); i++) {
      all.push(...(await round(engine)));
      await opts.each?.();
      if (await done()) return all;
    }
    throw new Error(`not done after ${opts.max ?? 30} rounds: ${all.map(label).join(', ')}`);
  }

  const inState = (id: string, state: string) => async () =>
    (await seen('backstube', id)).state === state;

  /** Die Sub-Issues von `id` in der Reihenfolge der Teile. */
  async function partsOf(id: string): Promise<Issue[]> {
    const { snapshot } = await openSnapshot(await f.as('backstube'));
    return [...snapshot.issues.values()]
      .map((s) => s.data)
      .filter((i) => i.parent === id)
      .sort((a, b) => PARTS.indexOf(a.title) - PARTS.indexOf(b.title));
  }

  const phasesOf = (id: string) =>
    f.runtime.spawned.filter((s) => s.issue === id).map((s) => s.phase);

  /**
   * Der Mensch beantwortet eine Entscheidung per CLI (`backe issue decide`, rueckfragen.md
   * §2.11.3), danach gepusht. Sync von Hand, damit kein Hintergrund-Sync neben dem Test läuft.
   */
  async function answerByCli(decision: string, chosen: string): Promise<void> {
    const cwd = await tempDir();
    const env = { ...f.b.env, BACKE_USER: f.cfg.human, BACKE_LANG: 'en' } as Record<string, string>;
    const run = async (args: string[]) => {
      const r = await cli(args, { env, cwd });
      expect(r.code, r.stderr).toBe(0);
    };
    await run(['config', 'set', 'backlogs.acme.sync.mode', 'manual']);
    const human = await f.b.context();
    await syncNow(human, noSpawn);
    await run(['issue', 'decide', decision, chosen, '--reason', `Answer: ${chosen}.`]);
    await syncNow(human, noSpawn);
  }

  /** Die Entscheidung, auf die `id` wartet; nach einigen Runden ohne Antwort startet nichts. */
  async function waitingOn(engine: Engine, id: string): Promise<string> {
    const blocked = await seen('backstube', id);
    expect(blocked.blocked_by).toHaveLength(1);
    const spawned = f.runtime.spawned.length;
    for (let i = 0; i < 2; i++) await round(engine);
    expect(f.runtime.spawned).toHaveLength(spawned);
    expect((await seen('backstube', id)).state).toBe('blocked');
    return (blocked.blocked_by as [string])[0];
  }

  /**
   * Die Kette nach der Freigabe (`backstube.md §2.5.5` Ablauf 2 bis 4): Erst liegen Spec und Pläne
   * im Ziel-Branch, dann entstehen die Teile in einem Batch, jedes startet erst auf dem Stand mit
   * Doku-Commit und seinem Vorgänger. Liefert die Teile.
   */
  async function chainFromApproval(engine: Engine, id: string): Promise<Issue[]> {
    // Kein Teil existiert, bevor der Doku-Job gemergt ist; geprüft nach jeder Runde.
    const docsFirst = async () => {
      if ((await partsOf(id)).length > 0) expect(await subjects(remote, 'main')).toContain(DOCS);
    };
    await roundsUntil(engine, async () => (await partsOf(id)).length > 0, { each: docsFirst });
    expect(await subjects(remote, 'main')).toEqual(['init', DOCS]);
    expect(kvGet(engine.deps.db, `split_gate:${id}`)).toBeUndefined();
    const parent = await seen('backstube', id);
    expect(parent.state).toBe('todo');
    expect(parent.assignee).toBeUndefined();
    expect(backstubeView(parent)).toMatchObject({ phase: 'close', status: 'done' });
    expect((parent.attachments ?? []).map((a) => a.name)).not.toContain('split.json');
    expect(listMergeJobs(engine.deps.db).map((j) => [j.issue_id, j.kind, j.status])).toEqual([
      [id, 'docs', 'merged'],
    ]);

    const parts = await partsOf(id);
    expect(parts.map((p) => p.title)).toEqual(PARTS);
    parts.forEach((p, i) => {
      expect(p.props).toMatchObject({
        'backstube.phase': 'build',
        'backstube.plan': planPath(id, i + 1),
      });
      expect(p.depends_on ?? []).toEqual(i === 0 ? [] : [parts[i - 1]?.id]);
      expect(p.sprints).toEqual(['s1']);
    });
    expect(parts.map((p) => p.creator)).toEqual(PARTS.map(() => 'backstube'));
    return parts;
  }

  /** Jeder Teil lief `build` → `review` → `merge`, nacheinander, je auf dem Stand seines Vorgängers. */
  async function expectChain(parts: Issue[]): Promise<void> {
    for (const p of parts) {
      expect(phasesOf(p.id as string)).toEqual(['build', 'review']);
      expect((await seen('backstube', p.id as string)).state).toBe('done');
    }
    const partSpawns = f.runtime.spawned
      .filter((s) => parts.some((p) => p.id === s.issue))
      .map((s) => [s.issue, s.phase]);
    expect(partSpawns).toEqual(
      parts.flatMap((p) => [
        [p.id, 'build'],
        [p.id, 'review'],
      ]),
    );
    parts.forEach((p, i) => {
      expect(bases.get(p.id as string)).toEqual(['init', DOCS, ...PARTS.slice(0, i)]);
    });
  }

  /** Genau ein Abschluss-Kommentar von `backstube` nennt jeden Teil mit seinem Squash-Commit. */
  async function expectCloseComment(id: string, parts: Issue[]): Promise<void> {
    const comments = await listIssueComments(await f.as('backstube'), id);
    // Kommentare derselben Sekunde stehen in keiner festen Reihenfolge; gesucht wird der eine.
    const closing = comments.filter((c) => c.body.startsWith('All parts are done'));
    expect(closing.map((c) => c.author)).toEqual(['backstube']);
    const body = closing[0]?.body ?? '';
    const { stdout } = await git(['log', '--format=%H %s', 'main'], { cwd: remote });
    for (const p of parts) {
      const sha = stdout
        .split('\n')
        .find((line) => line.endsWith(` ${p.title}`))
        ?.split(' ')[0];
      expect(body).toContain(`- ${p.id} ${p.title}: merge commit webapp@${sha}`);
    }
  }

  test('a plan set with three plans runs as a chain to close', async () => {
    planMode = 'set';
    const id = await superFixture(['backstube.workflow=superpowers']);
    const engine = await start();

    // `spec` und `plan` im Slot; dann fragt die Backstube einmal für den ganzen Satz.
    await roundsUntil(engine, inState(id, 'blocked'));
    expect(phasesOf(id)).toEqual(['spec', 'plan']);
    expect(f.runtime.spawned[1]?.prompt).toContain(', split: at most');
    const question = await waitingOn(engine, id);
    expect(await seen('backstube', question)).toMatchObject({
      title: `Split ${id} into sub-issues?`,
      assignee: f.cfg.human,
      creator: 'backstube',
      type: 'decision',
      props: { 'backstube.asked_by': id },
    });
    expect(kvGet(engine.deps.db, `split_gate:${id}`)).toBe(question);
    expect(await partsOf(id)).toEqual([]);
    expect(await subjects(remote, 'main')).toEqual(['init']);

    await answerByCli(question, 'approve');
    const parts = await chainFromApproval(engine, id);

    await roundsUntil(engine, inState(id, 'done'), { max: 60 });
    expect(await subjects(remote, 'main')).toEqual(['init', DOCS, ...PARTS]);
    await expectChain(parts);
    // Ohne Proposal-Bezug schließt die Backstube ohne Session ab.
    expect(phasesOf(id)).toEqual(['spec', 'plan']);
    const closed = (await seen('backstube', id)).props ?? {};
    expect(closed).not.toHaveProperty(['backstube.phase']);
    expect(closed).not.toHaveProperty(['backstube.status']);
    await expectCloseComment(id, parts);
    expect(
      journal(engine)
        .filter((e) => e.action === 'close_issue')
        .map((e) => `${e.rule} ${e.status}`),
    ).toEqual(['2.6 started', '2.6 succeeded']);
  });

  test('a proposal issue closes through a close session and a docs job', async () => {
    const spawns = await traceSpawns();
    planMode = 'set';
    const id = await superFixture([`backstube.proposal=${PROPOSAL}`], {
      files: { [PROPOSAL]: proposalText('spezifiziert') },
    });
    const engine = await start();

    await roundsUntil(engine, inState(id, 'blocked'));
    // Ohne `backstube.workflow` läuft ein Issue mit Proposal-Bezug mit `superpowers`.
    expect(f.runtime.spawned[0]?.prompt).toContain('workflow `superpowers`');
    await answerByCli(await waitingOn(engine, id), 'approve');
    const parts = await chainFromApproval(engine, id);
    for (const p of parts) expect(p.props?.['backstube.proposal']).toBe(PROPOSAL);

    await roundsUntil(engine, inState(id, 'done'), { max: 80 });
    await expectChain(parts);
    // `close` läuft als Session, erst nach dem letzten Teil; ihr Commit geht als Doku-Job ins Ziel.
    expect(phasesOf(id)).toEqual(['spec', 'plan', 'close']);
    expect(f.runtime.spawned.at(-1)).toMatchObject({ issue: id, phase: 'close', slot: 'bs-w1' });
    expect(await subjects(remote, 'main')).toEqual(['init', DOCS, ...PARTS, `Doku: ${TITLE}`]);
    const { stdout } = await git(['show', `main:${PROPOSAL}`], { cwd: remote });
    expect(stdout).toContain('**Status:** gebaut');
    expect(
      listMergeJobs(engine.deps.db)
        .filter((j) => j.issue_id === id)
        .map((j) => [j.kind, j.status]),
    ).toEqual([
      ['docs', 'merged'],
      ['docs', 'merged'],
    ]);
    const closed = (await seen('backstube', id)).props ?? {};
    expect(closed).not.toHaveProperty(['backstube.phase']);
    expect(closed).not.toHaveProperty(['backstube.status']);
    await expectCloseComment(id, parts);
    expect(journal(engine).map((e) => e.action)).not.toContain('close_issue');
    // Prozessbudget nach backe.md §2.26; es darf nur fallen.
    expect(await spawns()).toBeLessThanOrEqual(537);
  });

  test('a draft proposal waits for the approval of the human, then starts on a branch that specifies it', async () => {
    const id = await superFixture([`backstube.proposal=${PROPOSAL}`], {
      files: { [PROPOSAL]: proposalText('Entwurf') },
    });
    const engine = await start();

    await roundsUntil(engine, inState(id, 'blocked'));
    expect(f.runtime.spawned).toEqual([]);
    const approval = await waitingOn(engine, id);
    expect(await seen('backstube', approval)).toMatchObject({
      assignee: f.cfg.human,
      creator: 'backstube',
      type: 'decision',
      props: { 'backstube.proposal': PROPOSAL },
    });

    // Der Mensch gibt frei, ohne Git: `spec` startet, das Proposal ist im Branch spezifiziert.
    await answerByCli(approval, 'approve');
    await roundsUntil(engine, async () => f.runtime.spawned.length > 0);
    const [spec] = f.runtime.spawned;
    expect([spec?.issue, spec?.phase]).toEqual([id, 'spec']);
    expect(await readFile(join(spec?.cwd as string, PROPOSAL), 'utf8')).toBe(
      proposalText('spezifiziert'),
    );
    expect(await subjects(remote, 'main')).toEqual(['init']);
  });

  test('a single plan with an active plan gate waits for the human and builds after approve', async () => {
    planMode = 'gated';
    const id = await superFixture(['backstube.workflow=superpowers'], {
      config: { gates: { plan: true } },
    });
    const engine = await start();

    await roundsUntil(engine, inState(id, 'blocked'));
    expect(phasesOf(id)).toEqual(['spec', 'plan']);
    expect(f.runtime.spawned[1]?.prompt).toContain(', gate plan');
    expect(backstubeView(await seen('backstube', id))).toMatchObject({
      phase: 'plan',
      status: 'waiting',
    });
    const question = await waitingOn(engine, id);
    expect(await seen('backstube', question)).toMatchObject({
      assignee: f.cfg.human,
      creator: 'bs-w1',
      type: 'decision',
      props: { 'backstube.asked_by': id },
    });
    // Die Session fragt selbst; eine Freigabe des Splits gibt es nicht.
    expect(kvGet(engine.deps.db, `split_gate:${id}`)).toBeUndefined();

    await answerByCli(question, 'approve');
    const rest = await roundsUntil(engine, inState(id, 'done'));
    expect(rest.map(label)).toEqual(expect.arrayContaining(['2.5 resume', '3.1 start_phase']));
    expect(phasesOf(id)).toEqual(['spec', 'plan', 'plan', 'build', 'review']);
    expect(await subjects(remote, 'main')).toEqual(['init', TITLE]);
    expect(await partsOf(id)).toEqual([]);
    expect(listMergeJobs(engine.deps.db).map((j) => [j.kind, j.status])).toEqual([
      ['issue', 'merged'],
    ]);
  });
});
