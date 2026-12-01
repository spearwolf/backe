import { chmod, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { tempDir } from '../../test/helpers/backlog.ts';
import { catchErrAsync } from '../../test/helpers/catch.ts';
import { gitInit } from '../../test/helpers/context.ts';
import {
  rawCommit,
  revParse,
  type TestBacklog,
  testBacklog,
  testKey,
} from '../../test/helpers/git.ts';
import { setIdentity } from '../context/registry.ts';
import type { ResolvedContext } from '../context/resolve.ts';
import { readUserConfig, updateUserConfig, userConfigPath } from '../context/user-config.ts';
import { BackeError } from '../core/errors.ts';
import { git } from '../git/exec.ts';
import { setLocale } from '../i18n/locale.ts';
import { declareProps } from '../services/props-declare.ts';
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
  type HarnessCandidate,
  loopRoles,
  missingRepos,
  runSetup,
  type SetupAsk,
  type SetupStep,
} from './setup.ts';
import { installSkill, LOOP_SKILLS, skillStatus } from './skills.ts';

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

/** User-Config als Text und die Dateien unter `keys/`: was die Einrichtung auf dem Host schreibt. */
async function hostState(): Promise<{ userConfig: string; keys: string[] }> {
  let keys: string[] = [];
  try {
    keys = (await readdir(join(b.homes.backeHome, 'keys'), { recursive: true })).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return { userConfig: await readFile(userConfigPath(b.homes.backeHome), 'utf8'), keys };
}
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
  // Rückfragen laufen nur über das Backlog (`backstube.md §3.31`): die Einrichtung schreibt `questions` nicht.
  expect(config.questions).toEqual({ via: 'backlog', as: 'bs-ask' });
  expect(await readFile(configFile(), 'utf8')).not.toMatch(/questions|remote-control/);
  expect(config.harnesses['claude-acp']).toEqual({ runtime: 'acp', command: ACP, mode: 'default' });
  expect(config.notify).toEqual({ command: NTFY });
  expect(config.repos.webapp).toMatchObject({
    verify: ['pnpm run lint', 'pnpm run test'],
    prepare: { run: ['pnpm install --frozen-lockfile'], when_changed: ['pnpm-lock.yaml'] },
    local_files: [],
  });

  // Erst alle Fragen, dann die Writes: Ein Abbruch bei einer Frage hinterlässt nichts.
  expect(steps.map((x) => [x.step, x.status])).toEqual([
    ['repos', 'done'],
    ['harness', 'done'],
    // Ein von Hand genanntes Kommando bringt kein Skill-Verzeichnis mit.
    ['skills', 'warn'],
    ['notify', 'done'],
    ...ROLES.map(() => ['identities', 'done']),
    ['props', 'done'],
    // Ohne Remote bleibt der Push der Einrichtung aus.
    ['push', 'skipped'],
    ['config', 'done'],
  ]);
  expect(reported).toEqual(steps);
  expect(byStep(steps, 'skills')[0]?.detail).toContain('harnesses.claude-acp.skills_dir');
  expect(ask.confirm).not.toHaveBeenCalled();
});

