import type { BackeError } from '../core/errors.ts';
import type { Issue } from '../core/schemas.ts';
import { setLocale } from '../i18n/locale.ts';
import { holdText } from './backlog-texts.ts';
import { type LoopConfig, LoopConfigSchema, type WorkflowDef } from './config.ts';
import type { OrderRow } from './db/tables.ts';
import {
  BUILTIN_WORKFLOWS,
  type Hold,
  INTEGRATE_PHASE,
  nextPhase,
  previousPhase,
  resolveStart,
  resolveWorkflows,
  type StartPlan,
} from './workflows.ts';

const harness = { runtime: 'acp' as const, command: ['x'] };

function config(extra: Record<string, unknown> = {}): LoopConfig {
  return LoopConfigSchema.parse({
    human: 'spw',
    harnesses: { 'claude-acp': harness, other: harness, phased: harness },
    ...extra,
  });
}

function issue(props?: Record<string, unknown>): Issue {
  return { id: 'bck-aaaaa', title: 't', state: 'todo', creator: 'spw', props } as unknown as Issue;
}

function order(workflow: string | null): OrderRow {
  return { id: 1, kind: 'issue', ref: 'bck-aaaaa', workflow } as unknown as OrderRow;
}

function start(i: Issue, o: OrderRow | undefined = undefined, cfg = config()): StartPlan | Hold {
  return resolveStart(i, o, cfg, resolveWorkflows(cfg));
}

function plan(r: StartPlan | Hold): StartPlan {
  if ('hold' in r) throw new Error(`unexpected hold ${r.hold.code}`);
  return r;
}

function hold(r: StartPlan | Hold): Hold['hold'] {
  if (!('hold' in r)) throw new Error('expected a hold');
  return r.hold;
}

describe('workflow resolution', () => {
  test('backstube.workflow on the issue wins', () => {
    const r = plan(start(issue({ 'backstube.workflow': 'task' }), order('direct')));
    expect(r).toMatchObject({ workflow: 'task', workflowSource: 'issue' });
  });

  test('a proposal reference selects superpowers, which is unknown until module 6', () => {
    const h = hold(start(issue({ 'backstube.proposal': 'docs/p.md' })));
    expect(h).toEqual({
      code: 'unknown_workflow',
      detail: { workflow: 'superpowers', known: 'direct, task' },
    });
    expect(holdText(h)).toBe("Unknown workflow 'superpowers'; known: direct, task");
  });

  test('a configured superpowers workflow is used for a proposal reference', () => {
    const cfg = config({ workflows: { superpowers: BUILTIN_WORKFLOWS.direct } });
    const r = plan(start(issue({ 'backstube.proposal': 'docs/p.md' }), undefined, cfg));
    expect(r).toMatchObject({ workflow: 'superpowers', workflowSource: 'proposal' });
  });

  test('the order workflow applies without issue property or proposal', () => {
    const r = plan(start(issue(), order('task')));
    expect(r).toMatchObject({ workflow: 'task', workflowSource: 'order' });
  });

  test('an order without workflow falls through to the config', () => {
    expect(plan(start(issue(), order(null)))).toMatchObject({ workflowSource: 'config' });
  });

  test('nothing set yields direct from the config', () => {
    const r = plan(start(issue()));
    expect(r).toMatchObject({ workflow: 'direct', workflowSource: 'config' });
    expect(r.phase.name).toBe('build');
  });
});

describe('phase resolution', () => {
  test('backstube.phase review in direct yields the reviewer phase', () => {
    const r = plan(start(issue({ 'backstube.phase': 'review' })));
    expect(r.phase).toMatchObject({ name: 'review', role: 'reviewer' });
  });

  test('an unknown phase holds with phase and workflow in the text', () => {
    const h = hold(start(issue({ 'backstube.phase': 'spec' })));
    expect(h.code).toBe('unknown_phase');
    expect(holdText(h)).toBe("Unknown phase 'spec' in workflow 'direct'");
  });

  test('the implicit phase integrate resolves to a slot phase with the usual harness', () => {
    const r = plan(start(issue({ 'backstube.phase': 'integrate' })));
    expect(r.phase).toEqual(INTEGRATE_PHASE);
    expect(INTEGRATE_PHASE).toEqual({ name: 'integrate', role: 'slot', skills: [] });
    expect(r).toMatchObject({ workflow: 'direct', harness: 'claude-acp' });
  });

  test('integrate in a workflow without merge phase is unknown', () => {
    const h = hold(start(issue({ 'backstube.phase': 'integrate', 'backstube.workflow': 'task' })));
    expect(h).toEqual({ code: 'unknown_phase', detail: { phase: 'integrate', workflow: 'task' } });
  });

  test('the implicit phase close is not resolvable yet', () => {
    expect(hold(start(issue({ 'backstube.phase': 'close' }))).code).toBe('unknown_phase');
  });

  test('the merge phase needs no harness and yields an empty one', () => {
    const cfg = config({ harness: 'missing' });
    const r = plan(start(issue({ 'backstube.phase': 'merge' }), undefined, cfg));
    expect(r.harness).toBe('');
  });
});

