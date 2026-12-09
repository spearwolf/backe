import { access, mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { vi } from 'vitest';
import { tempDir } from '../../test/helpers/backlog.ts';
import { catchErrAsync } from '../../test/helpers/catch.ts';
import { rawCommit, revParse, type TestBacklog, testBacklog } from '../../test/helpers/git.ts';
import { type Env, type Homes, physicalPath, resolveHomes } from '../context/paths.ts';
import {
  managedClonePath,
  registerBacklog,
  setIdentity,
  unregisterBacklog,
} from '../context/registry.ts';
import { type ResolvedContext, resolveContext } from '../context/resolve.ts';
import { readUserConfig } from '../context/user-config.ts';
import { BACKLOG_FORMAT_VERSION } from '../core/schemas.ts';
import { git } from '../git/exec.ts';
import { readLocalState } from '../git/local-state.ts';
import { attachmentsDir, BACKLOG_CONFIG } from '../store/layout.ts';
import { createIssue } from './issues.ts';
import { cloneBacklog, ensureWorkingCopy, removeBacklog, showBacklog } from './working-copy.ts';
import { executeWrite } from './write.ts';

type Home = { homes: Homes; env: Env };

let b: TestBacklog;
let other: Home;

async function freshHome(): Promise<Home> {
  const tmp = await tempDir();
  const env: Env = { HOME: join(tmp, 'home'), BACKE_HOME: join(tmp, 'backe') };
  return { homes: resolveHomes(env, tmp), env };
}

/** Kontext des Hosts `home` für `acme`, aufgelöst außerhalb jedes Clones. */
async function hostContext(home: Home) {
  return resolveContext({ cwd: await tempDir(), env: home.env, flags: { backlog: 'acme' } });
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}

/** Einträge unter `<BACKE_HOME>/tmp` (fehlt das Verzeichnis: keine). */
async function tempEntries(homes: Homes): Promise<string[]> {
  return readdir(join(homes.backeHome, 'tmp')).catch(() => []);
}

async function push(): Promise<void> {
  await git(['push', '-q', 'origin', 'main'], { cwd: b.root });
}

/** Ein gültiger Admin-Commit von spw setzt `verify` in der Backlog-Config. */
async function setVerify(mode: 'warn' | 'off'): Promise<void> {
  const config = await readFile(join(b.root, BACKLOG_CONFIG), 'utf8');
  await executeWrite(await b.context(), {
    kind: 'manual',
    subject: `verify: ${mode}`,
    changes: [
      { path: BACKLOG_CONFIG, content: config.replace(/\n}\n$/, `,\n  "verify": "${mode}"\n}\n`) },
    ],
  });
}

/** Ein unsignierter, sonst unauffälliger Commit von spw. */
const unsigned = (files: Record<string, string>) =>
  rawCommit(b.root, { files, actor: 'spw', op: 'manual' });

beforeEach(async () => {
  b = await testBacklog({ remote: true });
  other = await freshHome();
});

test('cloneBacklog registers the remote and clones verified for the handle', async () => {
  const r = await cloneBacklog({
    homes: other.homes,
    env: other.env,
    url: b.remote as string,
  });
  expect(r).toMatchObject({ name: 'acme', root: managedClonePath(other.homes, 'acme') });
  expect(r.notices).toEqual([]);
  expect(await readLocalState(r.root, 'anchor')).toBe(await readLocalState(b.root, 'anchor'));
  expect(await readLocalState(r.root, 'verified')).toBe(await revParse(b.root, 'HEAD'));
  expect((await readUserConfig(other.homes.backeHome)).backlogs?.acme?.remote).toBe(b.remote);
  expect(await tempEntries(other.homes)).toEqual([]);
});

