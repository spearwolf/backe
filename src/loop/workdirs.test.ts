import { existsSync } from 'node:fs';
import { lstat, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { logTrailers, revParse } from '../../test/helpers/git.ts';
import {
  addCodeRepo,
  type CodeRepoOpts,
  type LoopFixture,
  loopFixture,
} from '../../test/helpers/loop.ts';
import { type ResolvedContext, resolveContext } from '../context/resolve.ts';
import { BackeError } from '../core/errors.ts';
import type { Issue } from '../core/schemas.ts';
import { git } from '../git/exec.ts';
import { createIssue, linkIssue, unlinkIssue } from '../services/issues.ts';
import { openSnapshot } from '../services/read.ts';
import { syncNow } from '../services/sync.ts';
import { type LoopConfig, LoopConfigSchema, type WorkflowDef } from './config.ts';
import { errnoText, loopWorkdirs, MERGE_DIR, type Prepared } from './workdirs.ts';
import { BUILTIN_WORKFLOWS } from './workflows.ts';

const ID = {
  GIT_AUTHOR_NAME: 'T',
  GIT_AUTHOR_EMAIL: 't@example.invalid',
  GIT_COMMITTER_NAME: 'T',
  GIT_COMMITTER_EMAIL: 't@example.invalid',
};
const g = (cwd: string, ...args: string[]) => git(args, { cwd, env: ID });
const noSpawn = { sleep: async () => {}, spawn: () => {} };

const { direct, task } = BUILTIN_WORKFLOWS;
const none: WorkflowDef = {
  repo: 'none',
  cwd: 'scratch',
  choices: {},
  phases: [{ name: 'run', role: 'slot', skills: [], proposal_skills: [], fresh_base: false }],
};
const scratchWithRepo: WorkflowDef = { ...none, repo: 'optional' };

let f: LoopFixture;
let owner: ResolvedContext;

beforeEach(async () => {
  f = await loopFixture({ slots: ['bs-w1'] });
  owner = await f.b.context();
});

const codeRepo = (name: string, opts?: CodeRepoOpts) => addCodeRepo(f, name, opts);

function config(over: Record<string, unknown> = {}): LoopConfig {
  return LoopConfigSchema.parse({
    human: f.b.handle,
    harness: 'fake',
    harnesses: { fake: { runtime: 'acp', command: ['fake'] } },
    repos: { web: { verify: ['true'] } },
    ...over,
  });
}

const workdirs = (cfg: LoopConfig = config()) =>
  loopWorkdirs({ paths: f.paths, homes: f.b.homes, cfg, as: f.as });

async function issueOf(id: string): Promise<Issue> {
  const { snapshot } = await openSnapshot(await f.as('backstube'));
  return snapshot.issues.get(id)?.data as Issue;
}

async function newIssue(repos?: string[], extra: Partial<Issue> = {}): Promise<Issue> {
  const id = await f.issue({ title: 't', ...(repos === undefined ? {} : { repos }) });
  return { ...(await issueOf(id)), ...extra };
}

const withProps = (issue: Issue, props: Record<string, string>): Issue => ({
  ...issue,
  props: { ...issue.props, ...props },
});

/** Links, die `backstube` geschrieben hat, laut Historie ihrer Arbeitskopie. */
async function links(): Promise<number> {
  const ctx = await f.as('backstube');
  return (await logTrailers(ctx.backlog.root as string)).filter(
    (c) => c.subject.startsWith('issue link') && c.actor === 'backstube',
  ).length;
}

function prepared(r: Prepared | { hold: unknown }): Prepared {
  if ('hold' in r) throw new Error(`unexpected hold: ${JSON.stringify(r.hold)}`);
  return r;
}

const branchOf = async (cwd: string) => (await g(cwd, 'branch', '--show-current')).stdout.trim();
const hasBranch = async (clone: string, branch: string) =>
  (
    await git(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], {
      cwd: clone,
      okExitCodes: [1],
    })
  ).exitCode === 0;

