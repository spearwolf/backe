import { execFileSync } from 'node:child_process';
import { chmod, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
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
import * as resolveModule from '../context/resolve.ts';
import { readUserConfig, updateUserConfig, userConfigPath } from '../context/user-config.ts';
import { setLocale } from '../i18n/locale.ts';
import { declareProps } from '../services/props-declare.ts';
import { addRepo } from '../services/repos.ts';
import { executeWrite } from '../services/write.ts';
import { BACKLOG_CONFIG } from '../store/layout.ts';
import { loadSnapshot } from '../store/snapshot.ts';
import { type LoopConfig, LoopConfigSchema, readLoopConfig } from './config.ts';
import { updateLoopConfig } from './config-write.ts';
import type { ContextRepo } from './context-repo.ts';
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
  setupPending,
} from './setup.ts';
import { installSkill, LOOP_SKILLS, skillStatus } from './skills.ts';

const ROLES = ['backstube', 'bs-w1', 'bs-w2', 'bs-review', 'bs-ask', 'bs-triage'];
const ACP = ['claude-code-acp'];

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
    { path: ['backlogs', b.name, 'repos', name], value: dir },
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

test('a fresh backlog gets roles, properties, repos and harness in one config; notify is not asked', async () => {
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
  expect(config.notify).toBeUndefined();
  expect(config.triage_harness).toBeUndefined();
  expect(Object.keys(config.harnesses)).toEqual(['claude-acp']);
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
    // Ohne `opencode` auf dem PATH läuft die Triage auf `harness` (`backstube.md §2.3.2`).
    ['triage', 'skipped'],
    ['notify', 'skipped'],
    ...ROLES.map(() => ['identities', 'done']),
    ['props', 'done'],
    ['config', 'done'],
  ]);
  expect(reported).toEqual(steps);
  expect(byStep(steps, 'skills')[0]?.detail).toContain('harnesses.claude-acp.skills_dir');
  expect(byStep(steps, 'notify')[0]?.detail).toContain('notify.command');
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

  test('the Claude Code adapter gets session_meta and skills_dir, missing skills are installed without a question', async () => {
    const { ask, confirm } = withClaude();
    const { config, steps } = await runSetup({ ctx, homes: b.homes, repos: [], ask });

    expect(config.harnesses['claude-acp']).toEqual({
      runtime: 'acp',
      command: claude.command,
      // Ohne Permission-Anfragen, die feste Sperrliste kommt als Hook (backstube.md §3.32).
      mode: 'auto',
      session_meta: { claudeCode: { options: { settings: { remoteControlAtStartup: false } } } },
      skills_dir: '~/.claude/skills',
    });
    expect(confirm).not.toHaveBeenCalled();
    for (const name of LOOP_SKILLS) expect(await skillStatus(skillsDir(), name)).toBe('ok');
    expect(byStep(steps, 'skills')).toEqual([expect.objectContaining({ status: 'done' })]);
    // Skills und Triage kommen nach dem Harness und vor den Meldungen (backstube.md §2.3.2, Punkt 4).
    const order = steps.map((s) => s.step);
    expect(order.indexOf('skills')).toBe(order.indexOf('harness') + 1);
    expect(order.indexOf('triage')).toBe(order.indexOf('skills') + 1);
    expect(order.indexOf('notify')).toBe(order.indexOf('triage') + 1);
  });

  test('a declined replacement changes nothing and the step warns with the doctor hint', async () => {
    const [name] = LOOP_SKILLS as [string];
    await mkdir(join(skillsDir(), name), { recursive: true });
    await writeFile(join(skillsDir(), name, 'SKILL.md'), 'old\n');
    const { ask, confirm } = withClaude(false);
    const { config, steps } = await runSetup({ ctx, homes: b.homes, repos: [], ask });

    expect(confirm).toHaveBeenCalledOnce();
    expect(config.harnesses['claude-acp']?.skills_dir).toBe('~/.claude/skills');
    expect(await readFile(join(skillsDir(), name, 'SKILL.md'), 'utf8')).toBe('old\n');
    expect(await skillStatus(skillsDir(), LOOP_SKILLS[1] as string)).toBe('missing');
    const [step] = byStep(steps, 'skills');
    expect(step?.status).toBe('warn');
    expect(step?.detail).toContain('backe loop doctor --fix');
  });

  test('setup installs the intake skill with the others (backstube.md §2.5.4, §2.14)', async () => {
    for (const name of LOOP_SKILLS.filter((n) => n !== 'backstube-intake')) {
      await installSkill(skillsDir(), name);
    }
    const { ask, confirm } = withClaude();
    await runSetup({ ctx, homes: b.homes, repos: [], ask });

    expect(confirm).not.toHaveBeenCalled();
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
      const [name] = LOOP_SKILLS as [string];
      await mkdir(join(skillsDir(), name), { recursive: true });
      await writeFile(join(skillsDir(), name, 'SKILL.md'), 'old\n');
      const { ask, confirm } = withClaude(false);
      const { steps } = await runSetup({ ctx, homes: b.homes, repos: [], ask });
      expect(confirm.mock.calls[0]?.[0]).toMatch(/^Replace /);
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
    ['done', m.identityCreated('bs-triage', 'spw')],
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
    harnessCommand: vi.fn<SetupAsk['harnessCommand']>(async () => {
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
  expect((await readLoopConfig(configFile()))?.harnesses['claude-acp']?.command).toEqual(ACP);
});

describe('the repo of the context (backstube.md §2.3.2, item 3)', () => {
  const URL = 'git@github.com:acme/webapp.git';
  const CANONICAL = 'github.com/acme/webapp';

  /** Ein Clone, von dem das Backlog und die User-Config nichts wissen. */
  async function unknownClone(files: Record<string, string> = {}): Promise<ContextRepo> {
    const path = join(b.homes.home, 'code', 'webapp');
    await gitInit(path);
    for (const [rel, content] of Object.entries(files)) await writeFile(join(path, rel), content);
    return {
      name: 'webapp',
      canonical: CANONICAL,
      defaultRef: 'main',
      register: URL,
      path,
      locate: true,
    };
  }

  test('an unregistered clone is detected from its path, then registered and entered as local path', async () => {
    const contextRepo = await unknownClone(NODE_REPO);
    const ask = fakeAsk();

    const { config, steps } = await runSetup({
      ctx,
      homes: b.homes,
      repos: ['webapp'],
      contextRepo,
      ask,
    });

    expect((await loadSnapshot(b.root)).repos.get('webapp')?.data).toEqual({
      url: URL,
      default_ref: 'main',
    });
    expect((await readUserConfig(b.homes.backeHome)).backlogs?.[b.name]?.repos).toEqual({
      webapp: contextRepo.path,
    });
    expect(config.repos.webapp?.verify).toEqual(['pnpm run lint', 'pnpm run test']);
    expect(ask.verify).not.toHaveBeenCalled();
    // Erst die Fragen, dann die Writes: Registrierung und Pfad stehen bei Identitäten und Properties.
    expect(steps.map((x) => [x.step, x.status]).slice(0, 7)).toEqual([
      ['repos', 'done'],
      ['harness', 'done'],
      ['skills', 'warn'],
      ['triage', 'skipped'],
      ['notify', 'skipped'],
      ['repos', 'done'],
      ['repos', 'done'],
    ]);
    expect(byStep(steps, 'repos').map((x) => x.detail)).toEqual([
      m.repoDetected('webapp', 'pnpm run lint, pnpm run test'),
      m.repoRegistered('webapp', URL, 'main'),
      m.repoLocated('webapp', contextRepo.path as string),
    ]);
  });

  test('an abort at a question registers nothing and enters no path', async () => {
    const contextRepo = await unknownClone();
    const head = await revParse(b.root, 'HEAD');
    const failing = fakeAsk({
      harnessCommand: vi.fn<SetupAsk['harnessCommand']>(async () => {
        throw new Error('aborted');
      }),
    });

    await expect(
      runSetup({ ctx, homes: b.homes, repos: ['webapp'], contextRepo, ask: failing }),
    ).rejects.toThrow('aborted');

    expect(await revParse(b.root, 'HEAD')).toBe(head);
    expect((await readUserConfig(b.homes.backeHome)).backlogs?.[b.name]?.repos).toBeUndefined();
  });

  test('with a config in place a registered repo without a local path gets one; nothing is registered', async () => {
    await runSetup({ ctx, homes: b.homes, repos: [], ask: fakeAsk() });
    const { register: _, ...contextRepo } = await unknownClone(NODE_REPO);
    await addRepo(ctx, { url: URL, name: 'webapp', defaultRef: 'main' });
    const head = await revParse(b.root, 'HEAD');

    const { config, steps } = await runSetup({
      ctx,
      homes: b.homes,
      repos: ['webapp'],
      contextRepo,
      ask: fakeAsk(),
    });

    expect(await revParse(b.root, 'HEAD')).toBe(head);
    expect((await readUserConfig(b.homes.backeHome)).backlogs?.[b.name]?.repos).toEqual({
      webapp: contextRepo.path,
    });
    expect(config.repos.webapp?.verify).toEqual(['pnpm run lint', 'pnpm run test']);
    expect(byStep(steps, 'repos').map((x) => x.detail)).toEqual([
      m.repoDetected('webapp', 'pnpm run lint, pnpm run test'),
      m.repoLocated('webapp', contextRepo.path as string),
    ]);
  });

  test('an unregistered clone without a default branch is registered without default_ref', async () => {
    const { defaultRef: _, ...contextRepo } = await unknownClone();

    const { steps } = await runSetup({
      ctx,
      homes: b.homes,
      repos: ['webapp'],
      contextRepo,
      ask: fakeAsk(),
    });

    expect((await loadSnapshot(b.root)).repos.get('webapp')?.data).toEqual({ url: URL });
    expect(byStep(steps, 'repos').map((x) => x.detail)).toContain(
      m.repoRegistered('webapp', URL, undefined),
    );
  });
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
  expect(steps.map((x) => [x.step, x.status])).toEqual([
    ['repos', 'done'],
    ['props', 'skipped'],
    ['config', 'done'],
  ]);
  expect(config.repos.api?.verify).toEqual(['make test']);
  expect(config.repos.webapp?.verify).toEqual(['pnpm run lint', 'pnpm run test']);
});

test('a config that gained a role gets its identity and missing skills without a question', async () => {
  const claude = HARNESS_CANDIDATES[0] as HarnessCandidate;
  const skillsDir = join(b.homes.home, '.claude', 'skills');
  const harnessCommand = vi.fn<SetupAsk['harnessCommand']>(async () => [...claude.command]);
  await runSetup({ ctx, homes: b.homes, repos: [], ask: fakeAsk({ harnessCommand }) });
  // Wie eine Config von vor der Triage: eine Rolle ohne Identität, ihr Skill fehlt.
  await updateLoopConfig(configFile(), [{ path: ['triage'], value: 'bs-judge' }]);
  await rm(join(skillsDir, 'backstube-triage'), { recursive: true });
  ctx = await b.context();
  const ask = fakeAsk();

  const { steps } = await runSetup({ ctx, homes: b.homes, repos: [], ask });

  expect(ask.confirm).not.toHaveBeenCalled();
  expect(steps.map((x) => [x.step, x.status])).toEqual([
    ['identities', 'done'],
    ['skills', 'done'],
    ['props', 'skipped'],
    ['config', 'skipped'],
  ]);
  const known = (await readUserConfig(b.homes.backeHome)).identities?.acme ?? {};
  expect(known['bs-judge']).toBeDefined();
  expect((await loadSnapshot(b.root)).users.has('bs-judge')).toBe(true);
  expect(await skillStatus(skillsDir, 'backstube-triage')).toBe('ok');
  // Danach fehlt nichts mehr, was `start` nachholen müsste.
  ctx = await b.context();
  const cfg = (await readLoopConfig(configFile())) as LoopConfig;
  expect(await setupPending(ctx, b.homes, cfg, [], await loadSnapshot(b.root))).toBe(false);
});

test('setupPending names what start sets up with a config in place', async () => {
  await runSetup({ ctx, homes: b.homes, repos: [], ask: fakeAsk() });
  ctx = await b.context();
  const cfg = (await readLoopConfig(configFile())) as LoopConfig;
  const snap = () => loadSnapshot(b.root);
  expect(await setupPending(ctx, b.homes, cfg, [], await snap())).toBe(false);
  await localRepo('webapp');
  expect(await setupPending(ctx, b.homes, cfg, ['webapp'], await snap())).toBe(true);
  expect(await setupPending(ctx, b.homes, { ...cfg, triage: 'bs-judge' }, [], await snap())).toBe(
    true,
  );
  // Eine fehlende Property zählt nur mit props_strict: sonst bleibt sie frei.
  const unstrict = await snap();
  const withoutOne = { ...unstrict.config, props: {} };
  expect(await setupPending(ctx, b.homes, cfg, [], { ...unstrict, config: withoutOne })).toBe(
    false,
  );
  expect(
    await setupPending(ctx, b.homes, cfg, [], {
      ...unstrict,
      config: { ...withoutOne, props_strict: true },
    }),
  ).toBe(true);
});

test('setup re-resolves the context by the backlog name, never by a path', async () => {
  const spy = vi.spyOn(resolveModule, 'resolveContext');
  try {
    await runSetup({ ctx, homes: b.homes, repos: [], ask: fakeAsk() });
    expect(spy).toHaveBeenCalled();
    for (const [input] of spy.mock.calls) expect(input.flags.backlog).toBe('acme');
  } finally {
    spy.mockRestore();
  }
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

test('a desktop notifier on PATH becomes notify.command without a question (backstube.md §2.3.4)', async () => {
  const bin = await tempDir();
  await mkdir(bin, { recursive: true });
  const out = join(bin, 'shown');
  await writeFile(join(bin, 'notify-send'), `#!/bin/sh\nprintf '%s|' "$@" > '${out}'\n`);
  await chmod(join(bin, 'notify-send'), 0o755);
  ctx = { ...ctx, env: { ...ctx.env, PATH: [bin, '/usr/bin', '/bin'].join(delimiter) } };

  const { config, steps } = await runSetup({ ctx, homes: b.homes, repos: [], ask: fakeAsk() });

  const command = config.notify?.command ?? [];
  expect(byStep(steps, 'notify')).toEqual([expect.objectContaining({ status: 'done' })]);
  // Der Text kommt auf stdin (backstube.md §2.3.4); der Notifier bekommt ihn als ein Argument.
  const [program, ...args] = command as [string, ...string[]];
  execFileSync(program, args, { input: 'Zeile 1\n»Zeile« 2', env: { PATH: ctx.env.PATH } });
  expect(await readFile(out, 'utf8')).toBe('Backstube|Zeile 1\n»Zeile« 2|');
});

test('opencode on PATH becomes the triage harness without a question (backstube.md §2.3.2, §3.33)', async () => {
  const bin = await tempDir();
  await writeFile(join(bin, 'opencode'), '#!/bin/sh\n');
  await chmod(join(bin, 'opencode'), 0o755);
  ctx = { ...ctx, env: { ...ctx.env, PATH: bin } };
  const ask = fakeAsk();

  const { config, steps } = await runSetup({ ctx, homes: b.homes, repos: [], ask });

  expect(config.triage_harness).toBe('opencode-triage');
  const harness = config.harnesses['opencode-triage'];
  expect(harness).toMatchObject({
    runtime: 'acp',
    mode: 'plan',
    model: 'openrouter/moonshotai/kimi-k3.1-pro',
    skills_dir: '~/.claude/skills',
  });
  const [env, content, ...rest] = harness?.command ?? [];
  expect([env, ...rest]).toEqual(['env', 'opencode', 'acp']);
  const prefix = 'OPENCODE_CONFIG_CONTENT=';
  expect(content?.startsWith(prefix)).toBe(true);
  // Alles gesperrt außer Lesen, Suchen, Skills, dem Code-Tool für MCP und `backe`; die Shell fragt
  // die Allowlist (`backstube.md §3.33`).
  expect(JSON.parse(content?.slice(prefix.length) ?? '')).toEqual({
    permission: {
      '*': 'deny',
      read: 'allow',
      glob: 'allow',
      grep: 'allow',
      list: 'allow',
      skill: 'allow',
      execute: 'allow',
      'backe_*': 'allow',
      bash: 'ask',
    },
  });
  expect(byStep(steps, 'triage')).toEqual([
    expect.objectContaining({ status: 'done', detail: expect.stringContaining('opencode-triage') }),
  ]);
  expect(ask.confirm).not.toHaveBeenCalled();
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
        mode: 'auto',
        sessionMeta: { claudeCode: { options: { settings: { remoteControlAtStartup: false } } } },
        skillsDir: '~/.claude/skills',
      },
    ]);
    expect(await findHarness(env)).toBeUndefined();
  });
});

describe('loopRoles and missingRepos', () => {
  test('roles come from the config, triage by default and not with triage null (backstube.md §2.10.3)', () => {
    const cfg = LoopConfigSchema.parse({ human: 'spw' });
    expect(loopRoles(cfg)).toEqual(ROLES);
    expect(
      loopRoles({
        ...cfg,
        slots: ['bs-w1'],
        triage: 'bs-sort',
        questions: { via: 'backlog', as: 'q' },
      }),
    ).toEqual(['backstube', 'bs-w1', 'bs-review', 'q', 'bs-sort']);
    expect(loopRoles({ ...cfg, triage: null })).not.toContain('bs-triage');
  });

  test('missing repos keep their order and appear once', () => {
    const cfg = LoopConfigSchema.parse({ human: 'spw', repos: { webapp: {} } });
    expect(missingRepos(cfg, ['api', 'webapp', 'docs', 'api'])).toEqual(['api', 'docs']);
  });
});
