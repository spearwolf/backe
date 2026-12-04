import { screen, within } from '@testing-library/react';
import { run, scopeIssues, scopeState, T1, T2, T3 } from '../../test/loop-fixtures.ts';
import { registerLoopViewHarness, settle, view } from '../../test/loop-view.tsx';
import { testIssue, tid } from '../../test/state.ts';
import { m } from '../../views/loop.messages.ts';

registerLoopViewHarness();

const node = (id: string) => {
  const el = document.querySelector(`[data-loop-node="${id}"]`);
  if (!(el instanceof HTMLElement)) throw new Error(`no node ${id}`);
  return el;
};
const runningIcon = (id: string) => node(id).querySelector('[data-running-icon]');

function stubReducedMotion(reduce: boolean) {
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({
      matches: reduce && query === '(prefers-reduced-motion: reduce)',
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    })),
  );
}

afterEach(() => vi.unstubAllGlobals());

test('a node shows id, title, stepper, slot, runtime, round and marks as icon and text', async () => {
  const issues = scopeIssues();
  issues[0] = testIssue(1, {
    title: 'Build the oven',
    state: 'blocked',
    props: {
      'backstube.workflow': 'default',
      'backstube.phase': 'build',
      'backstube.status': 'running',
      'backstube.round': 1,
    },
  });
  view({
    issues,
    state: scopeState({
      attention: [{ issue: T1, kind: 'escalated', reason: 'three rounds' }],
      queues: [
        {
          repo: 'webapp',
          target: 'main',
          paused: false,
          pending: [
            { id: 7, issue: T2, kind: 'issue' },
            { id: 8, issue: T1, kind: 'issue' },
          ],
        },
      ],
    }),
  });
  await settle();
  const n = node(T1);
  expect(within(n).getByText(T1)).toBeTruthy();
  expect(within(n).getByText('Build the oven')).toBeTruthy();

  const stepper = within(n).getByRole('list', { name: m.stepper });
  const phases = within(stepper).getAllByRole('listitem');
  expect(phases.map((p) => p.getAttribute('data-phase'))).toEqual(['spec', 'build']);
  expect(phases[0]?.getAttribute('data-state')).toBe('done');
  expect(within(phases[0] as HTMLElement).getByText(m.phaseDone)).toBeTruthy();
  expect(phases[1]?.getAttribute('data-state')).toBe('current');
  expect(within(phases[1] as HTMLElement).getByText(m.statusRunning)).toBeTruthy();

  expect(within(n).getByText('bs-w1')).toBeTruthy();
  // Lauf seit 09:55:12, die Uhr steht auf 10:00:12.
  expect(within(n).getByText(m.runtime('5 min'))).toBeTruthy();
  expect(within(n).getByText('r1/3')).toBeTruthy();

  const marks = within(n).getByRole('list', { name: m.colMarks });
  expect(within(marks).getByText(m.attentionEscalated)).toBeTruthy();
  expect(within(marks).getByText(m.markBlocked)).toBeTruthy();
  expect(within(marks).getByText(m.markQueued(2, 'webapp'))).toBeTruthy();
  // Jede Marke trägt ein Icon neben dem Text.
  for (const item of within(marks).getAllByRole('listitem')) {
    expect(item.querySelector('svg')).toBeTruthy();
  }

  // Ohne Workflow kein Stepper, ohne Lauf keine Laufzeit.
  expect(within(node(T2)).queryByRole('list', { name: m.stepper })).toBeNull();
  expect(within(node(T2)).queryByText(/running/)).toBeNull();
});

test('a node names its tone in icon and text and carries it for the colour', async () => {
  const issues = scopeIssues();
  issues[1] = testIssue(2, { title: 'Which flour?', props: { kind: 'decision' } });
  issues[2] = testIssue(3, { title: 'Bake the bread', state: 'blocked', blocked_by: [T2] });
  view({
    issues,
    state: scopeState({
      attention: [{ issue: T3, kind: 'decision', reason: 'r', decision: T2 }],
    }),
  });
  await settle();
  const tone = (id: string) => node(id).querySelector('[data-tone-label]');
  expect(node(T1).getAttribute('data-tone')).toBe('working');
  expect(tone(T1)?.textContent).toBe(m.toneWorking);
  expect(node(T2).getAttribute('data-tone')).toBe('answer');
  expect(tone(T2)?.textContent).toBe(m.toneAnswer);
  expect(node(T3).getAttribute('data-tone')).toBe('waiting');
  expect(tone(T3)?.textContent).toBe(m.toneWaiting(T2));
  for (const id of [T1, T2, T3]) expect(tone(id)?.querySelector('svg')).toBeTruthy();
});

test('a node waiting on the triage says so in lilac, with the questions', async () => {
  const issues = scopeIssues();
  issues[1] = testIssue(2, { title: 'Rye?', assignee: 'bs-triage', props: { kind: 'question' } });
  issues[2] = testIssue(3, { title: 'Bake the bread', state: 'blocked', blocked_by: [T2] });
  const slots = [...scopeState().slots, { handle: 'bs-triage', role: 'triage' as const }];
  view({ issues, state: scopeState({ slots }) });
  await settle();
  expect(node(T3).getAttribute('data-tone')).toBe('triage');
  const label = node(T3).querySelector('[data-tone-label]');
  expect(label?.textContent).toBe(m.toneTriage(T2));
  expect(label?.querySelector('svg')).toBeTruthy();
  expect(node(T3).className).toContain('border-l-brand');
});

test('a split issue shows the progress of its parts', async () => {
  view({
    issues: [
      ...scopeIssues(),
      testIssue(4, { parent: T2, state: 'done' }),
      testIssue(5, { parent: T2 }),
    ],
    state: scopeState(),
  });
  await settle();
  expect(within(node(T2)).getByText('1/2')).toBeTruthy();
});

test('the icon of a running phase moves', async () => {
  stubReducedMotion(false);
  view({ issues: scopeIssues(), state: scopeState() });
  await settle();
  expect(runningIcon(T1)?.getAttribute('data-motion')).toBe('on');
  expect(runningIcon(T1)?.getAttribute('class')).toContain('animate-spin');
});

test('prefers-reduced-motion stops the running icon', async () => {
  stubReducedMotion(true);
  view({ issues: scopeIssues(), state: scopeState() });
  await settle();
  expect(runningIcon(T1)?.getAttribute('data-motion')).toBe('off');
  expect(runningIcon(T1)?.getAttribute('class')).not.toContain('animate-spin');
});

test('a waiting phase has no moving icon', async () => {
  const issues = scopeIssues();
  issues[0] = testIssue(1, {
    props: {
      'backstube.workflow': 'default',
      'backstube.phase': 'build',
      'backstube.status': 'waiting',
    },
  });
  view({ issues, state: scopeState({ runs: [run('r1', T1, { status: 'waiting' })] }) });
  await settle();
  expect(runningIcon(T1)).toBeNull();
  expect(within(node(T1)).getByText(m.statusWaiting)).toBeTruthy();
});

test('a settled prerequisite is faded with a dashed border', async () => {
  view({
    issues: [...scopeIssues(), testIssue(4, { state: 'done' })].map((i) =>
      i.id === T3 ? { ...i, depends_on: [T1, tid(4)] } : i,
    ),
    state: scopeState({ scope: [T1, T2, T3, tid(4)] }),
  });
  await settle();
  const faded = node(tid(4));
  expect(faded.getAttribute('data-faded')).toBe('true');
  expect(faded.className).toContain('border-dashed');
  expect(screen.getAllByText(m.settled).length).toBeGreaterThan(0);
});