describe('worktree', () => {
  it.each<[string, (home: string) => Record<string, unknown>, (home: string) => string]>([
    ['default root', () => ({}), () => f.paths.worktrees],
    ['global worktrees', (home) => ({ worktrees: join(home, 'wt') }), (home) => join(home, 'wt')],
    [
      'repo worktrees beats the global one',
      (home) => ({
        worktrees: join(home, 'wt'),
        repos: { web: { verify: ['true'], worktrees: '~/own' } },
      }),
      (home) => join(home, 'own'),
    ],
    [
      'repo worktrees null falls back to the global one',
      (home) => ({
        worktrees: join(home, 'wt'),
        repos: { web: { verify: ['true'], worktrees: null } },
      }),
      (home) => join(home, 'wt'),
    ],
  ])(
    '%s: path <root>/<repo>/<id>, branch backstube/<id>, linked as backstube',
    async (_n, over, root) => {
      const { clone } = await codeRepo('web');
      const issue = await newIssue(['web']);
      const home = f.b.homes.home;

      const r = prepared(await workdirs(config(over(home))).prepare({ issue, workflow: direct }));

      const path = join(root(home), 'web', issue.id as string);
      expect(r).toEqual({ cwd: path, addDirs: [], repo: 'web' });
      expect(await branchOf(path)).toBe(`backstube/${issue.id}`);
      expect(await revParse(path, 'HEAD')).toBe(await revParse(clone, 'main'));
      expect((await issueOf(issue.id as string)).repos).toEqual([`web@backstube/${issue.id}`]);
    },
  );

  it('a second prepare reuses the worktree and does not link again', async () => {
    await codeRepo('web');
    const issue = await newIssue(['web']);
    const wd = workdirs();
    const first = prepared(await wd.prepare({ issue, workflow: direct }));
    expect(await links()).toBe(1);
    const second = prepared(
      await wd.prepare({ issue: await issueOf(issue.id as string), workflow: direct }),
    );
    expect(second).toEqual(first);
    expect(await links()).toBe(1);
  });

  it('a worker session in the worktree creates an issue with the nick of the main clone (repos.md §2.9)', async () => {
    await codeRepo('web');
    const issue = await newIssue(['web']);
    const { cwd } = prepared(await workdirs().prepare({ issue, workflow: direct }));
    const env = { ...f.b.env, BACKE_USER: 'bs-w1' };
    const worker = await resolveContext({ cwd, env, flags: { backlog: 'acme' } });
    expect(worker.repo).toMatchObject({ value: 'web', source: { kind: 'binding' } });

    const out = await createIssue(worker, { title: 'found while building' });

    expect(out).toMatchObject({ op: { op: 'issue.create', repos: ['web'] }, notices: [] });
    expect(out).not.toHaveProperty('ops');
    expect((await issueOf(out.id as string)).repos).toEqual(['web']);
  });

  it('worktree and branch present but the link missing: exactly one link', async () => {
    await codeRepo('web');
    const issue = await newIssue(['web']);
    const id = issue.id as string;
    const wd = workdirs();
    await wd.prepare({ issue, workflow: direct });
    // Ein Mensch setzt den Eintrag zurück; Worktree und Branch bleiben.
    await syncNow(await f.as('backstube'), noSpawn);
    await syncNow(owner, noSpawn);
    await linkIssue(owner, id, 'web');
    expect((await issueOf(id)).repos).toEqual(['web']);

    await wd.prepare({ issue: await issueOf(id), workflow: direct });
    await wd.prepare({ issue: await issueOf(id), workflow: direct });

    expect((await issueOf(id)).repos).toEqual([`web@backstube/${id}`]);
    expect(await links()).toBe(2);
  });

  it('branches from the remote state without a fetch for an existing branch', async () => {
    const { clone, remote } = await codeRepo('web');
    const other = join(f.b.homes.home, 'other');
    await g(f.b.homes.home, 'clone', '-q', remote as string, other);
    await writeFile(join(other, 'b'), 'b\n');
    await g(other, 'add', 'b');
    await g(other, 'commit', '-q', '-m', 'b');
    await g(other, 'push', '-q', 'origin', 'main');
    const issue = await newIssue(['web']);

    const r = prepared(await workdirs().prepare({ issue, workflow: direct }));
    expect(await revParse(r.cwd, 'HEAD')).toBe(await revParse(other, 'HEAD'));
    expect(await revParse(r.cwd, 'HEAD')).not.toBe(await revParse(clone, 'main'));

    // Ohne Remote kein Fetch mehr nötig: Der Branch steht schon.
    await rm(remote as string, { recursive: true, force: true });
    await rm(r.cwd, { recursive: true, force: true });
    expect(
      prepared(
        await workdirs().prepare({ issue: await issueOf(issue.id as string), workflow: direct }),
      ).cwd,
    ).toBe(r.cwd);
  });

  // repos.md §2.4: ohne `url` kein passender Remote; der Worktree zweigt vom lokalen main ab.
  it('branches a Project-Repo without url from the local branch, even with a newer remote', async () => {
    const { clone, remote } = await codeRepo('web', { url: false });
    const other = join(f.b.homes.home, 'other');
    await g(f.b.homes.home, 'clone', '-q', remote as string, other);
    await writeFile(join(other, 'b'), 'b\n');
    await g(other, 'add', 'b');
    await g(other, 'commit', '-q', '-m', 'b');
    await g(other, 'push', '-q', 'origin', 'main');
    const issue = await newIssue(['web']);

    const r = prepared(await workdirs().prepare({ issue, workflow: direct }));
    expect(await revParse(r.cwd, 'HEAD')).toBe(await revParse(clone, 'main'));
    expect(await revParse(r.cwd, 'HEAD')).not.toBe(await revParse(other, 'HEAD'));
  });

  it('a failing fetch throws and holds nothing', async () => {
    const { remote } = await codeRepo('web');
    const issue = await newIssue(['web']);
    await rm(remote as string, { recursive: true, force: true });
    const err = await workdirs()
      .prepare({ issue, workflow: direct })
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    expect(err).toBeInstanceOf(BackeError);
    expect((await issueOf(issue.id as string)).repos).toEqual(['web']);
  });

  it('backstube.repo without repos: the link is appended', async () => {
    await codeRepo('web');
    const issue = withProps(await newIssue(), { 'backstube.repo': 'web' });
    const r = prepared(await workdirs().prepare({ issue, workflow: direct }));
    expect(r.cwd).toBe(join(f.paths.worktrees, 'web', issue.id as string));
    expect((await issueOf(issue.id as string)).repos).toEqual([`web@backstube/${issue.id}`]);
  });

  it('a backstube.repo unknown to the backlog has no local path', async () => {
    const issue = withProps(await newIssue(), { 'backstube.repo': 'ghost' });
    expect(await workdirs().prepare({ issue, workflow: task })).toEqual({
      hold: { code: 'repo_not_local', detail: { repo: 'ghost' } },
    });
  });

  it('a repo without default_ref is target_missing', async () => {
    await codeRepo('web', { defaultRef: null });
    const issue = await newIssue(['web']);
    expect(await workdirs().prepare({ issue, workflow: direct })).toEqual({
      hold: { code: 'target_missing', detail: { repo: 'web' } },
    });
  });

  it('a failing worktree add is worktree_failed with the git message', async () => {
    await codeRepo('web', { remote: false, defaultRef: 'nope' });
    const issue = await newIssue(['web']);
    const r = await workdirs().prepare({ issue, workflow: direct });
    expect(r).toMatchObject({ hold: { code: 'worktree_failed', detail: { repo: 'web' } } });
    const message = 'hold' in r ? r.hold.detail.message : '';
    expect(message).toContain('git worktree');
    expect(message).toContain('nope');
  });
});