test('a clone with a wrong --name is refused and leaves nothing', async () => {
  const err = await catchErrAsync(() =>
    cloneBacklog({
      homes: other.homes,
      env: other.env,
      url: b.remote as string,
      name: 'other',
    }),
  );
  expect(err.code).toBe('validation');
  expect(err.message).toBe('Der Backlog heißt »acme«, nicht »other«');
  expect(await readUserConfig(other.homes.backeHome)).toEqual({});
  expect(await exists(join(other.homes.backeHome, 'backlogs'))).toBe(false);
  expect(await tempEntries(other.homes)).toEqual([]);
});

test('a remote with an invalid commit is refused in strict mode and leaves no clone', async () => {
  await rawCommit(b.root, { files: { 'notes.md': 'x\n' }, actor: 'spw', op: 'manual' });
  await push();
  const err = await catchErrAsync(() =>
    cloneBacklog({ homes: other.homes, env: other.env, url: b.remote as string }),
  );
  expect(err.code).toBe('verify');
  expect(await exists(join(other.homes.backeHome, 'backlogs'))).toBe(false);
  expect(await readUserConfig(other.homes.backeHome)).toEqual({});
  expect(await tempEntries(other.homes)).toEqual([]);
});

test('in warn mode the clone stays and reports the reasons', async () => {
  await setVerify('warn');
  const bad = await unsigned({ 'notes.md': 'x\n' });
  await push();
  const r = await cloneBacklog({
    homes: other.homes,
    env: other.env,
    url: b.remote as string,
  });
  expect(r.notices).toEqual([`${bad.slice(0, 7)}: unsigniert`]);
  expect(await revParse(r.root, 'HEAD')).toBe(bad);
  expect(await readLocalState(r.root, 'verified')).toBeUndefined();
});

test('an unsigned tip that turns verify off is judged by the mode of its parent', async () => {
  const config = await readFile(join(b.root, BACKLOG_CONFIG), 'utf8');
  await unsigned({ [BACKLOG_CONFIG]: config.replace(/\n}\n$/, ',\n  "verify": "off"\n}\n') });
  await push();
  const err = await catchErrAsync(() =>
    cloneBacklog({ homes: other.homes, env: other.env, url: b.remote as string }),
  );
  expect(err.code).toBe('verify');
  expect(await exists(join(other.homes.backeHome, 'backlogs'))).toBe(false);
  expect(await readUserConfig(other.homes.backeHome)).toEqual({});
  expect(await tempEntries(other.homes)).toEqual([]);
});

test('an unreachable remote is a sync error and leaves nothing', async () => {
  const gone = join(await tempDir(), 'gone.git');
  const err = await catchErrAsync(() =>
    cloneBacklog({ homes: other.homes, env: other.env, url: gone }),
  );
  expect(err.code).toBe('sync');
  expect(err.message).toMatch(new RegExp(`^Clone von ${gone} fehlgeschlagen: .+`));
  expect(await exists(join(other.homes.backeHome, 'backlogs'))).toBe(false);
  expect(await tempEntries(other.homes)).toEqual([]);
});

test('a clone of another history under a known name is refused', async () => {
  const local = await testBacklog({ userName: 'Lokal' }); // eigene Historie, eigener Anker
  const anchor = (await readLocalState(local.root, 'anchor')) as string;
  expect(anchor).not.toBe(await readLocalState(b.root, 'anchor'));
  const err = await catchErrAsync(() =>
    cloneBacklog({
      homes: local.homes,
      env: local.env,
      url: b.remote as string,
    }),
  );
  expect(err.code).toBe('verify');
  expect(err.message).toBe(
    `${b.remote} ist kein Nachfahre des zuletzt verifizierten Stands ${anchor.slice(0, 7)}`,
  );
  expect((await readUserConfig(local.homes.backeHome)).backlogs?.acme?.remote).toBeUndefined();
  expect(await tempEntries(local.homes)).toEqual([]);
});

