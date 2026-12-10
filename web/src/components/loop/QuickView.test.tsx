import { m as decisionText } from '@backe/core/decision.messages.ts';
import type { IssueDetailJson } from '@backe/ui/api.ts';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { formatTime } from '../../lib/format.ts';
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
  // Über die Rolle: Name und Beschreibung des Knopfs gehören zum Knoten (ui.md §2.18).
  await user.click(
    screen.getByRole('button', {
      name: new RegExp(`${tid(10)}.*Which flour\\?`),
      description: m.toneAnswer,
    }),
  );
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

const day = (hm: string) => `2026-11-27T${hm}:00Z`;
const OVEN = {
  workflows: { default: ['build', 'review', 'merge'] },
  issue_workflows: { [T1]: 'default' },
};
const ended = (id: string, phase: string, slot: string, from: string, to: string, over = {}) =>
  run(id, T1, { phase, slot, status: 'done', started_at: day(from), ended_at: day(to), ...over });
/** Der Fall aus dem Screenshot: drei Durchgänge, der Build im zweiten in zwei Läufen. */
const screenshot = () =>
  scopeState({
    ...OVEN,
    runs: [
      ended('b1', 'build', 'bs-w2', '09:50', '10:17'),
      ended('v1', 'review', 'bs-review', '10:21', '10:26'),
      ended('b2', 'build', 'bs-w2', '10:27', '10:32', { status: 'waiting' }),
      ended('b3', 'build', 'bs-w2', '10:56', '10:58'),
      ended('v2', 'review', 'bs-review', '10:58', '11:04'),
      run('b4', T1, { slot: 'bs-w2', started_at: '2026-11-28T09:55:12Z' }),
    ],
  });
const courseOf = (dialog: HTMLElement) => sectionOf(dialog, m.course);
const stepOf = (dialog: HTMLElement, pass: number, phase: string) => {
  const heading = within(courseOf(dialog)).getByRole('heading', { name: m.coursePass(pass) });
  return within(heading.nextElementSibling as HTMLElement)
    .getAllByRole('listitem')
    .find((li) => li.getAttribute('data-step') === phase) as HTMLElement;
};

test('the course of the screenshot case reads as three passes', async () => {
  const { dialog } = await open(T1, { state: screenshot() });
  const course = courseOf(dialog);
  expect(
    within(course)
      .getAllByRole('heading', { level: 4 })
      .map((h) => h.textContent),
  ).toEqual([m.coursePass(1), m.coursePass(2), m.coursePass(3)]);
  const build = stepOf(dialog, 2, 'build');
  expect(build.textContent).toContain('bs-w2');
  expect(build.textContent).toContain(m.courseRuns(2));
  expect(within(build).getAllByRole('listitem')).toHaveLength(2);
  expect(stepOf(dialog, 1, 'review').textContent).toContain(m.stepRejected);
  expect(
    within(stepOf(dialog, 1, 'build'))
      .getByText('bs-w2')
      .getAttribute('title'),
  ).toBe('claude');
  expect(
    within(stepOf(dialog, 3, 'build')).getByRole('img', { name: m.statusRunning }),
  ).toBeTruthy();
});

test('an ended run on waiting reads "Rückfrage gestellt", never "wartet"', async () => {
  const issues = scopeIssues();
  issues.push(testIssue(7, { props: { 'backstube.ask': { run: 'b2', field: 'question_0' } } }));
  const { dialog } = await open(T1, { state: screenshot(), issues });
  const build = stepOf(dialog, 2, 'build');
  expect(within(build).getByText(m.runAsked)).toBeTruthy();
  expect(within(build).getByText(m.runResumed)).toBeTruthy();
  expect(within(courseOf(dialog)).queryByText(m.statusWaiting)).toBeNull();
  expect(within(build).getByRole('link', { name: tid(7) })).toBeTruthy();
});

test('the head names phase, pass and worker', async () => {
  const { dialog } = await open(T1, { state: screenshot() });
  expect(
    within(dialog).getByText(
      m.courseHead('build', 3, `bs-w2 ${m.courseSince(formatTime('2026-11-28T09:55:12Z'))}`),
    ),
  ).toBeTruthy();
});

test('pending steps of the running pass are listed without times', async () => {
  const { dialog } = await open(T1, { state: screenshot() });
  for (const phase of ['review', 'merge']) {
    const step = stepOf(dialog, 3, phase);
    expect(within(step).getByRole('img', { name: m.phaseTodo })).toBeTruthy();
    expect(step.querySelector('time')).toBeNull();
  }
});

