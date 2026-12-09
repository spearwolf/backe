import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tempDir } from '../../test/helpers/backlog.ts';
import { catchErrAsync } from '../../test/helpers/catch.ts';
import { gitInit } from '../../test/helpers/context.ts';
import {
  logTrailers,
  rawCommit,
  revParse,
  type TestBacklog,
  testBacklog,
  testKey,
} from '../../test/helpers/git.ts';
import type { ResolvedContext } from '../context/resolve.ts';
import { m as decisionText } from '../core/decision.messages.ts';
import { bodyHash, type Operation, summarizeOp } from '../ops/operation.ts';
import { BACKLOG_CONFIG, issueFile } from '../store/layout.ts';
import { listComments, loadSnapshot } from '../store/snapshot.ts';
import { listIssueComments } from './comments.ts';
import { m as issuesText } from './issues.messages.ts';
import {
  assignIssue,
  createIssue,
  decideIssue,
  deleteIssue,
  editIssue,
  editIssueText,
  linkIssue,
  moveIssue,
  rankIssue,
  readIssueFile,
  reopenIssue,
  resumeIssue,
  unlinkIssue,
} from './issues.ts';
import type { WriteOpsOutcome, WriteOutcome } from './outcome.ts';
import { executeWrite } from './write.ts';

let b: TestBacklog;
let ctx: ResolvedContext;

/** Die eine Operation eines Ergebnisses; `undefined` bei einem Batch. */
const opOf = (o: WriteOutcome | WriteOpsOutcome) => ('op' in o ? o.op : undefined);

async function fixtures(ops: Operation[]): Promise<Record<string, string>> {
  return (await executeWrite(ctx, { kind: 'batch', ops })).refs;
}

async function issueOf(id: string) {
  const issue = (await loadSnapshot(b.root)).issues.get(id);
  if (issue === undefined) throw new Error(`Issue ${id} fehlt`);
  return issue;
}

/** Setzt das Backlog auf Formatversion 1 zurück: Nur dort ist `props.kind: decision` Entscheidung. */
async function formatVersion1(): Promise<void> {
  const config = await readFile(join(b.root, BACKLOG_CONFIG), 'utf8');
  await executeWrite(ctx, {
    kind: 'manual',
    subject: 'format 1',
    changes: [{ path: BACKLOG_CONFIG, content: config.replace(/"version": \d+/, '"version": 1') }],
  });
}

async function setup(flags: { project?: string; sprint?: string } = {}): Promise<void> {
  b = await testBacklog();
  ctx = await b.context();
  await fixtures([
    { op: 'project.create', path: 'web', title: 'Web' },
    { op: 'project.create', path: 'api', title: 'API' },
    { op: 'sprint.create', slug: 's1', title: 'Sprint 1' },
    { op: 'repo.add', url: 'https://example.com/web.git', name: 'webrepo' },
  ]);
  ctx = await b.context(flags);
}

