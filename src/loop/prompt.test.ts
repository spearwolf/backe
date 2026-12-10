import { setLocale } from '../i18n/locale.ts';
import { planGateActive, resolveChoices } from './choices.ts';
import type { LoopConfig, PhaseDef, WorkflowDef } from './config.ts';
import { type BackstubeView, backstubeView } from './issue-view.ts';
import { phaseTransitions, startPrompt, triagePrompt } from './prompt.ts';
import { BUILTIN_WORKFLOWS } from './workflows.ts';

const EXPECTED =
  'Backstube worker. Issue `bk-1`, workflow `direct`, mode `worktree`, phase `build`, next phase `review`, state after `review`, human `spw`. Skills for this phase: `a`, `b`. Load the skill `backstube-worker`.';

const prompt = (workflow: keyof typeof BUILTIN_WORKFLOWS, phase: string, skills: string[] = []) =>
  startPrompt({
    issue: 'bk-1',
    workflow,
    mode: BUILTIN_WORKFLOWS[workflow].cwd,
    phase,
    skills,
    human: 'spw',
    ...phaseTransitions(BUILTIN_WORKFLOWS[workflow], phase),
  });

test.each(['en', 'de'] as const)('startPrompt ist fest englisch, Locale %s', (locale) => {
  setLocale(locale);
  try {
    expect(prompt('direct', 'build', ['a', 'b'])).toBe(EXPECTED);
  } finally {
    setLocale('de');
  }
});

test('startPrompt ohne Skills schreibt none, ohne Folgephase none, ohne state_after unchanged', () => {
  expect(
    startPrompt({
      issue: 'bk-1',
      workflow: 'w',
      mode: 'scratch',
      phase: 'p',
      skills: [],
      human: 'spw',
      next: undefined,
      stateAfter: undefined,
    }),
  ).toBe(
    'Backstube worker. Issue `bk-1`, workflow `w`, mode `scratch`, phase `p`, next phase none, state after unchanged, human `spw`. Skills for this phase: none. Load the skill `backstube-worker`.',
  );
});

test('start prompt names the human (backstube.md §2.8)', () => {
  const text = startPrompt({
    issue: 'bk-1',
    workflow: 'w',
    mode: 'scratch',
    phase: 'p',
    skills: [],
    human: 'ada',
    next: 'q',
    stateAfter: 'review',
    onChanges: 'p0',
  });
  expect(text).toContain('state after `review`, human `ada`, on changes: phase `p0`');
});

test('with triage the start prompt names its identity after the human (backstube.md §2.8)', () => {
  const text = startPrompt({
    issue: 'bk-1',
    workflow: 'w',
    mode: 'scratch',
    phase: 'p',
    skills: [],
    human: 'ada',
    triage: 'bs-triage',
    next: 'q',
    stateAfter: 'review',
    onChanges: 'p0',
  });
  expect(text).toContain('human `ada`, triage `bs-triage`, on changes: phase `p0`');
});

test('the triage prompt names the bundle, the asking issue and the human (backstube.md §2.10.3)', () => {
  expect(triagePrompt({ questions: ['bk-2', 'bk-3'], askedBy: 'bk-1', human: 'spw' })).toBe(
    'Backstube triage. Questions `bk-2`, `bk-3` asked by `bk-1`, human `spw`. Load the skill `backstube-triage`.',
  );
  // Eine Frage ohne `backstube.asked_by` ist ihr eigenes Bündel.
  expect(triagePrompt({ questions: ['bk-2'], askedBy: undefined, human: 'spw' })).toBe(
    'Backstube triage. Questions `bk-2` asked by none, human `spw`. Load the skill `backstube-triage`.',
  );
});

describe('the sprint of the order (backstube.md §2.8, §2.10.3)', () => {
  const base: Parameters<typeof startPrompt>[0] = {
    issue: 'bk-1',
    workflow: 'direct',
    mode: 'worktree',
    phase: 'review',
    skills: [],
    human: 'spw',
    ...phaseTransitions(BUILTIN_WORKFLOWS.direct, 'review'),
  };

  test('a sprint with a goal is named after triage and before the phase clauses', () => {
    expect(startPrompt({ ...base, triage: 'bs-triage', sprint: '2026-w47' })).toContain(
      'human `spw`, triage `bs-triage`, sprint `2026-w47`, on changes: phase `build`',
    );
    expect(startPrompt({ ...base, sprint: '2026-w47' })).toContain(
      'human `spw`, sprint `2026-w47`, on changes: phase `build`',
    );
    expect(startPrompt(base)).not.toContain('sprint');
  });

  test('the triage prompt names the sprint after the human', () => {
    const i = { questions: ['bk-q1'], askedBy: 'bk-a', human: 'spw' };
    expect(triagePrompt({ ...i, sprint: '2026-w47' })).toBe(
      'Backstube triage. Questions `bk-q1` asked by `bk-a`, human `spw`, sprint `2026-w47`. Load the skill `backstube-triage`.',
    );
    expect(triagePrompt(i)).not.toContain('sprint');
  });
});