describe('repo and scratch', () => {
  it('repo: cwd is the clone, nothing linked', async () => {
    const { clone } = await codeRepo('web');
    const issue = await newIssue(['web']);
    // Ohne Eintrag in `cfg.repos`: keine lokalen Dateien, keine weiteren Verzeichnisse.
    expect(await workdirs(config({ repos: {} })).prepare({ issue, workflow: task })).toEqual({
      cwd: clone,
      addDirs: [],
      repo: 'web',
    });
    expect((await issueOf(issue.id as string)).repos).toEqual(['web']);
  });

  it.each<[string, string[] | undefined, WorkflowDef]>([
    ['repo optional without repo', undefined, task],
    ['repo none', ['web'], none],
  ])('scratch: %s → <scratch>/<id>', async (_n, repos, workflow) => {
    await codeRepo('web');
    const issue = await newIssue(repos);
    const r = await workdirs().prepare({ issue, workflow });
    expect(r).toEqual({ cwd: join(f.paths.scratch, issue.id as string), addDirs: [] });
    expect(existsSync(join(f.paths.scratch, issue.id as string))).toBe(true);
  });

  it('a scratch workflow with a repo hands the clones on as additional directories', async () => {
    const { clone } = await codeRepo('web');
    const issue = await newIssue(['web']);
    expect(await workdirs().prepare({ issue, workflow: scratchWithRepo })).toEqual({
      cwd: join(f.paths.scratch, issue.id as string),
      addDirs: [clone],
      repo: 'web',
    });
  });
});

