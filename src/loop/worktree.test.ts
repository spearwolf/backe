import { existsSync } from 'node:fs';
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tempDir } from '../../test/helpers/backlog.ts';
import { bareRemote, revParse } from '../../test/helpers/git.ts';
import { BackeError } from '../core/errors.ts';
import { normalizeRepoUrl } from '../core/url.ts';
import { git } from '../git/exec.ts';
import { ensureWorktree, matchingRemote, removeWorktree, resolveBase } from './worktree.ts';

const ID = {
  GIT_AUTHOR_NAME: 'T',
  GIT_AUTHOR_EMAIL: 't@example.invalid',
  GIT_COMMITTER_NAME: 'T',
  GIT_COMMITTER_EMAIL: 't@example.invalid',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
};

const g = (cwd: string, ...args: string[]) => git(args, { cwd, env: ID });

async function commit(cwd: string, file: string): Promise<string> {
  await writeFile(join(cwd, file), `${file}\n`);
  await g(cwd, 'add', file);
  await g(cwd, 'commit', '-q', '-m', file);
  return revParse(cwd, 'HEAD');
}

async function newClone(): Promise<{ tmp: string; clone: string }> {
  const tmp = await tempDir();
  const clone = join(tmp, 'clone');
  await mkdir(clone);
  await g(clone, 'init', '-q', '-b', 'main');
  await commit(clone, 'a');
  return { tmp, clone };
}

async function withRemote() {
  const { tmp, clone } = await newClone();
  const remote = await bareRemote();
  await g(clone, 'remote', 'add', 'origin', remote);
  await g(clone, 'push', '-q', 'origin', 'main');
  return { tmp, clone, remote };
}

const repoOf = (canonical: string) => ({ canonical, defaultRef: 'main' });
const MAIN = { ref: 'refs/heads/main' };

test('Remote zwei Commits weiter als der ausgecheckte lokale main: Worktree auf Remote-Stand, main unberührt', async () => {
  const { tmp, clone, remote } = await withRemote();
  const other = join(tmp, 'other');
  await g(tmp, 'clone', '-q', remote, other);
  await commit(other, 'b');
  const tip = await commit(other, 'c');
  await g(other, 'push', '-q', 'origin', 'main');
  const localBefore = await revParse(clone, 'main');

  const base = await resolveBase(clone, repoOf(normalizeRepoUrl(remote)));
  expect(base).toEqual({ ref: 'refs/remotes/origin/main', remote: 'origin' });

  const path = join(tmp, 'wt', 'bk-1');
  await ensureWorktree({ clone, path, branch: 'backstube/bk-1', base });
  expect(await revParse(path, 'HEAD')).toBe(tip);
  expect(await revParse(clone, 'main')).toBe(localBefore);
  expect((await g(clone, 'branch', '--show-current')).stdout.trim()).toBe('main');
  const track = await git(['config', '--get', 'branch.backstube/bk-1.remote'], {
    cwd: clone,
    env: ID,
    okExitCodes: [1],
  });
  expect(track.exitCode).toBe(1);
});

test('mehrere passende Remotes: origin gewinnt, sonst der erste', async () => {
  const { clone, remote } = await withRemote();
  await g(clone, 'remote', 'add', 'aaa', remote);
  const repo = repoOf(normalizeRepoUrl(remote));
  expect((await resolveBase(clone, repo)).ref).toBe('refs/remotes/origin/main');
  await g(clone, 'remote', 'rename', 'origin', 'zzz');
  await g(clone, 'fetch', '-q', 'aaa');
  expect((await resolveBase(clone, repo)).ref).toBe('refs/remotes/aaa/main');
});