describe('the built-in workflows', () => {
  test('direct: build goes to review, review names merge and the way back on changes', () => {
    expect(prompt('direct', 'build')).toContain(
      ', next phase `review`, state after `review`, human `spw`.',
    );
    expect(prompt('direct', 'review')).toBe(
      'Backstube worker. Issue `bk-1`, workflow `direct`, mode `worktree`, phase `review`, next phase `merge`, state after unchanged, human `spw`, on changes: phase `build`, state `in_progress`. Skills for this phase: none. Load the skill `backstube-worker`.',
    );
  });

  test('direct: integrate goes back to the reviewer phase before merge and ends in review', () => {
    expect(prompt('direct', 'integrate')).toBe(
      'Backstube worker. Issue `bk-1`, workflow `direct`, mode `worktree`, phase `integrate`, next phase `review`, state after `review`, human `spw`. Skills for this phase: none. Load the skill `backstube-worker`.',
    );
  });

  test('a review after integrate names the feedback object and the diff base', () => {
    const text = startPrompt({
      issue: 'bk-1',
      workflow: 'direct',
      mode: 'worktree',
      phase: 'review',
      skills: [],
      human: 'spw',
      ...phaseTransitions(BUILTIN_WORKFLOWS.direct, 'review'),
      afterIntegrate: { feedback: 'integrate-2.json', since: 'abc1234' },
    });
    expect(text).toBe(
      'Backstube worker. Issue `bk-1`, workflow `direct`, mode `worktree`, phase `review`, next phase `merge`, state after unchanged, human `spw`, on changes: phase `build`, state `in_progress`, after integrate: feedback `integrate-2.json`, diff since `abc1234`. Skills for this phase: none. Load the skill `backstube-worker`.',
    );
  });

  test('task: run is the last phase and ends in done', () => {
    expect(prompt('task', 'run')).toContain(
      'workflow `task`, mode `repo`, phase `run`, next phase none, state after `done`, human `spw`.',
    );
    expect(prompt('task', 'run')).not.toContain('on changes');
  });
});

test('a reviewer as first phase has no way back; an unknown phase has no transitions', () => {
  const wf: WorkflowDef = {
    repo: 'none',
    cwd: 'scratch',
    choices: {},
    phases: [
      { name: 'check', role: 'reviewer', skills: [], proposal_skills: [], fresh_base: false },
      { name: 'run', role: 'slot', skills: [], proposal_skills: [], fresh_base: false },
    ],
  };
  expect(phaseTransitions(wf, 'check')).toEqual({ next: 'run', stateAfter: undefined });
  expect(phaseTransitions(wf, 'nope')).toEqual({ next: undefined, stateAfter: undefined });
});

test('integrate without a reviewer before merge goes straight to merge; without merge it has none', () => {
  const plain: WorkflowDef = {
    repo: 'required',
    cwd: 'worktree',
    choices: {},
    phases: [
      { name: 'build', role: 'slot', skills: [], proposal_skills: [], fresh_base: false },
      { name: 'merge', role: 'backstube', skills: [], proposal_skills: [], fresh_base: false },
    ],
  };
  expect(phaseTransitions(plain, 'integrate')).toEqual({ next: 'merge', stateAfter: 'review' });
  expect(phaseTransitions(BUILTIN_WORKFLOWS.task, 'integrate')).toEqual({
    next: undefined,
    stateAfter: undefined,
  });
});

