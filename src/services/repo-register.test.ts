import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tempDir } from '../../test/helpers/backlog.ts';
import { catchErrAsync } from '../../test/helpers/catch.ts';
import { gitInit } from '../../test/helpers/context.ts';
import { lastCommitOps, revParse, type TestBacklog, testBacklog } from '../../test/helpers/git.ts';
import { repoBindings } from '../context/repo-bindings.ts';
import { readUserConfig, updateUserConfig } from '../context/user-config.ts';
import { BackeError } from '../core/errors.ts';
import { git } from '../git/exec.ts';
import * as snapshotModule from '../store/snapshot.ts';
import { loadSnapshot } from '../store/snapshot.ts';
import { listIssues } from './issue-list.ts';
import { createIssue, linkIssue } from './issues.ts';
import { bindContextRepo, repoAddFields } from './repo-register.ts';
import { addRepoAt, removeRepo } from './repos.ts';
import { executeWrite } from './write.ts';

const URL = 'https://example.com/acme/fresh.git';

let b: TestBacklog;

/** Ein Clone `fresh` unter einem neuen Temp-Verzeichnis, `HEAD` auf `trunk`. */
async function clone(remotes: Record<string, string> = {}, name = 'fresh'): Promise<string> {
  const dir = join(await realpath(await tempDir()), name);
  await gitInit(dir, remotes);
  await git(['symbolic-ref', 'HEAD', 'refs/heads/trunk'], { cwd: dir });
  return dir;
}

const lastCommit = () => lastCommitOps(b.root);

/** Dateien unter `repos/` im HEAD des Backlogs. */
async function repoFiles(rev = 'HEAD'): Promise<string[]> {
  const { stdout } = await git(['ls-tree', '--name-only', rev, 'repos/'], { cwd: b.root });
  return stdout.split('\n').filter((l) => l !== '');
}

async function changedFiles(): Promise<string[]> {
  const { stdout } = await git(['show', '--name-only', '--format=', 'HEAD'], { cwd: b.root });
  return stdout.split('\n').filter((l) => l !== '');
}

async function bindings(): Promise<Map<string, string>> {
  return repoBindings(await readUserConfig(b.homes.backeHome), b.homes, b.name);
}

beforeEach(async () => {
  b = await testBacklog();
});

describe('repoAddFields', () => {
  test('url of the first canonical remote, origin first, and its default branch', async () => {
    const dir = await clone({ upstream: 'https://example.com/acme/up.git', origin: URL });
    await git(['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/develop'], {
      cwd: dir,
    });
    expect(await repoAddFields(dir)).toEqual({ url: URL, default_ref: 'develop' });
  });

  test('a remote without canonical form is skipped, without remote HEAD the checked-out branch', async () => {
    const dir = await clone({ origin: '../up', other: URL });
    expect(await repoAddFields(dir)).toEqual({ url: URL, default_ref: 'trunk' });
  });

  test('without remote no url', async () => {
    expect(await repoAddFields(await clone())).toEqual({ default_ref: 'trunk' });
  });
});

