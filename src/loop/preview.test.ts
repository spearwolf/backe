import { I, snap } from '../../test/helpers/snapshot.ts';
import type { ResolvedContext } from '../context/resolve.ts';
import type { Issue } from '../core/schemas.ts';
import { holdText } from './backlog-texts.ts';
import { type LoopConfig, LoopConfigSchema } from './config.ts';
import type { OrderRow } from './db/tables.ts';
import { buildPreview, repoObstacle } from './preview.ts';
import { resolveWorkflows } from './workflows.ts';

const ctx = {
  user: { value: 'spw' },
  sprint: { value: undefined },
  project: { value: undefined },
  repo: { value: undefined },
} as unknown as ResolvedContext;

function config(over: Record<string, unknown> = {}): LoopConfig {
  return LoopConfigSchema.parse({
    human: 'spw',
    harness: 'fake',
    harnesses: { fake: { runtime: 'acp', command: ['fake'] } },
    repos: { web: { verify: ['pnpm test'] }, bare: {} },
    ...over,
  });
}

function order(over: Partial<OrderRow> = {}): OrderRow {
  return {
    id: 1,
    kind: 'sprint',
    ref: 'w47',
    level: null,
    workflow: null,
    target: null,
    close: 1,
    state: 'active',
    created_at: '2026-11-29T10:00:00Z',
    ended_at: null,
    ...over,
  };
}

type Spec = Partial<Issue> & { id: string };
const inSprint = (...issues: Spec[]) =>
  snap({ sprints: ['w47'], issues: issues.map((i) => ({ sprints: ['w47'], ...i })) });

const local = new Map([
  ['web', '/work/web'],
  ['bare', '/work/bare'],
]);

function preview(
  issues: Spec[],
  opts: { cfg?: LoopConfig; order?: OrderRow; local?: Map<string, string> } = {},
) {
  return buildPreview({
    ctx,
    snapshot: inSprint(...issues),
    cfg: opts.cfg ?? config(),
    order: opts.order ?? order(),
    local: opts.local ?? local,
  });
}

describe('buildPreview', () => {
  it('lists open issues of the order, without settled ones and backstube.skip', () => {
    const p = preview([
      { id: I(1), state: 'done' },
      { id: I(2), state: 'cancelled' },
      { id: I(3), state: 'rejected' },
      { id: I(4), props: { 'backstube.skip': true } },
      { id: I(5), title: 'open one' },
    ]);
    expect(p.target).toEqual({ kind: 'sprint', ref: 'w47' });
    expect(p.items.map((i) => i.id)).toEqual([I(5)]);
    expect(p.items[0]).toMatchObject({ title: 'open one', state: 'todo', depends_on: [] });
  });

  it('keeps issues of other sprints out', () => {
    const p = buildPreview({
      ctx,
      snapshot: snap({
        sprints: ['w47', 'w48'],
        issues: [
          { id: I(1), sprints: ['w47'] },
          { id: I(2), sprints: ['w48'] },
        ],
      }),
      cfg: config(),
      order: order(),
      local,
    });
    expect(p.items.map((i) => i.id)).toEqual([I(1)]);
  });

  it('lists ready issues in the order next delivers, then the rest', () => {
    const p = preview([
      { id: I(1), rank: 2, depends_on: [I(2)] },
      { id: I(2), rank: 3 },
      { id: I(3), rank: 1 },
    ]);
    expect(p.items.map((i) => [i.id, i.ready])).toEqual([
      [I(3), true],
      [I(2), true],
      [I(1), false],
    ]);
    expect(p.items[2]?.depends_on).toEqual([I(2)]);
  });

  it('puts todo ahead of backlog although the backlog issue ranks higher', () => {
    const p = preview([
      { id: I(1), state: 'backlog', rank: 1 },
      { id: I(2), state: 'todo', rank: 2 },
    ]);
    expect(p.items.map((i) => i.id)).toEqual([I(2), I(1)]);
  });

  it('puts the issue with more open dependents first on equal rank', () => {
    const p = preview([{ id: I(1) }, { id: I(2) }, { id: I(3), depends_on: [I(2)] }]);
    expect(p.items.map((i) => [i.id, i.ready])).toEqual([
      [I(2), true],
      [I(1), true],
      [I(3), false],
    ]);
  });

  it('ignores a flag-sourced context filter that differs from the order', () => {
    const flagged = {
      ...ctx,
      sprint: { value: 'other', source: { kind: 'flag' } },
      project: { value: 'zzz', source: { kind: 'flag' } },
    } as unknown as ResolvedContext;
    const p = buildPreview({
      ctx: flagged,
      snapshot: inSprint({ id: I(1) }, { id: I(2) }),
      cfg: config(),
      order: order(),
      local,
    });
    expect(p.items.map((i) => [i.id, i.ready])).toEqual([
      [I(1), true],
      [I(2), true],
    ]);
  });

  it('marks every ready issue, not only the first one next would deliver', () => {
    const p = preview([{ id: I(1) }, { id: I(2) }]);
    expect(p.items.map((i) => i.ready)).toEqual([true, true]);
  });

  it('does not let issues outside an issue order take the readiness', () => {
    const p = buildPreview({
      ctx,
      snapshot: snap({
        issues: [{ id: I(1) }, { id: I(2), parent: I(1) }, { id: I(3) }],
      }),
      cfg: config(),
      order: order({ kind: 'issue', ref: I(1) }),
      local,
    });
    expect(p.items.map((i) => [i.id, i.ready])).toEqual([
      [I(2), true],
      [I(1), false],
    ]);
  });

  it('counts obstacles', () => {
    const p = preview([
      { id: I(1), props: { 'backstube.workflow': 'nope' } },
      { id: I(2), repos: ['web'] },
      { id: I(3), props: { 'backstube.workflow': 'task' } },
    ]);
    expect(p.obstacles).toBe(1);
    expect(p.items.map((i) => i.obstacle?.code)).toEqual([
      'unknown_workflow',
      undefined,
      undefined,
    ]);
  });

  it('takes backstube.repo ahead of the first repos entry', () => {
    const p = preview(
      [
        { id: I(1), repos: ['web', 'bare'], props: { 'backstube.repo': 'bare' } },
        { id: I(2), repos: ['web@main'] },
      ],
      { cfg: config({ workflow: 'direct' }) },
    );
    expect(p.items.map((i) => [i.repo, i.obstacle?.code])).toEqual([
      ['bare', 'verify_missing'],
      ['web@main', undefined],
    ]);
  });
});