test('a remote rewritten behind the verified state is refused', async () => {
  const anchor = await revParse(b.root, 'HEAD');
  await executeWrite(await b.context(), { kind: 'op', op: { op: 'issue.create', title: 'A' } });
  await push();
  const first = await cloneBacklog({
    homes: other.homes,
    env: other.env,
    url: b.remote as string,
  });
  const verified = (await readLocalState(first.root, 'verified')) as string;
  await git(['reset', '-q', '--hard', anchor], { cwd: b.root });
  await executeWrite(await b.context(), { kind: 'op', op: { op: 'issue.create', title: 'B' } });
  await git(['push', '-q', '-f', 'origin', 'main'], { cwd: b.root });

  const err = await catchErrAsync(() =>
    cloneBacklog({ homes: other.homes, env: other.env, url: b.remote as string }),
  );
  expect(err.code).toBe('verify');
  expect(err.message).toBe(
    `${b.remote} ist kein Nachfahre des zuletzt verifizierten Stands ${verified.slice(0, 7)}`,
  );
  expect(await revParse(first.root, 'HEAD')).toBe(verified);
  expect(await tempEntries(other.homes)).toEqual([]);
});

test('clone writes upstream for a remote clone', async () => {
  await executeWrite(await b.context(), { kind: 'op', op: { op: 'issue.create', title: 'A' } });
  await push();

  const r = await cloneBacklog({
    homes: other.homes,
    env: other.env,
    url: b.remote as string,
  });

  expect(await readLocalState(r.root, 'upstream')).toBe(await revParse(b.root, 'HEAD'));
});

test('a remote whose HEAD is another branch is checked out on the sync branch', async () => {
  await git(['push', '-q', 'origin', 'main:side'], { cwd: b.root });
  await git(['symbolic-ref', 'HEAD', 'refs/heads/side'], { cwd: b.remote as string });
  const r = await cloneBacklog({
    homes: other.homes,
    env: other.env,
    url: b.remote as string,
  });
  const branch = await git(['symbolic-ref', '--short', 'HEAD'], { cwd: r.root });
  expect(branch.stdout.trim()).toBe('main');
});

test('a backlog removed while cloning is a conflict and leaves no directory', async () => {
  const err = await catchErrAsync(() =>
    cloneBacklog(
      { homes: other.homes, env: other.env, url: b.remote as string },
      {
        beforeFinish: async () => {
          await unregisterBacklog(other.homes, 'acme');
        },
      },
    ),
  );
  expect(err.code).toBe('conflict');
  expect(err.message).toBe('Backlog acme wurde während des Klonens entfernt');
  expect(await exists(join(other.homes.backeHome, 'backlogs'))).toBe(false);
  expect(await tempEntries(other.homes)).toEqual([]);
});

test('a clone onto an existing working copy takes that one', async () => {
  const first = await cloneBacklog({
    homes: other.homes,
    env: other.env,
    url: b.remote as string,
  });
  const head = await revParse(first.root, 'HEAD');
  await rawCommit(first.root, { files: { 'local.md': 'x\n' } });
  const second = await cloneBacklog({
    homes: other.homes,
    env: other.env,
    url: b.remote as string,
  });
  expect(second.root).toBe(first.root);
  expect(await revParse(second.root, 'HEAD')).not.toBe(head);
  expect(await tempEntries(other.homes)).toEqual([]);
});

test('an existing working copy is returned without cloning', async () => {
  const ctx = await b.context();
  const offline = {
    ...ctx,
    userConfig: { ...ctx.userConfig, backlogs: { acme: { remote: '/does/not/exist.git' } } },
  };
  expect(await ensureWorkingCopy(offline)).toEqual({ root: b.root, notices: [] });
});

test('a vanished per-handle clone named by path points to the backlog by name', async () => {
  const clone = join(b.homes.backeHome, 'backlogs', 'acme', 'spw');
  await git(['clone', '-q', b.root, clone], { cwd: b.homes.backeHome });
  const ctx = await resolveContext({ cwd: await tempDir(), env: b.env, flags: { backlog: clone } });
  expect(ctx.backlog.workingCopy).toBe(clone);
  await rm(join(clone, BACKLOG_CONFIG));
  const err = await catchErrAsync(() => ensureWorkingCopy(ctx));
  expect([err.code, err.hint]).toEqual(['not_found', 'backe --backlog acme sync']);
});