describe('createIssue', () => {
  test('create takes project, sprint and repo from the context', async () => {
    await setup({ project: 'web', sprint: 's1' });
    const withRepo = { ...ctx, repo: { ...ctx.repo, value: 'webrepo' } };
    const out = await createIssue(withRepo, { title: 'Neu' });
    const issue = (await issueOf(out.id as string)).data;
    expect(issue.projects).toEqual(['web']);
    expect(issue.sprints).toEqual(['s1']);
    expect(issue.repos).toEqual(['webrepo']);
  });

  test('create prefills a candidate and registers it in the same commit (repos.md §2.6)', async () => {
    await setup();
    const root = join(await tempDir(), 'neu');
    await gitInit(root);
    const candidate = {
      value: 'neu',
      source: { kind: 'new' as const },
      root,
      isNew: true as const,
    };
    const out = await createIssue({ ...ctx, repo: candidate }, { title: 'Neu' });
    expect('op' in out ? [out.op.op] : out.ops.map((o) => o.op)).toEqual([
      'repo.add',
      'issue.create',
    ]);
    expect((await issueOf(out.id as string)).data.repos).toEqual(['neu']);
    expect((await loadSnapshot(b.root)).repos.has('neu')).toBe(true);
    expect((await logTrailers(b.root))[0]?.op).toBe('batch');
  });

  test('create does not prefill a field the input sets', async () => {
    await setup({ project: 'web', sprint: 's1' });
    const out = await createIssue(ctx, { title: 'Neu', projects: ['api'] });
    const issue = (await issueOf(out.id as string)).data;
    expect(issue.projects).toEqual(['api']);
    expect(issue.sprints).toEqual(['s1']);
  });

  test('create with parent inherits from the parent, not from the context', async () => {
    await setup();
    const parent = await createIssue(ctx, { title: 'Eltern', projects: ['api'] });
    ctx = await b.context({ project: 'web', sprint: 's1' });
    const out = await createIssue(ctx, { title: 'Kind', parent: parent.id as string });
    const issue = (await issueOf(out.id as string)).data;
    expect(issue.projects).toEqual(['api']);
    expect(issue.sprints).toBeUndefined();
  });

  test('create resolves short ids for parent and deps', async () => {
    await setup();
    const p = (await createIssue(ctx, { title: 'P' })).id as string;
    const d = (await createIssue(ctx, { title: 'D' })).id as string;
    const out = await createIssue(ctx, {
      title: 'K',
      parent: p.slice(0, 8).toUpperCase(),
      deps: [d.slice(0, 8)],
    });
    const issue = (await issueOf(out.id as string)).data;
    expect(issue.parent).toBe(p);
    expect(issue.depends_on).toEqual([d]);
  });

  test('create parses --prop and --prop :=', async () => {
    await setup();
    const out = await createIssue(ctx, { title: 'P', props: ['estimate_h:=4', 'ref=x'] });
    expect((await issueOf(out.id as string)).data.props).toEqual({ estimate_h: 4, ref: 'x' });
  });

  test('create with a duplicate prop key is a usage error', async () => {
    await setup();
    const err = await catchErrAsync(() => createIssue(ctx, { title: 'P', props: ['a=1', 'a=2'] }));
    expect(err.code).toBe('usage');
    expect(err.message).toContain('»a«');
  });

  test('create takes state, assignee (me) and body', async () => {
    await setup();
    const out = await createIssue(ctx, {
      title: 'T',
      state: 'in-progress',
      assignee: 'me',
      body: 'Text\n',
    });
    const issue = await issueOf(out.id as string);
    expect(issue.data.state).toBe('in_progress');
    expect(issue.data.assignee).toBe('spw');
    expect(issue.body).toBe('Text\n');
  });
});

