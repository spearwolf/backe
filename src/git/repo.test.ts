import { mkdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tempDir } from '../../test/helpers/backlog.ts';
import { catchErrAsync } from '../../test/helpers/catch.ts';
import { viaCli } from '../../test/helpers/git.ts';
import { git, PATH_CHUNK } from './exec.ts';
import { assertOnBranch, dirtyPaths, headState, rollbackPaths } from './repo.ts';

// Kleine Blöcke: Eine Pfadliste über mehrere Blöcke braucht so ein paar Dateien statt Tausender.
vi.mock('./exec.ts', async (original) => {
  const real = await original<typeof import('./exec.ts')>();
  return { ...real, PATH_CHUNK: 4, git: vi.fn(real.git) };
});

const IDENT = ['-c', 'user.name=t', '-c', 'user.email=t@example.test'];

async function repo(): Promise<string> {
  const dir = await realpath(await tempDir());
  await git(['init', '-q', '-b', 'main'], { cwd: dir });
  return dir;
}

async function commit(wc: string, message = 'c'): Promise<string> {
  await git([...IDENT, 'commit', '-q', '--allow-empty', '-m', message], { cwd: wc });
  return (await git(['rev-parse', 'HEAD'], { cwd: wc })).stdout.trim();
}

const OPERATIONS = [
  ['rebase-merge', 'rebase'],
  ['rebase-apply', 'rebase'],
  ['MERGE_HEAD', 'merge'],
  ['CHERRY_PICK_HEAD', 'cherry-pick'],
  ['REVERT_HEAD', 'revert'],
] as const;

describe('headState', () => {
  test('head state of a fresh, a committed and a detached repo', async () => {
    const wc = await repo();
    expect(await headState(wc)).toEqual({ branch: 'main', head: undefined, operation: undefined });

    const sha = await commit(wc);
    expect(await headState(wc)).toEqual({ branch: 'main', head: sha, operation: undefined });

    await git(['checkout', '-q', '--detach'], { cwd: wc });
    expect(await headState(wc)).toEqual({ branch: undefined, head: sha, operation: undefined });
  });

  test.each(OPERATIONS)('%s is a running operation', async (marker, operation) => {
    const wc = await repo();
    await commit(wc);
    const path = join(wc, '.git', marker);
    if (marker.startsWith('rebase')) await mkdir(path);
    else await writeFile(path, 'x\n');
    expect((await headState(wc)).operation).toBe(operation);
    const err = await catchErrAsync(() => assertOnBranch(wc, 'main'));
    expect(err.code).toBe('conflict');
    expect(err.message).toBe(`In ${wc} läuft ein ${operation}`);
    expect(err.hint).toBe(`git -C ${wc} ${operation} --abort`);
    await rm(path, { recursive: true });
  });
});

describe('headState over the store and the CLI', () => {
  /** Zustand über den Store ohne einen git-Aufruf, und derselbe über die CLI. */
  async function both(wc: string): Promise<Awaited<ReturnType<typeof headState>>> {
    vi.mocked(git).mockClear();
    const store = await headState(wc);
    expect(vi.mocked(git)).not.toHaveBeenCalled();
    expect(await viaCli(wc, () => headState(wc))).toEqual(store);
    return store;
  }

  test('fresh, committed with packed refs, and detached', async () => {
    const wc = await repo();
    expect(await both(wc)).toEqual({ branch: 'main', head: undefined, operation: undefined });
    const sha = await commit(wc);
    await git(['pack-refs', '--all'], { cwd: wc });
    expect(await both(wc)).toEqual({ branch: 'main', head: sha, operation: undefined });
    await git(['checkout', '-q', '--detach'], { cwd: wc });
    expect(await both(wc)).toEqual({ branch: undefined, head: sha, operation: undefined });
  });

  test('a running operation in a linked worktree is its own, the main worktree has none', async () => {
    const wc = await repo();
    const sha = await commit(wc);
    const linked = join(await realpath(await tempDir()), 'wt');
    await git(['worktree', 'add', '-q', '-b', 'side', linked], { cwd: wc });
    const gitDir = (
      await git(['rev-parse', '--path-format=absolute', '--git-dir'], { cwd: linked })
    ).stdout.trim();
    for (const [marker, operation] of OPERATIONS) {
      const path = join(gitDir, marker);
      if (marker.startsWith('rebase')) await mkdir(path);
      else await writeFile(path, 'x\n');
      expect(await both(linked)).toEqual({ branch: 'side', head: sha, operation });
      expect((await both(wc)).operation).toBeUndefined();
      await rm(path, { recursive: true });
    }
  });
});

