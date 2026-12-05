import type { BackeError } from '../core/errors.ts';
import type { Issue } from '../core/schemas.ts';
import { setLocale } from '../i18n/locale.ts';
import { holdText } from './backlog-texts.ts';
import { type LoopConfig, LoopConfigSchema, type WorkflowDef } from './config.ts';
import type { OrderRow } from './db/tables.ts';
import {
  BUILTIN_WORKFLOWS,
  CLOSE_PHASE,
  type Hold,
  INTEGRATE_PHASE,
  listWorkflows,
  nextPhase,
  previousPhase,
  type Reset,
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

function start(
  i: Issue,
  o: OrderRow | undefined = undefined,
  cfg = config(),
): StartPlan | Hold | Reset {
  return resolveStart(i, o, cfg, resolveWorkflows(cfg));
}

function plan(r: StartPlan | Hold | Reset): StartPlan {
  if ('hold' in r) throw new Error(`unexpected hold ${r.hold.code}`);
  if ('reset' in r) throw new Error(`unexpected reset of ${r.reset.from}`);
  return r;
}

function hold(r: StartPlan | Hold | Reset): Hold['hold'] {
  if (!('hold' in r)) throw new Error('expected a hold');
  return r.hold;
}

function reset(r: StartPlan | Hold | Reset): Reset['reset'] {
  if (!('reset' in r)) throw new Error('expected a reset');
  return r.reset;
}

describe('workflow resolution', () => {
  test('backstube.workflow on the issue wins', () => {
    const r = plan(start(issue({ 'backstube.workflow': 'task' }), order('direct')));
    expect(r).toMatchObject({ workflow: 'task', workflowSource: 'issue' });
  });

  test('a proposal reference selects the built-in superpowers workflow', () => {
    const r = plan(start(issue({ 'backstube.proposal': 'docs/p.md' })));
    expect(r).toMatchObject({ workflow: 'superpowers', workflowSource: 'proposal' });
    expect(r.phase.name).toBe('spec');
  });

  test('an unknown workflow name holds the issue and lists the known ones', () => {
    const h = hold(start(issue({ 'backstube.workflow': 'nope' })));
    expect(h).toEqual({
      code: 'unknown_workflow',
      detail: { workflow: 'nope', known: 'superpowers, direct, task' },
    });
    expect(holdText(h)).toBe("Unknown workflow 'nope'; known: superpowers, direct, task");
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

  test('an unknown phase resets to the first phase of the workflow', () => {
    expect(reset(start(issue({ 'backstube.phase': 'spec' })))).toEqual({
      from: 'spec',
      to: 'build',
      workflow: 'direct',
    });
  });

  test('the implicit phase integrate resolves to a slot phase with the usual harness', () => {
    const r = plan(start(issue({ 'backstube.phase': 'integrate' })));
    expect(r.phase).toEqual(INTEGRATE_PHASE);
    expect(INTEGRATE_PHASE).toEqual({
      name: 'integrate',
      role: 'slot',
      skills: [],
      proposal_skills: [],
      fresh_base: false,
    });
    expect(r).toMatchObject({ workflow: 'direct', harness: 'claude-acp' });
  });

  test('integrate in a workflow without merge phase is unknown', () => {
    const r = reset(start(issue({ 'backstube.phase': 'integrate', 'backstube.workflow': 'task' })));
    expect(r).toEqual({ from: 'integrate', to: 'run', workflow: 'task' });
  });

  test('close resolves to CLOSE_PHASE in a workflow with merge and is unknown without', () => {
    const r = plan(start(issue({ 'backstube.phase': 'close' })));
    expect(r.phase).toEqual(CLOSE_PHASE);
    expect(r.skills).toEqual(['project-harness-dev-docs']);
    const r2 = reset(start(issue({ 'backstube.phase': 'close', 'backstube.workflow': 'task' })));
    expect(r2.from).toBe('close');
  });

  test('the plan carries the phase skills and the resolved choices', () => {
    const r = plan(
      start(issue({ 'backstube.workflow': 'superpowers', 'backstube.phase': 'build' })),
    );
    expect(r.skills).toContain('subagent-driven-development');
    expect(r.choices.map((c) => c.name)).toEqual(['execution', 'worktree', 'finish']);
    const m = plan(
      start(issue({ 'backstube.workflow': 'superpowers', 'backstube.phase': 'merge' })),
    );
    expect(m.skills).toEqual([]);
    expect(m.choices).toHaveLength(3);
  });

  test('an unknown choice value holds with a readable text', () => {
    const h = hold(
      start(
        issue({
          'backstube.workflow': 'superpowers',
          'backstube.choices': { execution: 'nope' },
        }),
      ),
    );
    expect(holdText(h)).toBe(
      "Unknown value 'nope' for process choice 'execution' in backstube.choices; known: subagent, inline",
    );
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
      choices: {},
      phases: [
        {
          name: 'run',
          role: 'slot',
          skills: [],
          proposal_skills: [],
          fresh_base: false,
          harness: 'phased',
        },
      ],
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

  test('the phase model goes with the phase harness; an issue harness of another kind drops it', () => {
    const withModel: Record<string, WorkflowDef> = {
      p: {
        ...(phased.p as WorkflowDef),
        phases: [{ ...(phased.p?.phases[0] as WorkflowDef['phases'][number]), model: 'opus' }],
      },
    };
    const cfg = config({ workflows: withModel });
    expect(plan(start(issue({ 'backstube.workflow': 'p' }), undefined, cfg)).model).toBe('opus');
    const same = issue({ 'backstube.workflow': 'p', 'backstube.harness': 'phased' });
    expect(plan(start(same, undefined, cfg)).model).toBe('opus');
    const other = issue({ 'backstube.workflow': 'p', 'backstube.harness': 'other' });
    expect('model' in plan(start(other, undefined, cfg))).toBe(false);
  });

  test('without a phase model the harness model applies, also after an issue harness', () => {
    const cfg = config({
      workflows: phased,
      harnesses: {
        'claude-acp': { ...harness, model: 'sonnet' },
        other: { ...harness, model: 'kimi' },
        phased: { ...harness, model: 'haiku' },
      },
    });
    expect(plan(start(issue(), undefined, cfg)).model).toBe('sonnet');
    expect(plan(start(issue({ 'backstube.workflow': 'p' }), undefined, cfg)).model).toBe('haiku');
    const other = issue({ 'backstube.workflow': 'p', 'backstube.harness': 'other' });
    expect(plan(start(other, undefined, cfg)).model).toBe('kimi');
  });

  test('the phase model beats the harness model', () => {
    const withModel: Record<string, WorkflowDef> = {
      p: {
        ...(phased.p as WorkflowDef),
        phases: [{ ...(phased.p?.phases[0] as WorkflowDef['phases'][number]), model: 'opus' }],
      },
    };
    const cfg = config({
      workflows: withModel,
      harnesses: { 'claude-acp': harness, other: harness, phased: { ...harness, model: 'haiku' } },
    });
    expect(plan(start(issue({ 'backstube.workflow': 'p' }), undefined, cfg)).model).toBe('opus');
  });

  test('a harness missing from cfg.harnesses holds', () => {
    const h = hold(start(issue({ 'backstube.harness': 'ghost' })));
    expect(h).toEqual({ code: 'unknown_harness', detail: { harness: 'ghost' } });
    expect(holdText(h)).toContain("'ghost'");
  });
});

describe('listWorkflows', () => {
  test('lists every workflow with its source, phases with the resolved harness, skills and choices', () => {
    const custom: WorkflowDef = {
      repo: 'none',
      cwd: 'scratch',
      choices: {},
      phases: [
        {
          name: 'a',
          role: 'slot',
          skills: ['x'],
          harness: 'other',
          proposal_skills: [],
          fresh_base: false,
        },
      ],
    };
    const list = listWorkflows(config({ workflows: { mine: custom } }));
    expect(list.map((w) => [w.name, w.source])).toEqual([
      ['direct', 'builtin'],
      ['mine', 'config'],
      ['superpowers', 'builtin'],
      ['task', 'builtin'],
    ]);
    const mine = list.find((w) => w.name === 'mine');
    expect(mine).toMatchObject({ repo: 'none', cwd: 'scratch', choices: [] });
    expect(mine?.phases).toEqual([
      {
        name: 'a',
        role: 'slot',
        harness: 'other',
        skills: ['x'],
        proposal_skills: [],
        fresh_base: false,
      },
    ]);
    const sp = list.find((w) => w.name === 'superpowers');
    expect(sp?.phases.find((p) => p.name === 'build')?.harness).toBe(config().harness);
    expect(sp?.choices.map((c) => c.name)).toEqual(
      Object.keys(BUILTIN_WORKFLOWS.superpowers.choices),
    );
    const execution = sp?.choices.find((c) => c.name === 'execution');
    expect(execution?.values.map((v) => v.key)).toEqual(
      Object.keys(BUILTIN_WORKFLOWS.superpowers.choices.execution?.values ?? {}),
    );
  });
});

describe('resolveWorkflows', () => {
  test('built-ins are present and the config overrides or extends them', () => {
    const custom: WorkflowDef = {
      repo: 'none',
      cwd: 'scratch',
      choices: {},
      phases: [{ name: 'a', role: 'slot', skills: [], proposal_skills: [], fresh_base: false }],
    };
    const all = resolveWorkflows(config({ workflows: { task: custom, mine: custom } }));
    expect([...all.keys()].sort()).toEqual(['direct', 'mine', 'superpowers', 'task']);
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

describe('built-in superpowers', () => {
  const sp = () => BUILTIN_WORKFLOWS.superpowers;

  test('superpowers is built in with spec, plan, build, review, merge', () => {
    expect(sp()).toMatchObject({ repo: 'required', cwd: 'worktree' });
    expect(sp().phases.map((p) => [p.name, p.role])).toEqual([
      ['spec', 'slot'],
      ['plan', 'slot'],
      ['build', 'slot'],
      ['review', 'reviewer'],
      ['merge', 'backstube'],
    ]);
    expect(sp().phases[0]?.skills).toEqual(['brainstorming', 'backstube-clarify']);
    expect(sp().phases[1]).toMatchObject({ skills: ['writing-plans'], gate: 'plan' });
    expect(sp().phases[3]?.skills).toEqual([
      'requesting-code-review',
      'verification-before-completion',
    ]);
    expect(Object.keys(sp().choices)).toEqual(['execution', 'worktree', 'finish']);
    expect(sp().choices.execution?.values.subagent?.skills).toEqual([
      'subagent-driven-development',
    ]);
    expect(sp().choices.worktree?.values.existing?.note).toBe(
      'The worktree exists already; do not create another one.',
    );
    expect(sp().choices.finish?.values.keep?.note).toBe(
      'Keep the branch; merging happens only through the merge queue.',
    );
    expect(resolveWorkflows(config()).has('superpowers')).toBe(true);
  });

  test('superpowers build takes skills from execution and has fresh_base', () => {
    expect(sp().phases[2]).toMatchObject({
      name: 'build',
      skills_from: 'execution',
      skills: ['test-driven-development', 'systematic-debugging', 'verification-before-completion'],
      proposal_skills: ['project-harness-dev-docs'],
      fresh_base: true,
      state_after: 'review',
    });
  });

  test('close is a slot phase with the dev-docs skill', () => {
    expect(CLOSE_PHASE).toMatchObject({
      name: 'close',
      role: 'slot',
      skills: ['project-harness-dev-docs'],
      proposal_skills: [],
      fresh_base: false,
    });
  });

  test('a choice whose default is not among its values is rejected', () => {
    const wf: WorkflowDef = {
      ...sp(),
      choices: {
        c: { asked_by: 's', policy: 'fixed', default: 'x', values: { y: { skills: [] } } },
      },
    };
    const cfg = config({ workflows: { w: wf } });
    expect(() => resolveWorkflows(cfg)).toThrow(expect.objectContaining({ code: 'validation' }));
    expect(() => resolveWorkflows(cfg)).toThrow(/»x«/);
  });

  test('skills_from naming an undeclared choice is rejected', () => {
    const wf: WorkflowDef = {
      ...sp(),
      phases: sp().phases.map((p) => (p.name === 'build' ? { ...p, skills_from: 'nope' } : p)),
    };
    const cfg = config({ workflows: { w: wf } });
    expect(() => resolveWorkflows(cfg)).toThrow(expect.objectContaining({ code: 'validation' }));
    expect(() => resolveWorkflows(cfg)).toThrow(/»nope«/);
  });

  test('the config can override superpowers', () => {
    const cfg = config({ workflows: { superpowers: BUILTIN_WORKFLOWS.direct } });
    expect(
      resolveWorkflows(cfg)
        .get('superpowers')
        ?.phases.map((p) => p.name),
    ).toEqual(['build', 'review', 'merge']);
  });
});
