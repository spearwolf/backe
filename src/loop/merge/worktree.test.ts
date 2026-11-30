import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { tempDir } from '../../../test/helpers/backlog.ts';
import { bareRemoteRepo, revParse } from '../../../test/helpers/git.ts';
import type { Homes } from '../../context/paths.ts';
import { BackeError } from '../../core/errors.ts';
import { git } from '../../git/exec.ts';
import { headState } from '../../git/repo.ts';
import { LoopConfigSchema } from '../config.ts';
import { openMemoryStateDb } from '../db/open.ts';
import { kvGet, kvSet } from '../db/tables.ts';
import { loopPaths } from '../paths.ts';
import { MERGE_DIR, mergeWorktreePath, prepareIfChanged, resetMergeWorktree } from './worktree.ts';

async function setup() {
  const { clone, env } = await bareRemoteRepo();
  const sha = await revParse(clone, 'HEAD');
  const path = join(await tempDir(), 'wt', 'web', MERGE_DIR);
  return { clone, env, sha, path };
}

describe('resetMergeWorktree', () => {
  it('creates a detached worktree when missing', async () => {
    const t = await setup();
    const r = await resetMergeWorktree({ ...t, baseSha: t.sha, keep: [] });
    expect(r).toEqual({ recreated: true });
    expect(await revParse(t.path, 'HEAD')).toBe(t.sha);
    const branch = await git(['symbolic-ref', '-q', 'HEAD'], { cwd: t.path, okExitCodes: [1] });
    expect(branch.exitCode).toBe(1);
  });

  it('keeps entries at any depth, drops other untracked files', async () => {
    const t = await setup();
    await resetMergeWorktree({ ...t, baseSha: t.sha, keep: ['node_modules'] });
    for (const f of ['node_modules/x', 'packages/web/node_modules/y', 'dist/z']) {
      await mkdir(join(t.path, f, '..'), { recursive: true });
      await writeFile(join(t.path, f), '');
    }
    await writeFile(join(t.path, 'a'), 'dirty\n');

    const r = await resetMergeWorktree({ ...t, baseSha: t.sha, keep: ['node_modules'] });

    expect(r).toEqual({ recreated: false });
    expect(existsSync(join(t.path, 'node_modules/x'))).toBe(true);
    expect(existsSync(join(t.path, 'packages/web/node_modules/y'))).toBe(true);
    expect(existsSync(join(t.path, 'dist'))).toBe(false);
    expect((await git(['status', '--short', '--untracked-files=no'], { cwd: t.path })).stdout).toBe(
      '',
    );
  });

  it("keeps only the root entry for '/node_modules'", async () => {
    const t = await setup();
    await resetMergeWorktree({ ...t, baseSha: t.sha, keep: ['/node_modules'] });
    for (const f of ['node_modules/x', 'packages/web/node_modules/y']) {
      await mkdir(join(t.path, f, '..'), { recursive: true });
      await writeFile(join(t.path, f), '');
    }

    await resetMergeWorktree({ ...t, baseSha: t.sha, keep: ['/node_modules'] });

    expect(existsSync(join(t.path, 'node_modules/x'))).toBe(true);
    expect(existsSync(join(t.path, 'packages'))).toBe(false);
  });

  it('moves the worktree to a new base', async () => {
    const t = await setup();
    await resetMergeWorktree({ ...t, baseSha: t.sha, keep: [] });
    await writeFile(join(t.clone, 'b'), 'b\n');
    await git(['add', 'b'], { cwd: t.clone, env: t.env });
    await git(['commit', '-q', '-m', 'b'], { cwd: t.clone, env: t.env });
    const next = await revParse(t.clone, 'HEAD');

    await resetMergeWorktree({ ...t, baseSha: next, keep: [] });

    expect(await revParse(t.path, 'HEAD')).toBe(next);
  });

  it('recreates a locked worktree', async () => {
    const t = await setup();
    await resetMergeWorktree({ ...t, baseSha: t.sha, keep: [] });
    await writeFile(join(t.clone, '.git/worktrees', MERGE_DIR, 'locked'), 'crash\n');
    await writeFile(join(t.path, 'junk'), '');

    const r = await resetMergeWorktree({ ...t, baseSha: t.sha, keep: [] });

    expect(r).toEqual({ recreated: true });
    expect(existsSync(join(t.path, 'junk'))).toBe(false);
    expect(await revParse(t.path, 'HEAD')).toBe(t.sha);
  });

  it('recreates a deleted directory', async () => {
    const t = await setup();
    await resetMergeWorktree({ ...t, baseSha: t.sha, keep: [] });
    await rm(t.path, { recursive: true });

    const r = await resetMergeWorktree({ ...t, baseSha: t.sha, keep: [] });

    expect(r).toEqual({ recreated: true });
    expect(await revParse(t.path, 'HEAD')).toBe(t.sha);
  });

  it('recreates when the reset fails', async () => {
    const t = await setup();
    await resetMergeWorktree({ ...t, baseSha: t.sha, keep: [] });
    await writeFile(join(t.path, '.git'), 'gitdir: /nonexistent\n');

    const r = await resetMergeWorktree({ ...t, baseSha: t.sha, keep: [] });

    expect(r).toEqual({ recreated: true });
    expect(await revParse(t.path, 'HEAD')).toBe(t.sha);
  });

  it.each([
    ['ein abgebrochener Rebase', ['rebase', 'side']],
    ['ein abgebrochener Revert', ['revert', '--no-edit', 'side']],
    ['ein abgebrochener Cherry-Pick', ['cherry-pick', 'side']],
  ])('recreates after %s, which a hard reset leaves behind', async (_name, args) => {
    const t = await setup();
    await resetMergeWorktree({ ...t, baseSha: t.sha, keep: [] });
    const g = (...a: string[]) => git(a, { cwd: t.path, env: t.env, okExitCodes: [1] });
    // `side` ändert `a` gegen die Spitze des Worktrees: Der Schritt bleibt im Konflikt stehen.
    await g('checkout', '-q', '-b', 'side');
    await writeFile(join(t.path, 'a'), 'side\n');
    await g('commit', '-q', '-am', 'side');
    await g('checkout', '-q', '--detach', t.sha);
    await writeFile(join(t.path, 'a'), 'merge\n');
    await g('commit', '-q', '-am', 'merge');
    if (args[0] === 'revert') {
      await writeFile(join(t.path, 'a'), 'later\n');
      await g('commit', '-q', '-am', 'later');
    }
    expect((await g(...args)).exitCode).toBe(1);
    expect((await headState(t.path)).operation).toBeDefined();

    const r = await resetMergeWorktree({ ...t, baseSha: t.sha, keep: [] });

    expect(r).toEqual({ recreated: true });
    expect(await headState(t.path)).toMatchObject({ operation: undefined, head: t.sha });
    expect((await git(['status', '--porcelain'], { cwd: t.path })).stdout).toBe('');
  });

  it('throws unexpected when even the recreation fails', async () => {
    const t = await setup();
    const err = await resetMergeWorktree({ ...t, baseSha: 'f'.repeat(40), keep: [] }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(BackeError);
    expect((err as BackeError).code).toBe('unexpected');
  });
});

describe('prepareIfChanged', () => {
  let db: DatabaseSync;
  let dir: string;
  let ran: string[];
  beforeEach(async () => {
    db = openMemoryStateDb();
    dir = await tempDir();
    ran = [];
    await writeFile(join(dir, 'lock'), 'v1');
  });
  const prepare = { run: ['install', 'build'], when_changed: ['lock'] };
  const call = (over: { code?: number; prepare?: typeof prepare | undefined } = {}) =>
    prepareIfChanged({
      db,
      repo: 'web',
      path: dir,
      prepare: 'prepare' in over ? over.prepare : prepare,
      run: async (cmd) => {
        ran.push(cmd);
        return cmd === 'build' ? (over.code ?? 0) : 0;
      },
    });

  it('runs first, skips on equal lockfile, runs again after a change', async () => {
    expect(await call()).toBe('ran');
    expect(ran).toEqual(['install', 'build']);
    expect(await call()).toBe('skipped');
    expect(ran).toHaveLength(2);
    await writeFile(join(dir, 'lock'), 'v2');
    expect(await call()).toBe('ran');
    expect(ran).toHaveLength(4);
  });

  it('runs again once the commands change, with the inputs unchanged', async () => {
    expect(await call()).toBe('ran');
    const changed = { run: ['install --frozen-lockfile', 'build'], when_changed: ['lock'] };
    expect(await call({ prepare: changed })).toBe('ran');
    expect(ran).toEqual(['install', 'build', 'install --frozen-lockfile', 'build']);
    expect(await call({ prepare: changed })).toBe('skipped');
    // Dieselben Kommandos anders aufgeteilt sind andere Kommandos.
    expect(
      await call({ prepare: { run: ['install --frozen-lockfile build'], when_changed: ['lock'] } }),
    ).toBe('ran');
  });

  it('runs again once the hash is deleted (after a recreation)', async () => {
    await call();
    db.prepare("DELETE FROM kv WHERE key = 'prepare_hash:web'").run();
    expect(await call()).toBe('ran');
  });

  it('fails on the first non-zero exit and keeps the old hash', async () => {
    kvSet(db, 'prepare_hash:web', 'old');
    expect(await call({ code: 1 })).toBe('failed');
    expect(kvGet(db, 'prepare_hash:web')).toBe('old');
    expect(await call()).toBe('ran');
  });

  it('stops after the failing command', async () => {
    const r = await prepareIfChanged({
      db,
      repo: 'web',
      path: dir,
      prepare,
      run: async (cmd) => {
        ran.push(cmd);
        return 2;
      },
    });
    expect(r).toBe('failed');
    expect(ran).toEqual(['install']);
  });

  it('treats a missing file differently from an empty one', async () => {
    const p = { run: ['x'], when_changed: ['gone'] };
    expect(await call({ prepare: p })).toBe('ran');
    expect(await call({ prepare: p })).toBe('skipped');
    await writeFile(join(dir, 'gone'), '');
    expect(await call({ prepare: p })).toBe('ran');
  });

  it('skips without prepare', async () => {
    expect(await call({ prepare: undefined })).toBe('skipped');
    expect(ran).toEqual([]);
  });

  it('propagates unreadable entries', async () => {
    await mkdir(join(dir, 'isdir'));
    await expect(call({ prepare: { run: ['x'], when_changed: ['isdir'] } })).rejects.toThrow();
  });
});

describe('mergeWorktreePath', () => {
  it('lies under the repo worktree root', async () => {
    const cfg = LoopConfigSchema.parse({
      human: 'h',
      harness: 'fake',
      harnesses: { fake: { runtime: 'acp', command: ['fake'] } },
      repos: { web: {}, api: { worktrees: '/abs/wt' } },
    });
    const homes = { home: '/h', backeHome: '/h/.backe' } as Homes;
    const paths = loopPaths(homes, 'bl');
    expect(mergeWorktreePath(cfg, paths, homes, 'api')).toBe('/abs/wt/api/_merge');
    expect(mergeWorktreePath(cfg, paths, homes, 'web')).toBe(
      join(paths.worktrees, 'web', '_merge'),
    );
  });
});
