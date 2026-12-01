import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { tempDir } from '../../test/helpers/backlog.ts';
import { type LoopFixture, loopFixture } from '../../test/helpers/loop.ts';
import type { Issue } from '../core/schemas.ts';
import { git } from '../git/exec.ts';
import type { Operation } from '../ops/operation.ts';
import { listIssues } from '../services/issue-list.ts';
import { rankIssue } from '../services/issues.ts';
import { openSnapshot } from '../services/read.ts';
import { executeWrite } from '../services/write.ts';
import { splitComment } from './backlog-texts.ts';
import {
  awaitPartsOps,
  type Manifest,
  parseManifest,
  plansInBranch,
  SPLIT_FILE,
  splitApprovalOf,
  splitOps,
} from './split.ts';

const limits = { split_parts: 12 };
const part = (key: string, extra: Record<string, unknown> = {}) => ({
  key,
  title: `Part ${key}`,
  plan: `docs/plans/${key}.md`,
  ...extra,
});
const plans = (...parts: Record<string, unknown>[]) => ({ source: 'plans', parts });

function ok(json: unknown): Manifest {
  const r = parseManifest(json, limits);
  if ('invalid' in r) throw new Error(r.invalid);
  return r;
}
const invalid = (json: unknown, l = limits) => {
  const r = parseManifest(json, l);
  return 'invalid' in r ? r.invalid : undefined;
};

describe('parseManifest', () => {
  test('duplicate keys', () => {
    expect(invalid(plans(part('p1'), part('p1')))).toContain("Duplicate key 'p1'");
  });

  test('unknown dependency', () => {
    expect(invalid(plans(part('p1', { depends_on: ['zz'] })))).toContain("unknown key 'zz'");
  });

  test('cycle', () => {
    const r = invalid(plans(part('a', { depends_on: ['b'] }), part('b', { depends_on: ['a'] })));
    expect(r).toContain('cycle');
  });

  test('plans without plan', () => {
    expect(invalid(plans({ key: 'p1', title: 'x' }))).toContain("Part 'p1' has no plan");
  });

  test('intake without body', () => {
    expect(invalid({ source: 'intake', parts: [{ key: 'p1', title: 'x' }] })).toContain(
      "Part 'p1' has no body",
    );
  });

  test('too many parts', () => {
    expect(invalid(plans(part('a'), part('b'), part('c')), { split_parts: 2 })).toContain(
      'at most 2',
    );
  });

  test('malformed manifest is invalid with a readable reason', () => {
    expect(invalid({ source: 'x', parts: [] })).toContain('malformed');
    expect(invalid(null)).toContain('malformed');
  });

  test('exactly one part is valid and reported as single', () => {
    const m = ok(plans(part('p1')));
    expect(m.parts).toHaveLength(1);
    expect(m.parts[0]?.depends_on).toEqual([]);
  });

  test('plans without depends_on become a chain', () => {
    const m = ok(plans(part('p1'), part('p2'), part('p3')));
    expect(m.parts.map((p) => p.depends_on)).toEqual([[], ['p1'], ['p2']]);
  });

  test('explicit depends_on stays', () => {
    const m = ok(plans(part('p1'), part('p2'), part('p3', { depends_on: ['p1'] })));
    expect(m.parts.map((p) => p.depends_on)).toEqual([[], [], ['p1']]);
  });

  test('intake parts without depends_on stay independent', () => {
    const m = ok({
      source: 'intake',
      parts: [
        { key: 'a', title: 'A', body: 'x' },
        { key: 'b', title: 'B', body: 'y' },
      ],
    });
    expect(m.parts.map((p) => p.depends_on)).toEqual([[], []]);
  });
});

const issue = (over: Partial<Issue> = {}): Issue => ({
  id: 'bk-aaaaa',
  title: 'Big',
  state: 'in_progress',
  creator: 'spw',
  assignee: 'bs-w1',
  projects: ['web'],
  sprints: ['2026-w47'],
  repos: ['webapp'],
  created: '2026-01-01T00:00:00.000Z',
  props: {
    'backstube.choices': { execution: 'inline' },
    'backstube.target': 'default',
    'backstube.merge': 'manual',
    'backstube.harness': 'fake',
    'backstube.dir': 'app',
    'backstube.proposal': 'docs/proposals/x.md',
    'backstube.workflow': 'full',
    'backstube.repo': 'webapp',
    'backstube.phase': 'plan',
    'backstube.status': 'done',
  },
  ...over,
});