describe('a vanished per-handle clone of a backlog not registered here', () => {
  /** Clone je Handle von `b.remote` auf `other`, per Pfad aufgelöst; danach fehlt seine Config. */
  async function vanished(): Promise<{ clone: string; ctx: ResolvedContext }> {
    const clone = join(other.homes.backeHome, 'backlogs', 'acme', 'spw');
    await mkdir(dirname(clone), { recursive: true });
    await git(['clone', '-q', b.remote as string, clone], { cwd: dirname(clone) });
    const ctx = await resolveContext({
      cwd: await tempDir(),
      env: other.env,
      flags: { backlog: clone },
    });
    await rm(join(clone, BACKLOG_CONFIG));
    return { clone, ctx };
  }

  test('points to a clone from its sync remote', async () => {
    const { ctx } = await vanished();
    const err = await catchErrAsync(() => ensureWorkingCopy(ctx));
    expect([err.code, err.hint]).toEqual(['not_found', `backe backlog clone ${b.remote}`]);
  });

  test('without a sync remote points to restoring and importing the clone', async () => {
    const { clone, ctx } = await vanished();
    await git(['remote', 'remove', 'origin'], { cwd: clone });
    const err = await catchErrAsync(() => ensureWorkingCopy(ctx));
    expect([err.code, err.hint]).toEqual([
      'not_found',
      `git -C ${clone} checkout HEAD -- ${BACKLOG_CONFIG}, dann backe backlog import ${clone}`,
    ]);
  });

  test('the restore hint also brings back a staged deletion', async () => {
    const { clone, ctx } = await vanished();
    await git(['remote', 'remove', 'origin'], { cwd: clone });
    await git(['rm', '-q', '--cached', BACKLOG_CONFIG], { cwd: clone });
    const hint = (await catchErrAsync(() => ensureWorkingCopy(ctx))).hint as string;
    const args = hint.split(',', 1)[0]?.split(' ').slice(1) as string[];
    await git(args, { cwd: clone });
    expect(await exists(join(clone, BACKLOG_CONFIG))).toBe(true);
  });

  test('without any history left points to the backlog list', async () => {
    const { clone, ctx } = await vanished();
    await rm(clone, { recursive: true, force: true });
    const err = await catchErrAsync(() => ensureWorkingCopy(ctx));
    expect([err.code, err.hint]).toEqual(['not_found', 'backe backlog list']);
  });
});

test('a backlog without remote or working copy has no clone source', async () => {
  await registerBacklog(other.homes, { name: 'acme' });
  const err = await catchErrAsync(async () => ensureWorkingCopy(await hostContext(other)));
  expect(err.code).toBe('not_found');
  expect(err.hint).toBe('backe backlog clone <url>');
  expect(await tempEntries(other.homes)).toEqual([]);
});

test('a remote without backlog is refused and leaves nothing', async () => {
  const empty = join(await tempDir(), 'empty.git');
  await git(['init', '--bare', '-q', '-b', 'main', empty], { cwd: dirname(empty) });
  const err = await catchErrAsync(() =>
    cloneBacklog({ homes: other.homes, env: other.env, url: empty }),
  );
  expect(err.code).toBe('validation');
  expect(err.message).toBe(`${empty} ist kein Backlog: ${BACKLOG_CONFIG} fehlt`);
  expect(await readUserConfig(other.homes.backeHome)).toEqual({});
  expect(await tempEntries(other.homes)).toEqual([]);
});

