import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tempDir } from '../../test/helpers/backlog.ts';
import { catchErrAsync } from '../../test/helpers/catch.ts';
import { viaCli } from '../../test/helpers/git.ts';
import { hasLfsFilter } from '../services/lfs.ts';
import { git } from './exec.ts';
import { branchesWithUnpushed, cloneRoot, gitRemotes, gitToplevel, remoteUrl } from './query.ts';
import * as profile from './store/profile.ts';

/** Setzt für `fn` eine globale Git-Config mit `text` (sonst `/dev/null`, vitest.config.ts). */
async function withGlobalConfig<T>(text: string, fn: () => Promise<T>): Promise<T> {
  const file = join(await tempDir(), 'gitconfig');
  await writeFile(file, text);
  const saved = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = file;
  try {
    return await fn();
  } finally {
    process.env.GIT_CONFIG_GLOBAL = saved;
  }
}

describe('gitToplevel', () => {
  test('toplevel of a nested dir, undefined outside a repo', async () => {
    const dir = await realpath(await tempDir());
    await git(['init', '-q'], { cwd: dir });
    await mkdir(join(dir, 'a/b'), { recursive: true });
    expect(await gitToplevel(join(dir, 'a/b'))).toBe(dir);
    expect(await gitToplevel(await tempDir())).toBeUndefined();
  });

  test('a GIT_DIR in the process environment does not leak into the lookup', async () => {
    const repo = await tempDir();
    await git(['init', '-q'], { cwd: repo });
    const saved = process.env.GIT_DIR;
    process.env.GIT_DIR = join(repo, '.git');
    try {
      expect(await gitToplevel(await tempDir())).toBeUndefined();
    } finally {
      if (saved === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = saved;
    }
  });
});

describe('gitRemotes', () => {
  test('remotes: origin first, then by name', async () => {
    const dir = await tempDir();
    await git(['init', '-q'], { cwd: dir });
    for (const [n, u] of [
      ['zz', 'gh:z/z'],
      ['origin', 'gh:o/o'],
      ['aa', 'gh:a/a'],
    ] as const) {
      await git(['remote', 'add', n, u], { cwd: dir });
    }
    expect(await gitRemotes(dir)).toEqual([
      { name: 'origin', url: 'gh:o/o' },
      { name: 'aa', url: 'gh:a/a' },
      { name: 'zz', url: 'gh:z/z' },
    ]);
  });

  test('no remotes yields an empty list', async () => {
    const dir = await tempDir();
    await git(['init', '-q'], { cwd: dir });
    expect(await gitRemotes(dir)).toEqual([]);
  });
});

describe('remoteUrl', () => {
  test('a URL in the repo config wins over the global one, store and CLI alike', async () => {
    const dir = await tempDir();
    await git(['init', '-q'], { cwd: dir });
    await git(['remote', 'add', 'origin', 'gh:o/o'], { cwd: dir });
    await git(['config', '--add', 'remote.origin.url', 'gh:last/one'], { cwd: dir });
    await withGlobalConfig('[remote "origin"]\n\turl = gh:global\n', async () => {
      expect(await remoteUrl(dir, 'origin')).toBe('gh:last/one');
      expect(await viaCli(dir, () => remoteUrl(dir, 'origin'))).toBe('gh:last/one');
      expect(await remoteUrl(dir, 'Origin')).toBeUndefined();
    });
  });

  test('without a URL in the repo config git answers from the global config', async () => {
    const dir = await tempDir();
    await git(['init', '-q'], { cwd: dir });
    expect(await remoteUrl(dir, 'origin')).toBeUndefined();
    await withGlobalConfig('[remote "origin"]\n\turl = gh:global\n', async () => {
      expect(await remoteUrl(dir, 'origin')).toBe('gh:global');
    });
  });

  test('a worktree config can override the repo config, so git answers', async () => {
    const dir = await tempDir();
    await git(['init', '-q'], { cwd: dir });
    await git(['remote', 'add', 'origin', 'gh:o/o'], { cwd: dir });
    await git(['config', 'extensions.worktreeConfig', 'true'], { cwd: dir });
    await git(['config', '--worktree', 'remote.origin.url', 'gh:worktree'], { cwd: dir });
    expect(await remoteUrl(dir, 'origin')).toBe('gh:worktree');
  });
});

test('hasLfsFilter reads only the repo config, store and CLI alike', async () => {
  const dir = await tempDir();
  await git(['init', '-q'], { cwd: dir });
  await withGlobalConfig('[filter "lfs"]\n\tprocess = git-lfs filter-process\n', async () => {
    expect(await hasLfsFilter(dir)).toBe(false);
    expect(await viaCli(dir, () => hasLfsFilter(dir))).toBe(false);
  });
  await git(['config', 'filter.lfs.process', 'git-lfs filter-process'], { cwd: dir });
  expect(await hasLfsFilter(dir)).toBe(true);
  expect(await viaCli(dir, () => hasLfsFilter(dir))).toBe(true);
});

test('a git error other than "not a git repository" is thrown', async () => {
  const dir = await tempDir();
  await git(['init', '-q'], { cwd: dir });
  await writeFile(join(dir, '.git/config'), '[broken\n');
  expect((await catchErrAsync(() => gitToplevel(dir))).code).toBe('unexpected');
});

describe('branchesWithUnpushed', () => {
  async function commit(dir: string, name: string): Promise<void> {
    await writeFile(join(dir, name), name);
    await git(['add', name], { cwd: dir });
    await git(['-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-q', '-m', name], {
      cwd: dir,
    });
  }

  async function clone(): Promise<string> {
    const remote = join(await tempDir(), 'r.git');
    await git(['init', '--bare', '-q', '-b', 'main', remote], { cwd: await tempDir() });
    const dir = await tempDir();
    await git(['init', '-q', '-b', 'main'], { cwd: dir });
    await git(['remote', 'add', 'origin', remote], { cwd: dir });
    return dir;
  }

  test('lists the branches with commits that no remote-tracking ref contains', async () => {
    const dir = await clone();
    await commit(dir, 'a');
    expect(await branchesWithUnpushed(dir)).toEqual(['main']);
    await git(['push', '-q', 'origin', 'main'], { cwd: dir });
    expect(await branchesWithUnpushed(dir)).toEqual([]);
    await git(['branch', 'side'], { cwd: dir });
    await commit(dir, 'b');
    expect(await branchesWithUnpushed(dir)).toEqual(['main']);
  });

  test('an unservable repo lists the same branches through git', async () => {
    const dir = await clone();
    await commit(dir, 'a');
    await git(['branch', 'side'], { cwd: dir });
    await git(['push', '-q', 'origin', 'side'], { cwd: dir });
    await commit(dir, 'b');
    await git(['pack-refs', '--all'], { cwd: dir });
    await git(['branch', 'loose'], { cwd: dir });
    expect(await branchesWithUnpushed(dir)).toEqual(['loose', 'main']);
    expect(await viaCli(dir, () => branchesWithUnpushed(dir))).toEqual(['loose', 'main']);
  });

  test('a tag with the name of a branch does not change the branch name', async () => {
    const dir = await clone();
    await commit(dir, 'a');
    await git(['branch', 'x'], { cwd: dir });
    await git(['tag', 'x'], { cwd: dir });
    await git(['push', '-q', 'origin', 'main'], { cwd: dir });
    await git(['switch', '-q', 'x'], { cwd: dir });
    await commit(dir, 'b');
    expect(await branchesWithUnpushed(dir)).toEqual(['x']);
  });
});

test('cloneRoot: an unreadable config of the git dir counts as not bare', async () => {
  // EACCES lässt sich nicht portabel herstellen (root liest trotzdem); eingeschoben wird der Fehler
  // beim Lesen der Config, den git selbst nicht sieht.
  const dir = await realpath(await tempDir());
  await git(['init', '-q', join(dir, 'tp')], { cwd: dir });
  const spy = vi.spyOn(profile, 'readIfExists').mockImplementation(() => {
    throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
  });
  try {
    expect(await cloneRoot(join(dir, 'tp'))).toEqual({
      top: join(dir, 'tp'),
      root: join(dir, 'tp'),
      bare: false,
    });
  } finally {
    spy.mockRestore();
  }
});

test('remoteUrl: an unreadable repo config is an unexpected error naming the file, not a raw one', async () => {
  const dir = await realpath(await tempDir());
  await git(['init', '-q'], { cwd: dir });
  // Eingeschoben wie oben: Nur das Lesen der Config in query.ts scheitert, openRepo nicht.
  const spy = vi.spyOn(profile, 'readIfExists').mockImplementation((path: string) => {
    throw Object.assign(new Error(`EACCES: permission denied, open '${path}'`), {
      code: 'EACCES',
      path,
    });
  });
  try {
    const err = await catchErrAsync(() => remoteUrl(dir, 'origin'));
    expect([err.code, err.message]).toEqual([
      'unexpected',
      `${join(dir, '.git', 'config')}: EACCES`,
    ]);
  } finally {
    spy.mockRestore();
  }
});
