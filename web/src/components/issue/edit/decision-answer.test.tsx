import { m as decisionText } from '@backe/core/decision.messages.ts';
import { setLocale } from '@backe/i18n/locale.ts';
import { act, cleanup, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  call,
  expectOneCall,
  flush,
  ID,
  registerIssueViewHarness,
  served,
  view,
} from '../../../test/issue-view.tsx';
import { testConfig, testIssue, testPatch, tid } from '../../../test/state.ts';
import { m } from '../../../views/issue.messages.ts';
import { m as loopText } from '../../../views/loop.messages.ts';

registerIssueViewHarness();
afterEach(() => setLocale('de'));

const question = '**Frage:** Welches Mehl?\n\n1. **Roggen** (Vorschlag)\n2. **Weizen.** Heller.';
const block = () => screen.getByRole('region', { name: m.answerTitle });
const cards = (scope: HTMLElement = block()) =>
  within(scope)
    .getAllByRole('group')
    .map((g) => g.getAttribute('aria-label'));

const options = JSON.stringify([
  { key: 'rye', title: 'Rye', consequence: 'Darker bread, longer proofing.' },
  { key: 'wheat', title: 'Wheat', consequence: 'Lighter bread.' },
  { key: 'spelt', title: 'Spelt', consequence: 'Costs more.' },
]);

test('an open decision answers with one click: comment, decision.chosen and done in a batch', async () => {
  served.body = question;
  view([testIssue(1, { state: 'backlog', assignee: 'spw', props: { kind: 'decision' } })]);
  await flush();
  await userEvent.type(within(block()).getByLabelText(m.answerNote), 'passt zum Brot');
  await userEvent.click(screen.getByRole('button', { name: m.choose('1 · Roggen') }));
  expectOneCall('batch', {
    ops: [
      {
        op: 'comment.add',
        id: ID,
        body: `${decisionText.answerComment('1 · Roggen')}\n\npasst zum Brot`,
      },
      { op: 'issue.edit', id: ID, props: { 'decision.chosen': { from: null, to: '1' } } },
      { op: 'issue.move', id: ID, from: 'backlog', to: 'done' },
    ],
  });
});

test('in a strict backlog the answer walks the main line to done', async () => {
  served.body = question;
  view([testIssue(1, { state: 'backlog', assignee: 'spw', props: { kind: 'decision' } })], {
    config: testConfig({ workflow: { strict: true } }),
  });
  await flush();
  await userEvent.click(screen.getByRole('button', { name: m.choose('1 · Roggen') }));
  expect(call).toHaveBeenCalledTimes(1);
  const [, args] = call.mock.calls[0] as [string, { ops: { op: string }[] }];
  expect(args.ops.filter((o) => o.op === 'issue.move')).toEqual([
    { op: 'issue.move', id: ID, from: 'backlog', to: 'todo' },
    { op: 'issue.move', id: ID, from: 'todo', to: 'in_progress' },
    { op: 'issue.move', id: ID, from: 'in_progress', to: 'review' },
    { op: 'issue.move', id: ID, from: 'review', to: 'done' },
  ]);
});

test('each option is a card with key, title, consequence and a choose button; the recommendation leads', async () => {
  view([
    testIssue(1, {
      state: 'todo',
      assignee: 'spw',
      props: { kind: 'decision', 'decision.options': options, 'decision.recommended': 'wheat' },
    }),
  ]);
  await flush();
  expect(cards()).toEqual(['wheat · Wheat', 'rye · Rye', 'spelt · Spelt']);
  const first = within(block()).getAllByRole('group')[0] as HTMLElement;
  expect(within(first).getByText(m.recommended)).toBeTruthy();
  expect(within(first).getByText('Lighter bread.')).toBeTruthy();
  expect(within(first).getByText('wheat')).toBeTruthy();
  const second = within(block()).getAllByRole('group')[1] as HTMLElement;
  expect(within(second).queryByText(m.recommended)).toBeNull();
  expect(within(second).getByText('Darker bread, longer proofing.')).toBeTruthy();
  await userEvent.click(within(second).getByRole('button', { name: m.choose('rye · Rye') }));
  expectOneCall('batch', {
    ops: [
      { op: 'comment.add', id: ID, body: decisionText.answerComment('rye · Rye') },
      { op: 'issue.edit', id: ID, props: { 'decision.chosen': { from: null, to: 'rye' } } },
      { op: 'issue.move', id: ID, from: 'todo', to: 'done' },
    ],
  });
});

