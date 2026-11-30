/**
 * `backe loop plan|tick|status|log|revert` als echter Prozess gegen `dist/cli.js` (backstube.md §2.13).
 * Die Rollen-Identitäten entstehen über das CLI, `config.jsonc` und der Sprint-Auftrag direkt
 * auf der Platte: Der Prozess hat kein Terminal, und die Einrichtung läuft nur mit einem.
 * Deshalb läuft `start` mit Einrichtung im Testprozess, mit Fake-`SetupAsk` und Fake-Runtime;
 * `stop` und `doctor` daneben als echte Prozesse. Der Abschnitt zur Runtime `acp` (Abnahme von
 * Modul 3, backstube.md §6) lässt die Engine im Testprozess laufen, mit dem Fake-ACP-Agent als
 * echtem Prozess und `backe mcp` aus `dist/cli.js`.
 */
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { resolveHomes } from '../../src/context/paths.ts';
import { git } from '../../src/git/exec.ts';
import { type LoopConfig, readLoopConfig } from '../../src/loop/config.ts';
import { openStateDb } from '../../src/loop/db/open.ts';
import {
  insertMergeJob,
  insertOrder,
  kvSet,
  listMergeJobs,
  listOrders,
  listRuns,
  type RunRow,
  updateMergeJob,
} from '../../src/loop/db/tables.ts';
import {
  type Engine,
  type EngineInput,
  roleContexts,
  startEngine,
  type TickResult,
} from '../../src/loop/engine.ts';
import { journalSkip } from '../../src/loop/journal.ts';
import { loopPaths } from '../../src/loop/paths.ts';
import { engineRuntimes } from '../../src/loop/runtimes.ts';
import type { SetupStep } from '../../src/loop/setup.ts';
import { type StartUi, startOrder } from '../../src/loop/start.ts';
import { editIssue } from '../../src/services/issues.ts';
import { type FakeScript, type FakeTurn, fakeAgentCommand, readRecord } from '../helpers/acp.ts';
import { tempDir } from '../helpers/backlog.ts';
import { bareRemote, type TestBacklog, testBacklog } from '../helpers/git.ts';
import { FakeRuntime } from '../helpers/loop-runtime.ts';
import { fakeWatcher } from '../helpers/watch.ts';
import { CLI, childEnv, cli, normalize, transcript } from './cli.ts';

const ROLES = ['backstube', 'bs-w1', 'bs-w2', 'bs-review'];

type Setup = {
  b: TestBacklog;
  env: Record<string, string>;
  cwd: string;
  names: Record<string, string>;
  paths: ReturnType<typeof loopPaths>;
};

/**
 * Backlog `acme` mit Remote, Rollen-Agents (ohne `roles: false`) und Sync-Modus `manual`; ohne
 * `config.jsonc`.
 */
async function setup({ roles = true }: { roles?: boolean } = {}): Promise<Setup> {
  const b = await testBacklog({ remote: true });
  const cwd = await tempDir();
  const env = { ...b.env, BACKE_USER: 'spw', BACKE_LANG: 'en' } as Record<string, string>;
  const names = {
    [b.root]: '<root>',
    [b.key.priv]: '<key>',
    [b.env.HOME as string]: '<home>',
    [b.env.BACKE_HOME as string]: '<backe>',
    [cwd]: '<cwd>',
  };
  const s = { b, env, cwd, names, paths: loopPaths(resolveHomes(env, cwd), 'acme') };
  const manual = await cli(['config', 'set', 'backlogs.acme.sync.mode', 'manual'], s);
  expect(manual.code).toBe(0);
  if (roles) {
    for (const role of ROLES) expect((await cli(['user', 'create-agent', role], s)).code).toBe(0);
  }
  return s;
}

async function writeConfig(s: Setup): Promise<void> {
  await mkdir(dirname(s.paths.config), { recursive: true });
  const raw = {
    human: 'spw',
    harness: 'fake',
    harnesses: { fake: { runtime: 'acp', command: ['fake'] } },
    slots: ['bs-w1'],
  };
  await writeFile(s.paths.config, JSON.stringify(raw, null, 2));
}

/** Ein Sprint-Auftrag samt einem bereiten Issue darin; die Rollen sehen es nach dem Sync. */
async function readyIssue(s: Setup): Promise<string> {
  expect((await cli(['sprint', 'create', 's1'], s)).code).toBe(0);
  const created = await cli(
    ['new', '-t', 'Bake', '--state', 'todo', '--sprint', 's1', '--prop', 'backstube.workflow=task'],
    s,
  );
  expect(created.code).toBe(0);
  const { db } = openStateDb(s.paths.stateDb);
  try {
    insertOrder(db, { kind: 'sprint', ref: 's1' });
  } finally {
    db.close();
  }
  expect((await cli(['sync'], s)).code).toBe(0);
  return created.stdout.trim();
}

test('status without config is not_found with a hint, in en and de', async () => {
  const s = await setup();
  const en = await cli(['loop', 'status', '--format', 'json'], s);
  expect(en.code).toBe(3);
  expect(en.stdout).toBe('');
  expect(JSON.parse(en.stderr)).toEqual({
    error: {
      code: 'not_found',
      message: 'The Backstube is not set up for backlog acme',
      hint: 'Set it up with `backe loop init`',
    },
  });
  const de = await cli(['loop', 'status', '--format', 'json'], {
    ...s,
    env: { ...s.env, BACKE_LANG: 'de' },
  });
  expect(de.code).toBe(3);
  expect(JSON.parse(de.stderr)).toEqual({
    error: {
      code: 'not_found',
      message: 'Die Backstube ist für den Backlog acme nicht eingerichtet',
      hint: 'Mit `backe loop init` einrichten',
    },
  });
});

test('status with config and an empty state.db', async () => {
  const s = await setup();
  await writeConfig(s);
  const { db } = openStateDb(s.paths.stateDb);
  db.close();
  const json = await cli(['loop', 'status', '--format', 'json'], s);
  expect(json.code).toBe(0);
  await expect(normalize(json.stdout, s.names)).toMatchFileSnapshot(
    'golden/loop-status-empty.json',
  );
  const text = await cli(['loop', 'status'], s);
  expect(text.code).toBe(0);
  await expect(transcript(text, s.names)).toMatchFileSnapshot('golden/loop-status-empty.txt');
});