describe('workflow and source', () => {
  const custom = {
    custom: { repo: 'none', cwd: 'scratch', phases: [{ name: 'run', role: 'slot' }] },
  };
  it.each([
    ['issue', { 'backstube.workflow': 'task' }, {}, {}, 'task'],
    ['proposal', { 'backstube.proposal': 'docs/p.md' }, {}, {}, 'superpowers'],
    ['order', {}, { workflow: 'custom' }, { workflows: custom }, 'custom'],
    ['config', {}, {}, { workflow: 'task' }, 'task'],
  ] as const)('source %s', (source, props, orderOver, cfgOver, workflow) => {
    const p = preview([{ id: I(1), props }], {
      order: order(orderOver),
      cfg: config(cfgOver),
    });
    expect(p.items[0]).toMatchObject({ workflow, workflow_source: source });
  });
});

describe('obstacles', () => {
  const noRepo = {
    n: { repo: 'none', cwd: 'scratch', phases: [{ name: 'run', role: 'slot' }] },
  };
  const merging = {
    m: {
      repo: 'required',
      cwd: 'worktree',
      phases: [
        { name: 'build', role: 'slot' },
        { name: 'merge', role: 'backstube' },
      ],
    },
  };
  const direct = config({ workflow: 'direct' });
  const task = config({ workflow: 'task' });
  const none = new Map<string, string>();

  it.each<[string, Spec, LoopConfig, Map<string, string>, string | undefined, string?]>([
    [
      'unknown workflow',
      { id: I(1), props: { 'backstube.workflow': 'x' } },
      config(),
      local,
      'unknown_workflow',
    ],
    [
      'proposal while superpowers is missing',
      { id: I(1), props: { 'backstube.proposal': 'p.md' } },
      config(),
      local,
      'unknown_workflow',
    ],
    [
      'unknown harness',
      { id: I(1), props: { 'backstube.harness': 'ghost' } },
      config(),
      local,
      'unknown_harness',
    ],
    ['required repo missing', { id: I(1) }, direct, local, 'repo_missing'],
    [
      'repo without local path',
      { id: I(1), repos: ['web'] },
      direct,
      none,
      'repo_not_local',
      'web',
    ],
    ['repo without verify', { id: I(1), repos: ['bare'] }, direct, local, 'verify_missing', 'bare'],
    [
      'custom merge workflow without verify',
      { id: I(1), repos: ['bare'] },
      config({ workflow: 'm', workflows: merging }),
      local,
      'verify_missing',
      'bare',
    ],
    ['direct with local repo and verify', { id: I(1), repos: ['web'] }, direct, local, undefined],
    ['optional repo absent', { id: I(1) }, task, local, undefined],
    ['optional repo not local', { id: I(1), repos: ['web'] }, task, none, 'repo_not_local', 'web'],
    ['no merge phase needs no verify', { id: I(1), repos: ['bare'] }, task, local, undefined],
    [
      'repo none ignores the repo',
      { id: I(1), repos: ['web'] },
      config({ workflow: 'n', workflows: noRepo }),
      none,
      undefined,
    ],
  ])('%s', (_name, issue, cfg, localMap, code, repo) => {
    const p = preview([issue], { cfg, local: localMap });
    const item = p.items[0];
    expect(item?.obstacle?.code).toBe(code);
    if (repo !== undefined) expect(item?.obstacle?.detail.repo).toBe(repo);
    expect(p.obstacles).toBe(code === undefined ? 0 : 1);
  });
});

describe('repoObstacle', () => {
  const issue = (repos?: string[]) => ({ id: I(1), title: 't', state: 'todo', repos }) as Issue;
  const direct = resolveWorkflows(config()).get('direct');
  if (!direct) throw new Error('no direct workflow');

  it('gives the same verdict dispatch will get for the same inputs', () => {
    expect(repoObstacle(issue(['bare']), direct, config(), local)?.code).toBe('verify_missing');
    expect(repoObstacle(issue(['web']), direct, config(), local)).toBeUndefined();
  });
});

describe('holdText of repo obstacles', () => {
  it.each([
    [{ code: 'repo_missing', detail: {} }, 'needs a repository'],
    [{ code: 'repo_not_local', detail: { repo: 'web' } }, "Repository 'web' has no local path"],
    [{ code: 'verify_missing', detail: { repo: 'web' } }, "Repository 'web' has no verify"],
  ] as const)('%j', (reason, text) => {
    expect(holdText({ code: reason.code, detail: { ...reason.detail } })).toContain(text);
  });
});
