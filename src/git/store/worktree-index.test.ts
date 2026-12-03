import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tempDir } from '../../../test/helpers/backlog.ts';
import { git } from '../exec.ts';
import type { ObjectFormat } from './objects.ts';
import { openRepo, type RepoProfile } from './profile.ts';
import { indexTrees, readIndex } from './worktree-index.ts';

/** Namen, deren Reihenfolge im Index und im Baum `/` entscheidet, dazu Exec-Bit und Symlink. */
const FILES = ['a-b', 'a.b/y.md', 'a/x.md', 'a/z/deep.md', 'a0', 'issues/7f/bk-7f3k2/issue.md'];

async function repo(
  format: ObjectFormat = 'sha1',
): Promise<{ root: string; profile: RepoProfile }> {
  const root = await tempDir();
  await git(['init', '-q', '-b', 'main', `--object-format=${format}`], { cwd: root });
  for (const path of FILES) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), `${path}\n`);
  }
  await writeFile(join(root, 'run.sh'), '#!/bin/sh\n', { mode: 0o755 });
  await symlink('a-b', join(root, 'link'));
  await git(['add', '-A'], { cwd: root });
  await git(['-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '-q', '-m', 'x'], {
    cwd: root,
  });
  return { root, profile: openRepo(root) as RepoProfile };
}

/** Pfad, Modus und Blob-ID wie `git ls-files -s`, nur Stufe 0. */
async function lsFiles(root: string): Promise<{ path: string; mode: number; oid: string }[]> {
  const { stdout } = await git(['ls-files', '-s', '-z'], { cwd: root });
  return stdout
    .split('\0')
    .filter((l) => l !== '')
    .map((l) => {
      const [meta = '', path = ''] = l.split('\t');
      const [mode = '', oid = ''] = meta.split(' ');
      return { path, mode: Number.parseInt(mode, 8), oid };
    });
}

describe.each(['sha1', 'sha256'] as const)('readIndex (%s)', (format) => {
  test('reads what git ls-files lists, in index order', async () => {
    const { root, profile } = await repo(format);
    expect(readIndex(profile)).toEqual(await lsFiles(root));
  });

  test('reads version 3 with extended flags and version 4 with compressed paths', async () => {
    const { root, profile } = await repo(format);
    await writeFile(join(root, 'new.md'), 'neu\n');
    await git(['add', '-N', 'new.md'], { cwd: root });
    await git(['update-index', '--skip-worktree', 'a/x.md'], { cwd: root });
    expect(readIndex(profile)).toEqual(await lsFiles(root));
    await git(['update-index', '--index-version', '4'], { cwd: root });
    expect(readIndex(profile)).toEqual(await lsFiles(root));
  });
});

test('readIndex declines an index that does not stand alone', async () => {
  const { root, profile } = await repo();
  expect(readIndex(profile)).toBeDefined();
  process.env.GIT_INDEX_FILE = join(root, '.git', 'index');
  try {
    expect(readIndex(profile)).toBeUndefined();
  } finally {
    delete process.env.GIT_INDEX_FILE;
  }
  await git(['update-index', '--split-index'], { cwd: root });
  expect(readIndex(profile)).toBeUndefined();
});

test('readIndex declines conflict stages and a missing index', async () => {
  const { root, profile } = await repo();
  const commit = (msg: string) =>
    git(['-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '-qam', msg], {
      cwd: root,
    });
  await git(['switch', '-q', '-c', 'side'], { cwd: root });
  await writeFile(join(root, 'a0'), 'side\n');
  await commit('side');
  await git(['switch', '-q', 'main'], { cwd: root });
  await writeFile(join(root, 'a0'), 'main\n');
  await commit('main');
  await git(['-c', 'user.name=t', '-c', 'user.email=t@example.test', 'merge', '-q', 'side'], {
    cwd: root,
    okExitCodes: [1],
  });
  expect(readIndex(profile)).toBeUndefined();

  const empty = await tempDir();
  await git(['init', '-q'], { cwd: empty });
  expect(readIndex(openRepo(empty) as RepoProfile)).toBeUndefined();
});

describe.each(['sha1', 'sha256'] as const)('indexTrees (%s)', (format) => {
  test('gives every directory the ID git write-tree gives it', async () => {
    const { root, profile } = await repo(format);
    const trees = indexTrees(readIndex(profile) ?? [], format);
    const written = (await git(['write-tree'], { cwd: root })).stdout.trim();
    expect(trees.get('')?.oid).toBe(written);
    for (const dir of ['a', 'a.b', 'a/z', 'issues', 'issues/7f', 'issues/7f/bk-7f3k2']) {
      const oid = (await git(['rev-parse', `HEAD:${dir}`], { cwd: root })).stdout.trim();
      expect(trees.get(dir)?.oid).toBe(oid);
    }
  });

  test('each directory spans exactly its entries', async () => {
    const { profile } = await repo(format);
    const entries = readIndex(profile) ?? [];
    const trees = indexTrees(entries, format);
    for (const [dir, { from, to }] of trees) {
      const under = entries.filter((e) => dir === '' || e.path.startsWith(`${dir}/`));
      expect(entries.slice(from, to)).toEqual(under);
    }
  });

  test('an intent-to-add entry only changes the IDs', async () => {
    const { root, profile } = await repo(format);
    const before = indexTrees(readIndex(profile) ?? [], format);
    await writeFile(join(root, 'a/new.md'), 'neu\n');
    await git(['add', '-N', 'a/new.md'], { cwd: root });
    const after = indexTrees(readIndex(profile) ?? [], format);
    expect(after.get('a')?.oid).not.toBe(before.get('a')?.oid);
    expect(after.get('a.b')?.oid).toBe(before.get('a.b')?.oid);
  });
});