test('status text lists the running and waiting merge jobs of a queue', async () => {
  const s = await setup();
  await writeConfig(s);
  const { db } = openStateDb(s.paths.stateDb);
  const job = (issue: string, kind?: 'docs') =>
    insertMergeJob(db, { issue_id: issue, repo: 'app', target: 'main', branch: issue, kind });
  updateMergeJob(db, job('bck-aaa').id, { status: 'running', step: 'verify' });
  job('bck-bbb');
  job('bck-ccc', 'docs');
  db.close();
  const text = await cli(['loop', 'status'], s);
  expect(text.code).toBe(0);
  expect(text.stdout).toContain('Merge queues\n');
  expect(text.stdout).toMatch(
    /app:main\s+bck-aaa \(issue\)\s+waiting: bck-bbb \(issue\), bck-ccc \(docs\)/,
  );
});

/** Zwei Queues: `app:main` mit laufendem, wartenden und gemergtem Job, `lib:dev` pausiert und leer bis auf einen Job. */
async function seedQueues(s: Setup): Promise<void> {
  const { db } = openStateDb(s.paths.stateDb);
  const job = (issue: string, repo = 'app', target = 'main', kind?: 'docs') =>
    insertMergeJob(db, { issue_id: issue, repo, target, branch: issue, kind });
  updateMergeJob(
    db,
    job('bck-old').id,
    { status: 'merged', new_sha: '0123456789abcdef0123' },
    new Date('2026-06-01T10:00:00Z'),
  );
  updateMergeJob(db, job('bck-aaa').id, {
    status: 'running',
    step: 'verify',
    base_sha: 'fedcba9876543210fedc',
    started_at: '2026-06-01T11:00:00.000Z',
  });
  job('bck-bbb');
  job('bck-ccc', 'app', 'main', 'docs');
  job('bck-lib', 'lib', 'dev');
  kvSet(db, 'paused', JSON.stringify({ all: false, repos: ['lib'] }));
  db.close();
}

test('queue lists running job with base and step, waiting jobs and the last merge', async () => {
  const s = await setup();
  await writeConfig(s);
  await seedQueues(s);
  const text = await cli(['loop', 'queue'], s);
  expect(text.code).toBe(0);
  await expect(transcript(text, s.names)).toMatchFileSnapshot('golden/loop-queue.txt');
});

test('queue --repo filters; --format json equals queues of status --format json', async () => {
  const s = await setup();
  await writeConfig(s);
  await seedQueues(s);
  const status = JSON.parse((await cli(['loop', 'status', '--format', 'json'], s)).stdout);
  const all = JSON.parse((await cli(['loop', 'queue', '--format', 'json'], s)).stdout);
  expect(all).toEqual({ queues: status.queues });
  expect(all.queues).toHaveLength(2);
  const lib = JSON.parse(
    (await cli(['loop', 'queue', '--repo', 'lib', '--format', 'json'], s)).stdout,
  );
  expect(lib).toEqual({ queues: status.queues.filter((q: { repo: string }) => q.repo === 'lib') });
  const text = await cli(['loop', 'queue', '--repo', 'lib'], s);
  expect(text.stdout).toContain('lib:dev');
  expect(text.stdout).not.toContain('app:main');
});

test('queue without queues says so, in en and de', async () => {
  const s = await setup();
  await writeConfig(s);
  expect((await cli(['loop', 'queue'], s)).stdout).toBe('No merge queues\n');
  const de = await cli(['loop', 'queue'], { ...s, env: { ...s.env, BACKE_LANG: 'de' } });
  expect(de.stdout).toBe('Keine Merge-Queues\n');
});

test('queue in de names the parts of a queue', async () => {
  const s = await setup();
  await writeConfig(s);
  await seedQueues(s);
  const de = await cli(['loop', 'queue', '--repo', 'app'], {
    ...s,
    env: { ...s.env, BACKE_LANG: 'de' },
  });
  expect(de.stdout).toContain('läuft');
  expect(de.stdout).toContain('wartend');
  expect(de.stdout).toContain('letzter Merge');
});

test('pause and resume say that they cover the merge queues and the dispatch', async () => {
  const s = await setup();
  for (const name of ['pause', 'resume']) {
    const en = (await cli(['loop', name, '--help'], s)).stdout;
    expect(en).toMatch(/merge queues/i);
    expect(en).toMatch(/dispatch/i);
    const de = (await cli(['loop', name, '--help'], { ...s, env: { ...s.env, BACKE_LANG: 'de' } }))
      .stdout;
    expect(de).toMatch(/Merge-Queues/);
    expect(de).toMatch(/Dispatch/);
  }
});

test('plan shows a claim by rule 3.2 for a ready issue in a sprint order', async () => {
  const s = await setup();
  await writeConfig(s);
  const id = await readyIssue(s);
  const json = await cli(['loop', 'plan', '--format', 'json'], s);
  expect(json.code).toBe(0);
  await expect(normalize(json.stdout, { ...s.names, [id]: '<issue>' })).toMatchFileSnapshot(
    'golden/loop-plan.json',
  );
  const text = await cli(['loop', 'plan'], s);
  expect(text.stdout).toBe('3.2  claim  bs-w1  orders 1\n');
});

test('plan under the emergency brake claims nothing and says why, in en and de', async () => {
  const s = await setup();
  await writeConfig(s);
  await readyIssue(s);
  expect((await cli(['loop', 'pause'], s)).code).toBe(0);
  const text = await cli(['loop', 'plan'], s);
  expect(text.code).toBe(0);
  expect(text.stdout).toBe('Nothing to do\nDispatch paused: all\n');
  const de = await cli(['loop', 'plan'], { ...s, env: { ...s.env, BACKE_LANG: 'de' } });
  expect(de.stdout).toBe('Nichts zu tun\nDispatch pausiert: alles\n');
  const json = await cli(['loop', 'plan', '--format', 'json'], s);
  expect(JSON.parse(json.stdout)).toEqual({ actions: [], paused: { all: true, repos: [] } });
  expect((await cli(['loop', 'resume'], s)).code).toBe(0);
  expect((await cli(['loop', 'plan'], s)).stdout).toBe('3.2  claim  bs-w1  orders 1\n');
});