test('ohne Remote und mit fremder oder unlesbarer Remote-URL: refs/heads/<ref>, kein Fetch', async () => {
  const { clone } = await newClone();
  expect(await resolveBase(clone, repoOf('example.com/x/y'))).toEqual(MAIN);
  await g(clone, 'remote', 'add', 'origin', 'https://example.com/other/repo.git');
  expect(await resolveBase(clone, repoOf('example.com/x/y'))).toEqual(MAIN);
  await g(clone, 'remote', 'add', 'weird', 'not a url');
  expect(await resolveBase(clone, repoOf('example.com/x/y'))).toEqual(MAIN);
});

// repos.md §2.4: Ein Project-Repo ohne `url` hat keinen passenden Remote, auch wenn der Clone
// einen trägt; die Basis ist der lokale Branch, und es wird nichts geholt.
test('ohne url: kein passender Remote trotz origin, refs/heads/<ref>, kein Fetch', async () => {
  const { tmp, clone, remote } = await withRemote();
  const other = join(tmp, 'other');
  await g(tmp, 'clone', '-q', remote, other);
  await commit(other, 'b');
  await g(other, 'push', '-q', 'origin', 'main');
  expect(await matchingRemote(clone, undefined)).toBeUndefined();
  expect(await resolveBase(clone, { defaultRef: 'main' })).toEqual(MAIN);
  expect(
    (await g(clone, 'rev-parse', '-q', '--verify', 'refs/remotes/origin/main')).stdout.trim(),
  ).toBe(await revParse(clone, 'main'));
});

test('Fetch scheitert: BackeError unexpected, kein Worktree', async () => {
  const { tmp, clone, remote } = await withRemote();
  const canonical = normalizeRepoUrl(remote);
  await rm(remote, { recursive: true, force: true });
  const err = await resolveBase(clone, repoOf(canonical)).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(BackeError);
  expect((err as BackeError).code).toBe('unexpected');
  expect((err as BackeError).message).toContain('git fetch');
  expect(existsSync(join(tmp, 'wt'))).toBe(false);
});

test('zweiter ensureWorktree auf denselben Pfad erkennt ihn wieder, kein neuer Branch', async () => {
  const { tmp, clone } = await newClone();
  const input = { clone, path: join(tmp, 'wt', 'bk-1'), branch: 'backstube/bk-1', base: MAIN };
  await ensureWorktree(input);
  await ensureWorktree(input);
  const branches = (await g(clone, 'branch', '--list', 'backstube/*')).stdout.trim().split('\n');
  expect(branches).toHaveLength(1);
});

test('Branch da, Verzeichnis fehlt: Worktree aus bestehendem Branch, Basis ignoriert', async () => {
  const { tmp, clone } = await newClone();
  const path = join(tmp, 'wt', 'bk-1');
  const input = { clone, path, branch: 'backstube/bk-1', base: MAIN };
  await ensureWorktree(input);
  const work = await commit(path, 'work');
  await rm(path, { recursive: true, force: true }); // Registrierung bleibt verwaist
  await commit(clone, 'later');
  await ensureWorktree(input);
  expect(await revParse(path, 'HEAD')).toBe(work);
});

test('Pfad existiert, ist aber nicht der Worktree des Branches: unexpected', async () => {
  const { tmp, clone } = await newClone();
  const plain = join(tmp, 'plain');
  await mkdir(plain);
  const e1 = await ensureWorktree({ clone, path: plain, branch: 'b1', base: MAIN }).catch(
    (e: unknown) => e,
  );
  expect(e1).toBeInstanceOf(BackeError);
  expect((e1 as BackeError).code).toBe('unexpected');

  const path = join(tmp, 'wt', 'x');
  await ensureWorktree({ clone, path, branch: 'b2', base: MAIN });
  const e2 = await ensureWorktree({ clone, path, branch: 'b3', base: MAIN }).catch(
    (e: unknown) => e,
  );
  expect(e2).toBeInstanceOf(BackeError);
  expect((e2 as BackeError).code).toBe('unexpected');
});

