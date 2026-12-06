import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type TestBacklog, testBacklog } from '../../test/helpers/git.ts';
import { physicalPath } from '../context/paths.ts';
import { updateUserConfig } from '../context/user-config.ts';
import { git } from '../git/exec.ts';
import { openSnapshot } from '../services/read.ts';
import { addRepo } from '../services/repos.ts';
import { findContextRepo } from './context-repo.ts';

const URL = 'https://github.com/acme/webapp';
const CANONICAL = 'github.com/acme/webapp';
const COMMITTER = {
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.invalid',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.invalid',
};

let b: TestBacklog;
let clone: string;

beforeEach(async () => {
  b = await testBacklog();
  clone = join(b.homes.home, 'code', 'webapp');
  await mkdir(clone, { recursive: true });
  await git(['init', '-q', '-b', 'main'], { cwd: clone });
});

const remote = (url = URL, name = 'origin') => git(['remote', 'add', name, url], { cwd: clone });

/** Das Repo des Kontexts, wie `start` es in `cwd` sieht. */
async function found(cwd = clone) {
  const ctx = await b.context({ backlog: b.name }, cwd);
  const { snapshot } = await openSnapshot(ctx);
  return findContextRepo(ctx, cwd, snapshot);
}

describe('findContextRepo: a clone no remote of which is registered', () => {
  test('is the repo to register: URL of origin, derived name, checked-out branch, root of the clone', async () => {
    await remote('https://example.invalid/other/thing', 'upstream');
    await remote();
    await mkdir(join(clone, 'packages', 'web'), { recursive: true });

    expect(await found(join(clone, 'packages', 'web'))).toEqual({
      name: 'webapp',
      canonical: CANONICAL,
      defaultRef: 'main',
      register: URL,
      path: await physicalPath(clone),
      locate: true,
    });
  });

  test('takes the branch refs/remotes/<remote>/HEAD points to ahead of the checked-out one', async () => {
    await remote();
    await git(['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk'], {
      cwd: clone,
    });

    expect((await found())?.defaultRef).toBe('trunk');
  });

  test('a name taken by another repo gets the owner as prefix', async () => {
    await addRepo(await b.context(), { url: 'https://github.com/other/webapp' });
    await remote();

    expect((await found())?.name).toBe('acme-webapp');
  });

  test('keeps a local path the user config already has', async () => {
    await remote();
    await updateUserConfig(b.homes.backeHome, () => [
      { path: ['backlogs', b.name, 'repos', 'webapp'], value: '~/elsewhere' },
    ]);

    expect(await found()).toMatchObject({
      register: URL,
      path: join(b.homes.home, 'elsewhere'),
      locate: false,
    });
  });

  test('in a linked worktree the path is the clone, not the worktree', async () => {
    await remote();
    await git(['commit', '-q', '--allow-empty', '-m', 'init'], { cwd: clone, env: COMMITTER });
    const worktree = join(b.homes.home, 'code', 'wt');
    await git(['worktree', 'add', '-q', worktree, '-b', 'side'], { cwd: clone });

    expect(await found(worktree)).toMatchObject({ path: await physicalPath(clone) });
  });

  test('without a remote there is nothing to register', async () => {
    expect(await found()).toBeUndefined();
  });

  test('a remote without a canonical URL is skipped', async () => {
    await remote('https://example.invalid/a?b');

    expect(await found()).toBeUndefined();
  });
});

describe('findContextRepo: a registered repo', () => {
  beforeEach(async () => {
    await addRepo(await b.context(), { url: URL, name: 'web', defaultRef: 'trunk' });
    await remote();
  });

  test('found by its remote and without a local path gets the root of the clone', async () => {
    expect(await found()).toEqual({
      name: 'web',
      canonical: CANONICAL,
      defaultRef: 'trunk',
      path: await physicalPath(clone),
      locate: true,
    });
  });

  test('with a local path needs nothing', async () => {
    await updateUserConfig(b.homes.backeHome, () => [
      { path: ['backlogs', b.name, 'repos', 'web'], value: clone },
    ]);

    expect(await found()).toEqual({
      name: 'web',
      canonical: CANONICAL,
      defaultRef: 'trunk',
      locate: false,
    });
  });

  test('named by .backlog.jsonc outside its clone has no path to enter', async () => {
    const dir = join(b.homes.home, 'notes');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, '.backlog.jsonc'), JSON.stringify({ backlog: b.name, repo: 'web' }));

    expect(await found(dir)).toEqual({
      name: 'web',
      canonical: CANONICAL,
      defaultRef: 'trunk',
      locate: false,
    });
  });
});

describe('findContextRepo: no repo', () => {
  test('outside a Git repo', async () => {
    expect(await found(b.homes.home)).toBeUndefined();
  });

  test('"repo": null in .backlog.jsonc switches it off, also in an unregistered clone', async () => {
    await remote();
    await writeFile(join(clone, '.backlog.jsonc'), JSON.stringify({ backlog: b.name, repo: null }));

    expect(await found()).toBeUndefined();
  });

  test('the working copy of the backlog itself', async () => {
    await git(['remote', 'add', 'origin', URL], { cwd: b.root });

    expect(await found(b.root)).toBeUndefined();
  });
});
