import { existsSync, statSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { tempDir } from '../../test/helpers/backlog.ts';
import { catchErrAsync } from '../../test/helpers/catch.ts';
import { gitInit } from '../../test/helpers/context.ts';
import { bareRemote, type TestBacklog, testBacklog } from '../../test/helpers/git.ts';
import type { ResolvedContext } from '../context/resolve.ts';
import { updateUserConfig } from '../context/user-config.ts';
import type { PropDeclaration } from '../core/schemas.ts';
import { git } from '../git/exec.ts';
import { setLocale } from '../i18n/locale.ts';
import type { DoctorCheck } from '../services/doctor.ts';
import { doctorFailure } from '../services/doctor.ts';
import { declareProps } from '../services/props-declare.ts';
import { addRepo } from '../services/repos.ts';
import { executeWrite } from '../services/write.ts';
import { BACKLOG_CONFIG } from '../store/layout.ts';
import { LoopConfigSchema } from './config.ts';
import { openStateDb } from './db/open.ts';
import { SCHEMA_VERSION } from './db/schema.ts';
import { insertMergeJob, kvGet, kvSet } from './db/tables.ts';
import { m } from './doctor.messages.ts';
import { runLoopDoctor } from './doctor.ts';
import { mergeWorktreePath, resetMergeWorktree } from './merge/worktree.ts';
import { loopPaths } from './paths.ts';
import { BACKSTUBE_PROPS } from './props.ts';
import { HARNESS_CANDIDATES, loopRoles } from './setup.ts';
import { installSkill, LOOP_SKILLS, skillStatus } from './skills.ts';

const ROLES = loopRoles(LoopConfigSchema.parse({ human: 'spw' }));

type Json = Record<string, unknown>;

let b: TestBacklog;
let ctx: ResolvedContext;
let bin: string;
let repoDir: string;
/** Bare-Remote, auf den `insteadOf` die kanonische URL des Repos umbiegt: kein Netz. */
let remoteDir: string;
/** Basis-Config, in der jeder Check `ok` meldet; Tests überschreiben einzelne Schlüssel. */
let config: Json;

const IDENTITY = {
  GIT_AUTHOR_NAME: 'T',
  GIT_AUTHOR_EMAIL: 't@example.invalid',
  GIT_COMMITTER_NAME: 'T',
  GIT_COMMITTER_EMAIL: 't@example.invalid',
};
const g = async (...args: string[]): Promise<string> =>
  (await git(args, { cwd: repoDir, env: IDENTITY })).stdout.trim();
const mergeDir = () =>
  mergeWorktreePath(LoopConfigSchema.parse(config), loopPaths(b.homes, 'acme'), b.homes, 'webapp');

const configFile = () => loopPaths(b.homes, 'acme').config;
const skillsDir = () => join(b.homes.home, '.claude', 'skills');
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
  await addRepo(ctx, { url: 'https://github.com/acme/webapp', name: 'webapp', defaultRef: 'main' });
  repoDir = join(b.homes.home, 'code', 'webapp');
  await gitInit(repoDir);
  await g('checkout', '-q', '-b', 'main');
  await g('commit', '-q', '--allow-empty', '-m', 'init');
  const url = 'https://github.com/acme/webapp';
  remoteDir = await bareRemote();
  await g('remote', 'add', 'origin', url);
  await g('config', `url.${remoteDir}.insteadOf`, url);
  await g('push', '-q', 'origin', 'main');
  await writeFile(join(repoDir, 'CLAUDE.md'), '');
  await writeFile(join(repoDir, '.env'), '');
  await updateUserConfig(b.homes.backeHome, () => [
    { path: ['backlogs', b.name, 'repos', 'webapp'], value: repoDir },
  ]);
  config = {
    human: 'spw',
    harnesses: {
      'claude-acp': {
        runtime: 'acp',
        command: ['claude-acp-bin'],
        context: ['CLAUDE.md'],
        skills_dir: '~/.claude/skills',
      },
    },
    repos: { webapp: { local_files: ['.env'], verify: ['pnpm test'] } },
    notify: { command: ['notify-bin'] },
  };
  await writeConfig();
  await resetMergeWorktree({
    clone: repoDir,
    path: mergeDir(),
    baseSha: await g('rev-parse', 'HEAD'),
    keep: [],
  });
  for (const name of LOOP_SKILLS) await installSkill(skillsDir(), name);
});