test('a merge step names target, attempts and commit', async () => {
  const merge = (id: number, status: 'conflict' | 'merged') => ({
    id,
    issue: T1,
    kind: 'issue' as const,
    repo: 'acme',
    target: 'main',
    status,
    ...(status === 'merged' ? { new_sha: '0123456789abcdef0123' } : {}),
    created_at: day(`11:0${id}`),
    updated_at: day(`11:1${id}`),
  });
  const { dialog } = await open(T1, {
    state: scopeState({
      ...OVEN,
      runs: [
        ended('b1', 'build', 'bs-w2', '09:50', '10:17'),
        ended('v1', 'review', 'bs-rv', '10:21', '10:26'),
      ],
      merges: [merge(1, 'conflict'), merge(2, 'merged')],
    }),
  });
  const step = stepOf(dialog, 1, 'merge');
  expect(step.textContent).toContain(m.mergeAttempts('main', 2));
  expect(step.textContent).toContain('0123456789ab');
  expect(step.textContent).not.toContain('0123456789abc');
  expect(within(step).getByRole('img', { name: m.stepMerged })).toBeTruthy();
  // Auch der erste Versuch steht da, mit seinem Grund.
  const attempts = within(step).getAllByRole('listitem');
  expect(attempts.map((li) => li.textContent)).toEqual([
    expect.stringContaining(m.kindConflict),
    expect.stringContaining(m.stepMerged),
  ]);
});

test('a failed merge attempt names the round it opened', async () => {
  const merge = (id: number, status: 'conflict' | 'verify_failed' | 'merged', at: string) => ({
    id,
    issue: T1,
    kind: 'issue' as const,
    repo: 'acme',
    target: 'main',
    status,
    created_at: day(at),
    updated_at: day(at),
  });
  const round = (n: number, job: number) => ({
    issue: T1,
    round: n,
    kind: 'conflict' as const,
    fingerprint: `fp${n}`,
    merge_job: job,
    created_at: day('11:50'),
  });
  const { dialog } = await open(T1, {
    state: scopeState({
      ...OVEN,
      runs: [
        ended('b1', 'build', 'bs-w2', '09:50', '10:17'),
        ended('v1', 'review', 'bs-rv', '10:21', '10:26'),
        ended('i1', 'integrate', 'bs-w2', '11:30', '11:35'),
        ended('v2', 'review', 'bs-rv', '11:36', '11:40'),
      ],
      merges: [
        merge(1, 'conflict', '11:01'),
        merge(5, 'verify_failed', '11:41'),
        merge(6, 'merged', '11:45'),
      ],
      rounds: [round(1, 1), round(2, 5)],
    }),
  });
  // Ein Versuch im Schritt: die Runde neben dem Ausgang.
  expect(stepOf(dialog, 1, 'merge').textContent).toContain(m.courseRound(1));
  // Mehrere Versuche: die Runde am gescheiterten, keine am gemergten.
  const attempts = within(stepOf(dialog, 2, 'merge')).getAllByRole('listitem');
  expect(attempts.map((li) => li.textContent)).toEqual([
    expect.stringContaining(m.courseRound(2)),
    expect.not.stringContaining(m.courseRound(2)),
  ]);
});

test('without runs the section says there is no course yet', async () => {
  const { dialog } = await open(T2);
  expect(within(courseOf(dialog)).getByText(m.noCourse)).toBeTruthy();
});

