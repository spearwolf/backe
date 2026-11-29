import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { tempDir } from '../../test/helpers/backlog.ts';
import { catchErrAsync } from '../../test/helpers/catch.ts';
import { gitInit } from '../../test/helpers/context.ts';
import { revParse, type TestBacklog, testBacklog, testKey } from '../../test/helpers/git.ts';
import type { ResolvedContext } from '../context/resolve.ts';
import { readUserConfig, updateUserConfig } from '../context/user-config.ts';
import { BackeError } from '../core/errors.ts';
import { git } from '../git/exec.ts';
import { setLocale } from '../i18n/locale.ts';
import { addRepo } from '../services/repos.ts';
import { executeWrite } from '../services/write.ts';
import { BACKLOG_CONFIG } from '../store/layout.ts';
import { loadSnapshot } from '../store/snapshot.ts';
import { LoopConfigSchema, readLoopConfig } from './config.ts';
import { loopPaths } from './paths.ts';
import { BACKSTUBE_PROPS } from './props.ts';
import { m } from './setup.messages.ts';
import {
  findHarness,
  HARNESS_CANDIDATES,
  loopRoles,
  missingRepos,
  runSetup,
  type SetupAsk,
  type SetupStep,
} from './setup.ts';

const ROLES = ['backstube', 'bs-w1', 'bs-w2', 'bs-review', 'bs-ask'];
const ACP = ['claude-code-acp'];
const NTFY = ['ntfy', 'publish', 'backstube'];

let b: TestBacklog;
let ctx: ResolvedContext;

beforeEach(async () => {
  b = await testBacklog();
  ctx = await b.context();
});

function fakeAsk(over: Partial<SetupAsk> = {}) {
  return {
    verify: vi.fn<SetupAsk['verify']>(async () => []),
    harnessCommand: vi.fn<SetupAsk['harnessCommand']>(async () => ACP),
    notifyCommand: vi.fn<SetupAsk['notifyCommand']>(async () => NTFY),
    confirm: vi.fn<SetupAsk['confirm']>(async () => true),
    ...over,
  };
}

/** Registriert ein Repo im Backlog und legt einen lokalen Clone mit `files` an. */
async function localRepo(name: string, files: Record<string, string> = {}): Promise<string> {
  const url = `https://github.com/acme/${name}`;
  await addRepo(ctx, { url, name, defaultRef: 'main' });
  const dir = join(b.homes.home, 'code', name);
  await gitInit(dir);
  for (const [rel, content] of Object.entries(files)) await writeFile(join(dir, rel), content);
  await updateUserConfig(b.homes.backeHome, () => [
    { path: ['repos', `github.com/acme/${name}`], value: dir },
  ]);
  ctx = await b.context();
  return dir;
}

const NODE_REPO = {
  'package.json': JSON.stringify({ scripts: { lint: 'biome', test: 'vitest' } }),
  'pnpm-lock.yaml': '',
};

const configFile = () => loopPaths(b.homes, 'acme').config;
const byStep = (steps: SetupStep[], step: SetupStep['step']) =>
  steps.filter((s) => s.step === step);

test('a fresh backlog gets roles, properties, repos, harness and notify in one config', async () => {
  await localRepo('webapp', NODE_REPO);
  const ask = fakeAsk();
  const reported: SetupStep[] = [];

  const { config, steps } = await runSetup({
    ctx,
    homes: b.homes,
    repos: ['webapp'],
    ask,
    report: (s) => reported.push(s),
  });

  const s = await loadSnapshot(b.root);
  for (const role of ROLES) {
    expect(s.users.get(role)?.data).toMatchObject({ kind: 'agent', operator: 'spw' });
  }
  const identities = (await readUserConfig(b.homes.backeHome)).identities?.acme ?? {};
  expect(Object.keys(identities).sort()).toEqual([...ROLES, 'spw'].sort());
  expect(s.config.props).toEqual(BACKSTUBE_PROPS);
  expect(ask.verify).not.toHaveBeenCalled();
  expect(ask.harnessCommand).toHaveBeenCalledOnce();

  const written = await readLoopConfig(configFile());
  expect(written).toEqual(config);
  expect(config.human).toBe('spw');
  expect(config.harnesses['claude-acp']).toEqual({ runtime: 'acp', command: ACP });
  expect(config.notify).toEqual({ command: NTFY });
  expect(config.repos.webapp).toMatchObject({
    verify: ['pnpm run lint', 'pnpm run test'],
    prepare: { run: ['pnpm install --frozen-lockfile'], when_changed: ['pnpm-lock.yaml'] },
    local_files: [],
  });

  expect(steps.map((x) => [x.step, x.status])).toEqual([
    ...ROLES.map(() => ['identities', 'done']),
    ['props', 'done'],
    ['repos', 'done'],
    ['harness', 'done'],
    ['notify', 'done'],
    // Ohne Remote bleibt der Push der Einrichtung aus.
    ['props', 'skipped'],
    ['config', 'done'],
  ]);
  expect(reported).toEqual(steps);
});

