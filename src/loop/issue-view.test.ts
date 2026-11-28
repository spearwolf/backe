import type { Issue } from '../core/schemas.ts';
import { backstubeView } from './issue-view.ts';

function issue(props?: Record<string, unknown>): Issue {
  return { id: 'bck-aaaaa', title: 't', state: 'todo', creator: 'spw', props } as unknown as Issue;
}

test('an issue without props yields zero counters and no skip', () => {
  expect(backstubeView(issue())).toEqual({ attempts: 0, round: 0, skip: false });
});

test('all properties are read from the flat dotted keys', () => {
  const view = backstubeView(
    issue({
      'backstube.workflow': 'task',
      'backstube.phase': 'run',
      'backstube.harness': 'h',
      'backstube.status': 'waiting',
      'backstube.attempts': 2,
      'backstube.round': 3,
      'backstube.session': 's',
      'backstube.skip': true,
      'backstube.proposal': 'docs/p.md',
      'backstube.repo': 'r',
    }),
  );
  expect(view).toEqual({
    workflow: 'task',
    phase: 'run',
    harness: 'h',
    status: 'waiting',
    attempts: 2,
    round: 3,
    session: 's',
    skip: true,
    proposal: 'docs/p.md',
    repo: 'r',
  });
});

test.each([
  ['a fraction', 1.5],
  ['a string', '2'],
  ['a boolean', true],
])('a counter that is %s becomes 0', (_name, value) => {
  const view = backstubeView(issue({ 'backstube.attempts': value, 'backstube.round': value }));
  expect(view).toMatchObject({ attempts: 0, round: 0 });
});

test.each([['true'], [1], ['yes']])('skip is only true for boolean true (%j)', (value) => {
  expect(backstubeView(issue({ 'backstube.skip': value })).skip).toBe(false);
});

test('an unknown status is dropped', () => {
  expect(backstubeView(issue({ 'backstube.status': 'sleeping' })).status).toBeUndefined();
});