test('a remote whose .backe is a file is no backlog', async () => {
  const dir = await tempDir();
  const bare = join(dir, 'file.git');
  const work = join(dir, 'work');
  await git(['init', '--bare', '-q', '-b', 'main', bare], { cwd: dir });
  await git(['init', '-q', '-b', 'main', work], { cwd: dir });
  await writeFile(join(work, '.backe'), 'keine Config\n');
  await git(['add', '.backe'], { cwd: work });
  const ident = [
    '-c',
    'user.name=t',
    '-c',
    'user.email=t@example.org',
    '-c',
    'commit.gpgsign=false',
  ];
  await git([...ident, 'commit', '-q', '-m', 'init'], { cwd: work });
  await git(['push', '-q', bare, 'main'], { cwd: work });
  const err = await catchErrAsync(() =>
    cloneBacklog({ homes: other.homes, env: other.env, url: bare }),
  );
  expect(err.code).toBe('validation');
  expect(err.message).toBe(`${bare} ist kein Backlog: ${BACKLOG_CONFIG} fehlt`);
  expect(await tempEntries(other.homes)).toEqual([]);
});

test('a target that is no working copy of the backlog is a conflict', async () => {
  const target = managedClonePath(other.homes, 'acme');
  await mkdir(join(target, '.backe'), { recursive: true });
  await writeFile(join(target, BACKLOG_CONFIG), '{ "name": "Kein Name" }\n');
  const err = await catchErrAsync(() =>
    cloneBacklog({ homes: other.homes, env: other.env, url: b.remote as string }),
  );
  expect(err.code).toBe('conflict');
  expect(err.message).toBe(`${target} existiert, ist aber keine Arbeitskopie von acme`);
  expect(await tempEntries(other.homes)).toEqual([]);
});

test('a history with two roots has no trust anchor', async () => {
  const head = await revParse(b.root, 'HEAD');
  const orphan = await rawCommit(b.root, { files: { 'x.md': 'x\n' }, parents: [] });
  await rawCommit(b.root, { files: {}, parents: [head, orphan] });
  await push();
  const err = await catchErrAsync(() =>
    cloneBacklog({ homes: other.homes, env: other.env, url: b.remote as string }),
  );
  expect(err.code).toBe('verify');
  expect(err.message).toBe(`Historie von ${b.remote} hat 2 Wurzel-Commits, erwartet genau einen`);
  expect(await exists(join(other.homes.backeHome, 'backlogs'))).toBe(false);
});

test('in off mode an invalid commit is kept without notices', async () => {
  await setVerify('off');
  await unsigned({ 'notes.md': 'x\n' });
  await push();
  const r = await cloneBacklog({
    homes: other.homes,
    env: other.env,
    url: b.remote as string,
  });
  expect(r.notices).toEqual([]);
  expect(await readLocalState(r.root, 'verified')).toBeUndefined();
  expect(await readLocalState(r.root, 'anchor')).toBe(await readLocalState(b.root, 'anchor'));
});

test('a registered remote of another backlog is refused', async () => {
  const beta = await testBacklog({ remote: true, name: 'beta' });
  await registerBacklog(other.homes, { name: 'acme', remote: beta.remote as string });
  const err = await catchErrAsync(async () => ensureWorkingCopy(await hostContext(other)));
  expect(err.code).toBe('validation');
  expect(err.message).toBe(`${beta.remote}: gehört zum Backlog »beta«, erwartet wurde »acme«`);
  expect(await exists(managedClonePath(other.homes, 'acme'))).toBe(false);
  expect(await tempEntries(other.homes)).toEqual([]);
});