test('tick runs once; log lists the start that follows the claim and fails when the agent cannot be started', async () => {
  const s = await setup();
  await writeConfig(s);
  const id = await readyIssue(s);
  const tick = await cli(['loop', 'tick', '--format', 'json'], s);
  expect(tick.code).toBe(0);
  expect(JSON.parse(tick.stdout)).toEqual({
    actions: [{ rule: '3.2', action: 'claim', slot: 'bs-w1', detail: 'orders 1' }],
  });
  const log = await cli(['loop', 'log', id], s);
  expect(log.code).toBe(0);
  const rows = normalize(log.stdout, s.names)
    .trimEnd()
    .split('\n')
    .map((line) => line.split(/\s{2,}/));
  // Der Claim kennt sein Issue erst nach dem Zuschlag: nur seine Abschlusszeile trägt es.
  expect(rows).toContainEqual(['<ts>', 'claim', '3.2', 'succeeded']);
  expect(rows).toContainEqual(['<ts>', 'start_phase', '3.2', 'started']);
  // Die Runtime `acp` ist verdrahtet; das Kommando `fake` gibt es nicht, der Start scheitert dort.
  expect(rows).toContainEqual([
    '<ts>',
    'start_phase',
    '3.2',
    'failed',
    expect.stringMatching(/could not be started.*»fake«.*: <spawn error>/),
  ]);
  const events = JSON.parse((await cli(['loop', 'log', id, '--limit', '1', '--json'], s)).stdout);
  expect(events.events).toHaveLength(1);
  expect(events.next_before).toEqual(expect.any(Number));
  const all = await cli(['loop', 'log', id, '--json'], s);
  expect(all.code).toBe(0);
  await expect(normalize(all.stdout, { ...s.names, [id]: '<issue>' })).toMatchFileSnapshot(
    'golden/loop-log.json',
  );

  const { db } = openStateDb(s.paths.stateDb);
  journalSkip(db, { tick: 2, action: 'kill', rule: '2.1', issue_id: id }, 'no_session');
  db.close();
  const skipped = normalize((await cli(['loop', 'log', id, '--limit', '1'], s)).stdout, s.names);
  expect(skipped.trimEnd().split(/\s{2,}/)).toEqual([
    '<ts>',
    'kill',
    '2.1',
    'skipped',
    'no_session',
  ]);
});

test('pause and resume print the paused state as text and json, in en and de', async () => {
  const s = await setup();
  await writeConfig(s);
  const run = (args: string[], env: Record<string, string> = s.env) =>
    cli(['loop', ...args], { ...s, env });

  const all = await run(['pause']);
  expect(all.code).toBe(0);
  expect(all.stdout.trim()).toBe('paused: all');
  const repo = await run(['pause', '--repo', 'webapp', '--format', 'json']);
  expect(JSON.parse(repo.stdout)).toEqual({ paused: { all: true, repos: ['webapp'] } });
  const de = await run(['pause', '--repo', 'api'], { ...s.env, BACKE_LANG: 'de' });
  expect(de.stdout.trim()).toBe('pausiert: alles, api, webapp');
  expect((await run(['resume', '--repo', 'api'])).stdout.trim()).toBe('paused: all, webapp');
  expect((await run(['resume', '--repo', 'webapp'])).stdout.trim()).toBe('paused: all');
  expect((await run(['resume'])).stdout.trim()).toBe('not paused');
  expect(JSON.parse((await run(['resume', '--format', 'json'])).stdout)).toEqual({
    paused: { all: false, repos: [] },
  });
  expect(JSON.parse((await run(['status', '--format', 'json'])).stdout).paused).toEqual({
    all: false,
    repos: [],
  });
});

test('pause --repo rejects an invalid name and, with repos in the config, an unknown one', async () => {
  const s = await setup();
  await writeConfig(s);
  const bad = await cli(['loop', 'pause', '--repo', 'Web App', '--format', 'json'], s);
  expect(bad.code).toBe(2);
  expect(JSON.parse(bad.stderr).error).toMatchObject({
    code: 'validation',
    message: "Invalid repo name: 'Web App'",
  });

  const raw = JSON.parse(await readFile(s.paths.config, 'utf8'));
  await writeFile(s.paths.config, JSON.stringify({ ...raw, repos: { webapp: {}, api: {} } }));
  const unknown = await cli(['loop', 'resume', '--repo', 'other'], {
    ...s,
    env: { ...s.env, BACKE_LANG: 'de' },
  });
  expect(unknown.code).toBe(2);
  expect(unknown.stderr).toContain('Die Backstube kennt das Repo other nicht');
  expect(unknown.stderr).toContain('Repos in der Loop-Config: api, webapp');
  expect((await cli(['loop', 'pause', '--repo', 'webapp'], s)).stdout.trim()).toBe(
    'paused: webapp',
  );
});

test('status after pause created state.db reports the pause and an idle loop', async () => {
  const s = await setup();
  await writeConfig(s);
  expect((await cli(['loop', 'pause'], s)).code).toBe(0);
  const json = await cli(['loop', 'status', '--format', 'json'], s);
  expect(json.code).toBe(0);
  expect(JSON.parse(json.stdout)).toMatchObject({
    instance: { running: false, host: null, pid: null, last_tick: null },
    paused: { all: true, repos: [] },
    orders: [],
    runs: [],
    queues: [],
  });
  const text = await cli(['loop', 'status'], s);
  expect(text.code).toBe(0);
  expect(text.stdout).toContain('Instance: not running, last tick: never');
  expect(text.stdout).toContain('paused: all');
});

test('pause without config is not_found', async () => {
  const s = await setup();
  const r = await cli(['loop', 'pause', '--format', 'json'], s);
  expect(r.code).toBe(3);
  expect(JSON.parse(r.stderr).error.code).toBe('not_found');
});

