import { mkdir, rm, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { tempDir } from '../../test/helpers/backlog.ts';
import { catchErrAsync } from '../../test/helpers/catch.ts';
import { gitInit } from '../../test/helpers/context.ts';
import { type TestBacklog, testBacklog } from '../../test/helpers/git.ts';
import type { ResolvedContext } from '../context/resolve.ts';
import { updateUserConfig } from '../context/user-config.ts';
import type { PropDeclaration } from '../core/schemas.ts';
import { setLocale } from '../i18n/locale.ts';
import type { DoctorCheck } from '../services/doctor.ts';
import { doctorFailure } from '../services/doctor.ts';
import { declareProps } from '../services/props-declare.ts';
import { addRepo } from '../services/repos.ts';
import { LoopConfigSchema } from './config.ts';
import { openStateDb } from './db/open.ts';
import { SCHEMA_VERSION } from './db/schema.ts';
import { runLoopDoctor } from './doctor.ts';
import { loopPaths } from './paths.ts';
import { BACKSTUBE_PROPS } from './props.ts';
import { loopRoles } from './setup.ts';

const ROLES = loopRoles(LoopConfigSchema.parse({ human: 'spw' }));

type Json = Record<string, unknown>;

let b: TestBacklog;
let ctx: ResolvedContext;
let bin: string;
let repoDir: string;
/** Basis-Config, in der jeder Check `ok` meldet; Tests überschreiben einzelne Schlüssel. */
let config: Json;

const configFile = () => loopPaths(b.homes, 'acme').config;
const env = () => ({ ...b.env, PATH: bin });

async function writeConfig(over: Json = {}): Promise<void> {
  const file = configFile();
  await mkdir(join(file, '..'), { recursive: true });
  await writeFile(file, JSON.stringify({ ...config, ...over }));
}

async function exe(name: string): Promise<void> {
  await writeFile(join(bin, name), '#!/bin/sh\n', { mode: 0o755 });
}

async function run(): Promise<DoctorCheck[]> {
  ctx = await b.context();
  return runLoopDoctor({ ctx, homes: b.homes, env: env() });
}

const byId = (checks: DoctorCheck[], id: string): DoctorCheck[] =>
  checks.filter((c) => c.id === id);

async function one(id: string): Promise<DoctorCheck> {
  const found = byId(await run(), id);
  expect(found).toHaveLength(1);
  return found[0] as DoctorCheck;
}

beforeEach(async () => {
  b = await testBacklog();
  ctx = await b.context();
  bin = await tempDir();
  await exe('claude-acp-bin');
  await exe('notify-bin');
  await updateUserConfig(b.homes.backeHome, () =>
    ROLES.map((role) => ({ path: ['identities', 'acme', role], value: { key: b.key.priv } })),
  );
  await declareProps(ctx, BACKSTUBE_PROPS);
  const url = 'https://github.com/acme/webapp';
  await addRepo(ctx, { url, name: 'webapp', defaultRef: 'main' });
  repoDir = join(b.homes.home, 'code', 'webapp');
  await gitInit(repoDir);
  await writeFile(join(repoDir, 'CLAUDE.md'), '');
  await writeFile(join(repoDir, '.env'), '');
  await updateUserConfig(b.homes.backeHome, () => [
    { path: ['repos', 'github.com/acme/webapp'], value: repoDir },
  ]);
  config = {
    human: 'spw',
    harnesses: {
      'claude-acp': { runtime: 'acp', command: ['claude-acp-bin'], context: ['CLAUDE.md'] },
    },
    repos: { webapp: { local_files: ['.env'], verify: ['pnpm test'] } },
    notify: { command: ['notify-bin'] },
  };
  await writeConfig();
});

test('a complete setup reports ok for every check and no failure', async () => {
  const checks = await run();
  expect(checks.filter((c) => c.status !== 'ok')).toEqual([]);
  expect(checks.map((c) => c.id)).toEqual([
    'loop.config',
    'loop.identities',
    'loop.props',
    'loop.db',
    'loop.harness.claude-acp',
    'loop.repo.webapp.path',
    'loop.repo.webapp.local_files',
    'loop.repo.webapp.verify',
    'loop.repo.webapp.context',
    'loop.notify',
  ]);
  expect(doctorFailure(checks)).toBeUndefined();
});

describe('loop.config', () => {
  test('missing config fails with the hint to init and skips the config-bound checks', async () => {
    await rm(configFile());
    const checks = await run();
    expect(byId(checks, 'loop.config')).toEqual([
      expect.objectContaining({ status: 'fail', hint: 'backe loop init' }),
    ]);
    expect(checks.map((c) => c.id)).toEqual(['loop.config', 'loop.props', 'loop.db']);
  });

  test('an invalid config fails with the schema message', async () => {
    await writeConfig({ slots: [] });
    const c = await one('loop.config');
    expect(c.status).toBe('fail');
    expect(c.detail).toContain('slots');
  });
});

describe('loop.identities', () => {
  test('a role without identity fails and names the role', async () => {
    await updateUserConfig(b.homes.backeHome, () => [
      { path: ['identities', 'acme', 'bs-review'], value: undefined },
    ]);
    const c = await one('loop.identities');
    expect(c).toMatchObject({ status: 'fail' });
    expect(c.detail).toContain('bs-review');
    expect(c.detail).not.toContain('bs-w1');
  });

  test('a role whose key file is gone fails', async () => {
    await updateUserConfig(b.homes.backeHome, () => [
      { path: ['identities', 'acme', 'bs-ask'], value: { key: join(bin, 'gone.key') } },
    ]);
    const c = await one('loop.identities');
    expect(c.status).toBe('fail');
    expect(c.detail).toContain('gone.key');
  });

  test('triage counts as role only when set', async () => {
    await writeConfig({ triage: 'bs-triage' });
    const c = await one('loop.identities');
    expect(c.status).toBe('fail');
    expect(c.detail).toContain('bs-triage');
  });
});

describe('loop.props', () => {
  test('missing and differently declared properties warn and name their keys', async () => {
    b = await testBacklog();
    ctx = await b.context();
    await declareProps(ctx, {
      'backstube.workflow': BACKSTUBE_PROPS['backstube.workflow'] as PropDeclaration,
      'backstube.skip': { type: 'string', description: 'something else' },
    });
    const c = await one('loop.props');
    expect(c.status).toBe('warn');
    expect(c.detail).toContain('backstube.phase');
    expect(c.detail).toContain('backstube.skip');
    expect(c.detail).not.toContain('backstube.workflow');
    expect(c.hint).toContain('admins');
    expect(c.hint).toContain('.backe/backlog.jsonc');
    expect(c.hint).toContain('backe loop init');
  });
});

describe('loop.db', () => {
  const dbFile = () => loopPaths(b.homes, 'acme').stateDb;

  test('no state.db is ok and says it is created on start', async () => {
    const c = await one('loop.db');
    expect(c).toMatchObject({ status: 'ok' });
    expect(c.detail).toContain('Start');
  });

  test('a current schema is ok', async () => {
    openStateDb(dbFile()).db.close();
    const c = await one('loop.db');
    expect(c).toMatchObject({ status: 'ok', detail: `Schema-Version ${SCHEMA_VERSION}` });
  });

  test('a newer schema version fails', async () => {
    const { db } = openStateDb(dbFile());
    db.exec(`UPDATE kv SET value = '${SCHEMA_VERSION + 1}' WHERE key = 'schema_version'`);
    db.close();
    const c = await one('loop.db');
    expect(c.status).toBe('fail');
    expect(c.detail).toContain(String(SCHEMA_VERSION + 1));
  });

  test('a file that is no database fails', async () => {
    await mkdir(join(dbFile(), '..'), { recursive: true });
    await writeFile(dbFile(), 'not a database, not a database, not a database');
    expect((await one('loop.db')).status).toBe('fail');
  });
});

describe('loop.harness', () => {
  test('a command that is not on PATH fails', async () => {
    await rm(join(bin, 'claude-acp-bin'));
    const c = await one('loop.harness.claude-acp');
    expect(c).toMatchObject({ status: 'fail' });
    expect(c.detail).toContain('claude-acp-bin');
  });

  test('an absolute command is checked as a file', async () => {
    await writeConfig({
      harnesses: { 'claude-acp': { runtime: 'acp', command: [join(bin, 'claude-acp-bin')] } },
    });
    expect((await one('loop.harness.claude-acp')).status).toBe('ok');
    await rm(join(bin, 'claude-acp-bin'));
    expect((await one('loop.harness.claude-acp')).status).toBe('fail');
  });
});

describe('loop.repo', () => {
  test('a repo the backlog does not know fails on its path and skips the rest', async () => {
    await writeConfig({ repos: { ghost: { verify: ['x'] } } });
    const checks = await run();
    expect(byId(checks, 'loop.repo.ghost.path')).toEqual([
      expect.objectContaining({ status: 'fail' }),
    ]);
    expect(checks.filter((c) => c.id.startsWith('loop.repo.ghost.')).length).toBe(2);
    expect(byId(checks, 'loop.repo.ghost.verify')[0]?.status).toBe('ok');
  });

  test('a repo without a local path fails', async () => {
    await updateUserConfig(b.homes.backeHome, () => [
      { path: ['repos', 'github.com/acme/webapp'], value: undefined },
    ]);
    const checks = await run();
    expect(byId(checks, 'loop.repo.webapp.path')[0]?.status).toBe('fail');
    expect(byId(checks, 'loop.repo.webapp.local_files')).toEqual([]);
    expect(byId(checks, 'loop.repo.webapp.context')).toEqual([]);
  });

  test('a local file missing in the clone warns and names the file', async () => {
    await rm(join(repoDir, '.env'));
    const c = await one('loop.repo.webapp.local_files');
    expect(c.status).toBe('warn');
    expect(c.detail).toContain('.env');
  });

  test('an empty verify warns that auto-merge needs one', async () => {
    await writeConfig({ repos: { webapp: { local_files: ['.env'] } } });
    const c = await one('loop.repo.webapp.verify');
    expect(c).toMatchObject({ status: 'warn' });
    expect(c.detail).toContain('Auto-Merge');
  });

  test('missing context files of a harness warn; any one of them is enough', async () => {
    await writeConfig({
      harnesses: {
        'claude-acp': {
          runtime: 'acp',
          command: ['claude-acp-bin'],
          context: ['AGENTS.md', 'CLAUDE.md'],
        },
      },
    });
    expect((await one('loop.repo.webapp.context')).status).toBe('ok');
    await rm(join(repoDir, 'CLAUDE.md'));
    const c = await one('loop.repo.webapp.context');
    expect(c.status).toBe('warn');
    expect(c.detail).toContain('AGENTS.md');
  });

  test('harnesses without context files demand nothing', async () => {
    await writeConfig({
      harnesses: { 'claude-acp': { runtime: 'acp', command: ['claude-acp-bin'] } },
    });
    await rm(join(repoDir, 'CLAUDE.md'));
    expect((await one('loop.repo.webapp.context')).status).toBe('ok');
  });
});

describe('loop.notify', () => {
  test('no notify command warns', async () => {
    const { notify: _drop, ...rest } = config;
    config = rest;
    await writeConfig();
    expect(await one('loop.notify')).toMatchObject({ status: 'warn' });
  });

  test('a program missing on PATH fails', async () => {
    await rm(join(bin, 'notify-bin'));
    const c = await one('loop.notify');
    expect(c.status).toBe('fail');
    expect(c.detail).toContain('notify-bin');
  });
});

describe('--fix', () => {
  test('is refused as a usage error with a hint', async () => {
    const error = await catchErrAsync(() =>
      runLoopDoctor({ ctx, homes: b.homes, env: env(), fix: true }),
    );
    expect(error).toMatchObject({ code: 'usage' });
    expect((error as { hint?: string }).hint).toBeDefined();
  });
});

test('English texts come from the catalog', async () => {
  setLocale('en');
  try {
    await rm(configFile());
    const c = await one('loop.config');
    expect(c.detail).toContain('does not exist');
  } finally {
    setLocale('de');
  }
});

test('delimiter-joined PATH entries are all searched', async () => {
  const other = await tempDir();
  await rm(join(bin, 'notify-bin'));
  await writeFile(join(other, 'notify-bin'), '#!/bin/sh\n', { mode: 0o755 });
  ctx = await b.context();
  const checks = await runLoopDoctor({
    ctx,
    homes: b.homes,
    env: { ...b.env, PATH: [bin, other].join(delimiter) },
  });
  expect(byId(checks, 'loop.notify')[0]?.status).toBe('ok');
});