test('the block is titled »your decision« in amber, the brief carries the same mark', async () => {
  served.body = question;
  view([testIssue(1, { state: 'todo', assignee: 'spw', props: { kind: 'decision' } })]);
  await flush();
  expect(within(block()).getByRole('heading', { name: m.answerTitle }).className).toContain(
    'text-attention',
  );
  expect(block().className).toContain('border-attention');
  const brief = screen.getByRole('region', { name: m.description });
  expect(brief.className).toContain('border-attention');
  expect(within(brief).getByText(m.template)).toBeTruthy();
  // »Vorlage lesen« führt zur Beschreibung im selben Tab.
  const read = within(block()).getByRole('link', { name: m.readTemplate });
  expect(read.getAttribute('href')).toBe('#issue-description');
  expect(document.getElementById('issue-description')).toBeTruthy();
});

test('a decision assigned to someone else is neutral and names its assignee, not »your decision«', async () => {
  served.body = question;
  view([testIssue(1, { state: 'todo', assignee: 'alice', props: { kind: 'decision' } })]);
  await flush();
  expect(screen.queryByRole('region', { name: m.answerTitle })).toBeNull();
  const other = screen.getByRole('region', { name: m.decisionTitle });
  // Bernstein heißt »du bist dran« (ui.md §2.13, §2.9.6).
  expect(other.className).not.toContain('attention');
  expect(other.innerHTML).not.toContain('attention');
  expect(within(other).getByText('alice')).toBeTruthy();
  expect(within(other).getByText(m.fieldAssignee)).toBeTruthy();
  const brief = screen.getByRole('region', { name: m.description });
  expect(brief.className).not.toContain('attention');
  expect(within(brief).getByText(m.template)).toBeTruthy();
  // Beantworten kann sie trotzdem, wer schreiben darf.
  await userEvent.click(within(other).getByRole('button', { name: m.choose('1 · Roggen') }));
  expect(call).toHaveBeenCalledTimes(1);
});

test('an unassigned decision is nobody’s: neutral, assignee »nobody«', async () => {
  served.body = question;
  view([testIssue(1, { state: 'todo', props: { kind: 'decision' } })]);
  await flush();
  const other = screen.getByRole('region', { name: m.decisionTitle });
  expect(other.className).not.toContain('attention');
  expect(within(other).getByText(m.assigneeNone)).toBeTruthy();
});

test('the block of a waited-on decision of someone else carries its id, neutrally', async () => {
  served.body = question;
  view([
    testIssue(1, { state: 'blocked', paused_from: 'todo', blocked_by: [tid(2)] }),
    testIssue(2, { title: 'Welches Mehl?', assignee: 'alice', props: { kind: 'decision' } }),
  ]);
  await flush();
  const other = screen.getByRole('region', { name: m.decisionTitleFor(tid(2)) });
  expect(other.className).not.toContain('attention');
  expect(within(other).getByText('alice')).toBeTruthy();
});

test('an escalation of the Backstube without options offers continue and no free answer', async () => {
  served.body = 'The Backstube stopped working on bk-2.';
  view([
    testIssue(1, {
      state: 'in_progress',
      creator: 'backstube',
      assignee: 'spw',
      props: { kind: 'decision' },
    }),
  ]);
  await flush();
  expect(screen.queryByLabelText(m.answerOwn)).toBeNull();
  expect(within(block()).getByLabelText(m.answerNote)).toBeTruthy();
  await userEvent.click(
    screen.getByRole('button', { name: m.choose(`continue · ${m.answerContinue}`) }),
  );
  expectOneCall('batch', {
    ops: [
      { op: 'comment.add', id: ID, body: decisionText.answerComment('continue') },
      { op: 'issue.edit', id: ID, props: { 'decision.chosen': { from: null, to: 'continue' } } },
      { op: 'issue.move', id: ID, from: 'in_progress', to: 'done' },
    ],
  });
});

test('an escalation with continue and hold in decision.options shows exactly those', async () => {
  view([
    testIssue(1, {
      state: 'todo',
      creator: 'backstube',
      assignee: 'spw',
      props: {
        kind: 'decision',
        'decision.options': [
          { key: 'continue', title: 'Continue', consequence: 'The phase starts again.' },
          { key: 'hold', title: 'Hold', consequence: 'The issue stays on hold.' },
        ],
      },
    }),
  ]);
  await flush();
  expect(cards()).toEqual(['continue · Continue', 'hold · Hold']);
});