test('removeWorktree mit und ohne branch; Fehlendes ist kein Fehler', async () => {
  const { tmp, clone } = await newClone();
  const p1 = join(tmp, 'wt', 'one');
  const p2 = join(tmp, 'wt', 'two');
  await ensureWorktree({ clone, path: p1, branch: 'backstube/one', base: MAIN });
  await ensureWorktree({ clone, path: p2, branch: 'backstube/two', base: MAIN });
  await writeFile(join(p1, 'dirty'), 'x'); // --force räumt auch Unsauberes ab

  expect(await removeWorktree({ clone, path: p1 })).toBeUndefined();
  expect(existsSync(p1)).toBe(false);
  expect((await g(clone, 'branch', '--list', 'backstube/one')).stdout).not.toBe('');

  const tip = await revParse(clone, 'backstube/two');
  // Der gelöschte Branch samt Commit: Damit lässt er sich wiederherstellen.
  expect(await removeWorktree({ clone, path: p2, branch: 'backstube/two' })).toEqual({
    branch: 'backstube/two',
    sha: tip,
  });
  expect(existsSync(p2)).toBe(false);
  expect((await g(clone, 'branch', '--list', 'backstube/two')).stdout).toBe('');

  expect(await removeWorktree({ clone, path: p2, branch: 'backstube/two' })).toBeUndefined();
  expect((await g(clone, 'worktree', 'list', '--porcelain')).stdout).not.toContain('wt/');
});

test('removeWorktree entfernt einen gesperrten Worktree', async () => {
  const { tmp, clone } = await newClone();
  const path = join(tmp, 'wt', 'locked');
  await ensureWorktree({ clone, path, branch: 'backstube/locked', base: MAIN });
  await g(clone, 'worktree', 'lock', path);
  await removeWorktree({ clone, path, branch: 'backstube/locked' });
  expect(existsSync(path)).toBe(false);
  expect((await g(clone, 'branch', '--list', 'backstube/locked')).stdout).toBe('');
});

// Als root ignoriert das Dateisystem den entzogenen Schreibzugriff, der remove gelingt dann.
test.skipIf(process.getuid?.() === 0)(
  'removeWorktree: ein echt scheiternder remove kommt als unexpected an',
  async () => {
    const { tmp, clone } = await newClone();
    const path = join(tmp, 'wt', 'stuck');
    await ensureWorktree({ clone, path, branch: 'backstube/stuck', base: MAIN });
    const sub = join(path, 'sub');
    await mkdir(sub);
    await writeFile(join(sub, 'f'), 'x');
    await chmod(sub, 0o500);
    try {
      const err = await removeWorktree({ clone, path }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(BackeError);
      expect((err as BackeError).code).toBe('unexpected');
    } finally {
      await chmod(sub, 0o700);
    }
  },
);

test('resolveBase holt auch ohne konfigurierte Fetch-Refspec den frischen Stand', async () => {
  const { tmp, clone, remote } = await withRemote();
  const other = join(tmp, 'other');
  await g(tmp, 'clone', '-q', remote, other);
  const tip = await commit(other, 'b');
  await g(other, 'push', '-q', 'origin', 'main');
  await g(clone, 'config', '--unset-all', 'remote.origin.fetch');
  const base = await resolveBase(clone, repoOf(normalizeRepoUrl(remote)));
  expect(await revParse(clone, base.ref)).toBe(tip);
});

test('Branch an anderem Pfad ausgecheckt: unexpected mit git-Meldung', async () => {
  const { tmp, clone } = await newClone();
  await ensureWorktree({ clone, path: join(tmp, 'wt', 'a'), branch: 'backstube/x', base: MAIN });
  const err = await ensureWorktree({
    clone,
    path: join(tmp, 'wt', 'b'),
    branch: 'backstube/x',
    base: MAIN,
  }).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(BackeError);
  expect((err as BackeError).code).toBe('unexpected');
  expect((err as BackeError).message).toContain('git worktree');
});