test('a past shift shows its own course although the live state has no such runs', async () => {
  const PAST = '7b2d4e6f-1a3c-4b5d-8e6f-1a3c4b5d8e6f';
  const past = {
    id: PAST,
    started_at: day('08:00'),
    ended_at: day('17:00'),
    issues: [{ id: T1, seen_at: day('08:00') }],
  };
  const live = scopeState({
    shift: { id: 'live', started_at: '2026-11-28T09:00:00Z', issues: [] },
  });
  const user = userEvent.setup();
  view({
    state: live,
    issues: scopeIssues(),
    shift: PAST,
    fetch: async (url) =>
      url === `/api/b/acme/loop?shift=${PAST}`
        ? new Response(
            JSON.stringify(
              scopeState({
                shift: past,
                runs: [ended('p1', 'build', 'bs-old', '08:10', '08:40')],
                merges: [
                  {
                    id: 9,
                    issue: T1,
                    kind: 'issue',
                    repo: 'acme',
                    target: 'main',
                    status: 'merged',
                    new_sha: 'fedcba987654321',
                    created_at: day('08:41'),
                    updated_at: day('08:42'),
                  },
                ],
              }),
            ),
          )
        : new Response(JSON.stringify({ events: [] })),
  });
  const button = await waitFor(() => {
    const el = document.querySelector(`[data-loop-node="${T1}"] button`);
    if (el === null) throw new Error('no node yet');
    return el as HTMLElement;
  });
  await user.click(button);
  const dialog = screen.getByRole('dialog');
  expect(within(courseOf(dialog)).getByText('bs-old')).toBeTruthy();
  expect(within(courseOf(dialog)).getByText('fedcba987654')).toBeTruthy();
  expect(within(courseOf(dialog)).queryByText(m.noCourse)).toBeNull();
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

test('without rounds and answers the collapsed part says so', async () => {
  const { dialog, user } = await open(T2);
  await more(user, dialog);
  expect(within(dialog).getByText(m.noRounds)).toBeTruthy();
  expect(within(dialog).getByText(m.noChoices)).toBeTruthy();
});

test('the quick view follows a new loop state live', async () => {
  const { dialog, apply } = await open(T1);
  apply(
    scopeState({ runs: [run('r1', T1, { status: 'failed', ended_at: '2026-11-28T10:00:00Z' })] }),
  );
  await settle();
  expect(within(courseOf(dialog)).getByRole('img', { name: m.statusFailed })).toBeTruthy();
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

test('the head precedes the stepper and both precede the decisions block', async () => {
  const issues = scopeIssues();
  issues[0] = testIssue(1, {
    title: 'Build the oven',
    state: 'blocked',
    blocked_by: [tid(10)],
    props: { 'backstube.workflow': 'default', 'backstube.phase': 'build' },
  });
  issues.push(
    testIssue(10, {
      title: 'Which flour?',
      assignee: 'spw',
      props: { kind: 'decision', 'decision.options': options, 'decision.recommended': 'rye' },
    }),
  );
  const { dialog } = await open(T1, { issues });
  const head = within(dialog).getByText(
    m.courseHead('build', 1, `bs-w1 ${m.courseSince(formatTime('2026-11-28T09:55:12Z'))}`),
  );
  const stepper = within(dialog).getByRole('list', { name: m.stepper });
  const block = within(dialog).getByRole('region', {
    name: new RegExp(`^${issueText.answerTitle}`),
  });
  const before = (a: Node, b: Node) =>
    a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING;
  expect(before(head, stepper)).toBeTruthy();
  expect(before(stepper, block)).toBeTruthy();
  expect([...dialog.querySelectorAll('dt')].some((dt) => dt.textContent === m.stepper)).toBe(false);
});

test('the head of an ended step says when it ended, not since when', async () => {
  const issues = scopeIssues();
  issues[0] = testIssue(1, { title: 'Build the oven', state: 'done' });
  const { dialog } = await open(T1, {
    issues,
    state: scopeState({ ...OVEN, runs: [ended('b1', 'build', 'bs-w2', '09:50', '10:17')] }),
  });
  expect(
    within(dialog).getByText(
      m.courseHead('build', 1, `bs-w2 ${m.courseEnded(formatTime(day('10:17')))}`),
    ),
  ).toBeTruthy();
});

test('a parked run reads "geparkt" and the resumed one "fortgesetzt, erledigt"', async () => {
  const { dialog } = await open(T1, {
    state: scopeState({
      ...OVEN,
      runs: [
        ended('b1', 'build', 'bs-w2', '09:50', '10:17', { status: 'parked' }),
        ended('b2', 'build', 'bs-w2', '10:20', '10:30'),
      ],
    }),
  });
  const build = stepOf(dialog, 1, 'build');
  expect(within(build).getByText(m.runParked)).toBeTruthy();
  expect(within(build).getByText(m.runResumed)).toBeTruthy();
});

test('a questionnaire links every question of the run', async () => {
  const ask = (field: string) => ({ 'backstube.ask': { run: 'b2', field } });
  const issues = [
    ...scopeIssues(),
    testIssue(7, { props: ask('question_0') }),
    testIssue(8, { props: ask('question_1') }),
  ];
  const { dialog } = await open(T1, { state: screenshot(), issues });
  const build = stepOf(dialog, 2, 'build');
  expect(
    within(build)
      .getAllByRole('link')
      .map((l) => l.textContent),
  ).toEqual([tid(7), tid(8)]);
});

describe('with a past shift shown', () => {
  const PAST = '7b2d4e6f-1a3c-4b5d-8e6f-1a3c4b5d8e6f';
  const past = {
    id: PAST,
    started_at: day('08:00'),
    ended_at: day('17:00'),
    issues: [{ id: T1, seen_at: day('08:00') }],
  };
  const liveState = (over = {}) =>
    scopeState({
      shift: {
        id: 'live',
        started_at: '2026-11-28T09:00:00Z',
        issues: [{ id: T2, seen_at: '2026-11-28T09:00:00Z' }],
      },
      runs: [
        run('r2', T2, { harness: 'codex', status: 'failed', ended_at: '2026-11-28T10:00:00Z' }),
      ],
      attention: [{ issue: T2, kind: 'allowlist', reason: 'x', commands: ['npm test'] }],
      ...over,
    });
  const show = async (answer: () => Promise<Response>) => {
    const user = userEvent.setup();
    view({
      state: liveState(),
      issues: scopeIssues(),
      shift: PAST,
      fetch: async (url) =>
        url === `/api/b/acme/loop?shift=${PAST}`
          ? answer()
          : new Response(JSON.stringify({ events: [] })),
    });
    await settle();
    const box = screen.getByRole('region', { name: m.attention });
    await user.click(within(box).getByRole('link', { name: T2 }));
    return screen.getByRole('dialog');
  };

  test('a live issue outside that shift keeps its live course and the harness it needs', async () => {
    const dialog = await show(
      async () =>
        new Response(
          JSON.stringify(
            scopeState({ shift: past, runs: [ended('p1', 'build', 'bs-old', '08:10', '08:40')] }),
          ),
        ),
    );
    expect(within(courseOf(dialog)).getByText('bs-w1')).toBeTruthy();
    const todo = within(dialog).getByRole('region', { name: m.qvTodo });
    expect(within(todo).getByText(m.qvAllowlist('npm test', 'codex'))).toBeTruthy();
  });

  test('while the shift loads, »What you can do« is there', async () => {
    const dialog = await show(() => new Promise<Response>(() => {}));
    const todo = within(dialog).getByRole('region', { name: m.qvTodo });
    expect(within(todo).getByText(m.qvAllowlist('npm test', 'codex'))).toBeTruthy();
  });
});

describe('the course of a decision', () => {
  const D = tid(10);
  const END = '2026-11-28T10:01:30Z';
  const TRIAGE = { handle: 'bs-triage', role: 'triage' as const };
  const triageRun = (over: Parameters<typeof run>[2] = {}) =>
    run('t1', D, {
      slot: 'bs-triage',
      phase: 'triage',
      status: 'done',
      started_at: '2026-11-28T10:00:00Z',
      ended_at: END,
      ...over,
    });
  const question = (over: Parameters<typeof testIssue>[1] = {}) => {
    const { props, ...rest } = over;
    return testIssue(10, {
      type: 'decision',
      title: 'Which flour?',
      assignee: 'bs-triage',
      props: {
        'backstube.asked_by': T1,
        'backstube.ask': { run: 'r1', field: 'question_0' },
        ...props,
      },
      ...rest,
    });
  };
  const show = async (
    issue: ReturnType<typeof testIssue>,
    runs: ReturnType<typeof run>[],
    more: ReturnType<typeof testIssue>[] = [],
  ) => {
    const { dialog } = await open(D, {
      issues: [...scopeIssues(), issue, ...more],
      state: scopeState({
        scope: [T1, T2, T3, D],
        slots: [{ handle: 'bs-w1', role: 'slot', issue: T1, phase: 'build', run: 'r1' }, TRIAGE],
        runs: [run('r1', T1), ...runs],
        shift: {
          id: 'live',
          started_at: '2026-11-28T09:00:00Z',
          issues: [{ id: D, seen_at: '2026-11-28T09:00:00Z', settled_at: END }],
        },
      }),
    });
    const course = within(dialog).getByRole('region', { name: m.decisionCourse });
    last = dialog;
    return within(course)
      .getAllByRole('listitem')
      .map((li) => li.textContent ?? '');
  };
  let last: HTMLElement;
  const asked = (items: string[]) => {
    expect(items[0]).toContain(m.decisionAsked);
    expect(items[0]).toContain(formatTime(question().created));
    expect(items[0]).toContain(T1);
    // Gestellt im Schritt und Durchgang, in dem der Lauf `r1` des fragenden Issues steht.
    expect(items[0]).toContain(m.courseHead('build', 1));
  };

  test('a question decided by the triage lists asked, triage run and its answer', async () => {
    const items = await show(
      question({
        state: 'done',
        answer: { chosen: 'rye', by: 'bs-triage', at: END },
        props: { 'backstube.route': 'answered' },
      }),
      [triageRun()],
    );
    asked(items);
    expect(items[1]).toContain('bs-triage');
    expect(items[1]).toContain(`${formatTime('2026-11-28T10:00:00Z')}–${formatTime(END)}`);
    expect(items[2]).toContain(m.decisionByTriage('rye'));
    expect(items[2]).toContain(formatTime(END));
    expect(items).toHaveLength(3);
  });

  test('an escalated question lists the hand-over to you', async () => {
    const items = await show(
      question({ assignee: 'spw', props: { 'backstube.route': 'escalated' } }),
      [triageRun()],
    );
    asked(items);
    expect(items[1]).toContain('bs-triage');
    expect(items[2]).toContain(m.decisionEscalated);
    expect(items).toHaveLength(3);
  });

  test('a vetoed question lists the veto', async () => {
    const items = await show(
      question({ props: { 'backstube.route': 'answered', 'backstube.vetoed': true } }),
      [triageRun()],
    );
    asked(items);
    expect(items.some((i) => i.includes(m.decisionVetoed))).toBe(true);
    expect(items.some((i) => i.includes(m.decisionByTriage('rye')))).toBe(false);
  });

  test('a decision without triage lists asked and answered only', async () => {
    const items = await show(
      question({
        assignee: 'spw',
        state: 'done',
        answer: { chosen: 'wheat', by: 'spw', at: END },
      }),
      [],
    );
    asked(items);
    expect(items[1]).toContain(m.decisionAnswered('wheat', 'spw'));
    expect(items[1]).toContain(formatTime(END));
    expect(items).toHaveLength(2);
  });

  test('a question waiting for the triage lists asked and the wait', async () => {
    const items = await show(question(), []);
    asked(items);
    expect(items[1]).toContain(m.decisionPending);
    expect(items).toHaveLength(2);
  });

  test('a cancelled question lists asked, the triage run and the cancellation with its time', async () => {
    const items = await show(question({ state: 'rejected' }), [triageRun()]);
    asked(items);
    expect(items[1]).toContain('bs-triage');
    expect(items[2]).toContain(m.outcomeCancelled);
    expect(items[2]).toContain(formatTime(END));
    expect(items).toHaveLength(3);
  });

  // Eine zweite Frage desselben Fragenden, an der der Lauf der Triage steht.
  const sibling = (over: Parameters<typeof testIssue>[1] = {}) =>
    testIssue(11, {
      type: 'decision',
      assignee: 'bs-triage',
      props: { 'backstube.asked_by': T1 },
      ...over,
    });

  test('a question that joins a running bundle lists the running run', async () => {
    const items = await show(
      question({ created: '2026-11-28T10:00:30Z' }),
      [triageRun({ id: 't1', issue: tid(11), status: 'running', ended_at: undefined })],
      [sibling()],
    );
    expect(items[1]).toContain('bs-triage');
    expect(items[1]).toContain(m.courseSince(formatTime('2026-11-28T10:00:00Z')));
  });

  test('a vetoed question keeps its own run when a later bundle of the same issue ran again', async () => {
    const items = await show(
      question({
        assignee: 'spw',
        props: { 'backstube.route': 'answered', 'backstube.vetoed': true },
      }),
      [
        triageRun(),
        triageRun({
          id: 't2',
          issue: tid(11),
          started_at: '2026-11-28T10:06:00Z',
          ended_at: '2026-11-28T10:07:00Z',
        }),
      ],
      [sibling({ created: '2026-11-28T10:05:00Z' })],
    );
    expect(items[1]).toContain(formatTime('2026-11-28T10:00:00Z'));
    expect(items.some((i) => i.includes(formatTime('2026-11-28T10:06:00Z')))).toBe(false);
  });

  test('a failed run followed by a done retry lists the retry', async () => {
    const items = await show(question({ props: { 'backstube.route': 'answered' } }), [
      triageRun({
        id: 't0',
        status: 'failed',
        started_at: '2026-11-28T09:58:00Z',
        ended_at: '2026-11-28T09:58:30Z',
      }),
      triageRun(),
    ]);
    expect(items[1]).toContain(formatTime('2026-11-28T10:00:00Z'));
    expect(items.some((i) => i.includes(formatTime('2026-11-28T09:58:00Z')))).toBe(false);
  });

  test('a question assigned to the triage shows no workflow stepper', async () => {
    await show(question({ props: { 'backstube.workflow': 'default' } }), []);
    expect(within(last).queryByRole('list', { name: m.stepper })).toBeNull();
  });
});
