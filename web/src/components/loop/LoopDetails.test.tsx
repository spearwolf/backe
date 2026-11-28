import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { formatDate } from '../../lib/format.ts';
import { run, scopeIssues, scopeState, T1, T2 } from '../../test/loop-fixtures.ts';
import { registerLoopViewHarness, settle, view } from '../../test/loop-view.tsx';
import { testIssue } from '../../test/state.ts';
import { m } from '../../views/loop.messages.ts';

registerLoopViewHarness();

async function open(id: string, opts: Parameters<typeof view>[0] = {}) {
  const user = userEvent.setup();
  const v = view({ state: scopeState(), issues: scopeIssues(), ...opts });
  await settle();
  const button = document.querySelector(`[data-loop-node="${id}"] button`) as HTMLElement;
  await user.click(button);
  return { ...v, user, panel: screen.getByRole('region', { name: m.detailsOf(id) }) };
}

const sectionOf = (panel: HTMLElement, name: string) => within(panel).getByRole('region', { name });

test('the details list the phase runs with start, end, slot, harness and result', async () => {
  const { panel } = await open(T1, {
    state: scopeState({
      runs: [
        run('r0', T1, {
          phase: 'spec',
          slot: 'bs-w2',
          harness: 'codex',
          status: 'done',
          started_at: '2026-11-28T08:00:00Z',
          ended_at: '2026-11-28T08:30:00Z',
        }),
        run('r1', T1),
        run('r9', T2),
      ],
    }),
  });
  const runs = sectionOf(panel, m.runs);
  const rows = within(runs).getAllByRole('row').slice(1);
  expect(rows).toHaveLength(2);
  const cells = (row: HTMLElement) =>
    within(row)
      .getAllByRole('cell')
      .map((c) => c.textContent);
  expect(cells(rows[0] as HTMLElement)).toEqual([
    'spec',
    formatDate('2026-11-28T08:00:00Z'),
    formatDate('2026-11-28T08:30:00Z'),
    'bs-w2',
    'codex',
    m.statusDone,
  ]);
  expect(cells(rows[1] as HTMLElement)).toEqual([
    'build',
    formatDate('2026-11-28T09:55:12Z'),
    '',
    'bs-w1',
    'claude',
    m.statusRunning,
  ]);
});

test('the details list rounds with kind and fingerprint and link the feedback attachment', async () => {
  const { panel } = await open(T1, {
    state: scopeState({
      rounds: [
        {
          issue: T1,
          round: 1,
          kind: 'conflict',
          fingerprint: 'sha256:abc',
          feedback: 'integrate-1.json',
          created_at: '2026-11-28T09:00:00Z',
        },
        {
          issue: T1,
          round: 2,
          kind: 'verify_failed',
          fingerprint: 'sha256:def',
          created_at: '2026-11-28T09:30:00Z',
        },
      ],
    }),
  });
  const rounds = sectionOf(panel, m.rounds);
  const rows = within(rounds).getAllByRole('row').slice(1);
  expect(within(rows[0] as HTMLElement).getByText(m.kindConflict)).toBeTruthy();
  expect(within(rows[0] as HTMLElement).getByText('sha256:abc')).toBeTruthy();
  expect(within(rows[1] as HTMLElement).getByText(m.kindVerifyFailed)).toBeTruthy();
  expect(within(rows[1] as HTMLElement).getByText('sha256:def')).toBeTruthy();

  const link = within(panel).getByRole('link', { name: 'integrate-1.json' });
  expect(link.getAttribute('href')).toBe(`/api/b/acme/issues/${T1}/attachments/integrate-1.json`);
});

test('the details show the process questions and link issue tab and session', async () => {
  const issues = scopeIssues();
  issues[0] = testIssue(1, {
    title: 'Build the oven',
    props: {
      'backstube.workflow': 'default',
      'backstube.session': 'https://example.org/s/7',
      'backstube.choices': { execution: 'subagent', review: 'strict' },
    },
  });
  const { panel } = await open(T1, { issues });
  expect(within(panel).getByText('Build the oven')).toBeTruthy();
  const choices = sectionOf(panel, m.choices);
  expect(within(choices).getByText('execution')).toBeTruthy();
  expect(within(choices).getByText('subagent')).toBeTruthy();
  expect(within(choices).getByText('strict')).toBeTruthy();

  expect(within(panel).getByRole('link', { name: m.openIssue }).getAttribute('href')).toBe(
    `/b/acme/issue/${T1}`,
  );
  expect(
    within(panel).getByRole('link', { name: 'https://example.org/s/7' }).getAttribute('href'),
  ).toBe('https://example.org/s/7');
});

test('without runs, rounds and answers the details say so', async () => {
  const { panel } = await open(T2);
  expect(within(panel).getByText(m.noRuns)).toBeTruthy();
  expect(within(panel).getByText(m.noRounds)).toBeTruthy();
  expect(within(panel).getByText(m.noChoices)).toBeTruthy();
});

test('the details follow a new loop state live', async () => {
  const { panel, apply } = await open(T1);
  apply(
    scopeState({ runs: [run('r1', T1, { status: 'failed', ended_at: '2026-11-28T10:00:00Z' })] }),
  );
  await settle();
  const runs = sectionOf(panel, m.runs);
  expect(within(runs).getByText(m.statusFailed)).toBeTruthy();
});
