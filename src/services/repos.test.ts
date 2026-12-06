import { mkdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { tempDir } from '../../test/helpers/backlog.ts';
import { catchErrAsync } from '../../test/helpers/catch.ts';
import { gitInit } from '../../test/helpers/context.ts';
import { type TestBacklog, testBacklog } from '../../test/helpers/git.ts';
import { repoBindings } from '../context/repo-bindings.ts';
import type { ResolvedContext } from '../context/resolve.ts';
import { readUserConfig, updateUserConfig } from '../context/user-config.ts';
import { BackeError } from '../core/errors.ts';
import { git } from '../git/exec.ts';
import { createIssue, linkIssue } from './issues.ts';
import { addRepo, addRepoAt, listRepos, removeRepo } from './repos.ts';

let b: TestBacklog;
let ctx: ResolvedContext;

beforeEach(async () => {
  b = await testBacklog();
  ctx = await b.context();
});

describe('repos', () => {
  test('repo add derives the name, list counts linking issues', async () => {
    await addRepo(ctx, { url: 'git@github.com:acme/widgets.git', defaultRef: 'main' });
    await addRepo(ctx, { url: 'https://example.org/team/api', name: 'backend', body: 'Text' });
    const issue = await createIssue(ctx, { title: 'a' });
    await linkIssue(ctx, issue.id as string, 'widgets');
    expect(await listRepos(ctx)).toEqual([
      {
        name: 'backend',
        url: 'https://example.org/team/api',
        canonical: 'example.org/team/api',
        issues: 0,
      },
      {
        name: 'widgets',
        url: 'git@github.com:acme/widgets.git',
        canonical: 'github.com/acme/widgets',
        defaultRef: 'main',
        issues: 1,
      },
    ]);
  });

  test('repo add without url lists without url, a repeat of the same registration is a no-op', async () => {
    await addRepo(ctx, { name: 'bare' });
    const again = await addRepo(ctx, { name: 'bare' });
    expect(again.commit).toBeUndefined();
    await addRepo(ctx, { url: 'gh:acme/widgets' });
    const same = await addRepo(ctx, { url: 'https://github.com/acme/widgets' });
    expect(same.commit).toBeUndefined();
    expect(await listRepos(ctx)).toEqual([
      { name: 'bare', issues: 0 },
      {
        name: 'widgets',
        url: 'gh:acme/widgets',
        canonical: 'github.com/acme/widgets',
        issues: 0,
      },
    ]);
  });

  test('repo rm removes an unreferenced repo and rejects a referenced one', async () => {
    await addRepo(ctx, { url: 'gh:acme/widgets' });
    const issue = await createIssue(ctx, { title: 'a' });
    await linkIssue(ctx, issue.id as string, 'widgets');
    expect(await catchErrAsync(() => removeRepo(ctx, 'widgets'))).toBeDefined();
    expect(await listRepos(ctx)).toHaveLength(1);
    await addRepo(ctx, { url: 'gh:acme/other' });
    await removeRepo(ctx, 'other');
    expect((await listRepos(ctx)).map((r) => r.name)).toEqual(['widgets']);
  });
});

/** Ein Clone `name` unter einem neuen Temp-Verzeichnis. */
async function clone(name: string, remotes: Record<string, string> = {}): Promise<string> {
  const dir = join(await realpath(await tempDir()), name);
  await gitInit(dir, remotes);
  return dir;
}

const headOf = async (): Promise<string> =>
  (await git(['rev-parse', 'HEAD'], { cwd: b.root })).stdout.trim();

async function bindings(): Promise<Map<string, string>> {
  return repoBindings(await readUserConfig(b.homes.backeHome), b.homes, b.name);
}

describe('addRepoAt (repos.md §2.7)', () => {
  // Die Bindungen stehen in der User-Config, die ein Kontext beim Auflösen liest: je Aufruf ein frischer.
  const add = async (input: Parameters<typeof addRepoAt>[1]) => addRepoAt(await b.context(), input);
  const list = async () => listRepos(await b.context());

  test('in a clone without remote: entity without url, binding written, a repeat is unchanged', async () => {
    const dir = await clone('notes');
    const first = await add({ path: dir });
    expect(first).toMatchObject({ status: 'added', name: 'notes', path: dir });
    expect(first.commit).toEqual(expect.any(String));
    expect((await list()).map((r) => ({ name: r.name, url: r.url }))).toEqual([
      { name: 'notes', url: undefined },
    ]);
    expect(await bindings()).toEqual(new Map([['notes', dir]]));
    expect(await add({ path: dir })).toEqual({
      status: 'unchanged',
      name: 'notes',
      path: dir,
      commit: null,
    });
  });

  test('url and default_ref come from the clone, flags override them', async () => {
    const dir = await clone('web', { origin: 'https://example.com/acme/web.git' });
    await add({ path: dir, defaultRef: 'release', body: 'Doku' });
    expect(await list()).toEqual([
      {
        name: 'web',
        url: 'https://example.com/acme/web.git',
        canonical: 'example.com/acme/web',
        defaultRef: 'release',
        path: dir,
        issues: 0,
      },
    ]);
  });

  test('an existing entity with a new binding is bound, without a commit', async () => {
    await addRepo(ctx, { name: 'notes' });
    const dir = await clone('notes');
    expect(await add({ path: dir })).toEqual({
      status: 'bound',
      name: 'notes',
      path: dir,
      commit: null,
    });
  });

  test('a binding on another existing path is a conflict, force rebinds', async () => {
    const one = await clone('notes');
    const two = await clone('notes');
    await add({ path: one });
    const err = await catchErrAsync(() => add({ path: two, name: 'notes' }));
    expect(err.code).toBe('conflict');
    expect(await bindings()).toEqual(new Map([['notes', one]]));
    expect(await add({ path: two, name: 'notes', force: true })).toMatchObject({
      status: 'rebound',
      path: two,
    });
    expect(await bindings()).toEqual(new Map([['notes', two]]));
  });

  test('a binding conflict is found before the commit that would create the entity', async () => {
    const one = await clone('ghost');
    const two = await clone('ghost');
    await updateUserConfig(b.homes.backeHome, () => [
      { path: ['backlogs', b.name, 'repos', 'ghost'], value: one },
    ]);
    const head = await headOf();
    const err = await catchErrAsync(() => add({ path: two, name: 'ghost' }));
    expect(err.code).toBe('conflict');
    expect(await headOf()).toBe(head);
    expect(await list()).toEqual([]);
  });

  test('a binding conflict leaves no new entity behind', async () => {
    const dir = await clone('notes');
    await add({ path: dir });
    const head = await headOf();
    const err = await catchErrAsync(() => add({ path: dir, name: 'other' }));
    expect(err.code).toBe('conflict');
    expect(await headOf()).toBe(head);
    expect((await list()).map((r) => r.name)).toEqual(['notes']);
  });

  test('--url without a clone creates only the entity', async () => {
    const dir = await tempDir();
    const out = await add({ path: dir, url: 'gh:acme/widgets' });
    expect(out).toMatchObject({ status: 'added', name: 'widgets' });
    expect(out.path).toBeUndefined();
    expect(await bindings()).toEqual(new Map());
    expect((await add({ path: dir, url: 'gh:acme/widgets' })).status).toBe('unchanged');
  });

  test('neither a clone nor a url is usage, a missing path is not_found', async () => {
    const empty = await tempDir();
    expect((await catchErrAsync(() => add({ path: empty }))).code).toBe('usage');
    const missing = join(await tempDir(), 'gone');
    expect((await catchErrAsync(() => add({ path: missing }))).code).toBe('not_found');
  });

  test('--name overrides the derived nick', async () => {
    const dir = await clone('notes');
    expect(await add({ path: dir, name: 'journal' })).toMatchObject({
      status: 'added',
      name: 'journal',
    });
    expect(await bindings()).toEqual(new Map([['journal', dir]]));
  });

  test('a subdirectory of the clone binds the clone root', async () => {
    const dir = await clone('notes');
    await mkdir(join(dir, 'src'));
    expect(await add({ path: join(dir, 'src') })).toMatchObject({ path: dir });
  });

  test('a second clone of a registered repo binds under the existing nick, whatever its directory is called', async () => {
    const url = 'https://example.com/acme/webapp.git';
    await addRepo(ctx, { url, name: 'webapp' });
    const other = await clone('code-webapp', { origin: url });
    expect(await add({ path: other })).toMatchObject({
      status: 'bound',
      name: 'webapp',
      commit: null,
    });
    await updateUserConfig(b.homes.backeHome, () => [
      { path: ['backlogs', b.name, 'repos', 'webapp'], value: undefined },
    ]);
    const same = await clone('webapp', { origin: url });
    expect(await add({ path: same })).toMatchObject({ status: 'bound', name: 'webapp' });
    expect((await list()).map((r) => r.name)).toEqual(['webapp']);
  });

  test('an existing entity is never written again: --name binds a clone without remote or with a fork', async () => {
    await addRepo(ctx, { url: 'https://example.com/acme/web.git', name: 'web' });
    const plain = await clone('plain');
    expect(await add({ path: plain, name: 'web' })).toMatchObject({
      status: 'bound',
      commit: null,
    });
    const fork = await clone('fork', { origin: 'https://example.com/me/web.git' });
    expect(await add({ path: fork, name: 'web', force: true })).toMatchObject({
      status: 'rebound',
      commit: null,
    });
    expect((await list()).map((r) => r.url)).toEqual(['https://example.com/acme/web.git']);
  });

  test('explicit values that differ from the existing entity leave it unchanged and give a notice', async () => {
    await addRepo(ctx, {
      url: 'https://example.com/acme/web.git',
      name: 'web',
      defaultRef: 'main',
    });
    const dir = await clone('web');
    const out = await add({
      path: dir,
      name: 'web',
      url: 'https://example.com/acme/web',
      defaultRef: 'main',
    });
    expect(out.notices).toBeUndefined();
    await updateUserConfig(b.homes.backeHome, () => [
      { path: ['backlogs', b.name, 'repos', 'web'], value: undefined },
    ]);
    const kept = await add({ path: dir, name: 'web', defaultRef: 'trunk', body: 'neu' });
    expect(kept).toMatchObject({ status: 'bound', commit: null });
    expect(kept.notices).toEqual([
      expect.objectContaining({ code: 'repo_entry_kept', repo: 'web' }),
    ]);
    expect(kept.notices?.[0]?.message).toContain('repo rm');
    expect((await list())[0]?.defaultRef).toBe('main');
  });

  test('without path the service has no clone: url only creates the entry', async () => {
    const out = await add({ url: 'gh:acme/widgets' });
    expect(out).toMatchObject({ status: 'added', name: 'widgets' });
    expect(out.path).toBeUndefined();
    expect(await bindings()).toEqual(new Map());
    expect((await catchErrAsync(() => add({}))).code).toBe('usage');
  });

  test('a backlog repo is never a project repo', async () => {
    expect((await catchErrAsync(() => add({ path: b.root }))).code).toBe('usage');
    expect(await add({ path: b.root, url: 'gh:acme/widgets' })).toMatchObject({
      status: 'added',
      name: 'widgets',
    });
    expect(await bindings()).toEqual(new Map());
  });

  test('the status is what bindRepo returns under the lock', async () => {
    await addRepo(ctx, { name: 'notes' });
    const dir = await clone('notes');
    const out = await addRepoAt(
      await b.context(),
      { path: dir },
      { bindRepo: async () => 'rebound' },
    );
    expect(out.status).toBe('rebound');
  });

  test('a failing binding after the commit is a warning, the commit stands', async () => {
    const dir = await clone('notes');
    const failing = async (): Promise<never> => {
      throw new BackeError('conflict', 'config locked');
    };
    const out = await addRepoAt(await b.context(), { path: dir }, { bindRepo: failing });
    expect(out).toMatchObject({ status: 'added', name: 'notes', commit: expect.any(String) });
    expect(out.warnings?.[0]).toContain('config locked');
    expect(await bindings()).toEqual(new Map());
    // Ohne Commit gibt es nichts, das steht: der Fehler geht weiter.
    const again = await catchErrAsync(() =>
      addRepoAt(ctx, { path: dir, name: 'notes' }, { bindRepo: failing }),
    );
    expect(again.code).toBe('conflict');
  });

  test('list shows the path of a bound nick only', async () => {
    const dir = await clone('notes');
    await add({ path: dir });
    await addRepo(ctx, { name: 'plain' });
    expect((await list()).map((r) => [r.name, r.path])).toEqual([
      ['notes', dir],
      ['plain', undefined],
    ]);
  });

  test('rm removes the binding after the commit', async () => {
    const dir = await clone('notes');
    await add({ path: dir });
    await removeRepo(ctx, 'notes');
    expect(await bindings()).toEqual(new Map());
  });
});