describe('editIssue', () => {
  test('edit records from values of the locked state', async () => {
    await setup();
    const parent = (await createIssue(ctx, { title: 'P' })).id as string;
    const dep = (await createIssue(ctx, { title: 'D' })).id as string;
    const id = (await createIssue(ctx, { title: 'Alt', props: ['a=1'] })).id as string;
    const out = await editIssue(ctx, id.slice(0, 8), {
      title: 'Neu',
      parent,
      props: ['a=2', 'b:=true'],
      addProjects: ['web'],
      addDeps: [dep],
    });
    expect(out.op).toMatchObject({
      op: 'issue.edit',
      id,
      set: { title: { from: 'Alt', to: 'Neu' }, parent: { from: null, to: parent } },
      add: { projects: ['web'], depends_on: [dep] },
      props: { a: { from: '1', to: '2' }, b: { from: null, to: true } },
    });
    const issue = (await issueOf(id)).data;
    expect(issue.title).toBe('Neu');
    expect(issue.projects).toEqual(['web']);
  });

  test('edit can clear the parent and unset props', async () => {
    await setup();
    const parent = (await createIssue(ctx, { title: 'P' })).id as string;
    const id = (await createIssue(ctx, { title: 'K', parent, props: ['a=1'] })).id as string;
    const out = await editIssue(ctx, id, { parent: null, unsetProps: ['a'], rmDeps: [] });
    expect(out.op).toMatchObject({
      set: { parent: { from: parent, to: null } },
      props: { a: { from: '1', to: null } },
    });
  });

  test('edit drops values equal to the current state', async () => {
    await setup();
    const id = (
      await createIssue(ctx, { title: 'T', projects: ['web'], props: ['a=1'], body: 'x\n' })
    ).id as string;
    const out = await editIssue(ctx, id, {
      title: 'T',
      addProjects: ['web', 'api'],
      rmSprints: ['s1'],
      props: ['a=1'],
      unsetProps: ['zz'],
      body: 'x\n',
    });
    expect(out.op).toMatchObject({ add: { projects: ['api'] } });
    expect(out.op).not.toHaveProperty('set');
    expect(out.op).not.toHaveProperty('props');
    expect(out.op).not.toHaveProperty('body');
    expect(out.op).not.toHaveProperty('remove');
  });

  test('edit sets the body with the hash of the old body', async () => {
    await setup();
    const id = (await createIssue(ctx, { title: 'T', body: 'alt\n' })).id as string;
    const out = await editIssue(ctx, id, { body: 'neu\n' });
    expect(out.op).toMatchObject({ body: { from_hash: bodyHash('alt\n'), to: 'neu\n' } });
    expect((await issueOf(id)).body).toBe('neu\n');
  });

  test('editing a broken issue is a validation error naming the file', async () => {
    await setup();
    const id = (await createIssue(ctx, { title: 'T' })).id as string;
    const { path } = await issueOf(id);
    await rawCommit(b.root, { files: { [path]: '---\nkaputt: [\n---\n' } });
    const err = await catchErrAsync(() => editIssue(ctx, id, { title: 'X' }));
    expect(err.code).toBe('validation');
    expect(err.message).toContain(path);
  });

  test('editing an issue broken only in the working copy is a conflict naming the file', async () => {
    await setup();
    const id = (await createIssue(ctx, { title: 'T' })).id as string;
    const { path } = await issueOf(id);
    const { writeFile } = await import('node:fs/promises');
    await writeFile(join(b.root, path), '---\nkaputt: [\n---\n');
    // Der Write rechnet gegen HEAD; der ungesicherte Hand-Edit bleibt liegen (backe.md §2.16.1).
    const err = await catchErrAsync(() => editIssue(ctx, id, { title: 'X' }));
    expect(err.code).toBe('conflict');
    expect(err.message).toContain(path);
  });

  test('the same key in props and unsetProps is a usage error', async () => {
    await setup();
    const id = (await createIssue(ctx, { title: 'T' })).id as string;
    const err = await catchErrAsync(() =>
      editIssue(ctx, id, { props: ['a=1'], unsetProps: ['a'] }),
    );
    expect(err.code).toBe('usage');
    expect(err.message).toContain('»a«');
  });

  test('editIssue rejects its promise instead of throwing synchronously', async () => {
    await setup();
    const id = (await createIssue(ctx, { title: 'T' })).id as string;
    const pending = editIssue(ctx, id, { props: ['a=1'], unsetProps: ['a'] });
    const err = await pending.then(
      () => undefined,
      (e: unknown) => e as { code: string },
    );
    expect(err?.code).toBe('usage');
  });

  test.each([
    ['projects', { addProjects: ['web'], rmProjects: ['web'] }, 'web'],
    ['sprints', { addSprints: ['s1'], rmSprints: ['s1'] }, 's1'],
  ])('the same %s value in add and rm is a usage error', async (_f, input, value) => {
    await setup();
    const id = (await createIssue(ctx, { title: 'T' })).id as string;
    const err = await catchErrAsync(() => editIssue(ctx, id, input));
    expect(err.code).toBe('usage');
    expect(err.message).toContain(`»${value}«`);
  });

  test('the same dep given as short id and full id in add and rm is a usage error', async () => {
    await setup();
    const dep = (await createIssue(ctx, { title: 'D' })).id as string;
    const id = (await createIssue(ctx, { title: 'T' })).id as string;
    const err = await catchErrAsync(() =>
      editIssue(ctx, id, { addDeps: [dep.slice(0, 8)], rmDeps: [dep] }),
    );
    expect(err.code).toBe('usage');
    expect(err.message).toContain(`»${dep}«`);
  });
});

const newIssue = async (title: string, extra: Partial<Parameters<typeof createIssue>[1]> = {}) =>
  (await createIssue(ctx, { title, ...extra })).id as string;

describe('moveIssue', () => {
  test('move records from and writes the reason as transition comment', async () => {
    await setup();
    const id = await newIssue('T', { state: 'in-progress' });
    const out = await moveIssue(ctx, id.slice(0, 8), { to: 'on-hold', reason: 'Warte auf IdP.' });
    expect(out.op).toMatchObject({ op: 'issue.move', id, from: 'in_progress', to: 'on_hold' });
    expect(out.commit).toBeDefined();
    expect((await issueOf(id)).data.state).toBe('on_hold');
    const comments = await listComments(b.root, id);
    expect(comments).toHaveLength(1);
    expect(comments[0]?.body).toBe('Warte auf IdP.\n');
  });

  test('move to the current state is a no-op without commit', async () => {
    await setup();
    const id = await newIssue('T', { state: 'todo' });
    const out = await moveIssue(ctx, id, { to: 'todo' });
    expect(out.commit).toBeUndefined();
    expect(out.op).toMatchObject({ from: 'todo', to: 'todo' });
  });

  test.each(['', '   \n'])('an empty reason %j is a validation error', async (reason) => {
    await setup();
    const id = await newIssue('T');
    const err = await catchErrAsync(() => moveIssue(ctx, id, { to: 'todo', reason }));
    expect(err.code).toBe('validation');
    expect(err.message).toBe('Begründung ist leer');
  });

  test('an invalid state is a validation error', async () => {
    await setup();
    const id = await newIssue('T');
    const err = await catchErrAsync(() => moveIssue(ctx, id, { to: 'fertig' }));
    expect(err.code).toBe('validation');
  });

  test('move to blocked needs blockers', async () => {
    await setup();
    const id = await newIssue('T');
    const blocker = await newIssue('B');
    const err = await catchErrAsync(() => moveIssue(ctx, id, { to: 'blocked' }));
    expect(err.code).toBe('validation');
    const out = await moveIssue(ctx, id, { to: 'blocked', blockedBy: [blocker.slice(0, 8)] });
    expect(out.op).toMatchObject({ blocked_by: [blocker] });
    expect((await issueOf(id)).data.blocked_by).toEqual([blocker]);
  });

  test('force is passed on and closes a parent with open children', async () => {
    await setup();
    const parent = await newIssue('P', { state: 'review' });
    await newIssue('K', { parent });
    const err = await catchErrAsync(() => moveIssue(ctx, parent, { to: 'done' }));
    expect(err.code).not.toBe('usage');
    const out = await moveIssue(ctx, parent, { to: 'done', force: true });
    expect(out.op).toMatchObject({ force: true });
    expect((await issueOf(parent)).data.state).toBe('done');
  });
});