describe('assertOnBranch', () => {
  test('returns the head on the expected branch', async () => {
    const wc = await repo();
    const sha = await commit(wc);
    expect(await assertOnBranch(wc, 'main')).toBe(sha);
  });

  test('assertOnBranch on a detached HEAD names git switch', async () => {
    const wc = await repo();
    await commit(wc);
    await git(['checkout', '-q', '--detach'], { cwd: wc });
    const err = await catchErrAsync(() => assertOnBranch(wc, 'main'));
    expect(err.code).toBe('conflict');
    expect(err.message).toBe(`${wc} steht auf keinem Branch (detached HEAD)`);
    expect(err.hint).toBe(`git -C ${wc} switch main`);
  });

  test('another branch is named in the message', async () => {
    const wc = await repo();
    await commit(wc);
    await git(['switch', '-q', '-c', 'feature'], { cwd: wc });
    const err = await catchErrAsync(() => assertOnBranch(wc, 'main'));
    expect(err.code).toBe('conflict');
    expect(err.message).toBe(`${wc} steht auf feature, erwartet main`);
    expect(err.hint).toBe(`git -C ${wc} switch main`);
  });

  test('an unborn branch has no commit yet', async () => {
    const wc = await repo();
    const err = await catchErrAsync(() => assertOnBranch(wc, 'main'));
    expect(err.code).toBe('conflict');
    expect(err.message).toBe(`${wc} hat noch keinen Commit`);
  });
});

describe('rollbackPaths', () => {
  test('rollbackPaths restores changed and deleted files and removes new ones', async () => {
    const wc = await repo();
    await writeFile(join(wc, 'a'), 'A1\n');
    await writeFile(join(wc, 'b'), 'B1\n');
    await git(['add', '.'], { cwd: wc });
    await commit(wc);

    await writeFile(join(wc, 'a'), 'A2\n');
    await rm(join(wc, 'b'));
    await mkdir(join(wc, 'issues/7f/bk-7f3k2'), { recursive: true });
    await writeFile(join(wc, 'issues/7f/bk-7f3k2/issue.md'), 'n\n');
    await writeFile(join(wc, 'fresh'), 'f\n');
    await git(['add', 'fresh'], { cwd: wc });

    await rollbackPaths(wc, ['a', 'b', 'issues/7f/bk-7f3k2', 'fresh']);

    expect(await dirtyPaths(wc, ['a', 'b', 'issues', 'fresh'])).toEqual([]);
    expect(await readFile(join(wc, 'b'), 'utf8')).toBe('B1\n');
    expect(await readFile(join(wc, 'a'), 'utf8')).toBe('A1\n');
    expect(await stat(join(wc, 'issues/7f/bk-7f3k2')).catch(() => null)).toBeNull();
    expect(await stat(join(wc, 'fresh')).catch(() => null)).toBeNull();
  });

  test('a new file directly in a shard is removed as a file, not as an issue directory', async () => {
    const wc = await repo();
    await writeFile(join(wc, 'a'), 'A\n');
    await git(['add', 'a'], { cwd: wc });
    await commit(wc);
    await mkdir(join(wc, 'issues/7f'), { recursive: true });
    await writeFile(join(wc, 'issues/7f/notes.txt'), 'n\n');

    await rollbackPaths(wc, ['issues/7f/notes.txt']);

    expect(await stat(join(wc, 'issues/7f/notes.txt')).catch(() => null)).toBeNull();
  });

  test('rollbackPaths and dirtyPaths hand long path lists to git in blocks', async () => {
    // Lange Listen gehen in Blöcken von `PATH_CHUNK` Pfaden an git, damit kein Aufruf ARG_MAX
    // sprengt; mit 4 je Block ergeben 19 Pfade mehrere Blöcke samt einem Rest.
    expect(PATH_CHUNK).toBe(4);
    const tracked = Array.from({ length: 10 }, (_, i) => `d/old-${String(i).padStart(2, '0')}`);
    const fresh = Array.from({ length: 9 }, (_, i) => `d/new-${String(i).padStart(2, '0')}`);
    const wc = await repo();
    await mkdir(join(wc, 'd'), { recursive: true });
    for (const path of tracked) await writeFile(join(wc, path), 'v1\n');
    await git(['add', '.'], { cwd: wc });
    await commit(wc);
    for (const path of tracked) await writeFile(join(wc, path), 'v2\n');
    for (const path of fresh) await writeFile(join(wc, path), 'n\n');
    const all = [...tracked, ...fresh];
    vi.mocked(git).mockClear();
    expect(await dirtyPaths(wc, all)).toHaveLength(19);

    await rollbackPaths(wc, all);

    // Jeder Aufruf mit Pfadliste hatte höchstens einen Block.
    const listed = vi
      .mocked(git)
      .mock.calls.filter(([args]) => args.includes('--'))
      .map(([args]) => args.slice(args.indexOf('--') + 1));
    const blocks = (sub: string) =>
      vi.mocked(git).mock.calls.filter(([args]) => args[0] === sub).length;
    expect(listed.every((paths) => paths.length <= PATH_CHUNK)).toBe(true);
    const of = (n: number) => Math.ceil(n / PATH_CHUNK);
    // Alle Pfade für status, ls-tree und reset; checkout nur die zehn, die in HEAD stehen.
    expect([blocks('status'), blocks('ls-tree'), blocks('checkout'), blocks('reset')]).toEqual([
      of(19),
      of(19),
      of(10),
      of(19),
    ]);
    expect(await dirtyPaths(wc, all)).toEqual([]);
    expect((await git(['status', '--porcelain'], { cwd: wc })).stdout).toBe('');
    expect(await readFile(join(wc, tracked[9] as string), 'utf8')).toBe('v1\n');
  });

  test('one block of the real PATH_CHUNK long paths fits into a single git call', async () => {
    // Der echte Block: so viele Pfade von je rund 850 Bytes (vier Ebenen zu 210 Zeichen), wie
    // `PATH_CHUNK` erlaubt, unter dem ARG_MAX von macOS (1 MiB) und Linux. Die Pfade gibt es nicht;
    // git prüft sie trotzdem als Pathspec.
    const { PATH_CHUNK: real } = await vi.importActual<typeof import('./exec.ts')>('./exec.ts');
    const dir = ['a', 'b', 'c', 'd'].map((c) => c.repeat(210)).join('/');
    const paths = Array.from({ length: real }, (_, i) => `${dir}/x-${String(i).padStart(5, '0')}`);
    const wc = await repo();
    const r = await git(['status', '--porcelain', '--', ...paths], {
      cwd: wc,
      env: { GIT_LITERAL_PATHSPECS: '1' },
    });
    expect(r).toMatchObject({ exitCode: 0, stdout: '' });
  });

  test('without HEAD everything is removed', async () => {
    const wc = await repo();
    await writeFile(join(wc, 'a'), 'A\n');
    await git(['add', 'a'], { cwd: wc });
    await rollbackPaths(wc, ['a']);
    expect(await stat(join(wc, 'a')).catch(() => null)).toBeNull();
    expect((await git(['status', '--short'], { cwd: wc })).stdout).toBe('');
  });
});

