import type { Issue } from '../core/schemas.ts';
import { phaseSkills, resolveChoices } from './choices.ts';
import type { WorkflowDef } from './config.ts';
import { backstubeView } from './issue-view.ts';
import { BUILTIN_WORKFLOWS } from './workflows.ts';

const wf = BUILTIN_WORKFLOWS.superpowers;

function view(props: Record<string, unknown> = {}) {
  return backstubeView({ id: 'bck-aaaaa', title: 't', props } as unknown as Issue);
}

function states(w: WorkflowDef, props?: Record<string, unknown>) {
  const r = resolveChoices(w, view(props));
  if ('hold' in r) throw new Error('unexpected hold');
  return r;
}

const byName = (list: ReturnType<typeof states>, name: string) => list.find((c) => c.name === name);

describe('resolveChoices', () => {
  test('a value on the issue wins and is reported as source issue', () => {
    const c = byName(states(wf, { 'backstube.choices': { execution: 'inline' } }), 'execution');
    expect(c).toEqual({ name: 'execution', value: 'inline', source: 'issue', default: 'subagent' });
  });

  test('fixed takes the default with its note', () => {
    const c = byName(states(wf), 'worktree');
    expect(c).toEqual({
      name: 'worktree',
      value: 'existing',
      source: 'fixed',
      default: 'existing',
      note: 'The worktree exists already; do not create another one.',
    });
  });

  test('recommended without a value reports the default', () => {
    const c = byName(states(wf), 'execution');
    expect(c).toEqual({
      name: 'execution',
      source: 'recommended',
      default: 'subagent',
      values: [
        { key: 'subagent', skills: ['subagent-driven-development'] },
        { key: 'inline', skills: ['executing-plans'] },
      ],
    });
  });

  test('ask without a value carries the note of the default', () => {
    const ask: WorkflowDef = {
      ...wf,
      choices: {
        q: {
          asked_by: 's',
          policy: 'ask',
          default: 'a',
          values: { a: { skills: [], note: 'n' } },
        },
      },
    };
    expect(states(ask)).toEqual([
      { name: 'q', source: 'ask', default: 'a', note: 'n', values: [{ key: 'a', skills: [] }] },
    ]);
  });

  test('an unknown value on the issue holds with unknown_choice', () => {
    const r = resolveChoices(wf, view({ 'backstube.choices': { execution: 'nope' } }));
    expect(r).toEqual({
      hold: {
        code: 'unknown_choice',
        detail: { choice: 'execution', value: 'nope', known: 'subagent, inline' },
      },
    });
    const n = resolveChoices(wf, view({ 'backstube.choices': { execution: 3 } }));
    expect(n).toMatchObject({ hold: { code: 'unknown_choice', detail: { value: '3' } } });
  });

  test('backstube.choices that is not an object counts as absent', () => {
    for (const bad of ['inline', ['inline'], null, 4]) {
      expect(view({ 'backstube.choices': bad }).choices).toBeUndefined();
    }
    expect(byName(states(wf, { 'backstube.choices': 'inline' }), 'execution')?.source).toBe(
      'recommended',
    );
  });

  test('choices not declared by the workflow are ignored', () => {
    expect(states(wf, { 'backstube.choices': { other: 'x' } })).toHaveLength(3);
  });
});

describe('phaseSkills', () => {
  const build = wf.phases.find((p) => p.name === 'build');
  if (!build) throw new Error('no build phase');

  test('build of superpowers gets subagent-driven-development by default and executing-plans for inline', () => {
    const v = view();
    expect(phaseSkills(wf, build, v, states(wf))).toEqual([
      'test-driven-development',
      'systematic-debugging',
      'verification-before-completion',
      'subagent-driven-development',
    ]);
    const props = { 'backstube.choices': { execution: 'inline' } };
    expect(phaseSkills(wf, build, view(props), states(wf, props))).toContain('executing-plans');
    expect(phaseSkills(wf, build, view(props), states(wf, props))).not.toContain(
      'subagent-driven-development',
    );
  });

  test('proposal_skills only with backstube.proposal', () => {
    expect(phaseSkills(wf, build, view(), states(wf))).not.toContain('project-harness-dev-docs');
    const props = { 'backstube.proposal': 'docs/proposals/x.md' };
    const skills = phaseSkills(wf, build, view(props), states(wf, props));
    expect(skills.at(-1)).toBe('project-harness-dev-docs');
  });

  test('duplicates are dropped and the order stays stable', () => {
    const dup = { ...build, skills: ['a', 'b', 'a'], skills_from: undefined };
    expect(phaseSkills(wf, dup, view(), [])).toEqual(['a', 'b']);
  });
});
