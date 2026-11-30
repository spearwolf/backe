import { setLocale } from '../i18n/locale.ts';
import type { WorkflowDef } from './config.ts';
import { phaseTransitions, startPrompt } from './prompt.ts';
import { BUILTIN_WORKFLOWS } from './workflows.ts';

const EXPECTED =
  'Backstube worker. Issue `bk-1`, workflow `direct`, mode `worktree`, phase `build`, next phase `review`, state after `review`. Skills for this phase: `a`, `b`. Load the skill `backstube-worker`.';

const prompt = (workflow: keyof typeof BUILTIN_WORKFLOWS, phase: string, skills: string[] = []) =>
  startPrompt({
    issue: 'bk-1',
    workflow,
    mode: BUILTIN_WORKFLOWS[workflow].cwd,
    phase,
    skills,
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
      next: undefined,
      stateAfter: undefined,
    }),
  ).toBe(
    'Backstube worker. Issue `bk-1`, workflow `w`, mode `scratch`, phase `p`, next phase none, state after unchanged. Skills for this phase: none. Load the skill `backstube-worker`.',
  );
});

describe('the built-in workflows', () => {
  test('direct: build goes to review, review names merge and the way back on changes', () => {
    expect(prompt('direct', 'build')).toContain(', next phase `review`, state after `review`.');
    expect(prompt('direct', 'review')).toBe(
      'Backstube worker. Issue `bk-1`, workflow `direct`, mode `worktree`, phase `review`, next phase `merge`, state after unchanged, on changes: phase `build`, state `in_progress`. Skills for this phase: none. Load the skill `backstube-worker`.',
    );
  });

  test('task: run is the last phase and ends in done', () => {
    expect(prompt('task', 'run')).toContain(
      'workflow `task`, mode `repo`, phase `run`, next phase none, state after `done`.',
    );
    expect(prompt('task', 'run')).not.toContain('on changes');
  });
});

test('a reviewer as first phase has no way back; an unknown phase has no transitions', () => {
  const wf: WorkflowDef = {
    repo: 'none',
    cwd: 'scratch',
    phases: [
      { name: 'check', role: 'reviewer', skills: [] },
      { name: 'run', role: 'slot', skills: [] },
    ],
  };
  expect(phaseTransitions(wf, 'check')).toEqual({ next: 'run', stateAfter: undefined });
  expect(phaseTransitions(wf, 'nope')).toEqual({ next: undefined, stateAfter: undefined });
});