test('revert refuses an issue that is not done, and names done dependents without --cascade', async () => {
  const s = await setup();
  await writeConfig(s);
  const open = await cli(['new', '-t', 'Open', '--state', 'todo'], s);
  const a = await cli(['new', '-t', 'A', '--state', 'done'], s);
  const id = a.stdout.trim();
  const b = await cli(['new', '-t', 'B', '--state', 'done', '--dep', id], s);
  expect((await cli(['sync'], s)).code).toBe(0);

  const notDone = await cli(['loop', 'revert', open.stdout.trim(), '--format', 'json'], s);
  expect(notDone.code).toBe(2);
  expect(JSON.parse(notDone.stderr).error.code).toBe('validation');

  const dependents = await cli(['loop', 'revert', id, '--format', 'json'], s);
  expect(dependents.code).toBe(2);
  expect(JSON.parse(dependents.stderr).error).toMatchObject({
    code: 'validation',
    details: { dependents: [b.stdout.trim()] },
  });
  const de = await cli(['loop', 'revert', id], { ...s, env: { ...s.env, BACKE_LANG: 'de' } });
  expect(de.stderr).toContain(`Erledigte Issues hängen an ${id}: ${b.stdout.trim()}`);
  expect(de.stderr).toContain(`backe loop revert ${id} --cascade`);
  expect(existsSync(s.paths.stateDb)).toBe(false);
});

/** Ein Sprint `s1` mit einem Issue, ohne Auftrag; die Rollen sehen es nach dem Sync. */
async function sprintWithIssue(s: Setup): Promise<string> {
  expect((await cli(['sprint', 'create', 's1'], s)).code).toBe(0);
  const created = await cli(['new', '-t', 'Bake', '--state', 'todo', '--sprint', 's1'], s);
  expect(created.code).toBe(0);
  expect((await cli(['sync'], s)).code).toBe(0);
  return created.stdout.trim();
}

test('start --dry-run previews the issues as columns and places no order', async () => {
  const s = await setup();
  await writeConfig(s);
  const id = await sprintWithIssue(s);
  const text = await cli(['loop', 'start', 's1', '--dry-run'], s);
  expect(text.code).toBe(0);
  const [head, row] = text.stdout.trimEnd().split('\n');
  expect(head).toBe('sprint s1');
  expect(row?.split(/\s{2,}/).slice(0, 3)).toEqual([id, 'todo', 'ready']);
  expect(row).toContain('direct (config)');
  const json = await cli(['loop', 'start', '--sprint', 's1', '--dry-run', '--format', 'json'], s);
  expect(json.code).toBe(0);
  const out = JSON.parse(json.stdout);
  expect(out.preview.target).toEqual({ kind: 'sprint', ref: 's1' });
  expect(out.preview.items[0]).toMatchObject({ id, workflow_source: 'config', depends_on: [] });
  expect(out.order).toBeUndefined();
  const status = JSON.parse((await cli(['loop', 'status', '--format', 'json'], s)).stdout);
  expect(status.orders).toEqual([]);
});

test('start without config and without a terminal is usage with the init hint, in de', async () => {
  const s = await setup();
  await sprintWithIssue(s);
  const de = { ...s, env: { ...s.env, BACKE_LANG: 'de' } };
  const r = await cli(['loop', 'start', 's1', '--format', 'json'], de);
  expect(r.code).toBe(2);
  expect(JSON.parse(r.stderr).error).toMatchObject({
    code: 'usage',
    hint: 'In einem Terminal mit `backe loop init` einrichten',
  });
});

test('init and run without a terminal or config are usage', async () => {
  const s = await setup();
  const init = await cli(['loop', 'init', '--format', 'json'], s);
  expect(init.code).toBe(2);
  expect(JSON.parse(init.stderr).error.code).toBe('usage');
  const run = await cli(['loop', 'run', '--format', 'json'], s);
  expect(run.code).toBe(2);
  expect(JSON.parse(run.stderr).error).toMatchObject({
    code: 'usage',
    hint: 'Set it up in a terminal with `backe loop init`',
  });
});

test('stop withdraws the order of the sprint and a second stop is not_found', async () => {
  const s = await setup();
  await writeConfig(s);
  await readyIssue(s);
  const stopped = await cli(['loop', 'stop', 's1', '--format', 'json'], s);
  expect(stopped.code).toBe(0);
  expect(JSON.parse(stopped.stdout).order).toMatchObject({ kind: 'sprint', ref: 's1' });
  const text = await cli(['loop', 'stop', '--sprint', 's1'], s);
  expect(text.code).toBe(3);
});

test('doctor reports the missing config as a failure with exit code 2', async () => {
  const s = await setup();
  const r = await cli(['loop', 'doctor', '--format', 'json'], s);
  expect(r.code).toBe(2);
  const out = JSON.parse(r.stdout);
  expect(out.checks.find((c: { id: string }) => c.id === 'loop.config')).toMatchObject({
    status: 'fail',
  });
  const text = await cli(['loop', 'doctor'], s);
  expect(text.stdout).toMatch(/^fail {2}loop\.config /m);
});

test('doctor --fix without a terminal is a usage error and asks nothing', async () => {
  const s = await setup();
  const r = await cli(['loop', 'doctor', '--fix', '--format', 'json'], s);
  expect(r.code).toBe(2);
  expect(r.stdout).toBe('');
  expect(JSON.parse(r.stderr).error).toMatchObject({ code: 'usage' });
});

/** Lässt eine Instanz laufen scheinen (der Testprozess lebt), damit `start` übergibt und endet. */
function fakeInstance(s: Setup): void {
  const { db } = openStateDb(s.paths.stateDb);
  try {
    const me = { host: hostname(), pid: process.pid, started_at: new Date().toISOString() };
    kvSet(db, 'instance', JSON.stringify(me));
  } finally {
    db.close();
  }
}

function storedOrders(s: Setup) {
  const { db } = openStateDb(s.paths.stateDb);
  try {
    return listOrders(db);
  } finally {
    db.close();
  }
}

test('start rejects an invalid --level and --target with a hint, in de', async () => {
  const s = await setup();
  await writeConfig(s);
  await sprintWithIssue(s);
  const de = { ...s, env: { ...s.env, BACKE_LANG: 'de' } };
  const level = await cli(['loop', 'start', 's1', '--level', 'bogus', '--format', 'json'], de);
  expect(level.code).toBe(2);
  expect(JSON.parse(level.stderr).error).toMatchObject({
    code: 'validation',
    message: 'Ungültige Ebene: bogus',
    hint: 'Mit `--level leaf` oder `--level top`',
  });
  const target = await cli(['loop', 'start', 's1', '--target', 'bogus', '--format', 'json'], de);
  expect(target.code).toBe(2);
  expect(JSON.parse(target.stderr).error).toMatchObject({
    code: 'validation',
    hint: 'Mit `--target default` oder `--target sprint`',
  });
});