describe('dirtyPaths', () => {
  test('dirtyPaths sees modified, untracked, staged and deleted paths among the given ones', async () => {
    const wc = await repo();
    await mkdir(join(wc, 'a'));
    await mkdir(join(wc, 'other'));
    for (const f of ['a/mod', 'a/del', 'a/clean', 'other/x']) await writeFile(join(wc, f), '1\n');
    await git(['add', '.'], { cwd: wc });
    await commit(wc);

    await writeFile(join(wc, 'a/mod'), '2\n');
    await rm(join(wc, 'a/del'));
    await writeFile(join(wc, 'a/new'), 'n\n');
    await writeFile(join(wc, 'a/staged'), 's\n');
    await git(['add', 'a/staged'], { cwd: wc });
    await writeFile(join(wc, 'other/x'), '2\n');

    expect(await dirtyPaths(wc, ['a'])).toEqual(['a/del', 'a/mod', 'a/new', 'a/staged']);
    expect(await dirtyPaths(wc, ['a/clean'])).toEqual([]);
  });

  test('an empty path list yields nothing without asking git', async () => {
    const wc = await repo();
    await writeFile(join(wc, 'f'), 'x\n');
    expect(await dirtyPaths(wc, [])).toEqual([]);
  });

  test('a path with glob characters is taken literally', async () => {
    const wc = await repo();
    await writeFile(join(wc, 'a*'), 'x\n');
    await writeFile(join(wc, 'ab'), 'x\n');
    expect(await dirtyPaths(wc, ['a*'])).toEqual(['a*']);
  });

  test('paths with spaces and non-ASCII characters are returned verbatim', async () => {
    const wc = await repo();
    await writeFile(join(wc, 'ä b'), 'x\n');
    expect(await dirtyPaths(wc, ['ä b'])).toEqual(['ä b']);
  });
});