describe('purge keeps the only copy of unpushed work', () => {
  const managed = () => join(b.homes.backeHome, 'backlogs', 'acme');

  test('a managed clone with commits on no remote is refused, registration intact', async () => {
    await executeWrite(await b.context(), {
      kind: 'manual',
      subject: 'lokal',
      changes: [{ path: 'notes.txt', content: 'nur hier\n' }],
    });
    const err = await catchErrAsync(() =>
      removeBacklog({ homes: b.homes, name: 'acme', purge: true }),
    );
    expect(err).toMatchObject({
      code: 'conflict',
      message: `Der verwaltete Clone »${b.root}« enthält Commits, die auf keiner Remote liegen (Branches: »main«)`,
      hint: 'backe backlog remove acme --purge --force löscht trotzdem',
    });
    expect((await readUserConfig(b.homes.backeHome)).backlogs?.acme).toBeDefined();
    expect(await exists(join(b.root, BACKLOG_CONFIG))).toBe(true);
  });

  test('purge refuses unpushed commits on any local branch', async () => {
    await git(['switch', '-c', 'wip'], { cwd: b.root });
    await writeFile(join(b.root, 'wip.txt'), 'wip\n');
    await git(['add', 'wip.txt'], { cwd: b.root });
    await git(['-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-qm', 'nur auf wip'], {
      cwd: b.root,
    });
    await git(['switch', 'main'], { cwd: b.root });
    await push();
    const err = await catchErrAsync(() =>
      removeBacklog({ homes: b.homes, name: 'acme', purge: true }),
    );
    expect(err.code).toBe('conflict');
    expect(err.message).toContain('»wip«');
    expect(err.message).not.toContain('»main«');
    expect(await exists(join(b.root, BACKLOG_CONFIG))).toBe(true);
  });

  test('--force purges the unpushed clone anyway', async () => {
    await executeWrite(await b.context(), {
      kind: 'manual',
      subject: 'lokal',
      changes: [{ path: 'notes.txt', content: 'nur hier\n' }],
    });
    const r = await removeBacklog({ homes: b.homes, name: 'acme', purge: true, force: true });
    expect(r.purged).toBe(managed());
    expect(await exists(b.root)).toBe(false);
  });

  test('a managed clone whose commits are all pushed is purged', async () => {
    await executeWrite(await b.context(), {
      kind: 'manual',
      subject: 'gepusht',
      changes: [{ path: 'notes.txt', content: 'auch drüben\n' }],
    });
    await push();
    expect((await removeBacklog({ homes: b.homes, name: 'acme', purge: true })).purged).toBe(
      managed(),
    );
  });

  test('a managed clone without a remote is refused unless forced', async () => {
    const local = await testBacklog({ name: 'solo' });
    const err = await catchErrAsync(() =>
      removeBacklog({ homes: local.homes, name: 'solo', purge: true }),
    );
    expect(err).toMatchObject({
      code: 'conflict',
      message: `Der verwaltete Clone »${local.root}« hat keine Remote`,
      hint: 'backe backlog remove solo --purge --force löscht trotzdem',
    });
    expect((await readUserConfig(local.homes.backeHome)).backlogs?.solo).toBeDefined();
    const r = await removeBacklog({ homes: local.homes, name: 'solo', purge: true, force: true });
    expect(r.purged).toBe(join(local.homes.backeHome, 'backlogs', 'solo'));
  });

  test('a stray directory or file that is no clone does not block the purge', async () => {
    await mkdir(join(managed(), 'leftover'), { recursive: true });
    await writeFile(join(managed(), 'note.txt'), 'x');
    expect((await removeBacklog({ homes: b.homes, name: 'acme', purge: true })).purged).toBe(
      managed(),
    );
  });

  test('a repo without backlog config is checked on all branches', async () => {
    const stray = join(managed(), 'stray');
    await git(['clone', '-q', b.remote as string, stray], { cwd: managed() });
    await rm(join(stray, BACKLOG_CONFIG));
    await git(['-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-qam', 'weg'], {
      cwd: stray,
    });
    const err = await catchErrAsync(() =>
      removeBacklog({ homes: b.homes, name: 'acme', purge: true }),
    );
    expect(err.message).toBe(
      `Der verwaltete Clone »${await physicalPath(stray)}« enthält Commits, die auf keiner Remote liegen (Branches: »main«)`,
    );
  });
});