test('a question of a worker also takes an own answer', async () => {
  served.body = '**Question:** Which flour?';
  view([
    testIssue(1, {
      state: 'todo',
      creator: 'bs-w1',
      assignee: 'spw',
      props: { kind: 'decision', 'backstube.asked_by': 'bk-t0002' },
    }),
  ]);
  await flush();
  await userEvent.type(screen.getByLabelText(m.answerOwn), 'erst morgen');
  await userEvent.click(screen.getByRole('button', { name: m.answerSubmit }));
  expectOneCall('batch', {
    ops: [
      { op: 'comment.add', id: ID, body: decisionText.answerComment('erst morgen') },
      { op: 'issue.edit', id: ID, props: { 'decision.chosen': { from: null, to: 'erst morgen' } } },
      { op: 'issue.move', id: ID, from: 'todo', to: 'done' },
    ],
  });
});

test('no block on a settled or rejected decision or on other issues', async () => {
  view([
    testIssue(1, { state: 'rejected', props: { kind: 'decision' } }),
    testIssue(2, { state: 'done', props: { kind: 'decision' } }),
  ]);
  await flush();
  expect(screen.queryByRole('region', { name: m.answerTitle })).toBeNull();
  expect(call).not.toHaveBeenCalled();
});

test('in a backlog of version 2 props.kind makes no decision: no block, none for a blocker either', async () => {
  served.body = question;
  const kind = { kind: 'decision' };
  view(
    [
      testIssue(1, { state: 'blocked', assignee: 'spw', blocked_by: [tid(2)], props: kind }),
      testIssue(2, { state: 'todo', assignee: 'spw', props: kind }),
    ],
    { config: testConfig({ version: 2 }) },
  );
  await flush();
  for (const name of [m.answerTitle, m.decisionTitle, m.answerTitleFor(tid(2))]) {
    expect(screen.queryByRole('region', { name })).toBeNull();
  }
  expect(screen.queryByRole('button', { name: m.choose('1 · Roggen') })).toBeNull();
  expect(call).not.toHaveBeenCalled();
});

test('without write access the block shows the options without buttons and fields', async () => {
  served.body = question;
  const issue = testIssue(1, { state: 'todo', creator: 'bs-w1', assignee: 'spw' });
  view([{ ...issue, props: { kind: 'decision' } }], {}, false);
  await flush();
  expect(cards()).toEqual(['1 · Roggen', '2 · Weizen']);
  expect(within(block()).queryByRole('button')).toBeNull();
  expect(within(block()).queryByRole('textbox')).toBeNull();
});

test('a split approval offers approve, revise and cancel as cards and no free answer', async () => {
  served.body =
    'Question: Split?\n\nOptions:\n- approve: create the sub-issues.\n- revise: send it back.\n- cancel: split nothing.';
  view([
    testIssue(1, {
      state: 'todo',
      creator: 'backstube',
      assignee: 'spw',
      props: { kind: 'decision', 'backstube.asked_by': 'bk-t0002' },
    }),
  ]);
  await flush();
  expect(screen.queryByLabelText(m.answerOwn)).toBeNull();
  expect(cards()).toEqual([
    'approve · create the sub-issues',
    'revise · send it back',
    'cancel · split nothing',
  ]);
  await userEvent.click(
    screen.getByRole('button', { name: m.choose('approve · create the sub-issues') }),
  );
  expectOneCall('batch', {
    ops: [
      { op: 'comment.add', id: ID, body: decisionText.answerComment('approve') },
      { op: 'issue.edit', id: ID, props: { 'decision.chosen': { from: null, to: 'approve' } } },
      { op: 'issue.move', id: ID, from: 'todo', to: 'done' },
    ],
  });
});

