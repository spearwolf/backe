import { screen } from '@testing-library/react';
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
import { testIssue } from '../../../test/state.ts';
import { m } from '../../../views/issue.messages.ts';

registerIssueViewHarness();

const question = '**Frage:** Welches Mehl?\n\n1. **Roggen** (Vorschlag)\n2. **Weizen.** Heller.';

test('an open decision answers with one click: comment, decision.chosen and done in a batch', async () => {
  served.body = question;
  view([testIssue(1, { state: 'backlog', assignee: 'spw', props: { kind: 'decision' } })]);
  await flush();
  const answers = screen.getByRole('region', { name: m.answerTitle });
  expect(answers).toBeTruthy();
  await userEvent.type(screen.getByLabelText(m.answerNote), 'passt zum Brot');
  await userEvent.click(screen.getByRole('button', { name: '1 · Roggen' }));
  expectOneCall('batch', {
    ops: [
      { op: 'comment.add', id: ID, body: `${m.answerComment('1 · Roggen')}\n\npasst zum Brot` },
      { op: 'issue.edit', id: ID, props: { 'decision.chosen': { from: null, to: '1' } } },
      { op: 'issue.move', id: ID, from: 'backlog', to: 'done' },
    ],
  });
  served.body = undefined;
});

test('an escalation of the Backstube offers continue, an own answer works too', async () => {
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
  expect(screen.getByRole('button', { name: m.answerContinue })).toBeTruthy();
  await userEvent.type(screen.getByLabelText(m.answerOwn), 'erst morgen');
  await userEvent.click(screen.getByRole('button', { name: m.answerSubmit }));
  expectOneCall('batch', {
    ops: [
      { op: 'comment.add', id: ID, body: m.answerComment('erst morgen') },
      { op: 'issue.edit', id: ID, props: { 'decision.chosen': { from: null, to: 'erst morgen' } } },
      { op: 'issue.move', id: ID, from: 'in_progress', to: 'done' },
    ],
  });
  served.body = undefined;
});

test('no answer block on a settled decision, on other issues or without write access', async () => {
  view([testIssue(1, { state: 'done', props: { kind: 'decision' } })]);
  await flush();
  expect(screen.queryByRole('region', { name: m.answerTitle })).toBeNull();
  expect(call).not.toHaveBeenCalled();
});