test('an undetected verify is asked once per repo; an empty answer leaves it empty with a warning', async () => {
  await localRepo('webapp');
  await localRepo('api');
  const ask = fakeAsk({
    verify: vi.fn<SetupAsk['verify']>(async (repo) => (repo === 'api' ? ['make test'] : [])),
  });

  const { config, steps } = await runSetup({
    ctx,
    homes: b.homes,
    repos: ['webapp', 'api', 'webapp'],
    ask,
  });

  expect(ask.verify).toHaveBeenCalledTimes(2);
  expect(ask.verify).toHaveBeenCalledWith('webapp', { verify: [], local_files: [] });
  expect(ask.verify).toHaveBeenCalledWith('api', { verify: [], local_files: [] });
  expect(config.repos.webapp?.verify).toEqual([]);
  expect(config.repos.api?.verify).toEqual(['make test']);
  expect(byStep(steps, 'repos').map((x) => x.status)).toEqual(['warn', 'done']);
});

test('a role that is a backlog user without an identity here aborts before anything is written', async () => {
  const other = await testKey('other-host');
  await executeWrite(ctx, {
    kind: 'op',
    op: {
      op: 'user.add',
      handle: 'bs-review',
      name: 'bs-review',
      kind: 'agent',
      operator: 'spw',
      keys: [other.line],
    },
  });
  const head = await revParse(b.root, 'HEAD');
  const ask = fakeAsk();

  const err = await catchErrAsync(() => runSetup({ ctx, homes: b.homes, repos: [], ask }));

  expect(err.code).toBe('conflict');
  expect(err.message).toContain('bs-review');
  expect(err.hint).toContain('identities.acme.bs-review');
  expect(await revParse(b.root, 'HEAD')).toBe(head);
  expect((await loadSnapshot(b.root)).users.has('backstube')).toBe(false);
  expect(await readLoopConfig(configFile())).toBeUndefined();
  expect(ask.harnessCommand).not.toHaveBeenCalled();
});

test('a second run after an abort before the config skips identities and properties without a commit', async () => {
  const failing = fakeAsk({
    notifyCommand: vi.fn<SetupAsk['notifyCommand']>(async () => {
      throw new Error('aborted');
    }),
  });
  await expect(runSetup({ ctx, homes: b.homes, repos: [], ask: failing })).rejects.toThrow(
    'aborted',
  );
  expect(await readLoopConfig(configFile())).toBeUndefined();
  const head = await revParse(b.root, 'HEAD');

  // Derselbe, inzwischen veraltete Kontext: Die Einrichtung liest die Identitäten selbst nach.
  const { steps } = await runSetup({ ctx, homes: b.homes, repos: [], ask: fakeAsk() });

  expect(await revParse(b.root, 'HEAD')).toBe(head);
  expect(byStep(steps, 'identities').map((x) => x.status)).toEqual(ROLES.map(() => 'skipped'));
  expect(byStep(steps, 'props').map((x) => x.status)).toEqual(['skipped']);
  expect((await readLoopConfig(configFile()))?.notify).toEqual({ command: NTFY });
});