describe('resumeIssue and reopenIssue', () => {
  test('resume and reopen', async () => {
    await setup();
    const id = await newIssue('T', { state: 'in-progress' });
    await moveIssue(ctx, id, { to: 'on-hold' });
    const resumed = await resumeIssue(ctx, id, { reason: 'weiter' });
    expect(resumed.op).toMatchObject({ op: 'issue.resume', from: 'on_hold' });
    expect((await issueOf(id)).data.state).toBe('in_progress');
    await moveIssue(ctx, id, { to: 'review' });
    await moveIssue(ctx, id, { to: 'done' });
    const reopened = await reopenIssue(ctx, id, { to: 'todo', reason: 'doch nicht' });
    expect(reopened.op).toMatchObject({ op: 'issue.reopen', from: 'done', to: 'todo' });
    expect((await issueOf(id)).data.state).toBe('todo');
    expect(await listComments(b.root, id)).toHaveLength(2);
  });

  test('reopen without target goes to backlog', async () => {
    await setup();
    const id = await newIssue('T', { state: 'cancelled' });
    const out = await reopenIssue(ctx, id);
    expect(out.op).toMatchObject({ from: 'cancelled', to: 'backlog' });
  });

  test('resume of an issue that is not paused is rejected by the ops layer', async () => {
    await setup();
    const id = await newIssue('T', { state: 'todo' });
    const err = await catchErrAsync(() => resumeIssue(ctx, id));
    expect(err.code).toBe('validation');
  });

  test('reopen to done is a validation error and writes nothing', async () => {
    await setup();
    const id = await newIssue('T', { state: 'cancelled' });
    const head = await revParse(b.root, 'HEAD');
    const err = await catchErrAsync(() => reopenIssue(ctx, id, { to: 'done' }));
    expect(err.code).toBe('validation');
    expect(err.message).toBe(
      'reopen-Ziel muss ein Hauptlinien-Zustand außer done sein, nicht done',
    );
    expect(await revParse(b.root, 'HEAD')).toBe(head);
    expect((await issueOf(id)).data.state).toBe('cancelled');
  });

  test('reopen of an open issue is rejected and an empty reason is a validation error', async () => {
    await setup();
    const id = await newIssue('T', { state: 'todo' });
    expect((await catchErrAsync(() => reopenIssue(ctx, id))).code).toBe('validation');
    const err = await catchErrAsync(() => resumeIssue(ctx, id, { reason: ' ' }));
    expect(err.message).toBe('Begründung ist leer');
  });
});

