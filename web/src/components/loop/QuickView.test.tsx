import { m as decisionText } from '@backe/core/decision.messages.ts';
import type { IssueDetailJson } from '@backe/ui/api.ts';
import { act, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { formatDate } from '../../lib/format.ts';
import { run, scopeIssues, scopeState, T1, T2, T3 } from '../../test/loop-fixtures.ts';
import { call, registerLoopViewHarness, settle, view } from '../../test/loop-view.tsx';
import { testIssue, testPatch, tid } from '../../test/state.ts';
import { m as issueText } from '../../views/issue.messages.ts';
import { m } from '../../views/loop.messages.ts';

registerLoopViewHarness();
beforeEach(() => {
  // Bodies der Entscheidungen kommen vom Server; hier ohne Body, die Optionen stehen in den Props.
  vi.stubGlobal('fetch', async (url: string) => {
    const id = url.split('/').pop() as string;
    const { depends_on: _deps, ...issue } = testIssue(Number(id.slice(-4)));
    const detail: IssueDetailJson = { ...issue, comments_count: 0 };
    return new Response(JSON.stringify(detail));
  });
});
afterEach(() => vi.unstubAllGlobals());

async function open(id: string, opts: Parameters<typeof view>[0] = {}) {
  const user = userEvent.setup();
  const v = view({ state: scopeState(), issues: scopeIssues(), ...opts });
  await settle();
  const button = document.querySelector(`[data-loop-node="${id}"] button`) as HTMLElement;
  await user.click(button);
  await act(async () => {});
  return { ...v, user, dialog: screen.getByRole('dialog') };
}

/** Klappt Läufe, Runden und Prozessfragen auf. */
async function more(user: ReturnType<typeof userEvent.setup>, dialog: HTMLElement) {
  await user.click(within(dialog).getByText(m.moreDetails));
}

const sectionOf = (panel: HTMLElement, name: string) => within(panel).getByRole('region', { name });

const options = [
  { key: 'rye', title: 'Rye', consequence: 'Darker bread.' },
  { key: 'wheat', title: 'Wheat', consequence: 'Lighter bread.' },
];

test('a node opens the quick view: id, title, state, stepper, slot, assignee and the issue tab link', async () => {
  const issues = scopeIssues();
  issues[0] = testIssue(1, {
    title: 'Build the oven',
    state: 'in_progress',
    assignee: 'ada',
    props: {
      'backstube.workflow': 'default',
      'backstube.phase': 'build',
      'backstube.status': 'running',
    },
  });
  const { dialog } = await open(T1, { issues });
  expect(dialog.getAttribute('aria-labelledby')).toBeTruthy();
  expect(within(dialog).getByRole('heading', { name: `${T1} Build the oven` })).toBeTruthy();
  expect(within(dialog).getByText('in_progress')).toBeTruthy();
  const stepper = within(dialog).getByRole('list', { name: m.stepper });
  expect(within(stepper).getByText('build')).toBeTruthy();
  const field = (label: string) =>
    [...dialog.querySelectorAll('dt')].find((dt) => dt.textContent === label)?.nextElementSibling
      ?.textContent;
  expect(field(m.colSlot)).toBe('bs-w1');
  expect(field(m.qvAssignee)).toContain('ada');
  expect(within(dialog).getByText(m.toneWorking)).toBeTruthy();
  expect(within(dialog).getByRole('link', { name: m.openIssue }).getAttribute('href')).toBe(
    `/b/acme/issue/${T1}`,
  );
  // Der Fokus liegt im Dialog.
  expect(dialog.contains(document.activeElement)).toBe(true);
});

test('»waits on« names open prerequisites from depends_on and blocked_by and open sub-issues', async () => {
  const issues = [
    ...scopeIssues().slice(0, 2),
    testIssue(3, { title: 'Bake', state: 'blocked', depends_on: [T1, tid(4)], blocked_by: [T2] }),
    testIssue(4, { state: 'done' }),
    testIssue(5, { parent: T3 }),
    testIssue(6, { parent: T3, state: 'done' }),
  ];
  const { dialog } = await open(T3, { issues, state: scopeState() });
  // Warum es nicht startet (ui.md §3.12): offene Voraussetzungen und offene Teile, Erledigtes nicht.
  const waitsOn = [...dialog.querySelectorAll('dt')].find((dt) => dt.textContent === m.qvWaitsOn);
  expect(
    within(waitsOn?.nextElementSibling as HTMLElement)
      .getAllByRole('link')
      .map((l) => l.textContent),
  ).toEqual([T1, T2, tid(5)]);
});

test('the quick view answers every open decision it is about and stays open with the new state', async () => {
  const issues = [
    ...scopeIssues().slice(0, 2),
    testIssue(3, { title: 'Bake', state: 'blocked', blocked_by: [tid(10), tid(11), T2] }),
    testIssue(10, {
      title: 'Which flour?',
      assignee: 'spw',
      props: { kind: 'decision', 'decision.options': options, 'decision.recommended': 'rye' },
    }),
    testIssue(11, { title: 'Settled', state: 'done', props: { kind: 'decision' } }),
  ];
  const { dialog, user, store } = await open(T3, {
    issues,
    state: scopeState({
      attention: [{ issue: T3, kind: 'decision', reason: 'r', decision: tid(10) }],
    }),
  });
  expect(within(dialog).getByText(m.toneWaiting(tid(10)))).toBeTruthy();
  // Erledigtes in `blocked_by` hält nicht mehr auf.
  const waitsOn = [...dialog.querySelectorAll('dt')].find((dt) => dt.textContent === m.qvWaitsOn);
  expect(
    within(waitsOn?.nextElementSibling as HTMLElement)
      .getAllByRole('link')
      .map((l) => l.textContent),
  ).toEqual([tid(10), T2]);
  const blocks = within(dialog).getAllByRole('region', {
    name: new RegExp(`^${issueText.answerTitle}`),
  });
  expect(blocks.map((b) => b.getAttribute('aria-label'))).toEqual([
    issueText.answerTitleFor(tid(10)),
  ]);
  await user.click(
    within(blocks[0] as HTMLElement).getByRole('button', { name: issueText.choose('rye · Rye') }),
  );
  expect(call).toHaveBeenCalledWith('batch', {
    ops: [
      { op: 'comment.add', id: tid(10), body: decisionText.answerComment('rye · Rye') },
      { op: 'issue.edit', id: tid(10), props: { 'decision.chosen': { from: null, to: 'rye' } } },
      { op: 'issue.move', id: tid(10), from: 'todo', to: 'done' },
    ],
  });
  act(() => {
    store.applyPatch(
      testPatch(2, {
        upsert: {
          issues: [
            testIssue(10, {
              title: 'Which flour?',
              state: 'done',
              props: { kind: 'decision', 'decision.chosen': 'rye' },
            }),
          ],
        },
      }),
    );
  });
  const still = screen.getByRole('dialog');
  expect(still).toBe(dialog);
  expect(within(still).queryByRole('region', { name: issueText.answerTitleFor(tid(10)) })).toBe(
    null,
  );
});

test('a decision opens its own quick view with its block', async () => {
  const issues = [
    ...scopeIssues(),
    testIssue(10, {
      title: 'Which flour?',
      assignee: 'spw',
      props: { kind: 'decision', 'decision.options': options },
    }),
  ];
  const { user } = await open(T2, { issues, state: scopeState({ scope: [T1, T2, T3, tid(10)] }) });
  await user.click(screen.getByRole('button', { name: m.closeQuickView }));
  await user.click(document.querySelector(`[data-loop-node="${tid(10)}"] button`) as HTMLElement);
  const dialog = screen.getByRole('dialog');
  expect(within(dialog).getByText(m.toneAnswer)).toBeTruthy();
  expect(
    within(dialog).getByRole('region', { name: issueText.answerTitleFor(tid(10)) }),
  ).toBeTruthy();
});

test('needs you opens the quick view of the decision instead of navigating', async () => {
  const user = userEvent.setup();
  const { router } = view({
    issues: [
      testIssue(7, { title: 'Bake', state: 'blocked', blocked_by: [tid(10)] }),
      testIssue(10, {
        title: 'Which flour?',
        props: { kind: 'decision', 'decision.options': options },
      }),
    ],
    state: scopeState({
      scope: [tid(7)],
      attention: [{ issue: tid(7), kind: 'decision', reason: 'r', decision: tid(10) }],
    }),
  });
  await settle();
  const box = screen.getByRole('region', { name: m.attention });
  const link = within(box).getByRole('link', { name: tid(10) });
  expect(link.getAttribute('aria-haspopup')).toBe('dialog');
  await user.click(link);
  expect(router.location.get().pathname).toBe('/b/acme/loop');
  const dialog = screen.getByRole('dialog');
  expect(within(dialog).getByRole('heading', { name: `${tid(10)} Which flour?` })).toBeTruthy();
  // Nur der Knoten filtert das Journal, die Seitenleiste nicht. Der Dialog verbirgt den Rest.
  const journal = screen.getByRole('region', { name: m.journal, hidden: true });
  const filter = within(journal).getByRole('combobox', { hidden: true }) as HTMLSelectElement;
  expect(filter.value).toBe('');
});

test('the close button ends the quick view and focus returns to the node', async () => {
  const { user, dialog } = await open(T2);
  await user.click(within(dialog).getByRole('button', { name: m.closeQuickView }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(document.activeElement).toBe(
    document.querySelector(`[data-loop-node="${T2}"] button`) as HTMLElement,
  );
});

test('collapsed below: the phase runs with start, end, slot, harness and result', async () => {
  const { dialog, user } = await open(T1, {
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
  const details = within(dialog).getByText(m.moreDetails).closest('details') as HTMLDetailsElement;
  expect(details.open).toBe(false);
  await more(user, dialog);
  const runs = sectionOf(dialog, m.runs);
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

test('collapsed below: rounds with kind and fingerprint and the feedback attachment', async () => {
  const { dialog, user } = await open(T1, {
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
  await more(user, dialog);
  const rounds = sectionOf(dialog, m.rounds);
  const rows = within(rounds).getAllByRole('row').slice(1);
  expect(within(rows[0] as HTMLElement).getByText(m.kindConflict)).toBeTruthy();
  expect(within(rows[0] as HTMLElement).getByText('sha256:abc')).toBeTruthy();
  expect(within(rows[1] as HTMLElement).getByText(m.kindVerifyFailed)).toBeTruthy();
  expect(within(rows[1] as HTMLElement).getByText('sha256:def')).toBeTruthy();

  const link = within(dialog).getByRole('link', { name: 'integrate-1.json' });
  expect(link.getAttribute('href')).toBe(`/api/b/acme/issues/${T1}/attachments/integrate-1.json`);
});

test('collapsed below: the process questions and the session', async () => {
  const issues = scopeIssues();
  issues[0] = testIssue(1, {
    title: 'Build the oven',
    props: {
      'backstube.workflow': 'default',
      'backstube.session': 'https://example.org/s/7',
      'backstube.choices': { execution: 'subagent', review: 'strict' },
    },
  });
  const { dialog, user } = await open(T1, { issues });
  await more(user, dialog);
  const choices = sectionOf(dialog, m.choices);
  expect(within(choices).getByText('execution')).toBeTruthy();
  expect(within(choices).getByText('subagent')).toBeTruthy();
  expect(within(choices).getByText('strict')).toBeTruthy();
  expect(
    within(dialog).getByRole('link', { name: 'https://example.org/s/7' }).getAttribute('href'),
  ).toBe('https://example.org/s/7');
});

test('without runs, rounds and answers the collapsed part says so', async () => {
  const { dialog, user } = await open(T2);
  await more(user, dialog);
  expect(within(dialog).getByText(m.noRuns)).toBeTruthy();
  expect(within(dialog).getByText(m.noRounds)).toBeTruthy();
  expect(within(dialog).getByText(m.noChoices)).toBeTruthy();
});

test('the quick view follows a new loop state live', async () => {
  const { dialog, user, apply } = await open(T1);
  await more(user, dialog);
  apply(
    scopeState({ runs: [run('r1', T1, { status: 'failed', ended_at: '2026-11-28T10:00:00Z' })] }),
  );
  await settle();
  const runs = sectionOf(dialog, m.runs);
  expect(within(runs).getByText(m.statusFailed)).toBeTruthy();
});

test('an issue on hold says why and resumes from the quick view', async () => {
  vi.stubGlobal('fetch', async () => {
    const { depends_on: _deps, ...issue } = testIssue(2, { state: 'on_hold' });
    const detail: IssueDetailJson = {
      ...issue,
      comments_count: 2,
      comments: [
        {
          file: 'a.md',
          author: 'backstube',
          created: '2026-12-04T10:00:00Z',
          kind: 'transition',
          from: 'todo',
          to: 'on_hold',
          body: 'Split cancelled; resume this issue to ask again.',
        },
        { file: 'b.md', author: 'spw', created: '2026-12-04T10:05:00Z', body: 'Later remark.' },
      ],
    };
    return new Response(JSON.stringify(detail));
  });
  const issues = scopeIssues();
  issues[1] = testIssue(2, { title: 'Knead the dough', state: 'on_hold' });
  const state = scopeState({ attention: [{ issue: T2, kind: 'on_hold', reason: 'On hold' }] });
  const { dialog, user } = await open(T2, { issues, state });
  const todo = within(dialog).getByRole('region', { name: m.qvTodo });
  expect(within(todo).getByText(m.qvOnHold)).toBeTruthy();
  // Der Grund ist der Kommentar zum Wechsel nach on_hold, nicht der jüngste.
  expect(
    await within(todo).findByText('Split cancelled; resume this issue to ask again.'),
  ).toBeTruthy();
  expect(within(todo).queryByText('Later remark.')).toBeNull();
  await user.click(within(todo).getByRole('button', { name: m.qvResume }));
  expect(call).toHaveBeenCalledWith('issue_resume', { id: T2 });
});

test('without write access the quick view of an issue on hold offers no resume', async () => {
  const issues = scopeIssues();
  issues[1] = testIssue(2, { title: 'Knead the dough', state: 'on_hold' });
  const state = scopeState({ attention: [{ issue: T2, kind: 'on_hold', reason: 'On hold' }] });
  const { dialog } = await open(T2, { issues, state, canWrite: false });
  const todo = within(dialog).getByRole('region', { name: m.qvTodo });
  expect(within(todo).queryByRole('button', { name: m.qvResume })).toBeNull();
});

test('an issue at the allowlist names the rejected commands and the harness to allow them in', async () => {
  const state = scopeState({
    runs: [run('r1', T1), run('r2', T2, { harness: 'codex', status: 'failed' })],
    attention: [{ issue: T2, kind: 'allowlist', reason: 'x', commands: ['npm test', 'curl'] }],
  });
  const { dialog } = await open(T2, { state });
  const todo = within(dialog).getByRole('region', { name: m.qvTodo });
  expect(within(todo).getByText(m.qvAllowlist('npm test, curl', 'codex'))).toBeTruthy();
});

test('a stalled phase says what the Backstube does next, outside »What you can do«', async () => {
  const state = scopeState({ attention: [{ issue: T2, kind: 'stalled', reason: 'x' }] });
  const { dialog } = await open(T2, { state });
  // Zu tun hat der Mensch nichts: kein Block in der Akzentfarbe (ui.md §2.18).
  expect(within(dialog).queryByRole('region', { name: m.qvTodo })).toBeNull();
  expect(within(dialog).getByText(m.qvStalled)).toBeTruthy();
});
