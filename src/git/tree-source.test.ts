import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { copyFixture } from '../../test/helpers/backlog.ts';
import { catchErrAsync } from '../../test/helpers/catch.ts';
import { rawCommit, revParse, statusShort, testBacklog } from '../../test/helpers/git.ts';
import {
  listComments,
  listCommentsFrom,
  loadSnapshot,
  loadSnapshotFrom,
} from '../store/snapshot.ts';
import { git } from './exec.ts';
import { gitTreeSource, headSource } from './tree-source.ts';

test('gitTreeSource lists and reads a commit, including paths outside the entity directories', async () => {
  const { root } = await testBacklog();
  const sha = await rawCommit(root, {
    files: { 'notes/deep/a.md': 'A', 'notes/b.md': 'B', link: { symlink: 'notes/b.md' } },
  });
  const src = await gitTreeSource(root, sha);
  expect((await src.list('')).map((e) => e.name)).toEqual(
    expect.arrayContaining(['.backe', 'notes', 'users']),
  );
  expect((await src.list('')).map((e) => e.name)).not.toContain('link');
  expect(await src.list('notes')).toEqual([
    { name: 'b.md', dir: false },
    { name: 'deep', dir: true },
  ]);
  expect(await src.list('missing')).toEqual([]);
  expect((await src.read('notes/deep/a.md'))?.toString()).toBe('A');
  // Zweiter Zugriff kommt aus dem Cache und liefert dasselbe.
  expect((await src.read('notes/deep/a.md'))?.toString()).toBe('A');
  expect(await src.read('notes/none.md')).toBeUndefined();
  expect(await src.read('notes')).toBeUndefined();
  expect(await src.read('link')).toBeUndefined();
});

test('gitTreeSource is pinned to the commit it resolved', async () => {
  const { root } = await testBacklog();
  const src = await gitTreeSource(root, 'HEAD');
  const before = (await src.read('users/spw.md'))?.toString();
  await rawCommit(root, { files: { 'users/spw.md': 'changed' } });
  expect((await src.read('users/spw.md'))?.toString()).toBe(before);
  expect(before).not.toBe('changed');
});

test('gitTreeSource fails for an unknown revision', async () => {
  const { root } = await testBacklog();
  const err = await catchErrAsync(() => gitTreeSource(root, 'nope'));
  expect(err.code).toBe('unexpected');
});