test('start hands the order over to a running instance with all its options, as json', async () => {
  const s = await setup();
  await writeConfig(s);
  const id = await sprintWithIssue(s);
  fakeInstance(s);
  const r = await cli(
    ['loop', 'start', 's1', '--level', 'top', '--workflow', 'task', '--no-close', '-y', '--json'],
    s,
  );
  expect(r.code).toBe(0);
  const out = JSON.parse(r.stdout);
  expect(out.created).toBe(true);
  expect(out.handed_to).toEqual({ host: hostname(), pid: process.pid });
  expect(out.preview.items[0]).toMatchObject({ id, workflow: 'task' });
  expect(storedOrders(s)).toMatchObject([
    { kind: 'sprint', ref: 's1', level: 'top', workflow: 'task', close: 0, state: 'active' },
  ]);
  // Ein zweiter Start legt keinen zweiten Auftrag an.
  const again = await cli(['loop', 'start', 's1', '-y', '--json'], s);
  expect(JSON.parse(again.stdout).created).toBe(false);
  expect(storedOrders(s)).toHaveLength(1);
  const text = await cli(['loop', 'start', 's1', '-y'], s);
  expect(text.stdout).toContain('Order already running: sprint s1');
  expect(text.stdout).toContain(`Handed to the running instance (${hostname()}:${process.pid})`);
});

test('start -p orders a project and stores the default merge target', async () => {
  const s = await setup();
  await writeConfig(s);
  expect((await cli(['project', 'create', 'web'], s)).code).toBe(0);
  const created = await cli(['new', '-t', 'Bake', '--state', 'todo', '-p', 'web'], s);
  expect(created.code).toBe(0);
  expect((await cli(['sync'], s)).code).toBe(0);
  fakeInstance(s);
  const r = await cli(['loop', 'start', '-p', 'web', '--target', 'default', '-y', '--json'], s);
  expect(r.code).toBe(0);
  expect(JSON.parse(r.stdout).preview.target).toEqual({ kind: 'project', ref: 'web' });
  expect(storedOrders(s)).toMatchObject([{ kind: 'project', ref: 'web', target: 'default' }]);
});

/**
 * Die Oberfläche von `start` im Vordergrund samt Fake-`SetupAsk` mit Terminal: Das
 * Harness-Kommando ist dieses Node, liegt also vor; ein Meldungs-Kommando gibt es nicht.
 * `ticked(n)` erfüllt sich, sobald Tick `n` gemeldet ist.
 */
function foregroundUi() {
  const waiting = new Map<number, () => void>();
  const ticks: TickResult[] = [];
  const steps: SetupStep[] = [];
  const ui: StartUi = {
    tty: true,
    verify: async () => [],
    harnessCommand: async () => [process.execPath],
    notifyCommand: async () => undefined,
    confirm: async () => true,
    showPreview: () => {},
    showSetup: (step) => {
      steps.push(step);
    },
    showTick: (r) => {
      ticks.push(r);
      waiting.get(r.tick)?.();
    },
  };
  const ticked = (n: number): Promise<void> =>
    ticks.some((t) => t.tick === n)
      ? Promise.resolve()
      : new Promise((resolve) => waiting.set(n, resolve));
  return { ui, ticks, steps, ticked };
}

test('start sets up a fresh backlog and claims as bs-w1; stop ends the foreground; doctor has no fail', async () => {
  const s = await setup({ roles: false });
  expect((await cli(['sprint', 'create', 's1'], s)).code).toBe(0);
  const created = await cli(
    ['new', '-t', 'Bake', '--state', 'todo', '--sprint', 's1', '--prop', 'backstube.workflow=task'],
    s,
  );
  expect(created.code).toBe(0);
  expect((await cli(['sync'], s)).code).toBe(0);
  const id = created.stdout.trim();

  // Die Phase des Slots lebt, bis der Test sie nach `stop` abschließen lässt: Der Vordergrund
  // endet erst, wenn kein Run mehr läuft (`backstube.md §2.3.1`).
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const runtime = new FakeRuntime(
    (spec) => ({
      kind: 'finish',
      write: async (ctx) => {
        await gate;
        await editIssue(ctx, spec.issue, { props: ['backstube.status=done'] });
      },
    }),
    roleContexts(s.b.homes, s.b.env, 'acme'),
  );
  const { ui, ticks, steps, ticked } = foregroundUi();

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    let ended = false;
    const done = startOrder({
      homes: s.b.homes,
      env: s.b.env,
      backlog: 'acme',
      runtimes: { acp: runtime },
      lock: { bootTime: 0 },
      sync: { sleep: async () => {}, spawn: () => {} },
      watch: fakeWatcher().watch,
      ctx: await s.b.context(),
      args: { ref: 's1' },
      dryRun: false,
      yes: true,
      ui,
      signal: new AbortController().signal,
    }).finally(() => {
      ended = true;
    });
    // Scheitert `start` vor dem ersten Tick, kommt sein Fehler hier heraus statt als Timeout.
    await Promise.race([ticked(1), done]);

    // Fünf Rollen: `backstube`, `bs-w1`, `bs-w2`, `bs-review`, `bs-ask` (`backstube.md §2.3.2`).
    expect(steps.filter((st) => st.status === 'done').map((st) => st.step)).toEqual([
      'harness',
      'identities',
      'identities',
      'identities',
      'identities',
      'identities',
      'props',
      'push',
      'config',
    ]);
    const cfg = (await readLoopConfig(s.paths.config)) as LoopConfig;
    expect(cfg.harnesses[cfg.harness]?.command).toEqual([process.execPath]);
    expect(storedOrders(s)).toMatchObject([{ kind: 'sprint', ref: 's1', state: 'active' }]);
    expect(ticks[0]?.actions).toContainEqual(
      expect.objectContaining({ kind: 'claim', slot: 'bs-w1' }),
    );
    expect(runtime.spawned.map((spec) => [spec.slot, spec.issue])).toEqual([['bs-w1', id]]);
    // Der Claim ist gepusht: Der Mensch sieht ihn nach einer Runde, auch im Modus `manual`.
    const shown = JSON.parse((await cli(['show', id, '--sync', '--format', 'json'], s)).stdout);
    expect(shown).toMatchObject({ id, assignee: 'bs-w1', state: 'in_progress' });

    const stop = await cli(['loop', 'stop', 's1', '--format', 'json'], s);
    expect(stop.code).toBe(0);
    expect(JSON.parse(stop.stdout).order).toMatchObject({ kind: 'sprint', ref: 's1' });
    // Kein Auftrag mehr, aber die Phase läuft: Der Vordergrund tickt nach `tick_s` weiter. Endete
    // er nach Tick 2, erfüllte sich `done` statt Tick 3.
    await vi.advanceTimersByTimeAsync(cfg.limits.tick_s * 1000);
    await ticked(2);
    await vi.advanceTimersByTimeAsync(cfg.limits.tick_s * 1000);
    await Promise.race([ticked(3), done]);
    expect(ended).toBe(false);
    expect(ticks.map((t) => t.tick)).toEqual([1, 2, 3]);

    release();
    const outcome = await done;
    expect(outcome).toMatchObject({ created: true, order: { kind: 'sprint', ref: 's1' } });
    expect(outcome.handedTo).toBeUndefined();
    expect(runtime.killed).toEqual([]);
    expect(storedOrders(s)).toMatchObject([{ kind: 'sprint', ref: 's1', state: 'stopped' }]);
  } finally {
    vi.useRealTimers();
  }
  await runtime.settle();
  expect(runtime.errors).toEqual([]);

  const doctor = await cli(['loop', 'doctor', '--format', 'json'], s);
  expect(doctor.code).toBe(0);
  const checks: { id: string; status: string }[] = JSON.parse(doctor.stdout).checks;
  expect(checks.filter((c) => c.status === 'fail')).toEqual([]);
  expect(checks.map((c) => c.id)).toEqual(
    expect.arrayContaining(['loop.config', 'loop.identities', 'loop.props', 'loop.db']),
  );
});