describe('process choices, split limits and gate (backstube.md §2.8)', () => {
  const sp = BUILTIN_WORKFLOWS.superpowers;
  const base = (phase: string) => ({
    issue: 'bk-1',
    workflow: 'superpowers',
    mode: sp.cwd,
    phase,
    human: 'spw',
    ...phaseTransitions(sp, phase),
  });
  const choicesFor = (given: Record<string, unknown>) => {
    const r = resolveChoices(sp, backstubeView({ props: { 'backstube.choices': given } } as never));
    if ('hold' in r) throw new Error('hold');
    return r;
  };

  test('build of superpowers names the skills and the process choices with notes', () => {
    expect(
      startPrompt({
        ...base('build'),
        skills: ['test-driven-development', 'subagent-driven-development'],
        choices: choicesFor({ execution: 'inline' }),
      }),
    ).toBe(
      'Backstube worker. Issue `bk-1`, workflow `superpowers`, mode `worktree`, phase `build`, next phase `review`, state after `review`, human `spw`. Skills for this phase: `test-driven-development`, `subagent-driven-development`. Process choices: execution = inline (issue) | worktree = existing (fixed), note: The worktree exists already; do not create another one. | finish = keep (fixed), note: Keep the branch; merging happens only through the merge queue.. Load the skill `backstube-worker`.',
    );
  });

  test('a recommended or ask choice names its values with their skills, so a skill that words its options differently maps onto them', () => {
    const text = startPrompt({
      ...base('plan'),
      skills: [],
      choices: [
        ...choicesFor({}).filter((c) => c.name === 'execution'),
        { name: 'x', source: 'ask', default: 'a', values: [{ key: 'a', skills: [] }] },
      ],
    });
    expect(text).toContain(
      'Process choices: execution recommended, values subagent (subagent-driven-development) / inline (executing-plans), default subagent | x ask, values a. Load',
    );
  });

  test('plan names the split limits and, with an active gate, gate plan', () => {
    const split = { planTasks: 15, parts: 12 };
    expect(startPrompt({ ...base('plan'), skills: ['writing-plans'], split, gate: 'plan' })).toBe(
      'Backstube worker. Issue `bk-1`, workflow `superpowers`, mode `worktree`, phase `plan`, next phase `build`, state after unchanged, human `spw`, split: at most 15 tasks per plan, at most 12 parts, gate plan. Skills for this phase: `writing-plans`. Load the skill `backstube-worker`.',
    );
    expect(startPrompt({ ...base('plan'), skills: [], split })).toContain(
      'human `spw`, split: at most 15 tasks per plan, at most 12 parts. Skills',
    );
  });

  test('review and integrate name no process choices', () => {
    expect(startPrompt({ ...base('review'), skills: ['a'], onChanges: 'build' })).not.toContain(
      'Process choices',
    );
    expect(startPrompt({ ...base('integrate'), skills: [] })).toBe(
      'Backstube worker. Issue `bk-1`, workflow `superpowers`, mode `worktree`, phase `integrate`, next phase `review`, state after `review`, human `spw`. Skills for this phase: none. Load the skill `backstube-worker`.',
    );
  });

  test('integrate after a fresh-base conflict returns to build with state in_progress', () => {
    expect(phaseTransitions(sp, 'integrate', 'build')).toEqual({
      next: 'build',
      stateAfter: 'in_progress',
    });
    expect(
      startPrompt({
        ...base('integrate'),
        ...phaseTransitions(sp, 'integrate', 'build'),
        skills: [],
      }),
    ).toContain('phase `integrate`, next phase `build`, state after `in_progress`, human');
  });

  test('close leads to merge with state review', () => {
    expect(phaseTransitions(sp, 'close')).toEqual({ next: 'merge', stateAfter: 'review' });
  });
});

describe('planGateActive', () => {
  const phase = { ...BUILTIN_WORKFLOWS.superpowers.phases[1] } as PhaseDef;
  const cfg = (plan: boolean) => ({ gates: { plan } }) as LoopConfig;
  test('none switches off, a matching issue gate switches on, otherwise gates.plan decides', () => {
    expect(planGateActive(phase, { gate: 'none' } as BackstubeView, cfg(true))).toBe(false);
    expect(planGateActive(phase, { gate: 'plan' } as BackstubeView, cfg(false))).toBe(true);
    expect(planGateActive(phase, {} as BackstubeView, cfg(true))).toBe(true);
    expect(planGateActive(phase, {} as BackstubeView, cfg(false))).toBe(false);
    expect(planGateActive({ ...phase, gate: undefined }, {} as BackstubeView, cfg(true))).toBe(
      false,
    );
  });
});