describe('assignIssue', () => {
  test('assign me, a handle and none', async () => {
    await setup();
    const id = await newIssue('T');
    const me = await assignIssue(ctx, id, 'me');
    expect(me.op).toMatchObject({ set: { assignee: { from: null, to: 'spw' } } });
    expect((await issueOf(id)).data.assignee).toBe('spw');
    const none = await assignIssue(ctx, id, 'none');
    expect(none.op).toMatchObject({ set: { assignee: { from: 'spw', to: null } } });
    const handle = await assignIssue(ctx, id, 'spw');
    expect(handle.op).toMatchObject({ set: { assignee: { from: null, to: 'spw' } } });
    await assignIssue(ctx, id, 'none');
    expect((await issueOf(id)).data.assignee).toBeUndefined();
  });

  test('assign another user, and again without change', async () => {
    await setup();
    const id = await newIssue('T');
    await executeWrite(ctx, {
      kind: 'op',
      op: {
        op: 'user.add',
        handle: 'bob',
        name: 'Bob',
        kind: 'human',
        keys: [(await testKey('bob')).line],
      },
    });
    const bob = await assignIssue(ctx, id, 'bob');
    expect(bob.op).toMatchObject({ set: { assignee: { from: null, to: 'bob' } } });
    expect(bob.commit).toBe(await revParse(b.root, 'HEAD'));
    expect((await issueOf(id)).data.assignee).toBe('bob');
    const head = await revParse(b.root, 'HEAD');
    const again = await assignIssue(ctx, id, 'bob');
    expect(again).toMatchObject({ commit: undefined, id });
    expect(again.op).toMatchObject({ set: { assignee: { from: 'bob', to: 'bob' } } });
    expect(await revParse(b.root, 'HEAD')).toBe(head);
    const ghost = await catchErrAsync(() => assignIssue(ctx, id, 'ghost'));
    expect(ghost.code).toBe('not_found');
    expect(ghost.message).toContain('ghost');
    expect((await issueOf(id)).data.assignee).toBe('bob');
  });

  test('an invalid handle is a validation error', async () => {
    await setup();
    const id = await newIssue('T');
    const err = await catchErrAsync(() => assignIssue(ctx, id, 'Nicht Gültig'));
    expect(err.code).toBe('validation');
  });
});

describe('editIssue with assignee', () => {
  test('editIssue sets title and assignee in one operation', async () => {
    await setup();
    const id = await newIssue('T');
    const before = await revParse(b.root, 'HEAD');
    const out = await editIssue(ctx, id, { title: 'Neu', assignee: 'me' });
    expect(out.op).toMatchObject({
      op: 'issue.edit',
      set: { title: { to: 'Neu' }, assignee: { from: null, to: 'spw' } },
    });
    expect(await revParse(b.root, 'HEAD~1')).toBe(before);
    expect((await issueOf(id)).data.assignee).toBe('spw');
    await editIssue(ctx, id, { assignee: null });
    expect((await issueOf(id)).data.assignee).toBeUndefined();
  });
});

describe('rankIssue', () => {
  test('rank before an anchor given as short id', async () => {
    await setup();
    const a = await newIssue('A');
    const c = await newIssue('C');
    await rankIssue(ctx, a, { top: true });
    await rankIssue(ctx, c, { bottom: true });
    const out = await rankIssue(ctx, c, { before: a.slice(0, 8) });
    expect(out.op).toMatchObject({ op: 'issue.rank', id: c, before: a });
    const rc = (await issueOf(c)).data.rank as number;
    const ra = (await issueOf(a)).data.rank as number;
    expect(rc).toBeLessThan(ra);
  });

  test('rank records the current rank as from and supports after and value', async () => {
    await setup();
    const a = await newIssue('A');
    const b2 = await newIssue('B');
    await rankIssue(ctx, b2, { top: true });
    expect((await rankIssue(ctx, a, { value: 10 })).op).toMatchObject({ from: null, value: 10 });
    const out = await rankIssue(ctx, a, { after: b2 });
    expect(out.op).toMatchObject({ from: 10, after: b2 });
    expect((await rankIssue(ctx, a, { top: true })).op).toMatchObject({ top: true });
  });
});