describe('splitOps', () => {
  test('splitOps inherits choices, target, merge, harness, dir, proposal and sets build and plan', () => {
    const m = ok(plans(part('p1'), part('p2', { workflow: 'direct', repo: 'api' })));
    const ops = splitOps(issue(), m);
    const creates = ops.filter((o) => o.op === 'issue.create');
    expect(creates[0]).toMatchObject({
      ref: '$p1',
      parent: 'bk-aaaaa',
      projects: ['web'],
      sprints: ['2026-w47'],
      repos: ['webapp'],
      body: 'Implements the plan docs/plans/p1.md',
      props: {
        'backstube.choices': { execution: 'inline' },
        'backstube.target': 'default',
        'backstube.merge': 'manual',
        'backstube.harness': 'fake',
        'backstube.dir': 'app',
        'backstube.proposal': 'docs/proposals/x.md',
        'backstube.workflow': 'full',
        'backstube.repo': 'webapp',
        'backstube.phase': 'build',
        'backstube.plan': 'docs/plans/p1.md',
      },
    });
    expect(creates[1]).toMatchObject({
      ref: '$p2',
      depends_on: ['$p1'],
      props: { 'backstube.workflow': 'direct', 'backstube.repo': 'api' },
    });
    expect(creates[0]).not.toHaveProperty('depends_on');
  });

  test('intake parts take the body and no phase or plan', () => {
    const m = ok({ source: 'intake', parts: [{ key: 'a', title: 'A', body: 'Do A' }] });
    const [create] = splitOps(issue({ props: {} }), m);
    expect(create).toMatchObject({ body: 'Do A', props: {} });
    expect((create as { props: object }).props).toEqual({});
  });

  test('splitOps moves the parent to todo without assignee on phase close', () => {
    const m = ok(plans(part('p1'), part('p2')));
    const ops = splitOps(issue(), m, { sha: 'abc1234' });
    const rest = ops.filter((o) => o.op !== 'issue.create');
    expect(rest).toEqual([
      { op: 'issue.link', id: 'bk-aaaaa', repo: 'webapp', ref: 'abc1234' },
      {
        op: 'issue.edit',
        id: 'bk-aaaaa',
        set: { assignee: { from: 'bs-w1', to: null } },
      },
      { op: 'issue.move', id: 'bk-aaaaa', from: 'in_progress', to: 'todo' },
      {
        op: 'issue.edit',
        id: 'bk-aaaaa',
        props: { 'backstube.phase': { from: 'plan', to: 'close' } },
      },
      { op: 'attach.rm', id: 'bk-aaaaa', name: SPLIT_FILE },
      { op: 'comment.add', id: 'bk-aaaaa', body: splitComment(m.parts) },
    ]);
  });

  test('without sha, assignee and state change only the remaining ops are emitted', () => {
    const m = ok(plans(part('p1')));
    const ops = splitOps(issue({ state: 'todo', assignee: undefined, repos: undefined }), m);
    expect(ops.map((o) => o.op)).toEqual([
      'issue.create',
      'issue.edit',
      'attach.rm',
      'comment.add',
    ]);
  });

  test('splitComment lists key, title, plan and dependencies', () => {
    const m = ok(plans(part('p1'), part('p2')));
    expect(splitComment(m.parts)).toBe(
      'Split into 2 parts:\n- p1 Part p1 (docs/plans/p1.md)\n- p2 Part p2 (docs/plans/p2.md); depends on p1',
    );
  });
});