// --- Worker mit der Runtime `acp` (backstube.md §6, Modul 3) ----------------------------------

const COMMITTER = {
  GIT_AUTHOR_NAME: 'T',
  GIT_AUTHOR_EMAIL: 't@example.invalid',
  GIT_COMMITTER_NAME: 'T',
  GIT_COMMITTER_EMAIL: 't@example.invalid',
};

/**
 * Code-Repo `app`: Clone unter `<home>/code/app` mit einem Commit und Bare-Remote `origin`, über
 * das CLI im Backlog mit `default_ref: main` registriert und mit lokalem Pfad in der User-Config.
 */
async function codeRepo(s: Setup): Promise<void> {
  const clone = join(s.b.homes.home, 'code', 'app');
  const g = (...args: string[]) => git(args, { cwd: clone, env: COMMITTER });
  await mkdir(clone, { recursive: true });
  await g('init', '-q', '-b', 'main');
  await writeFile(join(clone, 'README'), 'r\n');
  await g('add', 'README');
  await g('commit', '-q', '-m', 'init');
  const remote = await bareRemote();
  await g('remote', 'add', 'origin', remote);
  await g('push', '-q', 'origin', 'main');
  expect((await cli(['repo', 'add', remote, '--name', 'app', '--ref', 'main'], s)).code).toBe(0);
  expect((await cli(['config', 'set', `repos.${remote}`, clone], s)).code).toBe(0);
}

/** Ein `direct`-Issue mit Repo `app` im Sprint-Auftrag `s1`; die Rollen sehen es nach dem Sync. */
async function directIssue(s: Setup): Promise<string> {
  expect((await cli(['sprint', 'create', 's1'], s)).code).toBe(0);
  const created = await cli(
    [
      'new',
      '-t',
      'Bake',
      '--state',
      'todo',
      '--sprint',
      's1',
      '--repo',
      'app',
      '--prop',
      'backstube.workflow=direct',
    ],
    s,
  );
  expect(created.code).toBe(0);
  const { db } = openStateDb(s.paths.stateDb);
  try {
    insertOrder(db, { kind: 'sprint', ref: 's1' });
  } finally {
    db.close();
  }
  expect((await cli(['sync'], s)).code).toBe(0);
  return created.stdout.trim();
}

/**
 * Der Abschluss-Batch nach `skills/backstube-worker/SKILL.md` Punkt 4 als Turn des Fake, über
 * `backe mcp` der Session: Kommentar, `backstube.phase` weiter, `backstube.status` auf `done` und,
 * wenn die Phase den State ändert, der Move. Die `from`-Werte sind die, die `issue_get` zeigte.
 */
function finish(
  id: string,
  phase: { from: string | null; to: string },
  move?: { from: string; to: string },
): FakeTurn {
  const ops: object[] = [
    { op: 'comment.add', id, body: `Phase done, next ${phase.to} (fake-acp-agent)` },
    {
      op: 'issue.edit',
      id,
      props: { 'backstube.phase': phase, 'backstube.status': { from: 'running', to: 'done' } },
    },
    ...(move === undefined ? [] : [{ op: 'issue.move', id, ...move }]),
  ];
  return { mcp: [{ server: 'backe', tool: 'batch', args: { ops } }] };
}

/** Config mit Harness `fake` auf der Runtime `acp` und Repo `app`; liefert den Record des Fake. */
async function writeAcpConfig(s: Setup, script: FakeScript): Promise<string> {
  const { command, record } = fakeAgentCommand(script, await tempDir());
  await mkdir(dirname(s.paths.config), { recursive: true });
  const raw = {
    human: 'spw',
    harness: 'fake',
    harnesses: { fake: { runtime: 'acp', command } },
    slots: ['bs-w1'],
    repos: { app: { verify: ['true'] } },
  };
  await writeFile(s.paths.config, JSON.stringify(raw, null, 2));
  return record;
}

type Worker = {
  engine: Engine;
  /** Erfüllt sich, sobald die Session mit diesem Handle beendet ist (auch schon vorher). */
  exited(handle: string): Promise<void>;
  /** Tickt, bis `done` etwas liefert; nach `max` Ticks ohne Treffer scheitert es samt Aktionen. */
  tickUntil<T>(done: () => T | undefined, max?: number): Promise<T>;
};