describe('backstube.dir', () => {
  it.each<[string, WorkflowDef, (clone: string, wt: string) => string]>([
    ['worktree', direct, (_c, wt) => join(wt, 'packages', 'web')],
    ['repo', task, (clone) => join(clone, 'packages', 'web')],
  ])('%s: cwd is the subdirectory', async (_n, workflow, expected) => {
    const { clone } = await codeRepo('web', { files: { 'packages/web/package.json': '{}' } });
    const issue = withProps(await newIssue(['web']), { 'backstube.dir': 'packages/web' });
    const r = prepared(await workdirs().prepare({ issue, workflow }));
    expect(r.cwd).toBe(expected(clone, join(f.paths.worktrees, 'web', issue.id as string)));
  });

  it.each(['../x', 'packages/../../x', '/etc'])(
    '%s leads out of the repo: hold dir_outside',
    async (dir) => {
      await codeRepo('web');
      const issue = withProps(await newIssue(['web']), { 'backstube.dir': dir });
      expect(await workdirs().prepare({ issue, workflow: direct })).toEqual({
        hold: { code: 'dir_outside', detail: { repo: 'web', dir } },
      });
      // Angehalten, bevor etwas entsteht.
      expect(existsSync(join(f.paths.worktrees, 'web', issue.id as string))).toBe(false);
    },
  );

  it('a symlink as dir that leads out of the repo is dir_outside', async () => {
    const { clone } = await codeRepo('web');
    await symlink(f.b.homes.home, join(clone, 'ext'));
    const issue = withProps(await newIssue(['web']), { 'backstube.dir': 'ext' });
    expect(await workdirs().prepare({ issue, workflow: task })).toEqual({
      hold: { code: 'dir_outside', detail: { repo: 'web', dir: 'ext' } },
    });
  });

  it('a missing subdirectory is dir_missing', async () => {
    await codeRepo('web');
    const issue = withProps(await newIssue(['web']), { 'backstube.dir': 'packages/nope' });
    expect(await workdirs().prepare({ issue, workflow: task })).toEqual({
      hold: { code: 'dir_missing', detail: { repo: 'web', dir: 'packages/nope' } },
    });
  });
});