test('an issue waiting for open decisions shows their blocks with id and title and answers there', async () => {
  served.body = question;
  view([
    testIssue(1, { state: 'blocked', paused_from: 'todo', blocked_by: [tid(2), tid(3), tid(4)] }),
    testIssue(2, { title: 'Welches Mehl?', assignee: 'spw', props: { kind: 'decision' } }),
    testIssue(3, { title: 'Schon entschieden', state: 'done', props: { kind: 'decision' } }),
    testIssue(4, { title: 'Nur ein Blocker' }),
  ]);
  await flush();
  const blocks = screen.getAllByRole('region', { name: new RegExp(`^${m.answerTitle}`) });
  expect(blocks).toHaveLength(1);
  const only = blocks[0] as HTMLElement;
  expect(only.getAttribute('aria-label')).toBe(m.answerTitleFor(tid(2)));
  expect(within(only).getByText('Welches Mehl?')).toBeTruthy();
  expect(within(only).getByRole('link', { name: m.readTemplate }).getAttribute('href')).toBe(
    `/b/acme/issue/${tid(2)}`,
  );
  await userEvent.click(within(only).getByRole('button', { name: m.choose('1 · Roggen') }));
  expectOneCall('batch', {
    ops: [
      { op: 'comment.add', id: tid(2), body: decisionText.answerComment('1 · Roggen') },
      { op: 'issue.edit', id: tid(2), props: { 'decision.chosen': { from: null, to: '1' } } },
      { op: 'issue.move', id: tid(2), from: 'todo', to: 'done' },
    ],
  });
});

test('after the choice the focus moves to reopen instead of falling out of the tab', async () => {
  served.body = question;
  const open = { state: 'backlog', assignee: 'spw', props: { kind: 'decision' } } as const;
  const { store } = view([testIssue(1, open)]);
  await flush();
  await userEvent.click(screen.getByRole('button', { name: m.choose('1 · Roggen') }));
  const answered = testIssue(1, {
    state: 'done',
    assignee: 'spw',
    props: { kind: 'decision', 'decision.chosen': '1' },
  });
  act(() => store.applyPatch(testPatch(2, { upsert: { issues: [answered] } })));
  await flush();

  expect(screen.queryByRole('region', { name: m.answerTitle })).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole('button', { name: m.reopen }));
});

test('another issue in the same tab starts its decision with an empty note', async () => {
  served.body = question;
  const open = { state: 'backlog', assignee: 'spw', props: { kind: 'decision' } } as const;
  const { show } = view([testIssue(1, open), testIssue(2, open)]);
  await flush();
  await userEvent.type(within(block()).getByLabelText(m.answerNote), 'nur für das erste');

  show(tid(2));
  await flush();

  expect((within(block()).getByLabelText(m.answerNote) as HTMLTextAreaElement).value).toBe('');
});

test('the block texts exist in English and German', () => {
  setLocale('en');
  expect([m.answerTitle, m.choose('a'), m.recommended, m.template, m.readTemplate]).toEqual([
    'Your decision',
    'Choose: a',
    'Recommended',
    'Decision brief',
    'Read the brief',
  ]);
  setLocale('de');
  expect([m.answerTitle, m.choose('a'), m.recommended, m.template, m.readTemplate]).toEqual([
    'Deine Entscheidung',
    'Wählen: a',
    'Vorschlag',
    'Entscheidungsvorlage',
    'Vorlage lesen',
  ]);
});

// --- Entscheidungen mit Typ (rueckfragen.md §2.11.3, §2.11.5; ui.md §2.9.6) ------------------------

const typed = (n: number, decision: Record<string, unknown> = {}, extra = {}) =>
  testIssue(n, {
    type: 'decision',
    state: 'todo',
    assignee: 'spw',
    decision: {
      options: [
        { key: 'rye', title: 'Rye', consequence: 'Darker bread.' },
        { key: 'wheat', title: 'Wheat', consequence: 'Lighter bread.' },
        { key: 'spelt', title: 'Spelt', consequence: 'Costs more.' },
      ],
      recommended: 'wheat',
      ...decision,
    },
    ...extra,
  });

test('a typed decision shows the options of its field, the recommendation first, and answers with issue_decide', async () => {
  view([typed(1)]);
  await flush();
  expect(cards()).toEqual(['wheat · Wheat', 'rye · Rye', 'spelt · Spelt']);
  await userEvent.type(within(block()).getByLabelText(m.answerNote), 'passt');
  await userEvent.click(screen.getByRole('button', { name: m.choose('rye · Rye') }));
  expectOneCall('issue_decide', { id: ID, chosen: 'rye', reason: 'passt' });
});

test('a typed decision on hold is open and shows its block', async () => {
  view([typed(1, {}, { state: 'on_hold', paused_from: 'todo' })]);
  await flush();
  expect(cards()).toHaveLength(3);
});