/**
 * Die Engine im Testprozess mit den Runtimes der CLI (`engineRuntimes`, wie `backe loop tick` und
 * `run`), `backe mcp` der Sessions ist das gebaute CLI. Getickt wird ausdrücklich, damit der Test
 * nach jedem Tick Runs und Handles in der `state.db` sieht; `backe loop run` endet nur auf ein
 * Signal. Gewartet wird auf Ereignisse statt auf Fristen: auf das Ende einer Session (`onExit`)
 * und auf den Stand der `state.db` nach einem Tick, mit fester Höchstzahl an Ticks.
 */
async function worker(s: Setup): Promise<Worker> {
  const input: Omit<EngineInput, 'runtimes'> = {
    homes: s.b.homes,
    // Die Env eines CLI-Prozesses: Der Agent erbt sie ohne `BACKE_*`, sein `HOME` bleibt im
    // Testverzeichnis.
    env: childEnv(s.env),
    backlog: 'acme',
    lock: { bootTime: 0 },
    sync: { sleep: async () => {}, spawn: () => {} },
    backeCommand: [process.execPath, CLI],
  };
  const engine = await startEngine({ ...input, ...engineRuntimes(input) });
  const ended = new Set<string>();
  const waiting = new Map<string, () => void>();
  engine.onExit((handle) => {
    ended.add(handle);
    waiting.get(handle)?.();
  });
  return {
    engine,
    exited: (handle) =>
      ended.has(handle)
        ? Promise.resolve()
        : new Promise((resolve) => waiting.set(handle, resolve)),
    async tickUntil(done, max = 6) {
      const seen: TickResult[] = [];
      for (let i = 0; i < max; i++) {
        seen.push(await engine.tick());
        const hit = done();
        if (hit !== undefined) return hit;
      }
      throw new Error(`not reached in ${max} ticks: ${JSON.stringify(seen.map((t) => t.actions))}`);
    },
  };
}

/** Der laufende Run der Phase mit Handle, ohne die in `except`. */
const runningRun =
  (w: Worker, phase: string, except: string[] = []) =>
  (): (RunRow & { handle: string }) | undefined =>
    listRuns(w.engine.deps.db, { status: ['running'] }).find(
      (r): r is RunRow & { handle: string } =>
        r.phase === phase && r.handle !== null && !except.includes(r.id),
    );

/** Lebt noch ein Prozess der Gruppe? `kill(-pgid, 0)` scheitert mit `ESRCH`, wenn sie leer ist. */
function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}

/** PGID aus einem Handle `acp:<pgid>:<started_ms>`. */
const pgidOf = (handle: string): number => Number(handle.split(':')[1]);

/** Die Zeilen von `backe loop log <id>` in zeitlicher Reihenfolge, Spalten getrennt. */
async function logRows(s: Setup, id: string): Promise<string[][]> {
  const log = await cli(['loop', 'log', id, '--limit', '200'], s);
  expect(log.code).toBe(0);
  return normalize(log.stdout, s.names)
    .trimEnd()
    .split('\n')
    .map((line) => line.split(/\s{2,}/))
    .reverse();
}

/** Das Issue, wie der Mensch es nach einer Sync-Runde sieht (Modus `manual`). */
async function shown(s: Setup, id: string): Promise<Record<string, unknown>> {
  const r = await cli(['show', id, '--sync', '--format', 'json'], s);
  expect(r.code).toBe(0);
  return JSON.parse(r.stdout);
}

function runsOf(s: Setup, id: string): RunRow[] {
  const { db } = openStateDb(s.paths.stateDb);
  try {
    return listRuns(db, { issues: [id] });
  } finally {
    db.close();
  }
}

test('a direct issue runs with the acp fake through build and review until its merge job is pending', async () => {
  const s = await setup();
  await codeRepo(s);
  const id = await directIssue(s);
  const record = await writeAcpConfig(s, {
    turns: [],
    sessions: [
      [finish(id, { from: null, to: 'review' }, { from: 'in_progress', to: 'review' })],
      [finish(id, { from: 'review', to: 'merge' })],
    ],
  });
  let engine: Engine | undefined;
  let build: RunRow & { handle: string };
  let review: RunRow & { handle: string };
  let job: ReturnType<typeof listMergeJobs>[number];
  try {
    const w = await worker(s);
    engine = w.engine;
    build = await w.tickUntil(runningRun(w, 'build'));
    await w.exited(build.handle);
    review = await w.tickUntil(runningRun(w, 'review'));
    await w.exited(review.handle);
    job = await w.tickUntil(() => listMergeJobs(w.engine.deps.db, { issues: [id] })[0]);
  } finally {
    await engine?.stop();
  }

  const worktree = join(s.paths.worktrees, 'app', id);
  expect([build.slot, build.cwd]).toEqual(['bs-w1', worktree]);
  expect([review.slot, review.cwd]).toEqual(['bs-review', worktree]);
  const branch = await git(['branch', '--show-current'], { cwd: worktree });
  expect(branch.stdout.trim()).toBe(`backstube/${id}`);
  expect(job).toMatchObject({
    issue_id: id,
    kind: 'issue',
    repo: 'app',
    target: 'default',
    branch: `backstube/${id}`,
    status: 'pending',
  });

  const issue = await shown(s, id);
  expect(issue).toMatchObject({ state: 'review' });
  expect(issue.repos).toContain(`app@backstube/${id}`);
  expect(issue.props).toMatchObject({ 'backstube.phase': 'merge', 'backstube.status': 'done' });

  // Je Session ein Start im Worktree, `backe mcp` als ihre Identität, und der Batch ging durch.
  const rec = await readRecord(record);
  const sessions = rec.filter((r) => r.method === 'session/new' && r.result !== undefined);
  expect(sessions.map((r) => (r.params as { cwd: string }).cwd)).toEqual([worktree, worktree]);
  type NewParams = { mcpServers: { name: string; env: { name: string; value: string }[] }[] };
  expect(
    sessions.map(
      (r) =>
        (r.params as NewParams).mcpServers
          .find((server) => server.name === 'backe')
          ?.env.find((e) => e.name === 'BACKE_USER')?.value,
    ),
  ).toEqual(['bs-w1', 'bs-review']);
  const prompts = rec
    .filter((r) => r.method === 'session/prompt' && r.result === undefined)
    .map((r) => (r.params as { prompt: { text: string }[] }).prompt[0]?.text);
  expect(prompts).toEqual([
    expect.stringContaining('phase `build`, next phase `review`, state after `review`.'),
    expect.stringContaining(
      'phase `review`, next phase `merge`, state after unchanged, on changes: phase `build`',
    ),
  ]);
  const calls = rec.filter((r) => r.method === 'mcp/call');
  expect(calls).toHaveLength(2);
  for (const call of calls) expect(call.result).not.toMatchObject({ isError: true });

  const rows = await logRows(s, id);
  const starts = rows.filter((r) => r[1] === 'start_phase' && r[3] === 'succeeded');
  expect(starts.map((r) => r[2])).toEqual(['3.2', '3.1']);
  expect(rows.filter((r) => r[1] === 'session' && r[2] === 'runtime')).toHaveLength(2);
  expect(rows).toContainEqual(expect.arrayContaining(['enqueue_merge', '3.1', 'succeeded']));

  // Kein Prozess des Fake lebt mehr, auch kein `backe mcp` aus seiner Gruppe. Die Prüfung ohne
  // Warten trägt: `exited` kam nach dem `exit` jedes Fake, Node hat ihn da schon abgeräumt, und
  // seinen `backe mcp` wartet der Fake per `client.close()` bis zu dessen Ende ab, bevor sein Turn
  // endet. Die Gruppe hat danach kein Mitglied mehr, das sie am Leben hielte.
  const pids = rec
    .filter((r) => r.method === 'start')
    .map((r) => (r.params as { pid: number }).pid);
  expect(pids).toEqual([build.handle, review.handle].map(pgidOf));
  expect(pids.filter(groupAlive)).toEqual([]);
});