describe('splitOps against a backlog', () => {
  let f: LoopFixture;
  beforeEach(async () => {
    f = await loopFixture();
  });
  afterEach(async () => {
    f.db.close();
  });

  test('parts are ranked in manifest order', async () => {
    const id = await f.issue({ title: 'Big', state: 'todo' });
    const ctx = await f.as('backstube');
    const { snapshot } = await openSnapshot(ctx);
    const parent = snapshot.issues.get(id)?.data as Issue;
    const m = ok(plans(part('p1'), part('p2'), part('p3')));
    await executeWrite(ctx, {
      kind: 'batch',
      ops: splitOps(parent, m, { rankAfter: 0 }).filter((o) => o.op === 'issue.create'),
    });

    const list = await listIssues(ctx, { parent: id, sort: 'rank' });
    expect(list.items.map((i) => i.issue.title)).toEqual(['Part p1', 'Part p2', 'Part p3']);
  });

  test('parts of an unranked parent sort after ranked unrelated issues, in manifest order', async () => {
    const other = await f.issue({ title: 'Other', state: 'todo' });
    const id = await f.issue({ title: 'Big', state: 'todo' });
    await rankIssue(await f.b.context(), other, { value: 5000 });
    const ctx = await f.as('backstube');
    const { snapshot } = await openSnapshot(ctx);
    const parent = snapshot.issues.get(id)?.data as Issue;
    const m = ok(plans(part('p1'), part('p2'), part('p3')));
    const creates = (o: Operation) => o.op === 'issue.create';

    expect(splitOps(parent, m).filter(creates)[0]).not.toHaveProperty('rank');
    await executeWrite(ctx, {
      kind: 'batch',
      ops: splitOps(parent, m, { rankAfter: 5000 }).filter(creates),
    });

    const list = await listIssues(ctx, { sort: 'rank', states: ['todo', 'backlog'] });
    const titles = list.items.map((i) => i.issue.title).filter((t) => t !== 'Big');
    expect(titles).toEqual(['Other', 'Part p1', 'Part p2', 'Part p3']);
  });
});

describe('plansInBranch', () => {
  test('lists the plans missing in the branch', async () => {
    const dir = await tempDir();
    const run = (...args: string[]) => git(args, { cwd: dir });
    await run('init', '-q', '-b', 'main');
    await mkdir(join(dir, 'docs'));
    await writeFile(join(dir, 'docs', 'a.md'), 'a');
    await run('add', '.');
    await run('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'x');

    expect(await plansInBranch(dir, 'main', ['docs/a.md', 'docs/b.md'])).toEqual(['docs/b.md']);
  });
});

describe('splitApprovalOf', () => {
  const decision = (state: Issue['state'], chosen?: string): Issue =>
    ({
      id: 'bck-d0001',
      title: 'd',
      state,
      creator: 'spw',
      created: '2026-06-01T08:00:00.000Z',
      props: { kind: 'decision', ...(chosen === undefined ? {} : { 'decision.chosen': chosen }) },
    }) as Issue;

  test.each([
    [undefined, 'none'],
    [decision('todo'), 'pending'],
    [decision('done', 'approve'), 'approve'],
    [decision('done', 'revise'), 'revise'],
    [decision('done', 'cancel'), 'cancel'],
    [decision('done'), 'cancel'],
    [decision('cancelled', 'approve'), 'cancel'],
    [decision('rejected'), 'cancel'],
  ] as const)('%o → %s', (d, expected) => {
    expect(splitApprovalOf(d)).toBe(expected);
  });
});

describe('awaitPartsOps with a human hold', () => {
  const held = (extra: Partial<Issue> = {}): Issue =>
    ({
      id: 'bk-held1',
      title: 'Held',
      state: 'on_hold',
      creator: 'human',
      created: '2026-01-01T00:00:00Z',
      ...extra,
    }) as Issue;

  test('in strict mode without paused_from there is no allowed way: no moves, no props', () => {
    expect(awaitPartsOps(held(), true)).toEqual([]);
  });

  test('in strict mode it leaves via paused_from and the neighbours and holds again', () => {
    const moves = awaitPartsOps(held({ paused_from: 'review' }), true)
      .filter((op) => op.op === 'issue.move')
      .map((op) => (op.op === 'issue.move' ? `${op.from}>${op.to}` : ''));
    expect(moves).toEqual([
      'on_hold>review',
      'review>in_progress',
      'in_progress>todo',
      'todo>on_hold',
    ]);
  });
});