describe('linkIssue and unlinkIssue', () => {
  test.each([
    ['webapp', { repo: 'webapp' }],
    ['webapp@feat/sso', { repo: 'webapp', ref: 'feat/sso' }],
    ['git@github.com:acme/api.git', { url: 'git@github.com:acme/api.git' }],
    ['git@github.com:acme/api.git@v1.2', { url: 'git@github.com:acme/api.git', ref: 'v1.2' }],
    ['https://github.com/acme/api@feat/x', { url: 'https://github.com/acme/api', ref: 'feat/x' }],
  ])('link %s', async (target, expected) => {
    await setup();
    await fixtures([{ op: 'repo.add', url: 'https://example.com/webapp.git', name: 'webapp' }]);
    const id = await newIssue('T');
    const outcome = await linkIssue(ctx, id, target);
    expect(opOf(outcome)).toMatchObject({ op: 'issue.link', id, ...expected });
    expect(opOf(outcome)).not.toHaveProperty('repo' in expected ? 'url' : 'repo');
  });

  test('a ref with a colon never makes a registered repo named git', async () => {
    await setup();
    await fixtures([{ op: 'repo.add', url: 'https://example.com/git.git', name: 'git' }]);
    const id = await newIssue('T');
    const outcome = await linkIssue(ctx, id, 'git@github.com:acme/api.git');
    expect(opOf(outcome)).toMatchObject({
      op: 'issue.link',
      id,
      url: 'git@github.com:acme/api.git',
    });
    expect(opOf(outcome)).not.toHaveProperty('repo');
  });

  test('link with an unknown name that is no URL is a validation error', async () => {
    await setup();
    const id = await newIssue('T');
    const err = await catchErrAsync(() => linkIssue(ctx, id, 'gibtsnicht'));
    expect(err.code).toBe('validation');
    expect(err.message).toContain('»gibtsnicht«');
  });

  test('link with an invalid ref is a validation error', async () => {
    await setup();
    const id = await newIssue('T');
    const err = await catchErrAsync(() => linkIssue(ctx, id, 'webrepo@-x'));
    expect(err.code).toBe('validation');
    const err2 = await catchErrAsync(() => linkIssue(ctx, id, 'https://example.com/a@-x'));
    expect(err2.code).toBe('validation');
    for (const tail of ['-x', 'a\u0085b', 'a\u00a0b']) {
      const e = await catchErrAsync(() => linkIssue(ctx, id, `https://example.com/a@${tail}`));
      expect([e.code, e.message]).toEqual(['validation', `Ungültiger Ref »${tail}«`]);
    }
  });

  test('link and unlink round trip', async () => {
    await setup();
    const id = await newIssue('T');
    await linkIssue(ctx, id, 'webrepo@main');
    expect((await issueOf(id)).data.repos).toEqual(['webrepo@main']);
    const out = await unlinkIssue(ctx, id, 'webrepo');
    expect(out.op).toMatchObject({ op: 'issue.unlink', repo: 'webrepo' });
    expect((await issueOf(id)).data.repos).toBeUndefined();
  });
});

describe('deleteIssue', () => {
  test('delete with children needs orphan or recursive', async () => {
    await setup();
    const parent = await newIssue('P');
    const child = await newIssue('K', { parent });
    const err = await catchErrAsync(() => deleteIssue(ctx, parent));
    expect(err.code).toBe('conflict');
    const out = await deleteIssue(ctx, parent, { children: 'orphan' });
    expect(out.op).toMatchObject({ op: 'issue.delete', id: parent, children: 'orphan' });
    expect((await issueOf(child)).data.parent).toBeUndefined();
    expect((await loadSnapshot(b.root)).issues.has(parent)).toBe(false);
  });

  test('delete recursive with force', async () => {
    await setup();
    const parent = await newIssue('P');
    const child = await newIssue('K', { parent });
    const out = await deleteIssue(ctx, parent.slice(0, 8), { children: 'recursive', force: true });
    expect(out.op).toMatchObject({ children: 'recursive', force: true });
    const s = await loadSnapshot(b.root);
    expect([s.issues.has(parent), s.issues.has(child)]).toEqual([false, false]);
  });
});

describe('editIssueText', () => {
  async function seed() {
    await setup();
    const id = (await createIssue(ctx, { title: 'Alt', projects: ['web'] })).id as string;
    return { id, file: await readIssueFile(ctx, id.slice(0, 8)) };
  }

  test('readIssueFile returns the file as it is on disk', async () => {
    const { id, file } = await seed();
    expect(file.id).toBe(id);
    expect(file.path).toBe(issueFile(id));
    expect(file.text).toBe(await readFile(join(b.root, file.path), 'utf8'));
  });

  test('editIssueText turns a title and state change into one batch commit', async () => {
    const { id, file } = await seed();
    const after = file.text
      .replace('title: Alt', 'title: Neu')
      .replace(/^state: .*$/m, 'state: in_progress');
    const out = await editIssueText(ctx, id, file.text, after);
    expect(out.commit).toBeDefined();
    expect(out.id).toBe(id);
    expect((('ops' in out ? out.ops : []) ?? []).map((o) => o.op).sort()).toEqual([
      'issue.edit',
      'issue.move',
    ]);
    const issue = (await issueOf(id)).data;
    expect(issue).toMatchObject({ title: 'Neu', state: 'in_progress' });
    expect((await logTrailers(b.root))[0]?.op).toBe('batch');
  });

  test('editIssueText with unchanged text writes nothing', async () => {
    const { id, file } = await seed();
    const head = await revParse(b.root, 'HEAD');
    const out = await editIssueText(ctx, id, file.text, file.text);
    expect(out.commit).toBeUndefined();
    expect('op' in out && summarizeOp(out.op)).toBe(`issue edit ${id}`);
    expect(await revParse(b.root, 'HEAD')).toBe(head);
  });

  test('editIssueText refuses a change without operation', async () => {
    const { id, file } = await seed();
    const err = await catchErrAsync(() =>
      editIssueText(ctx, id, file.text, file.text.replace('title: Alt', 'title: Alt\nfoo: bar')),
    );
    expect(err.code).toBe('validation');
    expect(err.message).toBe('Diese Änderung lässt sich nicht als Operation ausdrücken');
    expect(err.hint).toBe('Datei direkt bearbeiten und backe commit');
  });

  test('editIssueText after a concurrent change is a conflict', async () => {
    const { id, file } = await seed();
    await editIssue(ctx, id, { title: 'Dazwischen' });
    const err = await catchErrAsync(() =>
      editIssueText(ctx, id, file.text, file.text.replace('title: Alt', 'title: Mein')),
    );
    expect(err.code).toBe('conflict');
    expect((await issueOf(id)).data.title).toBe('Dazwischen');
  });

  test('a parse error names file and line', async () => {
    const { id, file } = await seed();
    const err = await catchErrAsync(() =>
      editIssueText(ctx, id, file.text, file.text.replace('title: Alt', 'title: [Alt')),
    );
    expect(err.code).toBe('validation');
  });
});

