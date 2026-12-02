/**
 * `resolveCommit` über Ref-Namen (backe.md §2.26): volle Namen und HEAD liest der Store, alles
 * andere git; ein Repo, das der Store nicht bedient, liefert über die CLI dasselbe.
 */
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { tempDir } from '../../test/helpers/backlog.ts';
import { catchErrAsync } from '../../test/helpers/catch.ts';
import { rawCommit, viaCli } from '../../test/helpers/git.ts';
import { git } from './exec.ts';
import { clearGitCache, resolveCommit } from './history.ts';

vi.mock('./exec.ts', async (original) => {
  const real = await original<typeof import('./exec.ts')>();
  return { ...real, git: vi.fn(real.git) };
});

const IDENT = ['-c', 'user.name=t', '-c', 'user.email=t@example.test'];

async function repo(): Promise<string> {
  const wc = await realpath(await tempDir());
  await git(['init', '-q', '-b', 'main'], { cwd: wc });
  return wc;
}

/** Ergebnis über den Store, dann über die CLI; `gitCalls` zählt die git-Aufrufe des Store-Pfads. */
async function both(wc: string, rev: string): Promise<{ sha: string; gitCalls: number }> {
  clearGitCache();
  vi.mocked(git).mockClear();
  const sha = await resolveCommit(wc, rev);
  const gitCalls = vi.mocked(git).mock.calls.length;
  clearGitCache();
  expect(await viaCli(wc, () => resolveCommit(wc, rev))).toBe(sha);
  return { sha, gitCalls };
}

async function notFound(wc: string, rev: string): Promise<string> {
  clearGitCache();
  const store = await catchErrAsync(() => resolveCommit(wc, rev));
  const cli = await viaCli(wc, () => catchErrAsync(() => resolveCommit(wc, rev)));
  expect({ code: cli.code, message: cli.message }).toEqual({
    code: store.code,
    message: store.message,
  });
  expect(store.code).toBe('not_found');
  return store.message;
}

test('HEAD and branches come from the store without git, loose and packed', async () => {
  const wc = await repo();
  const a = await rawCommit(wc, { files: { x: '1' } });
  await git(['branch', 'side'], { cwd: wc });
  await git(['pack-refs', '--all'], { cwd: wc });
  const b = await rawCommit(wc, { files: { x: '2' } });

  expect(await both(wc, 'HEAD')).toEqual({ sha: b, gitCalls: 0 });
  expect(await both(wc, 'refs/heads/main')).toEqual({ sha: b, gitCalls: 0 });
  expect(await both(wc, 'refs/heads/side')).toEqual({ sha: a, gitCalls: 0 });
  // Kurznamen und Revisionsausdrücke bleiben bei git.
  expect((await both(wc, 'side')).gitCalls).toBe(1);
  expect((await both(wc, 'HEAD~1')).sha).toBe(a);
});

test('a linked worktree resolves its own HEAD', async () => {
  const wc = await repo();
  const a = await rawCommit(wc, { files: { x: '1' } });
  const linked = join(await realpath(await tempDir()), 'wt');
  await git(['worktree', 'add', '-q', '--detach', linked, a], { cwd: wc });
  const b = await rawCommit(wc, { files: { x: '2' } });
  expect((await both(linked, 'HEAD')).sha).toBe(a);
  expect((await both(wc, 'HEAD')).sha).toBe(b);
});

test('other refs are checked and peeled to a commit, missing ones are not found', async () => {
  const wc = await repo();
  const a = await rawCommit(wc, { files: { x: '1' } });
  await git([...IDENT, 'tag', '-a', '-m', 'v', 'v1'], { cwd: wc });
  const tag = (await git(['rev-parse', 'refs/tags/v1'], { cwd: wc })).stdout.trim();
  await git(['update-ref', 'refs/remotes/origin/main', tag], { cwd: wc });
  const tree = (await git(['rev-parse', 'HEAD^{tree}'], { cwd: wc })).stdout.trim();
  await git(['update-ref', 'refs/remotes/origin/tree', tree], { cwd: wc });

  expect((await both(wc, 'refs/remotes/origin/main')).sha).toBe(a);
  expect((await both(wc, 'refs/tags/v1')).sha).toBe(a);
  expect(await notFound(wc, 'refs/remotes/origin/tree')).toBe(
    'Revision refs/remotes/origin/tree nicht gefunden',
  );
  expect(await notFound(wc, 'refs/remotes/origin/gibtsnicht')).toBe(
    'Revision refs/remotes/origin/gibtsnicht nicht gefunden',
  );
});

test('an unborn HEAD is not found', async () => {
  const wc = await repo();
  expect(await notFound(wc, 'HEAD')).toBe('Revision HEAD nicht gefunden');
});
