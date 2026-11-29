/**
 * `backe loop plan|tick|status|log` als echter Prozess gegen `dist/cli.js` (backstube.md §2.13).
 * Die Rollen-Identitäten entstehen über das CLI, `config.jsonc` und der Sprint-Auftrag direkt
 * auf der Platte, weil `backe loop init` und `backe loop order` erst spätere Module bauen.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { resolveHomes } from '../../src/context/paths.ts';
import { openStateDb } from '../../src/loop/db/open.ts';
import { insertMergeJob, insertOrder, updateMergeJob } from '../../src/loop/db/tables.ts';
import { journalSkip } from '../../src/loop/journal.ts';
import { loopPaths } from '../../src/loop/paths.ts';
import { tempDir } from '../helpers/backlog.ts';
import { testBacklog } from '../helpers/git.ts';
import { cli, normalize, transcript } from './cli.ts';

const ROLES = ['backstube', 'bs-w1', 'bs-w2', 'bs-review'];

type Setup = {
  env: Record<string, string>;
  cwd: string;
  names: Record<string, string>;
  paths: ReturnType<typeof loopPaths>;
};

/** Backlog `acme` mit Remote, Rollen-Agents und Sync-Modus `manual`; ohne `config.jsonc`. */
async function setup(): Promise<Setup> {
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
  const s = { env, cwd, names, paths: loopPaths(resolveHomes(env, cwd), 'acme') };
  const manual = await cli(['config', 'set', 'backlogs.acme.sync.mode', 'manual'], s);
  expect(manual.code).toBe(0);
  for (const role of ROLES) expect((await cli(['user', 'create-agent', role], s)).code).toBe(0);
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

test('tick runs once; log lists the start that follows the claim and fails without a runtime', async () => {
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
  expect(rows).toContainEqual([
    '<ts>',
    'start_phase',
    '3.2',
    'failed',
    "No runtime available for harness 'fake'",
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
