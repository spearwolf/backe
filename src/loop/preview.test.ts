import { OPTIONS } from '../../test/helpers/loop-arbitraries.ts';
import { I, snap } from '../../test/helpers/snapshot.ts';
import type { ResolvedContext } from '../context/resolve.ts';
import type { Issue } from '../core/schemas.ts';
import { CATALOG_TEXTS } from '../i18n/catalog.ts';
import { m as repoLocal } from '../services/repo-local.messages.ts';
import { holdText } from './backlog-texts.ts';
import { type LoopConfig, LoopConfigSchema } from './config.ts';
import type { OrderRow } from './db/tables.ts';
import { buildPreview, type LocalRepo, repoObstacle } from './preview.ts';
import { previewHold } from './workflows.messages.ts';
import { type HoldReason, resolveWorkflows } from './workflows.ts';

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

const local = new Map<string, LocalRepo>([
  ['web', { path: '/work/web', defaultRef: 'main' }],
  ['bare', { path: '/work/bare', defaultRef: 'main' }],
]);

function preview(
  issues: Spec[],
  opts: {
    cfg?: LoopConfig;
    order?: OrderRow;
    local?: Map<string, LocalRepo>;
    paused?: { all: boolean; repos: string[] };
    proposals?: Map<string, HoldReason>;
    contextRepo?: string;
  } = {},
) {
  return buildPreview({
    ctx,
    snapshot: inSprint(...issues),
    cfg: opts.cfg ?? config(),
    order: opts.order ?? order(),
    local: opts.local ?? local,
    ...(opts.contextRepo === undefined ? {} : { contextRepo: opts.contextRepo }),
    ...(opts.paused === undefined ? {} : { paused: opts.paused }),
    ...(opts.proposals === undefined ? {} : { proposals: opts.proposals }),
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

  it('keeps issues of someone outside the roles out, such as decisions to the human', () => {
    const p = preview([
      { id: I(1), assignee: 'spw', type: 'decision', decision: { options: OPTIONS } },
      { id: I(2), assignee: 'bs-w1' },
      { id: I(3), assignee: 'backstube' },
      { id: I(4) },
    ]);
    expect(p.items.map((i) => i.id).sort()).toEqual([I(2), I(3), I(4)]);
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

  it('the preview announces a draft proposal as obstacle', () => {
    const hold: HoldReason = {
      code: 'proposal_not_specified',
      detail: { path: 'docs/proposals/a.md', status: 'entwurf' },
    };
    const issues = [
      { id: I(1), repos: ['web'], props: { 'backstube.proposal': 'docs/proposals/a.md' } },
      { id: I(2), repos: ['web'] },
    ];
    const p = preview(issues, { proposals: new Map([[I(1), hold]]) });
    expect(p.items.map((i) => [i.id, i.obstacle?.code])).toEqual([
      [I(1), 'proposal_not_specified'],
      [I(2), undefined],
    ]);
    expect(p.obstacles).toBe(1);
  });

  it('a repo obstacle precedes the proposal obstacle', () => {
    const hold: HoldReason = { code: 'proposal_built', detail: { path: 'p.md', status: 'gebaut' } };
    const p = preview([{ id: I(1), repos: ['gone'], props: { 'backstube.proposal': 'p.md' } }], {
      proposals: new Map([[I(1), hold]]),
    });
    expect(p.items[0]?.obstacle?.code).toBe('repo_not_local');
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

  describe('the repo of the context (backstube.md §2.3.1)', () => {
    it('stands in for the missing repo of an issue whose workflow requires one', () => {
      const p = preview([{ id: I(1) }, { id: I(2), repos: ['bare'] }], {
        cfg: config({ workflow: 'direct' }),
        contextRepo: 'web',
      });
      expect(p.items.map((i) => [i.repo, i.repo_source, i.obstacle?.code])).toEqual([
        ['web', 'context', undefined],
        ['bare', undefined, 'verify_missing'],
      ]);
    });

    it('without one the issue keeps its obstacle', () => {
      const p = preview([{ id: I(1) }], { cfg: config({ workflow: 'direct' }) });
      expect(p.items.map((i) => [i.repo, i.repo_source, i.obstacle?.code])).toEqual([
        [undefined, undefined, 'repo_missing'],
      ]);
    });

    it('leaves a workflow with an optional repo without one', () => {
      const p = preview([{ id: I(1) }], { cfg: config({ workflow: 'task' }), contextRepo: 'web' });
      expect(p.items.map((i) => [i.workflow, i.repo, i.repo_source])).toEqual([
        ['task', undefined, undefined],
      ]);
    });

    it('an unbound repo with url carries it, so the hint names backe repo scan', () => {
      const p = buildPreview({
        ctx,
        snapshot: snap({
          sprints: ['w47'],
          repos: { web: 'https://github.com/acme/web' },
          issues: [{ id: I(1), sprints: ['w47'], repos: ['web'] }],
        }),
        cfg: config({ workflow: 'direct' }),
        order: order(),
        local: new Map(),
      });
      expect(p.items[0]?.obstacle).toEqual({
        code: 'repo_not_local',
        detail: { repo: 'web', url: 'https://github.com/acme/web' },
      });
    });

    it('is checked like a repo of the issue: without a local path it is an obstacle', () => {
      const p = preview([{ id: I(1) }], {
        cfg: config({ workflow: 'direct' }),
        contextRepo: 'web',
        local: new Map(),
      });
      expect(p.items[0]?.obstacle).toEqual({ code: 'repo_not_local', detail: { repo: 'web' } });
    });
  });

  it('computes readiness with the first slot as actor, as the claim of the Backstube does', () => {
    // Ein `in_progress`-Issue des ersten Slots liefert `backe next` diesem zuerst (`backe.md
    // §2.22`); für jeden anderen Actor wäre es nicht bereit.
    const p = preview([
      { id: I(1), rank: 1 },
      { id: I(2), rank: 2, state: 'in_progress', assignee: 'bs-w1' },
      { id: I(3), rank: 3, state: 'in_progress', assignee: 'bs-w2' },
    ]);
    expect(p.items.map((i) => [i.id, i.ready])).toEqual([
      [I(2), true],
      [I(1), true],
      [I(3), false],
    ]);
  });

  it('shows issues in phase close as not ready with the reason, as the claim leaves them out', () => {
    const p = preview([{ id: I(1), props: { 'backstube.phase': 'close' } }, { id: I(2) }], {
      cfg: config({ workflow: 'task' }),
    });
    expect(p.items.map((i) => [i.id, i.ready, i.not_ready])).toEqual([
      [I(2), true, undefined],
      [I(1), false, { code: 'phase_close', detail: {} }],
    ]);
    expect(p.obstacles).toBe(0);
  });

  it('shows issues of a paused repo as not ready with the repo; the global pause sits on the preview', () => {
    const task = config({ workflow: 'task' });
    const p = preview(
      [{ id: I(1), repos: ['web@main'] }, { id: I(2), repos: ['bare'] }, { id: I(3) }],
      { cfg: task, paused: { all: false, repos: ['web'] } },
    );
    expect(p.paused).toEqual({ all: false, repos: ['web'] });
    expect(p.items.map((i) => [i.id, i.ready, i.not_ready])).toEqual([
      [I(2), true, undefined],
      [I(3), true, undefined],
      [I(1), false, { code: 'repo_paused', detail: { repo: 'web' } }],
    ]);

    const all = preview([{ id: I(1) }], { cfg: task, paused: { all: true, repos: [] } });
    expect(all.paused).toEqual({ all: true, repos: [] });
    expect(all.items[0]?.not_ready).toBeUndefined();
    expect(preview([{ id: I(1) }]).paused).toEqual({ all: false, repos: [] });
  });

  it('a repo none workflow is not held back by a paused repo of the issue', () => {
    const noRepo = {
      n: { repo: 'none', cwd: 'scratch', phases: [{ name: 'run', role: 'slot' }] },
    };
    const p = preview([{ id: I(1), repos: ['web'] }], {
      cfg: config({ workflow: 'n', workflows: noRepo }),
      paused: { all: false, repos: ['web'] },
    });
    expect(p.items[0]).toMatchObject({ ready: true });
    expect(p.items[0]?.not_ready).toBeUndefined();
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
  const none = new Map<string, LocalRepo>();
  const noRef = new Map<string, LocalRepo>([['web', { path: '/work/web' }]]);

  it.each<[string, Spec, LoopConfig, Map<string, LocalRepo>, string | undefined, string?]>([
    [
      'unknown workflow',
      { id: I(1), props: { 'backstube.workflow': 'x' } },
      config(),
      local,
      'unknown_workflow',
    ],
    [
      'proposal selects superpowers, which needs a repo',
      { id: I(1), props: { 'backstube.proposal': 'p.md' } },
      config(),
      local,
      'repo_missing',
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
      'target sprint is not built: no silent merge into default_ref',
      { id: I(1), repos: ['web'], props: { 'backstube.target': 'sprint' } },
      direct,
      local,
      'target_sprint',
    ],
    [
      'custom merge workflow without verify',
      { id: I(1), repos: ['bare'] },
      config({ workflow: 'm', workflows: merging }),
      local,
      'verify_missing',
      'bare',
    ],
    [
      'an unknown phase is no obstacle in the preview',
      { id: I(1), repos: ['web'], props: { 'backstube.phase': 'spec' } },
      direct,
      local,
      undefined,
    ],
    ['direct with local repo and verify', { id: I(1), repos: ['web'] }, direct, local, undefined],
    [
      'worktree workflow on a repo without default_ref',
      { id: I(1), repos: ['web'] },
      direct,
      noRef,
      'target_missing',
      'web',
    ],
    ['repo mode needs no default_ref', { id: I(1), repos: ['web'] }, task, noRef, undefined],
    ['optional repo absent', { id: I(1) }, task, local, undefined],
    ['optional repo not local', { id: I(1), repos: ['web'] }, task, none, 'repo_not_local', 'web'],
    ['no merge phase needs no verify', { id: I(1), repos: ['bare'] }, task, local, undefined],
    [
      'an invalid repo name has no local path',
      { id: I(1), props: { 'backstube.repo': 'not a repo' } },
      task,
      local,
      'repo_not_local',
      'not a repo',
    ],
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
    expect(repoObstacle(issue(['bare']), direct, config(), local, () => undefined)?.code).toBe(
      'verify_missing',
    );
    expect(repoObstacle(issue(['web']), direct, config(), local, () => undefined)).toBeUndefined();
  });
});

describe('holdText of repo obstacles', () => {
  it.each([
    [{ code: 'repo_missing', detail: {} }, 'needs a project repo'],
    [{ code: 'repo_missing', detail: {} }, 'or run backe loop start in its clone'],
    [{ code: 'repo_not_local', detail: { repo: 'web' } }, "Project repo 'web' has no local path"],
    [{ code: 'verify_missing', detail: { repo: 'web' } }, "Project repo 'web' has no verify"],
  ] as const)('%j', (reason, text) => {
    expect(holdText({ code: reason.code, detail: { ...reason.detail } })).toContain(text);
  });

  it.each([
    ['without url', {}, 'addHint'],
    ['with url', { url: 'https://github.com/acme/web' }, 'scanOrAddHint'],
  ] as const)(
    'an unbound repo %s names the hint of backe repo where (repos.md §2.7, §2.9)',
    (_n, extra, key) => {
      const reason: HoldReason = { code: 'repo_not_local', detail: { repo: 'web', ...extra } };
      const { en, de } = repoLocal[CATALOG_TEXTS];
      expect(holdText(reason)).toBe(
        `Project repo 'web' has no local path on this host; ${en[key]('web')}`,
      );
      expect(previewHold(reason)).toBe(
        `Project-Repo »web« hat auf diesem Host keinen lokalen Pfad; ${de[key]('web')}`,
      );
    },
  );
});