describe('obstacles', () => {
  it.each<[string, () => Promise<string[] | undefined>, WorkflowDef, unknown]>([
    ['required repo missing', async () => undefined, direct, { code: 'repo_missing', detail: {} }],
    [
      'repo without local path',
      async () => {
        await codeRepo('web', { local: false });
        return ['web'];
      },
      direct,
      { code: 'repo_not_local', detail: { repo: 'web' } },
    ],
    [
      'repo without verify',
      async () => {
        await codeRepo('bare');
        return ['bare'];
      },
      direct,
      { code: 'verify_missing', detail: { repo: 'bare' } },
    ],
    [
      'invalid backstube.repo',
      async () => undefined,
      task,
      { code: 'repo_not_local', detail: { repo: 'not a repo' } },
    ],
  ])('%s', async (_n, setup, workflow, hold) => {
    const repos = await setup();
    const plain = await newIssue(repos);
    const issue =
      _n === 'invalid backstube.repo'
        ? withProps(plain, { 'backstube.repo': 'not a repo' })
        : plain;
    const r = await workdirs().prepare({ issue, workflow });
    expect(r).toMatchObject({ hold });
  });
});

describe('obstacles: hint for an unbound repo (repos.md §2.9)', () => {
  it('a repo with url carries it in the hold, one without url does not', async () => {
    const { remote } = await codeRepo('web', { local: false });
    await codeRepo('bare', { local: false, url: false });

    const web = await workdirs().prepare({ issue: await newIssue(['web']), workflow: direct });
    const bare = await workdirs().prepare({ issue: await newIssue(['bare']), workflow: direct });

    expect(web).toEqual({ hold: { code: 'repo_not_local', detail: { repo: 'web', url: remote } } });
    expect(bare).toEqual({ hold: { code: 'repo_not_local', detail: { repo: 'bare' } } });
  });
});