test('the own answer exists only with decision.own', async () => {
  view([typed(1)]);
  await flush();
  expect(screen.queryByLabelText(m.answerOwn)).toBeNull();
  cleanup();
  view([typed(1, { own: true })]);
  await flush();
  await userEvent.type(screen.getByLabelText(m.answerOwn), 'erst morgen');
  await userEvent.click(screen.getByRole('button', { name: m.answerSubmit }));
  expectOneCall('issue_decide', { id: ID, own: 'erst morgen' });
});

test('decision.multi takes several options with one choose button, in the order of the options', async () => {
  view([typed(1, { multi: true })]);
  await flush();
  expect(within(block()).queryByRole('button', { name: m.choose('rye · Rye') })).toBeNull();
  const choose = within(block()).getByRole('button', { name: m.chooseShort });
  expect((choose as HTMLButtonElement).disabled).toBe(true);
  await userEvent.click(screen.getByRole('checkbox', { name: m.choose('spelt · Spelt') }));
  await userEvent.click(screen.getByRole('checkbox', { name: m.choose('rye · Rye') }));
  await userEvent.click(choose);
  expectOneCall('issue_decide', { id: ID, chosen: ['rye', 'spelt'] });
});

test('a questionnaire answers every answered question with its own issue.decide in one batch', async () => {
  const ask = { 'backstube.ask': { run: 'r1' } };
  view([
    typed(1, {}, { props: ask }),
    typed(2, {}, { title: 'Second question', props: ask }),
    typed(3, {}, { title: 'Third question', props: ask }),
    typed(4, {}, { title: 'Other run', props: { 'backstube.ask': { run: 'r2' } } }),
  ]);
  await flush();
  expect(within(block()).queryByText('Other run')).toBeNull();
  const second = within(block()).getByRole('group', { name: 'Second question' });
  const first = within(block()).getByRole('group', { name: 'Issue 1' });
  await userEvent.click(within(first).getByRole('radio', { name: m.choose('rye · Rye') }));
  await userEvent.click(within(second).getByRole('radio', { name: m.choose('spelt · Spelt') }));
  // Die Begründung gilt für alle beantworteten Fragen, und unbeantwortete bleiben offen.
  expect(within(block()).getByText(m.answerStaysOpen)).toBeTruthy();
  await userEvent.type(within(block()).getByLabelText(m.answerNoteAll), 'alles klar');
  await userEvent.click(within(block()).getByRole('button', { name: m.chooseShort }));
  // Ohne `at`: Die Zeit setzt der Write.
  expectOneCall('batch', {
    ops: [
      { op: 'issue.decide', id: tid(1), answer: { chosen: 'rye', reason: 'alles klar' } },
      { op: 'issue.decide', id: tid(2), answer: { chosen: 'spelt', reason: 'alles klar' } },
    ],
  });
});

test('Enter in the own answer of a questionnaire sends the answered questions', async () => {
  const ask = { 'backstube.ask': { run: 'r1' } };
  view([typed(1, { own: true }, { props: ask }), typed(2, {}, { props: ask })]);
  await flush();
  await userEvent.type(screen.getByLabelText(m.answerOwn), 'erst morgen{Enter}');
  expectOneCall('batch', {
    ops: [{ op: 'issue.decide', id: tid(1), answer: { own: 'erst morgen' } }],
  });
});

test('a question the triage answered stands in the questionnaire with its answer and a veto', async () => {
  const ask = { 'backstube.ask': { run: 'r1' } };
  const answered = {
    state: 'done',
    title: 'Triaged question',
    props: { ...ask, 'backstube.route': 'answered' },
    answer: { chosen: 'rye', by: 'bs-triage', at: '2026-11-18T10:00:05Z' },
  };
  view([
    typed(1, {}, { props: ask }),
    typed(2, {}, answered),
    typed(3, {}, { ...answered, props: { ...answered.props, 'backstube.vetoed': true } }),
  ]);
  await flush();
  const row = within(block()).getByRole('group', { name: 'Triaged question' });
  expect(within(row).getByText('rye · Rye')).toBeTruthy();
  expect(within(row).getByText('bs-triage')).toBeTruthy();
  await userEvent.click(within(row).getByRole('button', { name: loopText.vetoOf(tid(2)) }));
  expectOneCall('issue_reopen', { id: tid(2) });
  // Mit Veto ist es nicht mehr die Antwort der Triage.
  expect(within(block()).queryByRole('button', { name: loopText.vetoOf(tid(3)) })).toBeNull();
});