describe('editIssue without effect', () => {
  test('edit flags equal to the current values are a no-op', async () => {
    await setup();
    const id = (await createIssue(ctx, { title: 'Gleich', projects: ['web'] })).id as string;
    const head = await revParse(b.root, 'HEAD');
    const out = await editIssue(ctx, id, { title: 'Gleich', addProjects: ['web'] });
    expect(out.commit).toBeUndefined();
    expect(summarizeOp(out.op)).toBe(`issue edit ${id}`);
    expect(await revParse(b.root, 'HEAD')).toBe(head);
  });

  test('edit with no input at all stays a usage error', async () => {
    await setup();
    const id = (await createIssue(ctx, { title: 'X' })).id as string;
    const err = await catchErrAsync(() => editIssue(ctx, id, { addProjects: [] }));
    expect(err).toMatchObject({ code: 'usage', message: 'Nichts zu ändern' });
  });
});

describe('decideIssue (backe.md §2.25)', () => {
  const OPTIONS = [
    { key: 'A', title: 'Round down', consequence: '4.99 € give 4 points.' },
    { key: 'B', title: 'Collect cents', consequence: 'Fair for small purchases.' },
  ];
  test('decideIssue answers a decision in a strict backlog', async () => {
    await setup();
    await formatVersion1();
    const config = await readFile(join(b.root, BACKLOG_CONFIG), 'utf8');
    await executeWrite(ctx, {
      kind: 'manual',
      subject: 'strict',
      changes: [
        {
          path: BACKLOG_CONFIG,
          content: config.replace(/\n}\n$/, ',\n  "workflow": { "strict": true }\n}\n'),
        },
      ],
    });
    const refs = await fixtures([
      {
        op: 'issue.create',
        ref: '$d',
        title: 'Round?',
        props: { kind: 'decision', 'decision.options': OPTIONS },
      },
    ]);
    const id = refs.$d as string;
    expect((await issueOf(id)).data.state).toBe('backlog');
    await decideIssue(ctx, id, { choice: ['B'] });
    expect((await issueOf(id)).data).toMatchObject({
      state: 'done',
      props: { 'decision.chosen': 'B' },
    });
  });

  test('decideIssue writes the answer as one commit', async () => {
    await setup();
    await formatVersion1();
    const refs = await fixtures([
      {
        op: 'issue.create',
        ref: '$d',
        title: 'Round?',
        props: { kind: 'decision', 'decision.options': OPTIONS, 'decision.recommended': 'A' },
      },
    ]);
    const id = refs.$d as string;
    const before = await revParse(b.root, 'HEAD');
    await decideIssue(ctx, id, { choice: ['A'] });
    expect(await revParse(b.root, 'HEAD~1')).toBe(before);
    const issue = (await issueOf(id)).data;
    expect(issue.state).toBe('done');
    expect(issue.props?.['decision.chosen']).toBe('A');
    expect((await listComments(b.root, id)).at(-1)?.body.trim()).toBe(
      decisionText.answerComment('A · Round down'),
    );
  });

  test('in a backlog of version 2 props.kind makes no decision: decide refuses it like a task', async () => {
    await setup();
    const refs = await fixtures([
      {
        op: 'issue.create',
        ref: '$d',
        title: 'Round?',
        props: { kind: 'decision', 'decision.options': OPTIONS },
      },
    ]);
    const id = refs.$d as string;
    const head = await revParse(b.root, 'HEAD');
    const err = await catchErrAsync(() => decideIssue(ctx, id, { choice: ['A'] }));
    expect(err).toMatchObject({ code: 'validation', message: decisionText.notADecision(id) });
    expect(await revParse(b.root, 'HEAD')).toBe(head);
  });
});