test('tick as a process starts the build of a direct issue and returns only after its session ended', async () => {
  const s = await setup();
  await codeRepo(s);
  const id = await directIssue(s);
  const record = await writeAcpConfig(s, {
    turns: [finish(id, { from: null, to: 'review' }, { from: 'in_progress', to: 'review' })],
  });

  const tick = await cli(['loop', 'tick', '--format', 'json'], s);
  expect(tick.code).toBe(0);
  expect(JSON.parse(tick.stdout).actions).toContainEqual(
    expect.objectContaining({ rule: '3.2', action: 'claim', slot: 'bs-w1' }),
  );

  // Die Session lief zu Ende, bevor `tick` zurückkam: Ihr Abschluss-Batch steht in der
  // Arbeitskopie des Slots (gepusht wird er erst vom Sync des nächsten Ticks), und ihre
  // Prozessgruppe ist leer. Hätte `tick` nicht gewartet, hätte sein `stop` sie beendet.
  const slot = await cli(['show', id, '--as', 'bs-w1', '--format', 'json'], s);
  expect(slot.code).toBe(0);
  const issue = JSON.parse(slot.stdout);
  expect(issue).toMatchObject({ state: 'review', assignee: 'bs-w1' });
  expect(issue.props).toMatchObject({ 'backstube.phase': 'review', 'backstube.status': 'done' });
  const worktree = join(s.paths.worktrees, 'app', id);
  const [build, ...others] = runsOf(s, id);
  expect(others).toEqual([]);
  expect(build).toMatchObject({ phase: 'build', slot: 'bs-w1', cwd: worktree, status: 'running' });
  const rec = await readRecord(record);
  const calls = rec.filter((r) => r.method === 'mcp/call');
  expect(calls).toHaveLength(1);
  expect(calls[0]?.result).not.toMatchObject({ isError: true });
  const pids = rec
    .filter((r) => r.method === 'start')
    .map((r) => (r.params as { pid: number }).pid);
  expect(pids).toEqual([pgidOf(build?.handle as string)]);
  expect(pids.filter(groupAlive)).toEqual([]);

  const rows = await logRows(s, id);
  expect(rows).toContainEqual(expect.arrayContaining(['start_phase', '3.2', 'succeeded']));
  expect(rows.filter((r) => r[1] === 'session' && r[2] === 'runtime')).toHaveLength(1);
});

test('a fake that dies mid-turn books attempts 1 by rule 2.3 and restarts in the same worktree', async () => {
  const s = await setup();
  await codeRepo(s);
  const id = await directIssue(s);
  const record = await writeAcpConfig(s, {
    turns: [],
    sessions: [
      [{ exit: 'mid_turn' }],
      [finish(id, { from: null, to: 'review' }, { from: 'in_progress', to: 'review' })],
    ],
  });
  let engine: Engine | undefined;
  let first: RunRow & { handle: string };
  let again: RunRow & { handle: string };
  try {
    const w = await worker(s);
    engine = w.engine;
    first = await w.tickUntil(runningRun(w, 'build'));
    await w.exited(first.handle);
    again = await w.tickUntil(runningRun(w, 'build', [first.id]));
    await w.exited(again.handle);
    // Bis der Abschluss aus der Arbeitskopie des Slots gepusht und der Run geschlossen ist.
    const closed = again.id;
    await w.tickUntil(() =>
      listRuns(w.engine.deps.db, { issues: [id] }).find(
        (r) => r.id === closed && r.status !== 'running',
      ),
    );
  } finally {
    await engine?.stop();
  }

  const worktree = join(s.paths.worktrees, 'app', id);
  expect([first.cwd, again.cwd]).toEqual([worktree, worktree]);
  expect(runsOf(s, id).find((r) => r.id === first.id)?.status).toBe('failed');
  const rec = await readRecord(record);
  expect(
    rec
      .filter((r) => r.method === 'session/new' && r.result !== undefined)
      .map((r) => (r.params as { cwd: string }).cwd),
  ).toEqual([worktree, worktree]);

  const rows = await logRows(s, id);
  const crash = rows.findIndex((r) => r[1] === 'book_crash' && r[2] === '2.3');
  const restart = rows.findIndex((r) => r[1] === 'start_phase' && r[2] === '3.1');
  expect(crash).toBeGreaterThanOrEqual(0);
  expect(restart).toBeGreaterThan(crash);
  const issue = await shown(s, id);
  expect(issue.props).toMatchObject({ 'backstube.attempts': 1, 'backstube.status': 'done' });

  const pids = rec
    .filter((r) => r.method === 'start')
    .map((r) => (r.params as { pid: number }).pid);
  expect(pids).toEqual([first.handle, again.handle].map(pgidOf));
  // Wie im ersten Fall nach `exited`; der abgestürzte Fake hatte kein `backe mcp` gestartet.
  expect(pids.filter(groupAlive)).toEqual([]);
});