describe('skills', () => {
  const claude = HARNESS_CANDIDATES[0] as HarnessCandidate;
  const skillsDir = () => join(b.homes.home, '.claude', 'skills');
  /** Erfragt das Kommando des Kandidaten; `confirm` antwortet immer `answer`. */
  const withClaude = (answer = true) => {
    const confirm = vi.fn<SetupAsk['confirm']>(async () => answer);
    const harnessCommand = vi.fn<SetupAsk['harnessCommand']>(async () => [...claude.command]);
    return { confirm, ask: fakeAsk({ harnessCommand, confirm }) };
  };

  test('the Claude Code adapter gets session_meta and skills_dir, missing skills are installed after confirmation', async () => {
    const { ask, confirm } = withClaude();
    const { config, steps } = await runSetup({ ctx, homes: b.homes, repos: [], ask });

    expect(config.harnesses['claude-acp']).toEqual({
      runtime: 'acp',
      command: claude.command,
      mode: 'default',
      session_meta: { claudeCode: { options: { settings: { remoteControlAtStartup: false } } } },
      skills_dir: '~/.claude/skills',
    });
    expect(confirm).toHaveBeenCalledOnce();
    expect(confirm.mock.calls[0]?.[0]).toContain(skillsDir());
    for (const name of LOOP_SKILLS) expect(await skillStatus(skillsDir(), name)).toBe('ok');
    expect(byStep(steps, 'skills')).toEqual([expect.objectContaining({ status: 'done' })]);
    // Die Skills kommen nach dem Harness und vor den Meldungen (backstube.md §2.3.2, Punkt 4).
    const order = steps.map((s) => s.step);
    expect(order.indexOf('skills')).toBe(order.indexOf('harness') + 1);
    expect(order.indexOf('notify')).toBe(order.indexOf('skills') + 1);
  });

  test('declined, nothing is installed and the step warns with the doctor hint', async () => {
    const { ask, confirm } = withClaude(false);
    const { config, steps } = await runSetup({ ctx, homes: b.homes, repos: [], ask });

    expect(confirm).toHaveBeenCalledOnce();
    expect(config.harnesses['claude-acp']?.skills_dir).toBe('~/.claude/skills');
    for (const name of LOOP_SKILLS) expect(await skillStatus(skillsDir(), name)).toBe('missing');
    const [step] = byStep(steps, 'skills');
    expect(step?.status).toBe('warn');
    expect(step?.detail).toContain('backe loop doctor --fix');
  });

  test('setup offers the intake skill with the others (backstube.md §2.5.4, §2.14)', async () => {
    for (const name of LOOP_SKILLS.filter((n) => n !== 'backstube-intake')) {
      await installSkill(skillsDir(), name);
    }
    const { ask, confirm } = withClaude();
    await runSetup({ ctx, homes: b.homes, repos: [], ask });

    expect(confirm).toHaveBeenCalledOnce();
    expect(confirm.mock.calls[0]?.[0]).toContain('backstube-intake');
    expect(await skillStatus(skillsDir(), 'backstube-intake')).toBe('ok');
  });

  test('current skills are skipped without a question', async () => {
    for (const name of LOOP_SKILLS) await installSkill(skillsDir(), name);
    const { ask, confirm } = withClaude();
    const { steps } = await runSetup({ ctx, homes: b.homes, repos: [], ask });

    expect(confirm).not.toHaveBeenCalled();
    expect(byStep(steps, 'skills')).toEqual([expect.objectContaining({ status: 'skipped' })]);
  });

  test('an outdated skill is replaced after confirmation', async () => {
    const [name] = LOOP_SKILLS as [string];
    await mkdir(join(skillsDir(), name), { recursive: true });
    await writeFile(join(skillsDir(), name, 'SKILL.md'), 'old\n');
    const { ask, confirm } = withClaude();
    await runSetup({ ctx, homes: b.homes, repos: [], ask });

    expect(confirm).toHaveBeenCalledOnce();
    // Ein Hand-Edit ginge verloren: Die Frage sagt »ersetzen«, nicht »installieren«.
    expect(confirm.mock.calls[0]?.[0]).toContain(`${name} in ${skillsDir()} ersetzen?`);
    expect(await skillStatus(skillsDir(), name)).toBe('ok');
  });

  test('English texts come from the catalog', async () => {
    setLocale('en');
    try {
      const { ask, confirm } = withClaude(false);
      const { steps } = await runSetup({ ctx, homes: b.homes, repos: [], ask });
      expect(confirm.mock.calls[0]?.[0]).toMatch(/^Install /);
      expect(byStep(steps, 'skills')[0]?.detail).toMatch(/^Not installed/);
    } finally {
      setLocale('de');
    }
  });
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
  const host = await hostState();
  const ask = fakeAsk();

  const err = await catchErrAsync(() => runSetup({ ctx, homes: b.homes, repos: [], ask }));

  expect(err.code).toBe('conflict');
  expect(err.message).toBe(m.roleWithoutIdentity('bs-review'));
  expect(err.hint).toContain('identities.acme.bs-review');
  expect(await revParse(b.root, 'HEAD')).toBe(head);
  expect((await loadSnapshot(b.root)).users.has('backstube')).toBe(false);
  expect(await readLoopConfig(configFile())).toBeUndefined();
  expect(await hostState()).toEqual(host);
  expect(ask.harnessCommand).not.toHaveBeenCalled();
});