describe('registration on the first write (repos.md §2.6)', () => {
  test('issue create in a clone with remote registers in one batch, then binds', async () => {
    const dir = await clone({ origin: URL });
    const ctx = await b.context({}, dir);
    const out = await createIssue(ctx, { title: 'Neu' });
    expect(await lastCommit()).toEqual({
      op: 'batch',
      ops: [
        { op: 'repo.add', name: 'fresh', url: URL, default_ref: 'trunk' },
        expect.objectContaining({ op: 'issue.create', id: out.id, repos: ['fresh'] }),
      ],
    });
    expect(out.notices).toEqual([
      { code: 'repo_registered', message: expect.any(String), ids: [], repo: 'fresh', path: dir },
    ]);
    expect(out.warnings).toEqual([]);
    expect(await bindings()).toEqual(new Map([['fresh', dir]]));
    // Der nächste Aufruf findet das Repo über die Bindung.
    expect((await b.context({}, dir)).repo).toMatchObject({
      value: 'fresh',
      source: { kind: 'binding' },
    });
  });

  test('without remote the repo.add has no url', async () => {
    const dir = await clone();
    await createIssue(await b.context({}, dir), { title: 'Neu' });
    expect((await lastCommit()).ops[0]).toEqual({
      op: 'repo.add',
      name: 'fresh',
      default_ref: 'trunk',
    });
  });

  test('issue create --repo with the candidate from a subdirectory registers too', async () => {
    const dir = await clone();
    const sub = join(dir, 'src', 'deep');
    await mkdir(sub, { recursive: true });
    await createIssue(await b.context({}, sub), { title: 'Neu', repos: ['fresh@trunk'] });
    const { ops } = await lastCommit();
    expect(ops.map((o) => o.op)).toEqual(['repo.add', 'issue.create']);
    expect(ops[1]).toMatchObject({ repos: ['fresh@trunk'] });
    expect(await bindings()).toEqual(new Map([['fresh', dir]]));
  });

  test('a failing operation leaves neither entity nor binding', async () => {
    const dir = await clone({ origin: URL });
    const head = await revParse(b.root, 'HEAD');
    const ctx = await b.context({}, dir);
    const err = await catchErrAsync(() =>
      createIssue(ctx, { title: 'x', parent: 'bk-zzzzz', repos: ['fresh'] }),
    );
    expect(err.code).toBe('not_found');
    expect(await revParse(b.root, 'HEAD')).toBe(head);
    expect(await repoFiles()).toEqual([]);
    expect(await bindings()).toEqual(new Map());
  });

  test('an op failing in the ops layer after repo.add rolls back the whole batch', async () => {
    const dir = await clone({ origin: URL });
    const head = await revParse(b.root, 'HEAD');
    const ctx = await b.context({}, dir);
    // `derive` liefert [repo.add, issue.create]; das unbekannte Projekt scheitert erst beim Anwenden.
    const err = await catchErrAsync(() =>
      createIssue(ctx, { title: 'x', projects: ['gibtsnicht'] }),
    );
    expect(err.details).toMatchObject({ line: 2 });
    expect(await revParse(b.root, 'HEAD')).toBe(head);
    expect(await repoFiles()).toEqual([]);
    expect(await bindings()).toEqual(new Map());
  });

  test('a repo found by its remote and unbound here is bound without repo.add', async () => {
    const ctx0 = await b.context();
    await createIssue(ctx0, { title: 'vorher' });
    await executeWrite(ctx0, { kind: 'op', op: { op: 'repo.add', name: 'web', url: URL } });
    const dir = await clone({ origin: URL });
    const ctx = await b.context({}, dir);
    expect(ctx.repo).toMatchObject({ value: 'web', source: { kind: 'remote' } });
    const out = await createIssue(ctx, { title: 'Neu' });
    expect(await lastCommit()).toEqual({
      op: expect.stringContaining('"issue.create"'),
      ops: [expect.objectContaining({ op: 'issue.create', repos: ['web'] })],
    });
    expect(out.notices).toMatchObject([{ code: 'repo_registered', repo: 'web', path: dir }]);
    expect(await bindings()).toEqual(new Map([['web', dir]]));
  });

  test('an unbound entry without url under the derived nick is this repo: bound, no repo.add (repos.md §2.5)', async () => {
    const ctx0 = await b.context();
    await createIssue(ctx0, { title: 'vorher' });
    await executeWrite(ctx0, { kind: 'op', op: { op: 'repo.add', name: 'fresh' } });
    const dir = await clone({ origin: URL });
    const ctx = await b.context({}, dir);
    expect(ctx.repo).toEqual({ value: 'fresh', source: { kind: 'new' }, root: dir });
    const { header } = await listIssues(ctx, {});
    expect([header.values.repo, header.repoNew]).toEqual(['fresh', undefined]);
    const out = await createIssue(ctx, { title: 'Neu' });
    expect((await lastCommit()).ops).toEqual([
      expect.objectContaining({ op: 'issue.create', id: out.id, repos: ['fresh'] }),
    ]);
    expect(out.notices).toMatchObject([{ code: 'repo_registered', repo: 'fresh', path: dir }]);
    expect(await bindings()).toEqual(new Map([['fresh', dir]]));
  });

  test('issue link without target links the context repo in one batch', async () => {
    const dir = await clone({ origin: URL });
    const id = (await createIssue(await b.context(), { title: 'T' })).id as string;
    const out = await linkIssue(await b.context({}, dir), id);
    expect(await lastCommit()).toEqual({
      op: 'batch',
      ops: [
        { op: 'repo.add', name: 'fresh', url: URL, default_ref: 'trunk' },
        { op: 'issue.link', id, repo: 'fresh' },
      ],
    });
    expect(out.id).toBe(id);
    expect(await bindings()).toEqual(new Map([['fresh', dir]]));
  });

  test('issue link with the candidate nick as target counts as nick, not as url', async () => {
    const dir = await clone();
    const id = (await createIssue(await b.context(), { title: 'T' })).id as string;
    await linkIssue(await b.context({}, dir), id, 'fresh@trunk');
    expect((await lastCommit()).ops).toEqual([
      { op: 'repo.add', name: 'fresh', default_ref: 'trunk' },
      { op: 'issue.link', id, repo: 'fresh', ref: 'trunk' },
    ]);
  });

  test('a url target starting with the candidate nick registers nothing', async () => {
    const dir = await clone({}, 'git');
    const id = (await createIssue(await b.context(), { title: 'T' })).id as string;
    const out = await linkIssue(await b.context({}, dir), id, 'git@github.com:acme/api.git');
    expect((await lastCommit()).ops).toEqual([
      { op: 'issue.link', id, url: 'git@github.com:acme/api.git' },
    ]);
    expect(out.notices).toEqual([]);
    expect(await bindings()).toEqual(new Map());
  });

  test('issue link without target outside a clone is usage', async () => {
    const id = (await createIssue(await b.context(), { title: 'T' })).id as string;
    const ctx = await b.context({}, await tempDir());
    const err = await catchErrAsync(() => linkIssue(ctx, id));
    expect([err.code, err.hint]).toEqual([
      'usage',
      'backe issue link <id> <nick>[@<ref>] oder <url>[@<ref>]',
    ]);
  });

  test('two writes with one resolved context register once (review focus 1)', async () => {
    const dir = await clone({ origin: URL });
    const ctx = await b.context({}, dir);
    await createIssue(ctx, { title: 'Erstes' });
    const second = await createIssue(ctx, { title: 'Zweites' });
    expect(await repoFiles()).toEqual(['repos/fresh.md']);
    // Das erfüllte repo.add entfällt: ein gewöhnlicher Commit ohne Repo-Datei.
    expect((await lastCommit()).ops).toEqual([
      expect.objectContaining({ op: 'issue.create', repos: ['fresh'] }),
    ]);
    expect((await changedFiles()).some((f) => f.startsWith('repos/'))).toBe(false);
    expect([second.notices, second.warnings]).toEqual([[], []]);
    expect(await bindings()).toEqual(new Map([['fresh', dir]]));
  });

  test('a failed binding is a warning, the next write binds (review focus 2)', async () => {
    const dir = await clone();
    const bindRepo = async () => {
      throw new BackeError('conflict', 'Lock hängt');
    };
    const first = await createIssue(await b.context({}, dir), { title: 'Erstes' }, { bindRepo });
    expect(first.commit).toBeDefined();
    expect(first.notices).toEqual([]);
    expect(first.warnings).toEqual([
      `Project-Repo »fresh« ließ sich nicht an ${dir} binden: Lock hängt; der nächste Write in diesem Clone bindet es`,
    ]);
    expect(await bindings()).toEqual(new Map());

    // Der Nick steht jetzt ohne URL und ungebunden im Backlog: wieder der Kandidat, nicht mehr neu.
    const ctx = await b.context({}, dir);
    expect(ctx.repo).toEqual({ value: 'fresh', source: { kind: 'new' }, root: dir });
    const next = await createIssue(ctx, { title: 'Zweites' });
    expect((await lastCommit()).ops.map((o) => o.op)).toEqual(['issue.create']);
    expect(next.notices).toMatchObject([{ code: 'repo_registered', repo: 'fresh', path: dir }]);
    expect(await bindings()).toEqual(new Map([['fresh', dir]]));
  });

  test('a programming error while binding propagates instead of becoming a warning', async () => {
    const dir = await clone();
    const bindRepo = async (): Promise<never> => {
      throw new TypeError('boom');
    };
    const err = await createIssue(await b.context({}, dir), { title: 'x' }, { bindRepo }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(TypeError);
  });

  test('a system error while binding is a warning like a BackeError', async () => {
    const dir = await clone();
    const bindRepo = async (): Promise<never> => {
      throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    };
    const out = await createIssue(await b.context({}, dir), { title: 'x' }, { bindRepo });
    expect(out.warnings).toEqual([expect.stringContaining('EACCES: permission denied')]);
  });

  test('issue create with parent in a candidate clone registers nothing (review focus 3)', async () => {
    const parent = (await createIssue(await b.context(), { title: 'Eltern' })).id as string;
    const dir = await clone({ origin: URL });
    const out = await createIssue(await b.context({}, dir), { title: 'Kind', parent });
    expect((await lastCommit()).ops).toEqual([
      expect.objectContaining({ op: 'issue.create', parent, repos: [] }),
    ]);
    expect(out.notices).toEqual([]);
    expect(await repoFiles()).toEqual([]);
    expect(await bindings()).toEqual(new Map());
  });

  test('an unnamed candidate is a conflict for create, list runs unfiltered', async () => {
    const ctx0 = await b.context();
    await executeWrite(ctx0, {
      kind: 'batch',
      ops: [
        { op: 'repo.add', name: 'fresh', url: 'https://example.com/a/one.git' },
        { op: 'repo.add', name: 'x-fresh', url: 'https://example.com/a/two.git' },
      ],
    });
    const parentDir = join(await realpath(await tempDir()), 'x');
    const dir = join(parentDir, 'fresh');
    await gitInit(dir);
    const ctx = await b.context({}, dir);
    expect(ctx.repo).toMatchObject({ unnamed: true });
    const head = await revParse(b.root, 'HEAD');
    const err = await catchErrAsync(() => createIssue(ctx, { title: 'Neu' }));
    expect([err.code, err.hint]).toEqual(['conflict', 'backe repo add --name <nick>']);
    const linkErr = await catchErrAsync(() => linkIssue(ctx, 'bk-zzzzz'));
    expect(linkErr.code).toBe('conflict');
    expect(await revParse(b.root, 'HEAD')).toBe(head);
    const listed = await listIssues(ctx, {});
    expect(listed.header).toEqual({ values: {} });
  });
});

describe('bindContextRepo', () => {
  test('only for source new or remote with root and value, and only when unbound', async () => {
    const dir = await clone();
    const ctx = await b.context({}, dir);
    const bind = vi.fn(async () => 'bound' as const);
    for (const repo of [
      { ...ctx.repo, source: { kind: 'binding' as const } },
      { ...ctx.repo, source: { kind: 'project' as const } },
      { value: 'fresh', source: { kind: 'new' as const } },
      { ...ctx.repo, value: undefined },
    ]) {
      expect(await bindContextRepo({ ...ctx, repo: repo }, { bind })).toEqual({
        notices: [],
        warnings: [],
      });
    }
    expect(bind).not.toHaveBeenCalled();
    await updateUserConfig(b.homes.backeHome, () => [
      { path: ['backlogs', b.name, 'repos', 'fresh'], value: dir },
    ]);
    const bound = await b.context({}, dir);
    expect(await bindContextRepo({ ...bound, repo: ctx.repo }, { bind })).toEqual({
      notices: [],
      warnings: [],
    });
    expect(bind).not.toHaveBeenCalled();
  });
});

test('the snapshot keeps the entity after registration', async () => {
  const dir = await clone({ origin: URL });
  await createIssue(await b.context({}, dir), { title: 'Neu' });
  const s = await loadSnapshot(b.root);
  expect(s.repos.get('fresh')?.data).toEqual({ url: URL, default_ref: 'trunk' });
});

describe('bindContextRepo errors', () => {
  /** Ein Clone, dessen Wurzel an `alt` gebunden ist, und eine Projekt-Config mit dem unbekannten Nick `fresh`. */
  async function boundToAlt(): Promise<string> {
    const dir = await clone();
    await updateUserConfig(b.homes.backeHome, () => [
      { path: ['backlogs', b.name, 'repos', 'alt'], value: dir },
    ]);
    await writeFile(join(dir, '.backlog.jsonc'), '{ "repo": "fresh" }\n');
    return dir;
  }

  test.each<[string, boolean, (dir: string) => string]>([
    [
      'a binding without entry is freed with --unset',
      false,
      () => `backe config set backlogs.${b.name}.repos.alt --unset`,
    ],
    ['an entry is freed with repo rm', true, () => 'backe repo rm alt'],
  ])(
    'a root bound to another nick: %s, then repo add binds (repos.md §2.6)',
    async (_n, entry, free) => {
      const dir = await boundToAlt();
      if (entry) {
        await executeWrite(await b.context(), {
          kind: 'op',
          op: { op: 'repo.add', name: 'alt' },
        });
      }
      const ctx = await b.context({}, dir);
      expect(ctx.repo).toMatchObject({ value: 'fresh', isNew: true });
      const bind = vi.fn();
      const out = await createIssue(ctx, { title: 'Neu' }, { bindRepo: bind });
      expect((await lastCommit()).ops.map((o) => o.op)).toEqual(['repo.add', 'issue.create']);
      expect(bind).not.toHaveBeenCalled();
      expect(out.notices).toEqual([]);
      expect(out.warnings).toEqual([
        `Project-Repo »fresh« ist nicht an ${dir} gebunden, denn dort ist schon »alt« gebunden; ` +
          `${free(dir)} gibt den Pfad frei, danach bindet backe repo add ${dir} --name fresh es`,
      ]);
      expect(await bindings()).toEqual(new Map([['alt', dir]]));
      // Der genannte Weg führt zum Ziel: Pfad freigeben, dann bindet `repo add`.
      if (entry) await removeRepo(await b.context(), 'alt');
      else
        await updateUserConfig(b.homes.backeHome, () => [
          { path: ['backlogs', b.name, 'repos', 'alt'], value: undefined },
        ]);
      expect(await addRepoAt(await b.context(), { path: dir, name: 'fresh' })).toMatchObject({
        status: 'bound',
      });
      expect(await bindings()).toEqual(new Map([['fresh', dir]]));
    },
  );

  test('an unreadable registry while naming the way to free the path still warns, the commit stands', async () => {
    const dir = await boundToAlt();
    const ctx = await b.context({}, dir);
    const again = await b.context({}, dir);
    const head = await revParse(b.root, 'HEAD');
    // Erst nach dem Auflösen der Kontexte: Das Lesen der Entitäten scheitert beim Binden.
    const spy = vi
      .spyOn(snapshotModule, 'loadRepoRegistry')
      .mockRejectedValue(new BackeError('validation', 'repos/alt.md ist kaputt'));
    try {
      const out = await createIssue(ctx, { title: 'Neu' });
      expect(await revParse(b.root, 'HEAD')).not.toBe(head);
      expect(out.warnings).toEqual([
        `Project-Repo »fresh« ist nicht an ${dir} gebunden, denn dort ist schon »alt« gebunden; ` +
          `backe config set backlogs.${b.name}.repos.alt --unset gibt den Pfad frei, ` +
          `danach bindet backe repo add ${dir} --name fresh es`,
      ]);
      spy.mockRejectedValue(new TypeError('Programmfehler'));
      await expect(createIssue(again, { title: 'Zwei' })).rejects.toThrow('Programmfehler');
    } finally {
      spy.mockRestore();
    }
  });

  test('a programming error with an ERR_ code is not a warning', async () => {
    const dir = await clone({ origin: URL });
    const ctx = await b.context({}, dir);
    const typeError = async (): Promise<never> => {
      throw Object.assign(new TypeError('bad arg'), { code: 'ERR_INVALID_ARG_TYPE' });
    };
    await expect(
      bindContextRepo(
        { ...ctx, repo: { ...ctx.repo, value: 'fresh', root: dir, source: { kind: 'new' } } },
        { bind: typeError },
      ),
    ).rejects.toThrow('bad arg');
  });
});