test('a user who is not an admin gets a warning for the properties and the rest is set up', async () => {
  const bob = await testKey('bob');
  await executeWrite(ctx, {
    kind: 'op',
    op: { op: 'user.add', handle: 'bob', name: 'Bob', kind: 'human', keys: [bob.line] },
  });
  const file = join(b.root, BACKLOG_CONFIG);
  const backlogConfig = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
  await executeWrite(ctx, {
    kind: 'manual',
    subject: 'admins',
    changes: [
      {
        path: BACKLOG_CONFIG,
        content: `${JSON.stringify({ ...backlogConfig, admins: ['bob'] })}\n`,
      },
    ],
  });

  const { steps } = await runSetup({ ctx, homes: b.homes, repos: [], ask: fakeAsk() });

  const [props] = byStep(steps, 'props');
  expect(props?.status).toBe('warn');
  expect(props?.detail).toContain('spw');
  expect(props?.detail).toContain('(bob)');
  expect((await loadSnapshot(b.root)).config.props ?? {}).toEqual({});
  expect(steps.filter((x) => x.status === 'warn').map((x) => x.step)).toEqual(['props']);
  expect(await readLoopConfig(configFile())).toBeDefined();
});

test('with a config in place only the missing repos are detected and asked', async () => {
  await localRepo('webapp', NODE_REPO);
  await runSetup({ ctx, homes: b.homes, repos: ['webapp'], ask: fakeAsk() });
  await localRepo('api');
  const head = await revParse(b.root, 'HEAD');
  const ask = fakeAsk({ verify: vi.fn<SetupAsk['verify']>(async () => ['make test']) });

  const { config, steps } = await runSetup({
    ctx,
    homes: b.homes,
    repos: ['webapp', 'api'],
    ask,
  });

  expect(await revParse(b.root, 'HEAD')).toBe(head);
  expect(ask.verify).toHaveBeenCalledOnce();
  expect(ask.verify).toHaveBeenCalledWith('api', { verify: [], local_files: [] });
  expect(ask.harnessCommand).not.toHaveBeenCalled();
  expect(ask.notifyCommand).not.toHaveBeenCalled();
  expect(steps.map((x) => [x.step, x.status])).toEqual([
    ['repos', 'done'],
    ['config', 'done'],
  ]);
  expect(config.repos.api?.verify).toEqual(['make test']);
  expect(config.repos.webapp?.verify).toEqual(['pnpm run lint', 'pnpm run test']);
});

test('with a config in place and nothing missing nothing is written', async () => {
  await runSetup({ ctx, homes: b.homes, repos: [], ask: fakeAsk() });
  const before = await readFile(configFile(), 'utf8');

  const { config, steps } = await runSetup({ ctx, homes: b.homes, repos: [], ask: fakeAsk() });

  expect(steps.map((x) => [x.step, x.status])).toEqual([['config', 'skipped']]);
  expect(config.human).toBe('spw');
  expect(await readFile(configFile(), 'utf8')).toBe(before);
});

test('a repo without a local path is a warning naming backe repo scan and gets no entry', async () => {
  await addRepo(ctx, { url: 'https://github.com/acme/webapp', defaultRef: 'main' });
  ctx = await b.context();

  const { config, steps } = await runSetup({
    ctx,
    homes: b.homes,
    repos: ['webapp'],
    ask: fakeAsk(),
  });

  const [repo] = byStep(steps, 'repos');
  expect(repo?.status).toBe('warn');
  expect(repo?.detail).toContain('backe repo scan');
  expect(config.repos).toEqual({});
});

test('no notify command leaves notify out; an empty harness command is rejected', async () => {
  const quiet = fakeAsk({ notifyCommand: vi.fn<SetupAsk['notifyCommand']>(async () => undefined) });
  const { config, steps } = await runSetup({ ctx, homes: b.homes, repos: [], ask: quiet });
  expect(config.notify).toBeUndefined();
  expect(byStep(steps, 'notify').map((x) => x.status)).toEqual(['skipped']);

  b = await testBacklog();
  ctx = await b.context();
  const empty = fakeAsk({ harnessCommand: vi.fn<SetupAsk['harnessCommand']>(async () => []) });
  const err = await catchErrAsync(() => runSetup({ ctx, homes: b.homes, repos: [], ask: empty }));
  expect(err.code).toBe('validation');
  expect(await readLoopConfig(configFile())).toBeUndefined();
});

test('step details are available in English', async () => {
  setLocale('en');
  try {
    const { steps } = await runSetup({ ctx, homes: b.homes, repos: [], ask: fakeAsk() });
    expect(byStep(steps, 'identities')[0]?.detail).toContain('Created');
  } finally {
    setLocale('de');
  }
});