test('a role with an identity here that is no backlog user aborts before anything is written', async () => {
  const stray = await testKey('stray');
  await setIdentity(b.homes, 'acme', 'bs-w2', stray.priv);
  const head = await revParse(b.root, 'HEAD');
  const host = await hostState();
  const ask = fakeAsk();

  const err = await catchErrAsync(() => runSetup({ ctx, homes: b.homes, repos: [], ask }));

  expect(err.code).toBe('conflict');
  expect(err.message).toBe(m.identityWithoutUser('bs-w2'));
  expect(err.hint).toBe(m.identityWithoutUserHint('acme', 'bs-w2', 'spw'));
  expect(err.hint).toContain('identities.acme.bs-w2');
  expect(await revParse(b.root, 'HEAD')).toBe(head);
  expect((await loadSnapshot(b.root)).users.has('backstube')).toBe(false);
  expect(await readLoopConfig(configFile())).toBeUndefined();
  expect(await hostState()).toEqual(host);
  expect(ask.harnessCommand).not.toHaveBeenCalled();
});

test('a run aborted in the middle of the identities creates only the missing ones on the next run', async () => {
  // Ein Key-File am Platz von bs-w2 lässt dessen Anlage scheitern, nachdem backstube und bs-w1
  // schon angelegt sind.
  const blocker = join(b.homes.backeHome, 'keys', 'acme', 'bs-w2');
  await mkdir(join(blocker, '..'), { recursive: true });
  await writeFile(blocker, '');
  const err = await catchErrAsync(() =>
    runSetup({ ctx, homes: b.homes, repos: [], ask: fakeAsk() }),
  );
  expect(err.code).toBe('conflict');
  const half = await loadSnapshot(b.root);
  expect(ROLES.filter((role) => half.users.has(role))).toEqual(['backstube', 'bs-w1']);
  expect(await readLoopConfig(configFile())).toBeUndefined();
  await rm(blocker);

  const { steps } = await runSetup({ ctx, homes: b.homes, repos: [], ask: fakeAsk() });

  expect(byStep(steps, 'identities').map((x) => [x.status, x.detail])).toEqual([
    ['skipped', m.identityExists('backstube')],
    ['skipped', m.identityExists('bs-w1')],
    ['done', m.identityCreated('bs-w2', 'spw')],
    ['done', m.identityCreated('bs-review', 'spw')],
    ['done', m.identityCreated('bs-ask', 'spw')],
  ]);
  const s = await loadSnapshot(b.root);
  for (const role of ROLES) expect(s.users.has(role)).toBe(true);
  const identities = (await readUserConfig(b.homes.backeHome)).identities?.acme ?? {};
  expect(Object.keys(identities).sort()).toEqual([...ROLES, 'spw'].sort());
  expect(s.config.props).toEqual(BACKSTUBE_PROPS);
  expect(await readLoopConfig(configFile())).toBeDefined();
});

test('an abort at a question leaves the backlog untouched; the next run sets everything up', async () => {
  const head = await revParse(b.root, 'HEAD');
  const failing = fakeAsk({
    notifyCommand: vi.fn<SetupAsk['notifyCommand']>(async () => {
      throw new Error('aborted');
    }),
  });
  await expect(runSetup({ ctx, homes: b.homes, repos: [], ask: failing })).rejects.toThrow(
    'aborted',
  );
  expect(await revParse(b.root, 'HEAD')).toBe(head);
  expect((await loadSnapshot(b.root)).users.has('backstube')).toBe(false);
  expect((await readUserConfig(b.homes.backeHome)).identities?.acme?.backstube).toBeUndefined();
  expect(await readLoopConfig(configFile())).toBeUndefined();

  const { steps } = await runSetup({ ctx, homes: b.homes, repos: [], ask: fakeAsk() });

  expect(byStep(steps, 'identities').map((x) => x.status)).toEqual(ROLES.map(() => 'done'));
  expect((await readLoopConfig(configFile()))?.notify).toEqual({ command: NTFY });
});

test('a user who is not an admin gets a warning; made admin, init declares the properties', async () => {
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
  expect(props?.detail).toContain('admins');
  expect(props?.detail).toContain('.backe/backlog.jsonc');
  expect(props?.detail).toContain('backe loop init');
  expect((await loadSnapshot(b.root)).config.props ?? {}).toEqual({});
  // `skills` warnt, weil das erfragte Kommando kein Skill-Verzeichnis mitbringt.
  expect(steps.filter((x) => x.status === 'warn').map((x) => x.step)).toEqual(['skills', 'props']);
  expect(await readLoopConfig(configFile())).toBeDefined();

  // Bob nimmt spw in `admins` auf; derselbe Mensch ruft `backe loop init` erneut auf.
  await rawCommit(b.root, {
    files: {
      [BACKLOG_CONFIG]: `${JSON.stringify({ ...backlogConfig, admins: ['bob', 'spw'] })}\n`,
    },
    key: bob,
    actor: 'bob',
    subject: 'admins',
  });
  const again = await runSetup({ ctx, homes: b.homes, repos: [], ask: fakeAsk() });

  expect(again.steps.map((x) => [x.step, x.status])).toEqual([
    ['props', 'done'],
    ['push', 'skipped'],
    ['config', 'skipped'],
  ]);
  expect((await loadSnapshot(b.root)).config.props).toEqual(BACKSTUBE_PROPS);
});