async function richBacklog(): Promise<string> {
  const root = await copyFixture('backlog-basic');
  const put = async (path: string, content: string) => {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  };
  await put('projects/ghost/child.md', '---\nname: Kind ohne Eltern\n---\n');
  await put('users/broken.md', '---\nname: [\n---\n');
  await put('users/Bad Name.md', '---\nname: x\n---\n');
  await put('projects/web/broken.md', '---\nname: [\n---\n');
  await put('sprints/broken.md', '---\nstart: [\n---\n');
  await put('repos/broken.md', '---\nurl: [\n---\n');
  await put('issues/7f/bk-7f3k3/issue.md', '---\nid: [\n---\n');
  await put('issues/zz/bk-7f3k4/issue.md', 'x');
  await put('issues/7f/not-an-id/issue.md', 'x');
  await put('issues/7f/bk-7f3k2/comments/20261118T100500Z-claude-1-zzz.md', 'kaputt');
  await put('issues/7f/bk-7f3k2/attachments/a.bin', 'bin');
  await put('.gitattributes', 'issues/*/*/attachments/** filter=lfs diff=lfs merge=lfs -text\n');
  await rm(join(root, 'issues/7f/bk-7f3k2/comments/20261118T100500Z-claude-1-zzz.md'));
  await git(['init', '-q', '-b', 'main'], { cwd: root });
  await git(['add', '-A'], { cwd: root });
  await git(
    ['-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '-q', '-m', 'rich'],
    {
      cwd: root,
    },
  );
  return root;
}

test('a rich backlog loads identically from a commit and from the working tree', async () => {
  const root = await richBacklog();
  const fromDisk = await loadSnapshot(root);
  expect(fromDisk.problems.length).toBeGreaterThanOrEqual(6);
  expect(fromDisk.issues.size).toBe(3);
  expect(fromDisk.problems.map((p) => p.path)).toContain('projects/ghost/child.md');
  expect(fromDisk.attributes).toContain('filter=lfs');
  const fromGit = await loadSnapshotFrom(await gitTreeSource(root, 'HEAD'), root);
  expect(fromGit).toEqual(fromDisk);
  expect(fromGit.problems).toEqual(fromDisk.problems);
});

test('comments load identically from a commit and from the working tree', async () => {
  const root = await richBacklog();
  const src = await gitTreeSource(root, 'HEAD');
  const direct = await listComments(root, 'bk-7f3k2');
  expect(direct.length).toBeGreaterThan(0);
  expect(await listCommentsFrom(src, 'bk-7f3k2')).toEqual(direct);
  expect(await listCommentsFrom(src, 'bk-a91c0')).toEqual([]);
});

test('loadSnapshotFrom(gitTreeSource(HEAD)) equals loadSnapshot of a clean working copy', async () => {
  const { root } = await testBacklog();
  expect(await loadSnapshotFrom(await gitTreeSource(root, 'HEAD'))).toEqual(
    await loadSnapshot(root),
  );
});

test('a hand edit changes loadSnapshot but not the HEAD source', async () => {
  const { root } = await testBacklog();
  const file = join(root, 'users/spw.md');
  await writeFile(file, `${await readFile(file, 'utf8')}Body\n`);
  const fromHead = await loadSnapshotFrom(await gitTreeSource(root, 'HEAD'));
  const fromDisk = await loadSnapshot(root);
  expect(fromHead.users.get('spw')?.body).not.toBe(fromDisk.users.get('spw')?.body);
  expect(fromDisk.users.get('spw')?.body).toBe('Body\n');
});

describe('headSource', () => {
  const ISSUE = 'issues/a9/bk-a91c0/issue.md';
  const NEW_ISSUE = 'issues/b2/bk-b2c3d/issue.md';
  const run = (root: string, ...args: string[]) => git(args, { cwd: root });
  const commit = (root: string, msg: string) =>
    run(root, '-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '-qam', msg);
  const put = async (root: string, path: string, content: string) => {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  };
  const edit = async (root: string, path: string) => {
    const text = await readFile(join(root, path), 'utf8');
    await put(root, path, text.replace(/^title: .*$/m, 'title: Hand'));
  };
  const newIssue = (root: string) =>
    put(
      root,
      NEW_ISSUE,
      '---\nid: bk-b2c3d\ntitle: Neu\nstate: backlog\ncreator: spw\ncreated: 2026-11-18T11:00:00Z\n---\n',
    );
  type Step = (root: string) => Promise<unknown>;
  const both = (first: Step, second: Step) => async (root: string) => {
    await first(root);
    await second(root);
  };
  const staged = (change: Step) => both(change, (r) => run(r, 'add', '-A'));

  /** Lässt Index und Arbeitsbaum von HEAD abweichen; `headSource` muss trotzdem HEAD liefern. */
  const CASES: [string, Step][] = [
    ['an edited issue', (r) => edit(r, ISSUE)],
    ['an edited and staged issue', staged((r) => edit(r, ISSUE))],
    ['a deleted issue', (r) => rm(join(r, ISSUE))],
    ['a deleted and staged issue', staged((r) => rm(join(r, ISSUE)))],
    ['a new issue', newIssue],
    ['a new and staged issue', staged(newIssue)],
    ['a new issue marked intent-to-add', both(newIssue, (r) => run(r, 'add', '-N', NEW_ISSUE))],
    [
      'a new issue the repo ignores',
      both((r) => put(r, '.git/info/exclude', 'issues/b2/\n'), newIssue),
    ],
    ['an edited and staged config', staged((r) => put(r, '.backe/backlog.jsonc', '{}\n'))],
    ['a deleted and staged user', staged((r) => rm(join(r, 'users/spw.md')))],
    ['a new and staged user', staged((r) => put(r, 'users/eve.md', '---\nname: Eve\n---\n'))],
    ['a deleted parent project', (r) => rm(join(r, 'projects/web.md'))],
    ['a deleted and staged parent project', staged((r) => rm(join(r, 'projects/web.md')))],
    [
      'a new and staged project',
      staged((r) => put(r, 'projects/ops.md', '---\ntitle: Ops\n---\n')),
    ],
    [
      'an edited issue marked assume-unchanged',
      both(
        (r) => run(r, 'update-index', '--assume-unchanged', ISSUE),
        (r) => edit(r, ISSUE),
      ),
    ],
    [
      'an issue removed under skip-worktree',
      both(
        (r) => run(r, 'update-index', '--skip-worktree', ISSUE),
        (r) => rm(join(r, ISSUE)),
      ),
    ],
    ['index version 4', (r) => run(r, 'update-index', '--index-version', '4')],
    ['a split index', (r) => run(r, 'update-index', '--split-index')],
  ];

  test.each(CASES)('reads HEAD despite %s', async (_, perturb) => {
    const root = await richBacklog();
    const head = await revParse(root, 'HEAD');
    await perturb(root);
    const expected = await loadSnapshotFrom(await gitTreeSource(root, head), root);
    expect(await loadSnapshotFrom(await headSource(root, head), root)).toEqual(expected);
  });

  test('reads HEAD where checkout converts: ident and CRLF line endings', async () => {
    const root = await richBacklog();
    const text = await readFile(join(root, ISSUE), 'utf8');
    await put(root, ISSUE, `${text}$Id$\n`);
    await commit(root, 'id');
    const head = await revParse(root, 'HEAD');
    await put(root, '.git/info/attributes', `${ISSUE} ident\n`);
    await run(root, 'config', 'core.autocrlf', 'true');
    await rm(join(root, ISSUE));
    await rm(join(root, 'users/spw.md'));
    await run(root, 'checkout', '--', ISSUE, 'users/spw.md');
    expect(await readFile(join(root, ISSUE), 'utf8')).toMatch(/\$Id: [0-9a-f]+ \$\r\n$/);
    expect(await readFile(join(root, 'users/spw.md'), 'utf8')).toContain('\r\n');
    // Für git ist nichts geändert; gelesen wird trotzdem der Stand der Objekte.
    expect(await statusShort(root)).toEqual([]);
    const expected = await loadSnapshotFrom(await gitTreeSource(root, head), root);
    expect(await loadSnapshotFrom(await headSource(root, head), root)).toEqual(expected);
  });

  test('a revision other than the one in the index reads the trees that differ', async () => {
    const root = await richBacklog();
    const before = await revParse(root, 'HEAD');
    await edit(root, ISSUE);
    await commit(root, 'neu');
    const expected = await loadSnapshotFrom(await gitTreeSource(root, before), root);
    expect(await loadSnapshotFrom(await headSource(root, before), root)).toEqual(expected);
    expect(expected.issues.get('bk-a91c0')?.data.title).toBe('Logout-Button fehlt');
  });
});