test('a complete setup reports ok for every check and no failure', async () => {
  const checks = await run();
  expect(checks.filter((c) => c.status !== 'ok')).toEqual([]);
  expect(checks.map((c) => c.id)).toEqual([
    'loop.config',
    'loop.identities',
    'loop.format',
    'loop.props',
    'loop.db',
    'loop.harness.claude-acp',
    'loop.skills.claude-acp',
    'loop.repo.webapp.path',
    'loop.repo.webapp.local_files',
    'loop.repo.webapp.verify',
    'loop.repo.webapp.context',
    'loop.merge.worktree.webapp',
    'loop.merge.push.webapp',
    'loop.notify',
    // Ohne `state.db` genau eine Zeile zum Zustand (`backstube.md §2.15`).
    'loop.state',
  ]);
  expect(doctorFailure(checks)).toBeUndefined();
  // Rückfragen nur über das Backlog (`backstube.md §3.31`): keine Prüfung auf tmux oder Remote Control.
  expect(checks.map((c) => c.id).filter((id) => /tmux|remote|ask|question/i.test(id))).toEqual([]);
});

describe('loop.config', () => {
  test('missing config fails with the hint to init and skips the config-bound checks', async () => {
    await rm(configFile());
    const checks = await run();
    expect(byId(checks, 'loop.config')).toEqual([
      expect.objectContaining({ status: 'fail', hint: 'backe loop init' }),
    ]);
    expect(checks.map((c) => c.id)).toEqual([
      'loop.config',
      'loop.skipped',
      'loop.format',
      'loop.props',
      'loop.db',
    ]);
    expect(byId(checks, 'loop.skipped')).toEqual([
      { id: 'loop.skipped', status: 'warn', detail: m.skippedWithoutConfig },
    ]);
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

  test('the hint covers every failing role, not only the first', async () => {
    await updateUserConfig(b.homes.backeHome, () => [
      { path: ['identities', 'acme', 'bs-w1'], value: undefined },
      { path: ['identities', 'acme', 'bs-review'], value: undefined },
      { path: ['identities', 'acme', 'bs-ask'], value: { key: join(bin, 'gone.key') } },
    ]);
    const c = await one('loop.identities');
    expect(c.status).toBe('fail');
    expect(c.hint).toBe(
      `${m.identityMissingHint('acme', ['bs-w1', 'bs-review'])}; ${m.keyFileMissingHint('bs-ask')}`,
    );
    expect(c.hint).toContain('identities.acme.bs-w1.key');
    expect(c.hint).toContain('identities.acme.bs-review.key');
    expect(c.hint).toContain('bs-ask');
  });

  test('a role whose key file is gone fails', async () => {
    await updateUserConfig(b.homes.backeHome, () => [
      { path: ['identities', 'acme', 'bs-ask'], value: { key: join(bin, 'gone.key') } },
    ]);
    const c = await one('loop.identities');
    expect(c.status).toBe('fail');
    expect(c.detail).toContain('gone.key');
  });

  test('triage counts as role unless null', async () => {
    expect(ROLES).toContain('bs-triage');
    await writeConfig({ triage: 'bs-sort' });
    const c = await one('loop.identities');
    expect(c.status).toBe('fail');
    expect(c.detail).toContain('bs-sort');
  });
});

describe('loop.format (rueckfragen.md §2.11.6)', () => {
  test('a backlog of format 2 is ok', async () => {
    expect(await one('loop.format')).toEqual({
      id: 'loop.format',
      status: 'ok',
      detail: m.formatOk(2),
    });
  });

  test('a backlog of format 1 fails and names backe backlog migrate', async () => {
    const text = await readFile(join(b.root, BACKLOG_CONFIG), 'utf8');
    await executeWrite(ctx, {
      kind: 'manual',
      subject: 'format 1',
      changes: [{ path: BACKLOG_CONFIG, content: text.replace(/"version": \d+/, '"version": 1') }],
    });
    const c = await one('loop.format');
    expect(c).toEqual({
      id: 'loop.format',
      status: 'fail',
      detail: m.formatOld(1, 2),
      hint: 'backe backlog migrate',
    });
    expect(doctorFailure(await run())).toBeDefined();
  });
});

describe('loop.props', () => {
  const other: PropDeclaration = { type: 'string', description: 'something else' };

  /** `loop.props` für einen eigenen Backlog ohne Loop-Config, der nur `props` deklariert. */
  async function propsCheck(props: Record<string, PropDeclaration>): Promise<DoctorCheck> {
    const own = await testBacklog();
    const ownCtx = await own.context();
    await declareProps(ownCtx, props);
    const checks = await runLoopDoctor({ ctx: await own.context(), homes: own.homes, env: env() });
    const found = byId(checks, 'loop.props');
    expect(found).toHaveLength(1);
    return found[0] as DoctorCheck;
  }

  test('missing and differently declared properties warn and name their keys', async () => {
    const c = await propsCheck({
      'backstube.workflow': BACKSTUBE_PROPS['backstube.workflow'] as PropDeclaration,
      'backstube.skip': other,
    });
    expect(c.status).toBe('warn');
    expect(c.detail).toContain('backstube.phase');
    expect(c.detail).toContain('backstube.skip');
    expect(c.detail).not.toContain('backstube.workflow');
    expect(c.hint).toBe(`${m.propsHint}; ${m.propsDifferHint('backstube.skip')}`);
  });

  test('missing properties get the hint on admins and init', async () => {
    const c = await propsCheck({});
    expect(c.hint).toBe(m.propsHint);
    expect(c.hint).toContain('admins');
    expect(c.hint).toContain('backe loop init');
  });

  test('properties declared differently get the hint on a hand edit, not on init', async () => {
    const c = await propsCheck({ ...BACKSTUBE_PROPS, 'backstube.skip': other });
    expect(c.status).toBe('warn');
    expect(c.hint).toBe(m.propsDifferHint('backstube.skip'));
    expect(c.hint).toContain('.backe/backlog.jsonc');
    expect(c.hint).not.toContain(m.propsHint);
  });
});

describe('loop.db', () => {
  const dbFile = () => loopPaths(b.homes, 'acme').stateDb;

  /** Setzt `schema_version` in `kv`; `undefined` löscht den Eintrag. */
  function setVersion(value: string | undefined): void {
    const { db } = openStateDb(dbFile());
    if (value === undefined) db.prepare("DELETE FROM kv WHERE key = 'schema_version'").run();
    else db.prepare("UPDATE kv SET value = ? WHERE key = 'schema_version'").run(value);
    db.close();
  }

  test('no state.db is ok, says it is created on start and stays absent', async () => {
    const c = await one('loop.db');
    expect(c).toMatchObject({ status: 'ok' });
    expect(c.detail).toContain('Start');
    expect(existsSync(dbFile())).toBe(false);
  });

  test('a current schema is ok, and the doctor leaves state.db byte-identical', async () => {
    openStateDb(dbFile()).db.close();
    const before = await readFile(dbFile());
    const c = await one('loop.db');
    expect(c).toMatchObject({ status: 'ok', detail: `Schema-Version ${SCHEMA_VERSION}` });
    // Nur die Datei selbst: Ein lesender Zugriff im WAL-Modus darf `-wal` und `-shm` anlegen.
    expect((await readFile(dbFile())).equals(before)).toBe(true);
  });

  test.each([
    ['a schema version that is no whole number', 'x', () => m.dbBadVersion('x')],
    ['schema version 0 next to the tables', '0', () => m.dbNoVersion],
    ['no schema version next to the tables', undefined, () => m.dbNoVersion],
  ])('%s fails, as the start would', async (_name, value, detail) => {
    setVersion(value);
    const c = await one('loop.db');
    expect(c).toEqual({ id: 'loop.db', status: 'fail', detail: detail(), hint: m.dbBrokenHint });
    // Dasselbe Urteil fällt der Start: `openStateDb` bricht ab.
    expect(() => openStateDb(dbFile())).toThrow();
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
      { path: ['backlogs', b.name, 'repos', 'webapp'], value: undefined },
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

  test('a verify command with a fixed port warns and points to BACKE_LOOP_PORT_BASE', async () => {
    await writeConfig({
      repos: {
        webapp: {
          local_files: ['.env'],
          verify: ['npm test', 'PORT=3000 npm run e2e', 'curl -f http://localhost:8080/health'],
        },
      },
    });
    const c = await one('loop.repo.webapp.verify');
    expect(c.status).toBe('warn');
    expect(c.detail).toContain('PORT=3000 npm run e2e');
    expect(c.detail).toContain('localhost:8080');
    expect(c.detail).not.toContain('npm test');
    expect(c.hint).toContain('BACKE_LOOP_PORT_BASE');
  });

  test('a verify that reads the port from the env stays ok', async () => {
    await writeConfig({
      repos: {
        webapp: { local_files: ['.env'], verify: ['PORT=$BACKE_LOOP_PORT_BASE npm run e2e'] },
      },
    });
    expect((await one('loop.repo.webapp.verify')).status).toBe('ok');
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

describe('loop.merge', () => {
  const openStateDbRaw = () =>
    new DatabaseSync(loopPaths(b.homes, 'acme').stateDb, { readOnly: true });
  const fixRun = () =>
    b
      .context()
      .then((c) =>
        runLoopDoctor({ ctx: c, homes: b.homes, env: env(), fix: true, confirm: async () => true }),
      );
  const worktree = 'loop.merge.worktree.webapp';
  const checkedOut = 'loop.merge.checked_out.webapp';
  const push = 'loop.merge.push.webapp';

  /** `receivepack` des Remotes als Skript, das `stderr` meldet und scheitert (deterministisch, ohne Netz). */
  async function failingReceivePack(stderr: string, exitCode: number): Promise<void> {
    const script = join(bin, 'receive-pack-stub');
    await writeFile(script, `#!/bin/sh\necho '${stderr}' >&2\nexit ${exitCode}\n`, {
      mode: 0o755,
    });
    await g('config', 'remote.origin.receivepack', script);
  }

  test('a present merge worktree is ok and names its path', async () => {
    const c = await one(worktree);
    expect(c.status).toBe('ok');
    expect(c.detail).toContain(mergeDir());
  });

  test('a repo without verify has no merge rows', async () => {
    await writeConfig({ repos: { webapp: { local_files: ['.env'] } } });
    const ids = (await run()).map((c) => c.id);
    expect(ids.filter((id) => id.startsWith('loop.merge.'))).toEqual([]);
  });

  /** Die Queue hat für `webapp` schon einen Job gesehen; `extra` schreibt weiter in `kv`. */
  function seenJob(extra?: (db: ReturnType<typeof openStateDb>['db']) => void): void {
    const { db } = openStateDb(loopPaths(b.homes, 'acme').stateDb);
    insertMergeJob(db, { issue_id: 'bck-x', repo: 'webapp', target: 'main', branch: 'b' });
    extra?.(db);
    db.close();
  }

  test('a worktree that does not exist before the first merge job is ok and says so', async () => {
    await g('worktree', 'remove', '--force', mergeDir());
    const c = await one(worktree);
    expect(c.status).toBe('ok');
    expect(c.detail).toContain('erste Merge-Job');
    setLocale('en');
    try {
      expect((await one(worktree)).detail).toContain('created by the first merge job');
    } finally {
      setLocale('de');
    }
  });

  test('a missing worktree warns and points at --fix; --fix re-creates it on the remote tip', async () => {
    seenJob();
    await g('worktree', 'remove', '--force', mergeDir());
    const c = await one(worktree);
    expect(c).toMatchObject({ status: 'warn', hint: expect.stringContaining('--fix') });
    expect(existsSync(mergeDir())).toBe(false);

    // Die Spitze des Remotes wandert: der neue Worktree steht darauf, nicht auf dem lokalen `main`.
    await g('commit', '-q', '--allow-empty', '-m', 'second');
    await g('push', '-q', 'origin', 'main');
    await g('reset', '-q', '--hard', 'HEAD~1');
    const fixed = byId(await fixRun(), worktree);
    expect(fixed).toEqual([expect.objectContaining({ status: 'ok', detail: expect.any(String) })]);
    expect(existsSync(mergeDir())).toBe(true);
    const tip = (await git(['rev-parse', 'HEAD'], { cwd: mergeDir() })).stdout.trim();
    expect(tip).toBe(await g('rev-parse', 'refs/remotes/origin/main'));
    expect((await one(worktree)).status).toBe('ok');
  });

  test('a broken worktree warns; --fix re-creates it and forgets the prepare hash', async () => {
    await rm(join(mergeDir(), '.git'));
    expect((await one(worktree)).status).toBe('warn');

    const { db } = openStateDb(loopPaths(b.homes, 'acme').stateDb);
    kvSet(db, 'prepare_hash:webapp', 'old');
    db.close();
    expect(byId(await fixRun(), worktree)[0]?.status).toBe('ok');
    expect((await one(worktree)).status).toBe('ok');
    const again = openStateDb(loopPaths(b.homes, 'acme').stateDb);
    expect(kvGet(again.db, 'prepare_hash:webapp')).toBeUndefined();
    again.db.close();
  });

  test('--fix on a corrupt state.db re-creates the worktree and leaves the file untouched', async () => {
    const file = loopPaths(b.homes, 'acme').stateDb;
    await mkdir(join(file, '..'), { recursive: true });
    await writeFile(file, 'this is not a database'.repeat(40));
    const before = { bytes: await readFile(file), ino: statSync(file).ino };
    await rm(join(mergeDir(), '.git'));

    expect(byId(await fixRun(), worktree)[0]?.status).toBe('ok');
    expect((await one(worktree)).status).toBe('ok');
    expect(await readFile(file)).toEqual(before.bytes);
    expect(statSync(file).ino).toBe(before.ino);
    expect(existsSync(`${file}.corrupt`)).toBe(false);
  });

  test('--fix keeps the prepare hash of a state.db with a newer schema', async () => {
    seenJob((db) => {
      kvSet(db, 'prepare_hash:webapp', 'old');
      kvSet(db, 'schema_version', String(SCHEMA_VERSION + 1));
    });
    await rm(join(mergeDir(), '.git'));
    expect(byId(await fixRun(), worktree)[0]?.status).toBe('ok');
    const again = openStateDbRaw();
    expect(kvGet(again, 'prepare_hash:webapp')).toBe('old');
    again.close();
  });

  test('--fix leaves a healthy worktree alone', async () => {
    await writeFile(join(mergeDir(), 'cache'), 'x');
    expect(byId(await fixRun(), worktree)[0]?.status).toBe('ok');
    expect(existsSync(join(mergeDir(), 'cache'))).toBe(true);
  });

  test('--fix that cannot re-create the worktree fails with the reason', async () => {
    await g('worktree', 'remove', '--force', mergeDir());
    await g('config', 'url.file:///nowhere/none.git.insteadOf', 'https://github.com/acme/webapp');
    await g('config', '--unset-all', `url.${remoteDir}.insteadOf`);
    const c = byId(await fixRun(), worktree)[0];
    expect(c?.status).toBe('fail');
    expect(c?.detail).toContain('nowhere');
  });

  describe('without a remote', () => {
    beforeEach(async () => {
      await g('remote', 'remove', 'origin');
    });

    test('a target branch that is checked out fails and names the worktree', async () => {
      const c = await one(checkedOut);
      expect(c).toMatchObject({ status: 'fail', detail: expect.stringContaining(repoDir) });
      expect(c.hint).toBeDefined();
      expect(doctorFailure(await run())).toBeDefined();
    });

    test('a target branch that nobody has checked out is ok; there is no push row', async () => {
      await g('checkout', '-q', '-b', 'other');
      const checks = await run();
      expect(byId(checks, checkedOut)[0]?.status).toBe('ok');
      expect(byId(checks, push)).toEqual([]);
    });
  });

  test('with a remote there is no checked_out row', async () => {
    expect(byId(await run(), checkedOut)).toEqual([]);
  });

  test('a push that works as a dry run is ok and moves nothing', async () => {
    const before = await git(['rev-parse', 'refs/heads/main'], { cwd: remoteDir });
    const c = await one(push);
    expect(c.status).toBe('ok');
    expect(c.detail).toContain('origin');
    expect(await git(['rev-parse', 'refs/heads/main'], { cwd: remoteDir })).toEqual(before);
  });

  test('missing push rights warn with a hint', async () => {
    await failingReceivePack('ERROR: Permission to acme/webapp.git denied to deploy-key.', 1);
    const c = await one(push);
    expect(c.status).toBe('warn');
    expect(c.detail).toContain('Permission to acme/webapp.git denied');
    expect(c.hint).toBeDefined();
  });

  test('an unreachable remote warns with a different message than missing rights', async () => {
    await failingReceivePack('ssh: Could not resolve hostname github.com', 128);
    const net = await one(push);
    await failingReceivePack('ERROR: Permission to acme/webapp.git denied to deploy-key.', 1);
    const perm = await one(push);
    expect(net.status).toBe('warn');
    expect(net.detail).not.toBe(perm.detail);
    expect(net.detail).toContain('Could not resolve hostname');
    expect(net.hint).not.toBe(perm.hint);
  });

  test('any other push failure warns with its first line', async () => {
    await failingReceivePack('fatal: something odd', 1);
    const c = await one(push);
    expect(c.status).toBe('warn');
    expect(c.detail).toContain('something odd');
  });

  test('a target branch that the remote does not have warns', async () => {
    await git(['branch', '-m', 'main', 'trunk'], { cwd: remoteDir });
    const c = await one(push);
    expect(c.status).toBe('warn');
    expect(c.detail).toContain('main');
  });

  test('a remote whose tip the clone has not fetched yet is still checked', async () => {
    const other = join(await tempDir(), 'other');
    await git(['clone', '-q', remoteDir, other], { cwd: b.homes.home });
    await git(['commit', '-q', '--allow-empty', '-m', 'elsewhere'], { cwd: other, env: IDENTITY });
    await git(['push', '-q', 'origin', 'HEAD:main'], { cwd: other });
    expect((await one(push)).status).toBe('ok');
  });
});

describe('loop.notify', () => {
  test('no notify command warns', async () => {
    const { notify: _drop, ...rest } = config;
    config = rest;
    await writeConfig();
    // Die Rückfrage-Session gibt es nicht (`backstube.md §3.31`): Der Text nennt Status und UI.
    expect(await one('loop.notify')).toMatchObject({
      status: 'warn',
      detail: expect.stringContaining('backe ui'),
    });
  });

  test('a program missing on PATH fails', async () => {
    await rm(join(bin, 'notify-bin'));
    const c = await one('loop.notify');
    expect(c.status).toBe('fail');
    expect(c.detail).toContain('notify-bin');
  });
});

describe('loop.skills', () => {
  const [skill] = LOOP_SKILLS as [string];
  const harness = (over: Json) => ({
    harnesses: { 'claude-acp': { runtime: 'acp', command: ['claude-acp-bin'], ...over } },
  });

  test('installed skills of the package version are ok', async () => {
    const c = await one('loop.skills.claude-acp');
    expect(c.status).toBe('ok');
    expect(c.detail).toContain(skillsDir());
  });

  test('a missing skill warns with the hint to --fix', async () => {
    await rm(join(skillsDir(), skill), { recursive: true });
    const c = await one('loop.skills.claude-acp');
    expect(c).toMatchObject({ status: 'warn', hint: 'backe loop doctor --fix' });
    expect(c.detail).toContain(skill);
  });

  test.each(['backstube-clarify', 'backstube-intake', 'backstube-triage'])(
    'doctor reports a missing %s skill',
    async (name) => {
      await rm(join(skillsDir(), name), { recursive: true });
      const c = await one('loop.skills.claude-acp');
      expect(c).toMatchObject({ status: 'warn', hint: 'backe loop doctor --fix' });
      expect(c.detail).toContain(name);
    },
  );

  test('a skill that differs from the package warns as outdated', async () => {
    await writeFile(join(skillsDir(), skill, 'SKILL.md'), 'old\n');
    const c = await one('loop.skills.claude-acp');
    expect(c).toMatchObject({ status: 'warn', hint: 'backe loop doctor --fix' });
    expect(c.detail).toContain(skill);
  });

  test('a harness without skills_dir warns with the hint to set it', async () => {
    await writeConfig(harness({}));
    const c = await one('loop.skills.claude-acp');
    expect(c.status).toBe('warn');
    expect(c.hint).toContain('harnesses.claude-acp.skills_dir');
  });

  test('a skills_dir with ~user or a relative one warns with the allowed forms', async () => {
    for (const dir of ['~other/skills', 'skills']) {
      await writeConfig(harness({ skills_dir: dir }));
      const c = await one('loop.skills.claude-acp');
      expect(c.status).toBe('warn');
      expect(c.hint).toContain('~');
    }
  });
});

describe('loop.mode', () => {
  const adapter = [...(HARNESS_CANDIDATES[0]?.command ?? [])];
  const KEY = 'harnesses.claude-acp.mode';
  const harness = (over: Json) => ({
    harnesses: {
      'claude-acp': { runtime: 'acp', command: adapter, skills_dir: skillsDir(), ...over },
    },
  });
  const stored = async () => JSON.parse(await readFile(configFile(), 'utf8'));

  test('the Claude adapter outside mode auto warns: its workers fail at the allowlist', async () => {
    await writeConfig(harness({}));
    const c = await one('loop.mode.claude-acp');
    expect(c.status).toBe('warn');
    expect(c.detail).toContain(KEY);
    expect(c.hint).toContain('backe loop doctor --fix');
  });

  test('in mode auto the check is ok; another command gets no check', async () => {
    await writeConfig(harness({ mode: 'auto' }));
    expect((await one('loop.mode.claude-acp')).status).toBe('ok');
    await writeConfig();
    expect(byId(await run(), 'loop.mode.claude-acp')).toEqual([]);
  });

  test('--fix sets the mode after confirmation, declined it warns and changes nothing', async () => {
    await writeConfig(harness({ mode: 'default' }));
    const before = await readFile(configFile(), 'utf8');
    const fix = async (answer: boolean) =>
      runLoopDoctor({
        ctx: await b.context(),
        homes: b.homes,
        env: env(),
        fix: true,
        confirm: async (message) => message.includes(KEY) && answer,
      });

    expect(byId(await fix(false), 'loop.mode.claude-acp')[0]?.status).toBe('warn');
    expect(await readFile(configFile(), 'utf8')).toBe(before);

    expect(byId(await fix(true), 'loop.mode.claude-acp')[0]?.status).toBe('ok');
    expect((await stored()).harnesses['claude-acp'].mode).toBe('auto');
  });
});

describe('loop.session_meta', () => {
  const adapter = [...(HARNESS_CANDIDATES[0]?.command ?? [])];
  const KEY =
    'harnesses.claude-acp.session_meta.claudeCode.options.settings.remoteControlAtStartup';
  const harness = (over: Json) => ({
    harnesses: {
      'claude-acp': { runtime: 'acp', command: adapter, skills_dir: skillsDir(), ...over },
    },
  });
  const fix = (confirm: (message: string) => Promise<boolean>) =>
    b
      .context()
      .then((c) => runLoopDoctor({ ctx: c, homes: b.homes, env: env(), fix: true, confirm }));
  const stored = async () => JSON.parse(await readFile(configFile(), 'utf8'));

  test('the Claude adapter without remoteControlAtStartup: false warns with the fix hint', async () => {
    await writeConfig(harness({}));
    const c = await one('loop.session_meta.claude-acp');
    expect(c.status).toBe('warn');
    expect(c.detail).toContain(KEY);
    expect(c.hint).toContain('backe loop doctor --fix');
  });

  test('with the key the check is ok; another command gets no check', async () => {
    await writeConfig(
      harness({
        session_meta: { claudeCode: { options: { settings: { remoteControlAtStartup: false } } } },
      }),
    );
    expect((await one('loop.session_meta.claude-acp')).status).toBe('ok');
    await writeConfig();
    expect(byId(await run(), 'loop.session_meta.claude-acp')).toEqual([]);
  });

  test('--fix sets the key after confirmation and keeps the rest of session_meta', async () => {
    await writeConfig(harness({ session_meta: { claudeCode: { other: 1 } } }));
    const confirm = vi.fn(async (_message: string) => true);
    const checks = await fix(confirm);
    expect(confirm.mock.calls.map((c) => c[0])).toContainEqual(expect.stringContaining(KEY));
    expect(byId(checks, 'loop.session_meta.claude-acp')[0]?.status).toBe('ok');
    expect((await stored()).harnesses['claude-acp'].session_meta).toEqual({
      claudeCode: { other: 1, options: { settings: { remoteControlAtStartup: false } } },
    });
    expect((await one('loop.session_meta.claude-acp')).status).toBe('ok');
  });

  test('--fix declined leaves the config as it is and warns', async () => {
    await writeConfig(harness({}));
    const before = await readFile(configFile(), 'utf8');
    const checks = await fix(async () => false);
    expect(byId(checks, 'loop.session_meta.claude-acp')[0]?.status).toBe('warn');
    expect(await readFile(configFile(), 'utf8')).toBe(before);
  });
});

describe('loop.command', () => {
  const [candidate] = HARNESS_CANDIDATES as [(typeof HARNESS_CANDIDATES)[number]];
  const current = [...candidate.command];
  const old = [...(candidate.supersedes?.[0] ?? [])];
  const harness = (command: string[]) => ({
    harnesses: {
      'claude-acp': {
        runtime: 'acp',
        command,
        skills_dir: skillsDir(),
        session_meta: { claudeCode: { options: { settings: { remoteControlAtStartup: false } } } },
      },
    },
  });
  const fix = (confirm: (message: string) => Promise<boolean>) =>
    b
      .context()
      .then((c) => runLoopDoctor({ ctx: c, homes: b.homes, env: env(), fix: true, confirm }));

  test('a superseded adapter command warns, names npm_config_package and the fix', async () => {
    expect(old.length).toBeGreaterThan(0);
    await writeConfig(harness(old));
    const c = await one('loop.command.claude-acp');
    expect(c.status).toBe('warn');
    expect(c.detail).toContain('npm_config_package');
    expect(c.hint).toContain('backe loop doctor --fix');
    // session_meta erkennt das alte Kommando weiter als den Adapter von Claude Code.
    expect((await one('loop.session_meta.claude-acp')).status).toBe('ok');
  });

  test('the current command gets no command check', async () => {
    await writeConfig(harness(current));
    expect(byId(await run(), 'loop.command.claude-acp')).toEqual([]);
  });

  test('--fix replaces the command after confirmation, declined it stays', async () => {
    await writeConfig(harness(old));
    const before = await readFile(configFile(), 'utf8');
    expect(byId(await fix(async () => false), 'loop.command.claude-acp')[0]?.status).toBe('warn');
    expect(await readFile(configFile(), 'utf8')).toBe(before);

    const confirm = vi.fn(async (_message: string) => true);
    expect(byId(await fix(confirm), 'loop.command.claude-acp')[0]?.status).toBe('ok');
    const stored = JSON.parse(await readFile(configFile(), 'utf8'));
    expect(stored.harnesses['claude-acp'].command).toEqual(current);
    expect(byId(await run(), 'loop.command.claude-acp')).toEqual([]);
  });
});

describe('--fix', () => {
  const [skill] = LOOP_SKILLS as [string];
  const fix = (confirm?: (message: string) => Promise<boolean>) =>
    b.context().then((c) =>
      runLoopDoctor({
        ctx: c,
        homes: b.homes,
        env: env(),
        fix: true,
        ...(confirm === undefined ? {} : { confirm }),
      }),
    );

  test('without a way to confirm it is a usage error with a hint', async () => {
    const error = await catchErrAsync(() => fix());
    expect(error).toMatchObject({ code: 'usage' });
    expect((error as { hint?: string }).hint).toBeDefined();
  });

  test('installs missing skills without a question: nothing is overwritten', async () => {
    await rm(skillsDir(), { recursive: true });
    const confirm = vi.fn(async (_message: string) => true);
    const checks = await fix(confirm);

    expect(confirm).not.toHaveBeenCalled();
    expect(byId(checks, 'loop.skills.claude-acp')).toEqual([
      expect.objectContaining({ status: 'ok' }),
    ]);
    expect(await skillStatus(skillsDir(), skill)).toBe('ok');
  });

  test('doctor --fix installs all loop skills', async () => {
    await rm(skillsDir(), { recursive: true });
    await fix(async () => true);
    for (const name of LOOP_SKILLS) expect(await skillStatus(skillsDir(), name)).toBe('ok');
  });

  test('declined, the skills stay as they are and the check warns', async () => {
    await writeFile(join(skillsDir(), skill, 'SKILL.md'), 'old\n');
    const confirm = vi.fn(async (_message: string) => false);
    const checks = await fix(confirm);

    // Eine abweichende Fassung kann ein Hand-Edit sein: eigene Frage zum Ersetzen.
    expect(confirm.mock.calls[0]?.[0]).toContain(`${skill} in ${skillsDir()} ersetzen?`);
    expect(byId(checks, 'loop.skills.claude-acp')[0]?.status).toBe('warn');
    expect(await readFile(join(skillsDir(), skill, 'SKILL.md'), 'utf8')).toBe('old\n');
  });

  test('asks nothing when the skills are current', async () => {
    const confirm = vi.fn(async (_message: string) => true);
    const checks = await fix(confirm);
    expect(confirm).not.toHaveBeenCalled();
    expect(byId(checks, 'loop.skills.claude-acp')[0]?.status).toBe('ok');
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