test('remove without --purge deletes nothing', async () => {
  const r = await removeBacklog({ homes: b.homes, name: 'acme' });
  expect(r.purged).toBeUndefined();
  expect(await exists(join(b.root, BACKLOG_CONFIG))).toBe(true);
  expect((await catchErrAsync(() => removeBacklog({ homes: b.homes, name: 'acme' }))).code).toBe(
    'not_found',
  );
});

test('purge of a backlog registered again meanwhile is a conflict', async () => {
  const err = await catchErrAsync(() =>
    removeBacklog(
      { homes: b.homes, name: 'acme', purge: true },
      { beforePurge: async () => void (await registerBacklog(b.homes, { name: 'acme' })) },
    ),
  );
  expect(err.code).toBe('conflict');
  expect(await exists(join(b.root, BACKLOG_CONFIG))).toBe(true);
});

test('show names the working copy of the host with its anchor', async () => {
  const cfg = await readUserConfig(b.homes.backeHome);
  const r = await showBacklog(b.homes, cfg, 'acme');
  const anchor = await readLocalState(b.root, 'anchor');
  expect(r.entry.name).toBe('acme');
  expect(r.workingCopy).toEqual({ path: b.root, exists: true, anchor });
  expect((await catchErrAsync(() => showBacklog(b.homes, cfg, 'nope'))).code).toBe('not_found');
});

test('show refuses a clone symlink that leaves BACKE_HOME', async () => {
  await registerBacklog(other.homes, { name: 'zed' });
  const outside = await tempDir();
  await mkdir(join(other.homes.backeHome, 'backlogs', 'zed'), { recursive: true });
  await symlink(outside, managedClonePath(other.homes, 'zed'));
  const cfg = await readUserConfig(other.homes.backeHome);
  expect((await catchErrAsync(() => showBacklog(other.homes, cfg, 'zed'))).code).toBe('validation');
});

test('show treats a file in place of the clone directory as a missing working copy', async () => {
  await registerBacklog(other.homes, { name: 'zed' });
  await mkdir(other.homes.backeHome, { recursive: true });
  await writeFile(join(other.homes.backeHome, 'backlogs'), 'kein Verzeichnis\n');
  const shown = await showBacklog(other.homes, await readUserConfig(other.homes.backeHome), 'zed');
  expect(shown.workingCopy).toMatchObject({ exists: false });
});

test('purge and show of a backlog without managed clones', async () => {
  await registerBacklog(other.homes, { name: 'zed' });
  await setIdentity(other.homes, 'zed', 'spw', '/key');
  const cfg = await readUserConfig(other.homes.backeHome);
  const shown = await showBacklog(other.homes, cfg, 'zed');
  expect(shown.workingCopy).toEqual({
    path: managedClonePath(other.homes, 'zed'),
    exists: false,
  });
  expect(await removeBacklog({ homes: other.homes, name: 'zed', purge: true })).toEqual({
    purged: undefined,
  });
});

const NEWER = BACKLOG_FORMAT_VERSION + 1;

test('cloning a newer format succeeds with a read-only notice', async () => {
  const config = await readFile(join(b.root, BACKLOG_CONFIG), 'utf8');
  await rawCommit(b.root, {
    files: { [BACKLOG_CONFIG]: config.replace(/"version":\s*\d+/, `"version": ${NEWER}`) },
    key: b.key,
    actor: 'spw',
    op: 'manual',
  });
  await push();
  const r = await cloneBacklog({
    homes: other.homes,
    env: other.env,
    url: b.remote as string,
  });
  expect(r.notices).toEqual([
    `Backlog-Format ${NEWER} ist neuer als dieses backe (${BACKLOG_FORMAT_VERSION}); nur lesen`,
  ]);
  expect(await exists(join(r.root, BACKLOG_CONFIG))).toBe(true);
});