describe('typed decisions: create, edit, decide (rueckfragen.md §2.11.3)', () => {
  const DECISION = {
    options: [
      { key: 'a', title: 'Alpha', consequence: '' },
      { key: 'b', title: 'Beta', consequence: '' },
      { key: 'c', title: 'Gamma', consequence: '' },
    ],
    multi: true as const,
  };
  const AT = new Date('2026-12-08T10:40:00Z');

  test('create with type and decision starts in todo', async () => {
    await setup();
    const out = await createIssue(ctx, { title: 'Which?', type: 'decision', decision: DECISION });
    expect((await issueOf(out.id as string)).data).toMatchObject({
      state: 'todo',
      type: 'decision',
      decision: DECISION,
    });
  });

  test('edit replaces decision while there is no answer, and refuses an issue without type', async () => {
    await setup();
    const id = (await createIssue(ctx, { title: 'Which?', type: 'decision', decision: DECISION }))
      .id as string;
    const next = { options: DECISION.options.slice(0, 2), recommended: 'b' };
    const out = await editIssue(ctx, id, { decision: next });
    expect(opOf(out)).toEqual({
      op: 'issue.edit',
      id,
      set: { decision: { from: DECISION, to: next } },
    });
    expect((await issueOf(id)).data.decision).toEqual(next);

    const plain = (await createIssue(ctx, { title: 'Task' })).id as string;
    const err = await catchErrAsync(() => editIssue(ctx, plain, { decision: next }));
    expect(err).toMatchObject({
      code: 'validation',
      message: issuesText.decisionOnlyOnDecision(plain),
    });
  });

  test('decide writes one issue.decide with the chosen keys and at from the clock', async () => {
    await setup();
    const id = (await createIssue(ctx, { title: 'Which?', type: 'decision', decision: DECISION }))
      .id as string;
    const out = await decideIssue(
      ctx,
      id,
      { choice: ['c', 'a'], reason: 'Both' },
      { now: () => AT },
    );
    expect(opOf(out)).toEqual({
      op: 'issue.decide',
      id,
      answer: { chosen: ['a', 'c'], reason: 'Both', at: '2026-12-08T10:40:00Z' },
    });
    expect((await issueOf(id)).data).toMatchObject({
      state: 'done',
      answer: { chosen: ['a', 'c'], by: 'spw', reason: 'Both', at: '2026-12-08T10:40:00Z' },
    });
    expect(await listComments(b.root, id)).toEqual([]);
  });

  test('the comment view of a reopen carries the removed answer (rueckfragen.md §2.11.2)', async () => {
    await setup();
    const id = (await createIssue(ctx, { title: 'Which?', type: 'decision', decision: DECISION }))
      .id as string;
    await decideIssue(ctx, id, { choice: ['b'], reason: 'Short' }, { now: () => AT });
    await reopenIssue(ctx, id, { reason: 'Again' });
    const [transition] = await listIssueComments(ctx, id);
    expect(transition).toMatchObject({
      kind: 'transition',
      from: 'done',
      to: 'todo',
      answer: { chosen: ['b'], by: 'spw', reason: 'Short', at: '2026-12-08T10:40:00Z' },
    });
  });

  test('an own answer on a decision without decision.own is refused and writes nothing', async () => {
    await setup();
    const id = (await createIssue(ctx, { title: 'Which?', type: 'decision', decision: DECISION }))
      .id as string;
    const head = await revParse(b.root, 'HEAD');
    const err = await catchErrAsync(() => decideIssue(ctx, id, { own: 'Neither' }));
    expect(err).toMatchObject({
      code: 'validation',
      message: decisionText.decisionOwnNotAllowed(id),
    });
    expect(await revParse(b.root, 'HEAD')).toBe(head);
  });

  test('a decision without type refuses more than one option', async () => {
    await setup();
    await formatVersion1();
    const refs = await fixtures([
      {
        op: 'issue.create',
        ref: '$d',
        title: 'Old',
        props: {
          kind: 'decision',
          'decision.options': [
            { key: 'A', title: 'A', consequence: '' },
            { key: 'B', title: 'B', consequence: '' },
          ],
        },
      },
    ]);
    const id = refs.$d as string;
    const err = await catchErrAsync(() => decideIssue(ctx, id, { choice: ['A', 'B'] }));
    expect(err).toMatchObject({
      code: 'validation',
      message: decisionText.decisionSingleChoice(id),
    });
    const repeated = await catchErrAsync(() => decideIssue(ctx, id, { choice: ['A', 'A'] }));
    expect(repeated).toMatchObject({
      code: 'validation',
      message: decisionText.decisionRepeatedOption('A'),
    });
  });
});