test('a triaged question opened on its own shows its result with veto and the open siblings', async () => {
  const ask = { 'backstube.ask': { run: 'r1' } };
  view([
    typed(
      1,
      {},
      {
        state: 'done',
        props: { ...ask, 'backstube.route': 'answered' },
        answer: { chosen: 'rye', by: 'bs-triage', at: '2026-11-18T10:00:05Z' },
      },
    ),
    typed(2, {}, { title: 'Still open', props: ask }),
  ]);
  await flush();
  const group = within(block()).getByRole('group', { name: 'Still open' });
  expect(within(group).getAllByRole('button', { name: /^Wählen: / })).toHaveLength(3);
  expect(within(block()).getByRole('button', { name: loopText.vetoOf(ID) })).toBeTruthy();
});

test('a settled opened question that the triage did not answer gets no veto next to open siblings', async () => {
  const ask = { 'backstube.ask': { run: 'r1' } };
  view([
    typed(
      1,
      {},
      {
        state: 'done',
        props: ask,
        answer: { chosen: 'rye', by: 'alice', at: '2026-11-18T10:00:05Z' },
      },
    ),
    typed(2, {}, { title: 'Still open', props: ask }),
  ]);
  await flush();
  expect(within(block()).getByText('alice')).toBeTruthy();
  expect(within(block()).queryByRole('button', { name: loopText.vetoOf(ID) })).toBeNull();
  cleanup();
  view([
    typed(1, {}, { state: 'cancelled', props: ask }),
    typed(2, {}, { title: 'Still open', props: ask }),
  ]);
  await flush();
  expect(within(block()).queryByRole('button', { name: loopText.vetoOf(ID) })).toBeNull();
  expect(within(block()).queryByRole('group', { name: 'Issue 1' })).toBeNull();
});

test('a triaged question without open siblings shows its result with veto', async () => {
  view([
    typed(
      1,
      {},
      {
        state: 'done',
        props: { 'backstube.route': 'answered' },
        answer: { chosen: 'rye', by: 'bs-triage', at: '2026-11-18T10:00:05Z' },
      },
    ),
  ]);
  await flush();
  const result = screen.getByRole('region', { name: m.answerResult });
  await userEvent.click(within(result).getByRole('button', { name: loopText.vetoOf(ID) }));
  expectOneCall('issue_reopen', { id: ID });
});

test('in a questionnaire nothing is sent before a question is answered', async () => {
  const ask = { 'backstube.ask': { run: 'r1' } };
  view([typed(1, {}, { props: ask }), typed(2, {}, { props: ask })]);
  await flush();
  const choose = within(block()).getByRole('button', { name: m.chooseShort });
  expect((choose as HTMLButtonElement).disabled).toBe(true);
});

test('a questionnaire waited on shows once, however many of its questions block the issue', async () => {
  const ask = { 'backstube.ask': { run: 'r1' } };
  view([
    testIssue(1, { state: 'blocked', paused_from: 'todo', blocked_by: [tid(2), tid(3)] }),
    typed(2, {}, { props: ask }),
    typed(3, {}, { props: ask }),
  ]);
  await flush();
  expect(screen.getAllByRole('region', { name: new RegExp(`^${m.answerTitle}`) })).toHaveLength(1);
});

test('a decided decision shows its answer with who, when and why', async () => {
  view([
    typed(
      1,
      {},
      {
        state: 'done',
        answer: {
          chosen: 'rye',
          by: 'alice',
          at: '2026-11-18T10:00:05Z',
          reason: 'Darker is better',
        },
      },
    ),
  ]);
  await flush();
  expect(screen.queryByRole('region', { name: m.answerTitle })).toBeNull();
  const result = screen.getByRole('region', { name: m.answerResult });
  expect(within(result).getByText('rye · Rye')).toBeTruthy();
  expect(within(result).getByText('alice')).toBeTruthy();
  expect(within(result).getByText('Darker is better')).toBeTruthy();
  expect(within(result).getByText(m.answeredBy)).toBeTruthy();
  expect(within(result).getByText(m.answeredAt)).toBeTruthy();
});

test('a decided decision shows an own answer as given', async () => {
  view([
    typed(
      1,
      { own: true },
      { state: 'done', answer: { own: 'erst morgen', by: 'alice', at: '2026-11-18T10:00:05Z' } },
    ),
  ]);
  await flush();
  const result = screen.getByRole('region', { name: m.answerResult });
  expect(within(result).getByText('erst morgen')).toBeTruthy();
});