describe('harness resolution', () => {
  const phased: Record<string, WorkflowDef> = {
    p: {
      repo: 'none',
      cwd: 'scratch',
      phases: [{ name: 'run', role: 'slot', skills: [], harness: 'phased' }],
    },
  };

  test('the global harness is the last resort', () => {
    expect(plan(start(issue())).harness).toBe('claude-acp');
  });

  test('the phase harness beats the global one', () => {
    const cfg = config({ workflows: phased });
    expect(plan(start(issue({ 'backstube.workflow': 'p' }), undefined, cfg)).harness).toBe(
      'phased',
    );
  });

  test('the issue harness beats the phase harness', () => {
    const cfg = config({ workflows: phased });
    const i = issue({ 'backstube.workflow': 'p', 'backstube.harness': 'other' });
    expect(plan(start(i, undefined, cfg)).harness).toBe('other');
  });

  test('a harness missing from cfg.harnesses holds', () => {
    const h = hold(start(issue({ 'backstube.harness': 'ghost' })));
    expect(h).toEqual({ code: 'unknown_harness', detail: { harness: 'ghost' } });
    expect(holdText(h)).toContain("'ghost'");
  });
});

describe('resolveWorkflows', () => {
  test('built-ins are present and the config overrides or extends them', () => {
    const custom: WorkflowDef = {
      repo: 'none',
      cwd: 'scratch',
      phases: [{ name: 'a', role: 'slot', skills: [] }],
    };
    const all = resolveWorkflows(config({ workflows: { task: custom, mine: custom } }));
    expect([...all.keys()].sort()).toEqual(['direct', 'mine', 'task']);
    expect(all.get('task')).toEqual(custom);
    expect(all.get('direct')).toEqual(BUILTIN_WORKFLOWS.direct);
  });

  function failure(workflows: Record<string, unknown>): BackeError {
    try {
      resolveWorkflows(config({ workflows }));
    } catch (e) {
      return e as BackeError;
    }
    throw new Error('expected a failure');
  }

  test('a worktree workflow without merge is rejected', () => {
    const e = failure({
      w: { repo: 'required', cwd: 'worktree', phases: [{ name: 'build' }] },
    });
    expect(e.code).toBe('validation');
    expect(e.message).toContain('»w«');
  });

  test('duplicate phase names are rejected', () => {
    const e = failure({
      w: { repo: 'none', cwd: 'scratch', phases: [{ name: 'a' }, { name: 'a' }] },
    });
    expect(e.code).toBe('validation');
    expect(e.message).toContain('»a«');
  });

  test.each(['integrate', 'close'])('the reserved phase name %s is rejected', (name) => {
    const e = failure({ w: { repo: 'none', cwd: 'scratch', phases: [{ name }] } });
    expect(e.code).toBe('validation');
    expect(e.message).toContain(name);
  });

  test('messages are available in English', () => {
    setLocale('en');
    try {
      expect(
        failure({ w: { repo: 'none', cwd: 'scratch', phases: [{ name: 'close' }] } }).message,
      ).toBe("Workflow 'w' uses the reserved phase name 'close'");
    } finally {
      setLocale('de');
    }
  });
});

describe('phase navigation', () => {
  const wf = BUILTIN_WORKFLOWS.direct;

  test('nextPhase and previousPhase walk the list', () => {
    expect(nextPhase(wf, 'build')?.name).toBe('review');
    expect(previousPhase(wf, 'merge')?.name).toBe('review');
  });

  test('the ends and unknown names yield undefined', () => {
    expect(nextPhase(wf, 'merge')).toBeUndefined();
    expect(previousPhase(wf, 'build')).toBeUndefined();
    expect(nextPhase(wf, 'nope')).toBeUndefined();
    expect(previousPhase(wf, 'nope')).toBeUndefined();
  });
});

test.each([
  [{ code: 'target_missing', detail: { repo: 'web' } }, ["'web'", 'default_ref']],
  [{ code: 'worktree_failed', detail: { repo: 'web', message: 'boom' } }, ["'web'", 'boom']],
  [{ code: 'dir_outside', detail: { repo: 'web', dir: '../x' } }, ["'../x'", "'web'"]],
  [{ code: 'dir_missing', detail: { repo: 'web', dir: 'pkg' } }, ["'pkg'", "'web'"]],
  [
    { code: 'local_file_outside', detail: { repo: 'web', file: '../x' } },
    ["'../x'", 'local_files'],
  ],
] as const)('holdText names the details of %j', (reason, parts) => {
  const text = holdText({ code: reason.code, detail: { ...reason.detail } });
  for (const part of parts) expect(text).toContain(part);
});