describe('local_files', () => {
  const cfg = () =>
    config({
      repos: {
        web: {
          verify: ['true'],
          local_files: ['CLAUDE.local.md', '.claude/settings.local.json', 'missing.txt', '.claude'],
        },
      },
    });

  it('copied on creation and fresh before every prepare, missing ones skipped, never a symlink', async () => {
    const { clone } = await codeRepo('web');
    await writeFile(join(clone, 'CLAUDE.local.md'), 'human\n');
    await mkdir(join(clone, '.claude'));
    await writeFile(join(clone, '.claude', 'settings.local.json'), '{}\n');
    const issue = await newIssue(['web']);
    const wd = workdirs(cfg());

    const r = prepared(await wd.prepare({ issue, workflow: direct }));
    const copy = join(r.cwd, 'CLAUDE.local.md');
    expect(await readFile(copy, 'utf8')).toBe('human\n');
    expect(await readFile(join(r.cwd, '.claude', 'settings.local.json'), 'utf8')).toBe('{}\n');
    expect(existsSync(join(r.cwd, 'missing.txt'))).toBe(false);
    expect((await lstat(copy)).isSymbolicLink()).toBe(false);

    // Die Session ändert die Kopie und ersetzt eine durch einen Symlink auf eine fremde Datei.
    await writeFile(copy, 'session\n');
    const foreign = join(f.b.homes.home, 'foreign.json');
    await writeFile(foreign, 'foreign\n');
    await rm(join(r.cwd, '.claude', 'settings.local.json'));
    await symlink(foreign, join(r.cwd, '.claude', 'settings.local.json'));
    await wd.prepare({ issue: await issueOf(issue.id as string), workflow: direct });
    expect(await readFile(copy, 'utf8')).toBe('human\n');
    expect(await readFile(join(clone, 'CLAUDE.local.md'), 'utf8')).toBe('human\n');
    expect((await lstat(join(r.cwd, '.claude', 'settings.local.json'))).isSymbolicLink()).toBe(
      false,
    );
    expect(await readFile(foreign, 'utf8')).toBe('foreign\n');
  });

  it('a parent directory linked out of the worktree: hold, the human file stays', async () => {
    const { clone } = await codeRepo('web');
    await mkdir(join(clone, '.claude'));
    await writeFile(join(clone, '.claude', 'settings.local.json'), 'human\n');
    const issue = await newIssue(['web']);
    const c = config({
      repos: { web: { verify: ['true'], local_files: ['.claude/settings.local.json'] } },
    });
    const wd = workdirs(c);
    const r = prepared(await wd.prepare({ issue, workflow: direct }));
    // Die Session ersetzt `.claude` im Worktree durch einen Link auf das des Clones.
    await rm(join(r.cwd, '.claude'), { recursive: true });
    await symlink(join(clone, '.claude'), join(r.cwd, '.claude'));

    expect(
      await wd.prepare({ issue: await issueOf(issue.id as string), workflow: direct }),
    ).toEqual({
      hold: {
        code: 'local_file_outside',
        detail: { repo: 'web', file: '.claude/settings.local.json' },
      },
    });
    expect(await readFile(join(clone, '.claude', 'settings.local.json'), 'utf8')).toBe('human\n');
  });

  it('a copy the worktree cannot take throws', async () => {
    const { clone, remote } = await codeRepo('web');
    // Auf dem Remote ist `conf` inzwischen eine Datei; im Clone liegt noch das lokale `conf/x.json`.
    const other = join(f.b.homes.home, 'other');
    await g(f.b.homes.home, 'clone', '-q', remote as string, other);
    await writeFile(join(other, 'conf'), 'file\n');
    await g(other, 'add', 'conf');
    await g(other, 'commit', '-q', '-m', 'conf');
    await g(other, 'push', '-q', 'origin', 'main');
    await mkdir(join(clone, 'conf'));
    await writeFile(join(clone, 'conf', 'x.json'), '{}\n');
    const issue = await newIssue(['web']);
    const c = config({ repos: { web: { verify: ['true'], local_files: ['conf/x.json'] } } });
    const err = await workdirs(c)
      .prepare({ issue, workflow: direct })
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    expect(err).toBeInstanceOf(BackeError);
    expect((err as BackeError).message).toContain('conf/x.json');
  });

  it('not in mode repo: the clone has its files', async () => {
    const { clone } = await codeRepo('web');
    await writeFile(join(clone, 'CLAUDE.local.md'), 'human\n');
    const issue = await newIssue(['web']);
    expect(prepared(await workdirs(cfg()).prepare({ issue, workflow: task })).cwd).toBe(clone);
  });

  it.each(['../x', '/etc/passwd'])(
    '%s outside the worktree: hold local_file_outside',
    async (file) => {
      await codeRepo('web');
      const issue = await newIssue(['web']);
      const c = config({ repos: { web: { verify: ['true'], local_files: [file] } } });
      expect(await workdirs(c).prepare({ issue, workflow: direct })).toEqual({
        hold: { code: 'local_file_outside', detail: { repo: 'web', file } },
      });
    },
  );
});

describe('addDirs', () => {
  it('clones of the other repos plus add_dirs, expanded; another repo without a local path is left out', async () => {
    const web = await codeRepo('web');
    const api = await codeRepo('api');
    await codeRepo('docs', { local: false });
    const issue = await newIssue(['web', 'api@feature', 'docs']);
    const c = config({
      repos: { web: { verify: ['true'], add_dirs: ['~/shared', 'vendor', '/opt/x'] } },
    });
    const r = prepared(await workdirs(c).prepare({ issue, workflow: task }));
    expect(r.addDirs).toEqual([
      api.clone,
      join(f.b.homes.home, 'shared'),
      join(web.clone, 'vendor'),
      '/opt/x',
    ]);
  });
});