test('a failed final move leaves no registration behind', async () => {
  const target = managedClonePath(other.homes, 'acme');
  const err = await catchErrAsync(() =>
    cloneBacklog(
      { homes: other.homes, env: other.env, url: b.remote as string },
      {
        beforeFinish: async () => {
          await mkdir(dirname(target), { recursive: true });
          await writeFile(target, 'x');
        },
      },
    ),
  );
  expect(err.code).toBe('conflict');
  expect((await readUserConfig(other.homes.backeHome)).backlogs?.acme).toBeUndefined();
  expect(await tempEntries(other.homes)).toEqual([]);
});

test('a failed final move keeps a registration that existed before the call', async () => {
  await registerBacklog(other.homes, { name: 'acme', remote: b.remote as string });
  const target = managedClonePath(other.homes, 'acme');
  const err = await catchErrAsync(() =>
    cloneBacklog(
      { homes: other.homes, env: other.env, url: b.remote as string },
      {
        beforeFinish: async () => {
          await mkdir(dirname(target), { recursive: true });
          await writeFile(target, 'x');
        },
      },
    ),
  );
  expect(err.code).toBe('conflict');
  expect((await readUserConfig(other.homes.backeHome)).backlogs?.acme?.remote).toBe(b.remote);
});

const lfsInstalled = await git(['lfs', 'version'], { cwd: '/' }).then(
  () => true,
  () => false,
);

/** spw schaltet attachments.lfs an und legt ein Issue mit Anhang an; liefert dessen ID. */
async function lfsAttachment(): Promise<string> {
  const ctx = await b.context();
  const config = await readFile(join(b.root, BACKLOG_CONFIG), 'utf8');
  await executeWrite(ctx, {
    kind: 'manual',
    subject: 'lfs an',
    changes: [
      {
        path: BACKLOG_CONFIG,
        content: config.replace(/\n}\n$/, ',\n  "attachments": { "lfs": true }\n}\n'),
      },
    ],
  });
  const id = (await createIssue(ctx, { title: 'Mit Anhang' })).id as string;
  await executeWrite(ctx, {
    kind: 'op',
    op: { op: 'attach.add', id, name: 'log', file: 'log.txt', content: Buffer.from('Bytes\n') },
  });
  return id;
}

const cloneOther = () =>
  cloneBacklog({ homes: other.homes, env: other.env, url: b.remote as string });

test.skipIf(!lfsInstalled)(
  'a clone with attachments.lfs pulls the attachment content',
  async () => {
    const id = await lfsAttachment();
    await git(['lfs', 'push', 'origin', 'main'], { cwd: b.root });
    await push();

    const r = await cloneOther();

    expect(r.notices).toEqual([]);
    expect(await readFile(join(r.root, attachmentsDir(id), 'log.txt'), 'utf8')).toBe('Bytes\n');
  },
);

/** Was `git lfs install` global einträgt: Ein Checkout lädt LFS-Objekte dann selbst herunter. */
const GLOBAL_LFS_FILTER =
  '[filter "lfs"]\n\tclean = git-lfs clean -- %f\n\tsmudge = git-lfs smudge -- %f\n' +
  '\tprocess = git-lfs filter-process\n\trequired = true\n';

describe.skipIf(!lfsInstalled)('a clone whose lfs objects are missing on the remote', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test.each([false, true])('still lands with a notice (global lfs filter: %s)', async (global) => {
    const id = await lfsAttachment();
    // Ohne pre-push-Hook kommt der Commit an, das LFS-Objekt nicht.
    await git(['push', '-q', '--no-verify', 'origin', 'main'], { cwd: b.root });
    if (global) {
      const file = join(await tempDir(), 'gitconfig');
      await writeFile(file, GLOBAL_LFS_FILTER);
      vi.stubEnv('GIT_CONFIG_GLOBAL', file);
    }

    const r = await cloneOther();

    expect(r.notices).toEqual([expect.stringMatching(/^git lfs pull fehlgeschlagen: \S/)]);
    expect(await readFile(join(r.root, attachmentsDir(id), 'log.txt'), 'utf8')).toMatch(
      /^version https:\/\/git-lfs\.github\.com\/spec\/v1\n/,
    );
  });
});