test('a property declared differently is a warning naming it; the other properties are declared', async () => {
  const other = { type: 'string', description: 'something else' } as const;
  await declareProps(ctx, { 'backstube.skip': other });

  const { steps } = await runSetup({ ctx, homes: b.homes, repos: [], ask: fakeAsk() });

  expect(byStep(steps, 'props').map((x) => x.status)).toEqual(['warn', 'done']);
  expect(byStep(steps, 'props')[0]?.detail).toContain('backstube.skip');
  const declared = (await loadSnapshot(b.root)).config.props;
  expect(declared['backstube.skip']).toEqual(other);
  expect(declared).toEqual({ ...BACKSTUBE_PROPS, 'backstube.skip': other });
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
    ['props', 'skipped'],
    ['config', 'done'],
  ]);
  expect(config.repos.api?.verify).toEqual(['make test']);
  expect(config.repos.webapp?.verify).toEqual(['pnpm run lint', 'pnpm run test']);
});

test('with a config in place and nothing missing nothing is written', async () => {
  await runSetup({ ctx, homes: b.homes, repos: [], ask: fakeAsk() });
  const before = await readFile(configFile(), 'utf8');

  const { config, steps } = await runSetup({ ctx, homes: b.homes, repos: [], ask: fakeAsk() });

  expect(steps.map((x) => [x.step, x.status])).toEqual([
    ['props', 'skipped'],
    ['config', 'skipped'],
  ]);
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

test('no notify command leaves notify out', async () => {
  const quiet = fakeAsk({ notifyCommand: vi.fn<SetupAsk['notifyCommand']>(async () => undefined) });
  const { config, steps } = await runSetup({ ctx, homes: b.homes, repos: [], ask: quiet });
  expect(config.notify).toBeUndefined();
  expect(byStep(steps, 'notify').map((x) => x.status)).toEqual(['skipped']);
});

test('an empty harness command is rejected before anything is written', async () => {
  const empty = fakeAsk({ harnessCommand: vi.fn<SetupAsk['harnessCommand']>(async () => []) });
  const head = await revParse(b.root, 'HEAD');
  const err = await catchErrAsync(() => runSetup({ ctx, homes: b.homes, repos: [], ask: empty }));
  expect(err.code).toBe('validation');
  expect(await revParse(b.root, 'HEAD')).toBe(head);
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
    expect(steps.slice(-2).map((x) => [x.step, x.status, x.detail])).toEqual([
      ['push', 'done', m.setupPushed],
      ['config', 'done', expect.any(String)],
    ]);
  });

  test('with a config in place, unpushed commits are pushed although nothing is written', async () => {
    b = await testBacklog({ remote: true });
    await updateUserConfig(b.homes.backeHome, () => [
      { path: ['backlogs', 'acme', 'sync', 'mode'], value: 'manual' },
    ]);
    ctx = await b.context();
    await runSetup({ ctx, homes: b.homes, repos: [], ask: fakeAsk(), sync: noSpawn });
    await executeWrite(ctx, { kind: 'op', op: { op: 'issue.create', title: 'A' } });
    const head = await revParse(b.root, 'HEAD');
    expect(await remoteHead(b.remote as string)).not.toBe(head);

    const { steps } = await runSetup({
      ctx,
      homes: b.homes,
      repos: [],
      ask: fakeAsk(),
      sync: noSpawn,
    });

    expect(await remoteHead(b.remote as string)).toBe(head);
    expect(steps.map((x) => [x.step, x.status])).toEqual([
      ['props', 'skipped'],
      ['push', 'done'],
      ['config', 'skipped'],
    ]);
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

  test('a run aborted after the identities pushes them on the next run without new commits', async () => {
    b = await testBacklog({ remote: true });
    ctx = await b.context();
    const remote = b.remote as string;
    await rename(remote, `${remote}.away`);
    await expect(
      runSetup({ ctx, homes: b.homes, repos: [], ask: fakeAsk(), sync: noSpawn }),
    ).rejects.toBeInstanceOf(BackeError);
    expect((await loadSnapshot(b.root)).users.has('backstube')).toBe(true);
    expect(await readLoopConfig(configFile())).toBeUndefined();
    await rename(`${remote}.away`, remote);
    const head = await revParse(b.root, 'HEAD');

    const { steps } = await runSetup({
      ctx,
      homes: b.homes,
      repos: [],
      ask: fakeAsk(),
      sync: noSpawn,
    });

    expect(await revParse(b.root, 'HEAD')).toBe(head);
    expect(await remoteHead(remote)).toBe(head);
    expect(byStep(steps, 'identities').map((x) => x.status)).toEqual(ROLES.map(() => 'skipped'));
    expect(steps.slice(-2).map((x) => [x.step, x.status])).toEqual([
      ['push', 'done'],
      ['config', 'done'],
    ]);
  });

  test('a push whose round shelves a setup commit as a conflict aborts before the config', async () => {
    b = await testBacklog({ remote: true });
    ctx = await b.context();
    const remote = b.remote as string;
    // Ein anderer Host hat `backstube` schon angelegt und gepusht; dieser Host weiß davon nichts.
    const before = await revParse(b.root, 'HEAD');
    await executeWrite(ctx, {
      kind: 'op',
      op: {
        op: 'user.add',
        handle: 'backstube',
        name: 'backstube',
        kind: 'agent',
        operator: 'spw',
        keys: [(await testKey('other-host')).line],
      },
    });
    await git(['push', '-q', remote, 'HEAD:refs/heads/main'], { cwd: b.root });
    await git(['reset', '-q', '--hard', before], { cwd: b.root });
    ctx = await b.context();

    const err = await catchErrAsync(() =>
      runSetup({ ctx, homes: b.homes, repos: [], ask: fakeAsk(), sync: noSpawn }),
    );

    expect(err.code).toBe('sync');
    expect(err.message).toBe(m.setupNotPushed(1));
    expect(err.hint).toContain('backe sync status');
    expect(await readLoopConfig(configFile())).toBeUndefined();
  });

  test('commits the remote already has are no failure: the round pushes nothing and the setup goes on', async () => {
    b = await testBacklog({ remote: true });
    ctx = await b.context();
    const remote = b.remote as string;
    await runSetup({ ctx, homes: b.homes, repos: [], ask: fakeAsk(), sync: noSpawn });
    await rm(configFile());
    // Per URL gepusht: Der Remote-Tracking-Ref und `upstream` bleiben zurück, gezählt wird 1.
    await executeWrite(ctx, { kind: 'op', op: { op: 'issue.create', title: 'A' } });
    await git(['push', '-q', remote, 'HEAD:refs/heads/main'], { cwd: b.root });

    const { steps } = await runSetup({
      ctx,
      homes: b.homes,
      repos: [],
      ask: fakeAsk(),
      sync: noSpawn,
    });

    expect(steps.slice(-2).map((x) => [x.step, x.status, x.detail])).toEqual([
      ['push', 'skipped', m.setupOnRemote],
      ['config', 'done', expect.any(String)],
    ]);
  });

  test('without a remote the commits stay local and the step says so', async () => {
    const { steps } = await runSetup({ ctx, homes: b.homes, repos: [], ask: fakeAsk() });
    expect(byStep(steps, 'push').map((x) => [x.status, x.detail])).toEqual([
      ['skipped', m.setupNoRemote],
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

    expect(byStep(steps, 'push')).toEqual([]);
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

    const fake = { command: ['fake-acp', '--stdio'], skillsDir: '~/.fake/skills' };
    expect(await findHarness(env, [{ command: ['nope'] }, fake])).toEqual(fake);
    expect(await findHarness(env, [{ command: ['nope'] }])).toBeUndefined();
    expect(HARNESS_CANDIDATES).toEqual([
      {
        command: [
          'npx',
          '--yes',
          '--package',
          '@agentclientprotocol/claude-agent-acp@0.113.0',
          '--',
          'env',
          '-u',
          'npm_config_package',
          'claude-agent-acp',
        ],
        supersedes: [['npx', '--yes', '@agentclientprotocol/claude-agent-acp@0.113.0']],
        sessionMeta: { claudeCode: { options: { settings: { remoteControlAtStartup: false } } } },
        skillsDir: '~/.claude/skills',
      },
    ]);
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