describe('cleanup', () => {
  it.each([
    [false, false],
    [true, true],
  ])('keepBranch %s: worktree gone, branch kept %s, scratch gone', async (keepBranch, kept) => {
    const { clone } = await codeRepo('web');
    const issue = await newIssue(['web']);
    const id = issue.id as string;
    const wd = workdirs();
    const r = prepared(await wd.prepare({ issue, workflow: direct }));
    await mkdir(join(f.paths.scratch, id), { recursive: true });
    await syncNow(await f.as('backstube'), noSpawn);

    const tip = await git(['rev-parse', `backstube/${id}`], { cwd: clone });
    const deleted = await wd.cleanup(id, { keepBranch });

    expect(deleted).toEqual(
      kept ? [] : [{ repo: 'web', branch: `backstube/${id}`, sha: tip.stdout.trim() }],
    );
    expect(existsSync(r.cwd)).toBe(false);
    expect(existsSync(join(f.paths.scratch, id))).toBe(false);
    expect(await hasBranch(clone, `backstube/${id}`)).toBe(kept);
  });

  it('without options the branch goes too; a second cleanup is harmless', async () => {
    const { clone } = await codeRepo('web');
    const issue = await newIssue(['web']);
    const id = issue.id as string;
    const wd = workdirs();
    await wd.prepare({ issue, workflow: direct });
    expect(await wd.cleanup(id)).toHaveLength(1);
    expect(await wd.cleanup(id)).toEqual([]);
    expect(await hasBranch(clone, `backstube/${id}`)).toBe(false);
  });

  it('finds a worktree whose issue no longer names the repo; a repo without local path is skipped', async () => {
    await codeRepo('web');
    await codeRepo('docs', { local: false });
    const issue = await newIssue(['web', 'docs']);
    const id = issue.id as string;
    const wd = workdirs();
    const r = prepared(await wd.prepare({ issue, workflow: direct }));
    await syncNow(await f.as('backstube'), noSpawn);
    await syncNow(owner, noSpawn);
    await unlinkIssue(owner, id, 'web');
    expect((await issueOf(id)).repos).toEqual(['docs']);

    await wd.cleanup(id);

    expect(existsSync(r.cwd)).toBe(false);
  });
});

describe('traces', () => {
  it('lists scratch and worktree directories and issue branches, not sprint branches', async () => {
    const { clone } = await codeRepo('web');
    const issue = await newIssue(['web']);
    const id = issue.id as string;
    await workdirs().prepare({ issue, workflow: direct });
    await g(clone, 'branch', 'backstube/bk-gone');
    await g(clone, 'branch', 'backstube/sprint/w47');
    await mkdir(join(f.paths.scratch, 'bk-s'), { recursive: true });
    await writeFile(join(f.paths.scratch, 'file'), '');

    const t = await workdirs().traces();

    expect([...t.dirs].sort()).toEqual(['bk-s', id].sort());
    expect([...t.branches].sort()).toEqual(['bk-gone', id].sort());
  });

  it("skips directories under a root that is not their repo's and repos without a local path", async () => {
    await codeRepo('web');
    const issue = await newIssue(['web']);
    const id = issue.id as string;
    await workdirs().prepare({ issue, workflow: direct });
    // Danach zieht `web` in eine eigene Wurzel: Was unter der globalen liegt, gehört nicht mehr dazu.
    const moved = config({
      repos: { web: { verify: ['true'], worktrees: '~/own' }, ghost: {} },
    });
    const t = await workdirs(moved).traces();
    expect(t.dirs).toEqual(new Set());
    expect(t.branches).toEqual(new Set([id]));
  });

  it('skips the merge worktree directory', async () => {
    await codeRepo('web');
    const issue = await newIssue(['web']);
    const id = issue.id as string;
    await workdirs().prepare({ issue, workflow: direct });
    await mkdir(join(f.paths.worktrees, 'web', MERGE_DIR), { recursive: true });

    const t = await workdirs().traces();

    expect([...t.dirs]).toEqual([id]);
  });

  it('without directories and repos there is nothing', async () => {
    const t = await workdirs(config({ repos: {} })).traces();
    expect(t).toEqual({ dirs: new Set(), branches: new Set() });
  });
});

test.each<[string, unknown, string]>([
  ['code', Object.assign(new Error('nope'), { code: 'EACCES' }), 'EACCES'],
  ['message without code', new Error('broken pipe'), 'broken pipe'],
  ['anything else', 42, '42'],
  ['undefined', undefined, 'undefined'],
])('errnoText: %s', (_n, error, text) => {
  expect(errnoText(error)).toBe(text);
});