describe('push of the setup', () => {
  const noSpawn = { sleep: async () => {}, spawn: () => {} };
  /** Der Stand von `main` auf dem Remote. */
  const remoteHead = async (remote: string) =>
    (await git(['rev-parse', 'refs/heads/main'], { cwd: remote })).stdout.trim();

  test('identities and properties reach the remote before the config, also in sync mode manual', async () => {
    b = await testBacklog({ remote: true });
    await updateUserConfig(b.homes.backeHome, () => [
      { path: ['backlogs', 'acme', 'sync', 'mode'], value: 'manual' },
    ]);
    ctx = await b.context();

    const { steps } = await runSetup({
      ctx,
      homes: b.homes,
      repos: [],
      ask: fakeAsk(),
      sync: noSpawn,
    });

    expect(await remoteHead(b.remote as string)).toBe(await revParse(b.root, 'HEAD'));
    const pushed = steps.filter((x) => x.detail === m.setupPushed);
    expect(pushed.map((x) => [x.step, x.status])).toEqual([['props', 'done']]);
    expect(steps.at(-1)?.step).toBe('config');
    expect(steps.indexOf(pushed[0] as SetupStep)).toBe(steps.length - 2);
  });

  test('a failing push aborts the setup before the config', async () => {
    b = await testBacklog({ remote: true });
    ctx = await b.context();
    await rm(b.remote as string, { recursive: true, force: true });

    const err = await catchErrAsync(() =>
      runSetup({ ctx, homes: b.homes, repos: [], ask: fakeAsk(), sync: noSpawn }),
    );

    expect(err).toBeInstanceOf(BackeError);
    expect(await readLoopConfig(configFile())).toBeUndefined();
  });

  test('without a remote the commits stay local and the step says so', async () => {
    const { steps } = await runSetup({ ctx, homes: b.homes, repos: [], ask: fakeAsk() });
    expect(steps.filter((x) => x.detail === m.setupNoRemote).map((x) => x.status)).toEqual([
      'skipped',
    ]);
  });

  test('a setup that writes nothing to the backlog does not sync', async () => {
    b = await testBacklog({ remote: true });
    ctx = await b.context();
    await runSetup({ ctx, homes: b.homes, repos: [], ask: fakeAsk(), sync: noSpawn });
    await rm(configFile());
    // Ohne Remote scheiterte jede Runde: Ein zweiter Lauf, der nichts schreibt, versucht keine.
    await rm(b.remote as string, { recursive: true, force: true });

    const { steps } = await runSetup({
      ctx,
      homes: b.homes,
      repos: [],
      ask: fakeAsk(),
      sync: noSpawn,
    });

    expect(steps.filter((x) => x.detail === m.setupPushed)).toEqual([]);
    expect(await readLoopConfig(configFile())).toBeDefined();
  });
});

describe('findHarness', () => {
  test('takes the first candidate on PATH, without candidates it finds nothing', async () => {
    const bin = await tempDir();
    await mkdir(bin, { recursive: true });
    const exe = join(bin, 'fake-acp');
    await writeFile(exe, '#!/bin/sh\n');
    await chmod(exe, 0o755);
    const env = { PATH: [join(bin, 'missing'), bin].join(delimiter) };

    expect(await findHarness(env, [['nope'], ['fake-acp', '--stdio']])).toEqual([
      'fake-acp',
      '--stdio',
    ]);
    expect(await findHarness(env, [['nope']])).toBeUndefined();
    expect(HARNESS_CANDIDATES).toEqual([]);
    expect(await findHarness(env)).toBeUndefined();
  });
});

describe('loopRoles and missingRepos', () => {
  test('roles come from the config, triage only when set', () => {
    const cfg = LoopConfigSchema.parse({ human: 'spw' });
    expect(loopRoles(cfg)).toEqual(ROLES);
    expect(
      loopRoles({
        ...cfg,
        slots: ['bs-w1'],
        triage: 'bs-triage',
        questions: { via: 'backlog', as: 'q' },
      }),
    ).toEqual(['backstube', 'bs-w1', 'bs-review', 'q', 'bs-triage']);
  });

  test('missing repos keep their order and appear once', () => {
    const cfg = LoopConfigSchema.parse({ human: 'spw', repos: { webapp: {} } });
    expect(missingRepos(cfg, ['api', 'webapp', 'docs', 'api'])).toEqual(['api', 'docs']);
  });
});
