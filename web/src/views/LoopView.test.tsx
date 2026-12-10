import { setLocale } from '@backe/i18n/locale.ts';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HIGHLIGHT_MS } from '../app/backlog-list.ts';
import { m as w } from '../components/write/write.messages.ts';
import { formatDate, formatTime } from '../lib/format.ts';
import {
  call,
  entry,
  loopState,
  registerLoopViewHarness,
  settle,
  view,
} from '../test/loop-view.tsx';
import { testIssue, testPatch, tid } from '../test/state.ts';
import { m } from './loop.messages.ts';

registerLoopViewHarness();
afterEach(() => setLocale('en'));

const region = (name: string) => screen.getByRole('region', { name });
const status = () => screen.getByRole('region', { name: m.statusLine });

const slotState = () =>
  loopState({
    slots: [
      { handle: 'bs-w1', role: 'slot', issue: tid(1), phase: 'build', run: 'r1' },
      { handle: 'bs-w2', role: 'slot' },
    ],
    runs: [
      {
        id: 'r1',
        issue: tid(1),
        phase: 'build',
        slot: 'bs-w1',
        harness: 'claude',
        status: 'running',
        started_at: '2026-11-28T09:55:12Z',
        heartbeat_at: '2026-11-28T10:00:07Z',
      },
    ],
  });

test('the status line shows running, the last tick and the pause button', () => {
  view({ state: loopState() });
  expect(within(status()).getByText(m.running)).toBeTruthy();
  expect(within(status()).getByText(m.lastTick('12 s'))).toBeTruthy();
  expect(within(status()).getByRole('button', { name: m.pause })).toBeTruthy();
});

test('a stopped loop shows the last known state with the stopped mark', () => {
  view({
    state: loopState({ instance: { running: false, host: null, pid: null, last_tick: null } }),
  });
  expect(within(status()).getByText(m.stopped)).toBeTruthy();
  expect(within(status()).getByText(m.noTick)).toBeTruthy();
});

test('pause calls loop_pause at once, without a dialog', async () => {
  const user = userEvent.setup();
  view({ state: loopState() });
  await user.click(within(status()).getByRole('button', { name: m.pause }));
  expect(call).toHaveBeenCalledExactlyOnceWith('loop_pause', {});
  expect(screen.queryByRole('dialog')).toBeNull();
});

test('resume asks first and calls loop_resume after the confirmation', async () => {
  const user = userEvent.setup();
  view({ state: loopState({ paused: { all: true, repos: [] } }) });
  expect(within(status()).getByText(m.pausedAll)).toBeTruthy();
  await user.click(within(status()).getByRole('button', { name: m.resume }));
  const dialog = screen.getByRole('dialog', { name: m.resumeTitle });
  expect(call).not.toHaveBeenCalled();
  await user.click(within(dialog).getByRole('button', { name: m.resume }));
  expect(call).toHaveBeenCalledExactlyOnceWith('loop_resume', {});
  expect(screen.queryByRole('dialog')).toBeNull();
});

test('a pause by the brake on harness failures says why in the status line (backstube.md §2.6.5)', () => {
  view({
    state: loopState({
      paused: { all: true, repos: [], harness: { harness: 'claude', runs: ['r-1', 'r-2', 'r-3'] } },
    }),
  });
  expect(within(status()).getByText(m.pausedHarness('claude', 3))).toBeTruthy();
  expect(within(status()).getByRole('button', { name: m.resume })).toBeTruthy();
});

test('cancelling the resume dialog calls nothing', async () => {
  const user = userEvent.setup();
  view({ state: loopState({ paused: { all: true, repos: [] } }) });
  await user.click(within(status()).getByRole('button', { name: m.resume }));
  await user.click(screen.getByRole('button', { name: w.cancel }));
  expect(call).not.toHaveBeenCalled();
  expect(screen.queryByRole('dialog')).toBeNull();
});

test('a failing pause shows the error and keeps the button', async () => {
  const user = userEvent.setup();
  call.mockRejectedValue(new Error('boom'));
  view({ state: loopState() });
  await user.click(within(status()).getByRole('button', { name: m.pause }));
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(within(status()).getByRole('button', { name: m.pause })).toBeTruthy();
});

test('a repo paused without a queue is lifted in the status line, which resumes everything', async () => {
  const user = userEvent.setup();
  view({ state: loopState({ paused: { all: false, repos: ['api'] }, queues: [] }) });
  expect(within(status()).getByText(m.pausedRepos('api'))).toBeTruthy();
  expect(within(status()).getByRole('button', { name: m.pause })).toBeTruthy();
  await user.click(within(status()).getByRole('button', { name: m.resume }));
  const dialog = screen.getByRole('dialog', { name: m.resumeTitle });
  expect(call).not.toHaveBeenCalled();
  await user.click(within(dialog).getByRole('button', { name: m.resume }));
  expect(call).toHaveBeenCalledExactlyOnceWith('loop_resume', {});
});

test('a paused queue has its own resume button with the repo', async () => {
  const user = userEvent.setup();
  view({
    state: loopState({
      paused: { all: false, repos: ['webapp'] },
      queues: [{ repo: 'webapp', target: 'main', paused: true, pending: [] }],
    }),
  });
  expect(within(status()).getByText(m.pausedRepos('webapp'))).toBeTruthy();
  const queues = region(m.queues);
  expect(within(queues).getByText(m.queuePaused)).toBeTruthy();
  await user.click(within(queues).getByRole('button', { name: m.resumeRepo('webapp') }));
  await user.click(
    within(screen.getByRole('dialog', { name: m.resumeRepoTitle('webapp') })).getByRole('button', {
      name: m.resume,
    }),
  );
  expect(call).toHaveBeenCalledExactlyOnceWith('loop_resume', { repo: 'webapp' });
});

test('a queue the Backstube paused itself says why and where the log is', () => {
  view({
    state: loopState({
      paused: { all: false, repos: ['webapp'] },
      queues: [
        {
          repo: 'webapp',
          target: 'main',
          paused: true,
          paused_reason: {
            kind: 'verify_base',
            target: 'main',
            sha: '0123456789abcdef',
            log: '/loop/logs/verify-base-webapp.log',
          },
          pending: [],
        },
      ],
    }),
  });
  const queues = region(m.queues);
  expect(within(queues).getByText(m.pausedVerifyBase('main', '0123456'))).toBeTruthy();
  expect(within(queues).getByText('/loop/logs/verify-base-webapp.log')).toBeTruthy();
});

test('a running queue has its own pause button that calls loop_pause with the repo at once', async () => {
  const user = userEvent.setup();
  view({
    state: loopState({
      queues: [{ repo: 'webapp', target: 'main', paused: false, pending: [] }],
    }),
  });
  const queues = region(m.queues);
  expect(within(queues).queryByText(m.queuePaused)).toBeNull();
  await user.click(within(queues).getByRole('button', { name: m.pauseRepo('webapp') }));
  expect(call).toHaveBeenCalledExactlyOnceWith('loop_pause', { repo: 'webapp' });
  expect(screen.queryByRole('dialog')).toBeNull();
});

test('a failing queue pause shows the error', async () => {
  const user = userEvent.setup();
  call.mockRejectedValue(new Error('boom'));
  view({
    state: loopState({
      queues: [{ repo: 'webapp', target: 'main', paused: false, pending: [] }],
    }),
  });
  await user.click(within(region(m.queues)).getByRole('button', { name: m.pauseRepo('webapp') }));
  expect(await within(region(m.queues)).findByRole('alert')).toBeTruthy();
});

test('with everything paused a queue has neither pause nor resume', () => {
  view({
    state: loopState({
      paused: { all: true, repos: [] },
      queues: [{ repo: 'webapp', target: 'main', paused: true, pending: [] }],
    }),
  });
  const queues = region(m.queues);
  expect(within(queues).getByText(m.queuePaused)).toBeTruthy();
  expect(within(queues).queryByRole('button')).toBeNull();
});

test('the queue pause and resume texts exist in English and German', () => {
  expect(m.pauseRepo('webapp')).toBe('Pause webapp');
  setLocale('de');
  expect(m.pauseRepo('webapp')).toBe('webapp pausieren');
});

test('without write access there are no buttons', () => {
  view({
    canWrite: false,
    state: loopState({
      paused: { all: false, repos: ['webapp'] },
      queues: [
        { repo: 'webapp', target: 'main', paused: true, pending: [] },
        { repo: 'api', target: 'main', paused: false, pending: [] },
      ],
    }),
  });
  expect(within(status()).getByText(m.pausedRepos('webapp'))).toBeTruthy();
  expect(within(region(m.queues)).getByText(m.queuePaused)).toBeTruthy();
  expect(screen.queryByRole('button', { name: m.pause })).toBeNull();
  expect(screen.queryByRole('button', { name: m.resume })).toBeNull();
  expect(screen.queryByRole('button', { name: m.resumeRepo('webapp') })).toBeNull();
  expect(screen.queryByRole('button', { name: m.pauseRepo('api') })).toBeNull();
});

test('a free slot says free; a held one shows issue, phase, harness, times', () => {
  view({
    state: slotState(),
    issues: [testIssue(1, { title: 'Build it', props: { 'backstube.session': 'worker-7' } })],
  });
  const slots = region(m.slots);
  const items = within(slots).getAllByRole('listitem');
  expect(items).toHaveLength(2);
  const held = items[0] as HTMLElement;
  expect(
    within(held)
      .getByRole('link', { name: tid(1) })
      .getAttribute('href'),
  ).toBe(`/b/acme/issue/${tid(1)}`);
  expect(held.textContent).toContain('Build it');
  expect(held.textContent).toContain(`${m.phase}: build`);
  expect(held.textContent).toContain(`${m.harness}: claude`);
  expect(held.textContent).toContain(m.runtime('5 min'));
  expect(held.textContent).toContain(m.heartbeat('5 s'));
  expect(held.textContent).toContain('worker-7');
  expect(within(items[1] as HTMLElement).getByText(m.free)).toBeTruthy();
});

test('the session is a link when backstube.session is a URL', () => {
  view({
    state: slotState(),
    issues: [testIssue(1, { props: { 'backstube.session': 'https://example.org/s/7' } })],
  });
  const link = within(region(m.slots)).getByRole('link', { name: 'https://example.org/s/7' });
  expect(link.getAttribute('href')).toBe('https://example.org/s/7');
});

test('a queue shows the running step, kind, base, waiting jobs and the last merge', () => {
  view({
    state: loopState({
      queues: [
        {
          repo: 'webapp',
          target: 'main',
          paused: false,
          running: {
            issue: tid(4),
            kind: 'issue',
            step: 'verify',
            base_sha: '0123456789abcdef',
            started_at: '2026-11-28T09:59:00Z',
            verify_started_at: '2026-11-28T09:59:12Z',
          },
          pending: [
            { id: 1, issue: tid(5), kind: 'docs' },
            { id: 2, issue: tid(6), kind: 'issue' },
          ],
          last_merge: { issue: tid(3), new_sha: 'abc', updated_at: '2026-11-28T09:50:12Z' },
        },
      ],
    }),
  });
  const queues = region(m.queues);
  expect(within(queues).getByText('3/5 verify')).toBeTruthy();
  const text = queues.textContent ?? '';
  expect(text).toContain(m.base('0123456'));
  expect(text).toContain(m.verifyFor('1 min'));
  expect(text).toContain(m.lastMerge(tid(3), '10 min'));
  const waiting = [...queues.querySelectorAll('ol > li')];
  expect(waiting.map((li) => within(li as HTMLElement).getByRole('link').textContent)).toEqual([
    tid(5),
    tid(6),
  ]);
});

test('needs-you lists each decision to answer with its title and the issue waiting for it', () => {
  view({
    issues: [
      testIssue(7, { title: 'Bake', state: 'blocked', blocked_by: [tid(10), tid(11)] }),
      testIssue(8, { title: 'Split me', state: 'blocked', blocked_by: [tid(12)] }),
      testIssue(9, { title: 'Held back', state: 'on_hold' }),
      testIssue(13, { title: 'Needs npm test' }),
      testIssue(10, { title: 'Which flour?', props: { kind: 'decision' } }),
      testIssue(11, { title: 'Rye or wheat?', props: { kind: 'decision' } }),
      testIssue(12, { title: 'Split it?', props: { kind: 'decision' } }),
    ],
    state: loopState({
      attention: [
        { issue: tid(7), kind: 'decision', reason: 'Waiting for decision', decision: tid(10) },
        { issue: tid(7), kind: 'decision', reason: 'Waiting for decision', decision: tid(11) },
        { issue: tid(8), kind: 'decision', reason: 'Waiting for split', decision: tid(12) },
        { issue: tid(9), kind: 'on_hold', reason: 'On hold' },
        { issue: tid(13), kind: 'allowlist', reason: 'Rejected', commands: ['npm test'] },
      ],
    }),
  });
  const box = region(m.attention);
  const rows = within(box).getAllByRole('listitem');
  expect(rows).toHaveLength(5);
  const [first, , split, held] = rows as [HTMLElement, HTMLElement, HTMLElement, HTMLElement];
  // Verlinkt ist die Entscheidung selbst; dahinter steht, wer darauf wartet.
  expect(within(first).getAllByRole('link')[0]?.getAttribute('href')).toBe(
    `/b/acme/issue/${tid(10)}`,
  );
  expect(within(first).getByText('Which flour?')).toBeTruthy();
  expect(within(first).getByText(m.attentionDecision)).toBeTruthy();
  expect(within(first).getByRole('link', { name: tid(7) })).toBeTruthy();
  expect(within(split).getByText(m.attentionDecision)).toBeTruthy();
  expect(within(split).getByText('Split it?')).toBeTruthy();
  expect(within(held).getByRole('link', { name: tid(9) })).toBeTruthy();
  expect(within(held).getByText('Held back')).toBeTruthy();
  expect(within(held).getByText(m.attentionOnHold)).toBeTruthy();
  const allow = rows[4] as HTMLElement;
  expect(within(allow).getByText(m.attentionAllowlist)).toBeTruthy();
  expect(within(allow).getByText(m.allowlistRejects('npm test'))).toBeTruthy();
  // Der englische Datentext des Lesemodells erscheint nicht.
  expect(box.textContent).not.toContain('Waiting for');
});

test('needs-you leaves out stalled phases, the Backstube restarts or escalates them itself', () => {
  view({
    issues: [testIssue(9, { title: 'Held back', state: 'on_hold' }), testIssue(14)],
    state: loopState({
      attention: [
        { issue: tid(14), kind: 'stalled', reason: 'The phase stalled' },
        { issue: tid(9), kind: 'on_hold', reason: 'On hold' },
      ],
    }),
  });
  const rows = within(region(m.attention)).getAllByRole('listitem');
  expect(rows).toHaveLength(1);
  expect(within(rows[0] as HTMLElement).getByText(m.attentionOnHold)).toBeTruthy();
});

test('with only a stalled phase nothing needs the human', () => {
  view({
    issues: [testIssue(14)],
    state: loopState({ attention: [{ issue: tid(14), kind: 'stalled', reason: 'x' }] }),
  });
  expect(within(region(m.attention)).getByText(m.nothingNeeded)).toBeTruthy();
});

const BREAD = [
  { key: 'rye', title: 'Rye', consequence: 'Darker.' },
  { key: 'wheat', title: 'Wheat', consequence: 'Lighter.' },
];

/** Eine Frage, die die Triage beantwortet hat (rueckfragen.md §2.11.4). */
const triaged = (n: number, over: Partial<ReturnType<typeof testIssue>>) =>
  testIssue(n, {
    state: 'done',
    created: '2026-11-27T10:00:00Z',
    type: 'decision',
    decision: { options: BREAD },
    ...((over.state ?? 'done') === 'done'
      ? { answer: { chosen: 'rye', by: 'bs-triage', at: '2026-11-27T10:05:00Z' } }
      : {}),
    ...over,
    props: { 'backstube.asked_by': tid(7), ...over.props },
  });

test('decided by the triage shows the choice or »invalid«, for whom, and a veto that reopens', async () => {
  const user = userEvent.setup();
  view({
    issues: [
      testIssue(7, { title: 'Bake' }),
      triaged(20, {
        title: 'Rye or wheat?',
        props: { 'backstube.route': 'answered' },
      }),
      triaged(21, {
        title: 'Out of scope?',
        state: 'rejected',
        created: '2026-11-26T10:00:00Z',
        props: { 'backstube.route': 'invalid' },
      }),
      triaged(22, {
        title: 'Vetoed',
        props: { 'backstube.route': 'answered', 'backstube.vetoed': true },
      }),
    ],
    state: loopState(),
  });
  const box = region(m.triageDecided);
  const rows = within(box).getAllByRole('listitem');
  expect(rows).toHaveLength(2);
  const [first, second] = rows as [HTMLElement, HTMLElement];
  expect(within(first).getByRole('link', { name: tid(20) })).toBeTruthy();
  expect(within(first).getByText('Rye or wheat?')).toBeTruthy();
  expect(within(first).getByText(m.triageChose('rye · Rye'))).toBeTruthy();
  expect(within(first).getByText(m.attentionFor)).toBeTruthy();
  expect(within(first).getByRole('link', { name: tid(7) })).toBeTruthy();
  expect(within(second).getByText(m.triageInvalid)).toBeTruthy();
  await user.click(within(first).getByRole('button', { name: m.vetoOf(tid(20)) }));
  expect(call).toHaveBeenCalledExactlyOnceWith('issue_reopen', { id: tid(20) });
  // Ein Klick auf die Frage öffnet die Schnellansicht.
  await user.click(within(first).getByRole('link', { name: tid(20) }));
  expect(within(screen.getByRole('dialog')).getByText('Rye or wheat?')).toBeTruthy();
});

test('decided by the triage with an own answer shows that answer', () => {
  view({
    issues: [
      triaged(20, {
        decision: { options: BREAD, own: true },
        answer: { own: 'Spelt', by: 'bs-triage', at: '2026-11-27T10:05:00Z' },
        props: { 'backstube.route': 'answered' },
      }),
    ],
    state: loopState(),
  });
  const row = within(region(m.triageDecided)).getByRole('listitem');
  expect(within(row).getByText(m.triageChose('Spelt'))).toBeTruthy();
});

test('a veto hands focus to the next veto, the last one to the empty notice', async () => {
  const user = userEvent.setup();
  const answered = (n: number, created: string) =>
    triaged(n, { title: `Q${n}`, created, props: { 'backstube.route': 'answered' } });
  // Wieder geöffnet steht die Frage nicht mehr unter »von der Triage entschieden«.
  const reopened = (n: number) =>
    testIssue(n, {
      state: 'todo',
      type: 'decision',
      decision: { options: BREAD },
      props: { 'backstube.route': 'answered', 'backstube.asked_by': tid(7) },
    });
  const { store } = view({
    issues: [
      testIssue(7),
      answered(20, '2026-11-27T10:00:00Z'),
      answered(21, '2026-11-26T10:00:00Z'),
    ],
    state: loopState(),
  });
  const box = region(m.triageDecided);

  await user.click(within(box).getByRole('button', { name: m.vetoOf(tid(20)) }));
  act(() => store.applyPatch(testPatch(2, { upsert: { issues: [reopened(20)] } })));
  expect(document.activeElement).toBe(within(box).getByRole('button', { name: m.vetoOf(tid(21)) }));

  await user.click(within(box).getByRole('button', { name: m.vetoOf(tid(21)) }));
  act(() => store.applyPatch(testPatch(3, { upsert: { issues: [reopened(21)] } })));
  expect(document.activeElement).toBe(within(box).getByText(m.nothingTriaged));
});

test('decided by the triage is finished work: no lilac of »working«, no amber of »your turn«', () => {
  view({
    issues: [triaged(20, { props: { 'backstube.route': 'answered' } })],
    state: loopState(),
  });
  const row = within(region(m.triageDecided)).getByRole('listitem');
  // Lila heißt »die Backstube arbeitet«, Bernstein »du bist dran« (ui.md §2.13).
  expect(row.className).not.toMatch(/brand|attention/);
  expect(row.className).toContain('border-l-muted-foreground');
});

test('decided by the triage has no veto without write access and says when it is empty', () => {
  view({
    canWrite: false,
    issues: [triaged(20, { props: { 'backstube.route': 'answered' } })],
    state: loopState(),
  });
  expect(within(region(m.triageDecided)).queryByRole('button')).toBeNull();
  cleanup();
  view({ state: loopState() });
  expect(within(region(m.triageDecided)).getByText(m.nothingTriaged)).toBeTruthy();
});

const journal = () =>
  within(region(m.journal))
    .queryAllByRole('row')
    .slice(1)
    .map((r) =>
      within(r)
        .getAllByRole('cell')
        .map((c) => c.textContent),
    );

// Nutzlasten in der Form des Executors: die Aktion, mit snake_case-Keys vom Lesemodell.
const plan = {
  workflow: 'default',
  workflow_source: 'config',
  phase: { name: 'spec' },
  harness: 'claude',
};
const startAction = {
  kind: 'start_phase',
  issue: tid(1),
  slot: 'bs-w1',
  plan,
  reset_attempts: true,
  bump_round: false,
  rule: '2.8',
};

test('the journal shows newest first with time, action, issue, phase, rule and result', () => {
  view({
    state: slotState(),
    journal: [
      entry(1, { issue: tid(1), action: 'start_phase', status: 'started', payload: startAction }),
      entry(2, { issue: tid(1), action: 'start_phase', payload: { run: 'r1', handle: 'h' } }),
      entry(3, { issue: tid(1), action: 'kill', run: 'r1', status: 'failed', rule: 'Merge 4' }),
      entry(4, { issue: tid(2), action: 'sync_slot' }),
    ],
  });
  const time = (id: number) => formatTime(entry(id).created_at);
  expect(journal()).toEqual([
    [time(4), 'sync_slot', tid(2), '', 'Dispatch 3.2', m.resultSucceeded],
    [time(3), 'kill', tid(1), 'build', 'Merge 4', m.resultFailed],
    [time(2), 'start_phase', tid(1), 'build', 'Dispatch 3.2', m.resultSucceeded],
    [time(1), 'start_phase', tid(1), 'spec', 'Dispatch 3.2', m.resultStarted],
  ]);
});

test('the journal filter narrows the rows to one issue and back', async () => {
  const user = userEvent.setup();
  view({
    state: loopState(),
    journal: [
      entry(1, { issue: tid(1) }),
      entry(2, { issue: tid(2) }),
      entry(3, { issue: tid(1) }),
    ],
  });
  const select = screen.getByRole('combobox', { name: m.journalFilter });
  expect(journal()).toHaveLength(3);
  await user.selectOptions(select, tid(1));
  expect(journal().map((r) => r[2])).toEqual([tid(1), tid(1)]);
  await user.selectOptions(select, m.allIssues);
  expect(journal()).toHaveLength(3);
});

test('the journal loads its first page on opening, without a live event', async () => {
  const urls: string[] = [];
  view({
    state: loopState(),
    fetch: async (url) => {
      urls.push(url);
      return new Response(JSON.stringify({ events: [entry(2, { issue: tid(1) }), entry(1)] }));
    },
  });
  await waitFor(() => expect(journal()).toHaveLength(2));
  expect(urls).toEqual(['/api/b/acme/loop/journal']);
  expect(journal().map((r) => r[2])).toEqual([tid(1), '']);
});

test('a filter loads its first page, More the next; all issues shows no older ones', async () => {
  const user = userEvent.setup();
  const urls: string[] = [];
  const pages: Record<string, unknown> = {
    '/api/b/acme/loop/journal?before=5': {
      events: [entry(4, { issue: tid(2) })],
      next_before: 4,
    },
    [`/api/b/acme/loop/journal?issue=${tid(1)}&before=4`]: {
      events: [entry(3, { issue: tid(1) })],
      next_before: 3,
    },
    [`/api/b/acme/loop/journal?issue=${tid(1)}&before=3`]: {
      events: [entry(1, { issue: tid(1) })],
    },
  };
  view({
    state: loopState(),
    journal: [entry(5, { issue: tid(1) }), entry(6, { issue: tid(2) })],
    fetch: async (url) => {
      urls.push(url);
      return new Response(JSON.stringify(pages[url]));
    },
  });
  const ids = () => journal().map((r) => r[0]);
  const time = (id: number) => formatTime(entry(id).created_at);
  await waitFor(() => expect(ids()).toEqual([time(6), time(5), time(4)]));
  const select = screen.getByRole('combobox', { name: m.journalFilter });
  await user.selectOptions(select, tid(1));
  await waitFor(() => expect(ids()).toEqual([time(5), time(3)]));
  await user.click(screen.getByRole('button', { name: m.more }));
  await waitFor(() => expect(ids()).toEqual([time(5), time(3), time(1)]));
  // Die Seite meldete das Ende: kein »Mehr« mehr.
  expect(screen.queryByRole('button', { name: m.more })).toBeNull();
  expect(urls).toEqual(Object.keys(pages));
  // Ohne Filter stehen nur die lückenlos geladenen Einträge, nicht die älteren des Issues.
  await user.selectOptions(select, m.allIssues);
  expect(ids()).toEqual([time(6), time(5), time(4)]);
});

describe('shift', () => {
  const OPEN = '3f9a1c2e-5b7d-4e0f-9a1c-2e5b7d4e0f9a';
  const ENDED = '7b2d4e6f-1a3c-4b5d-8e6f-1a3c4b5d8e6f';
  const openShift = {
    id: OPEN,
    started_at: '2026-11-28T09:14:00Z',
    issues: [{ id: tid(2), seen_at: '2026-11-28T09:14:00Z' }],
  };
  const endedShift = {
    id: ENDED,
    started_at: '2026-11-27T08:00:00Z',
    ended_at: '2026-11-27T17:30:00Z',
    issues: [{ id: tid(1), seen_at: '2026-11-27T08:00:00Z', settled_at: '2026-11-27T09:00:00Z' }],
  };
  const shifts = [
    { id: OPEN, started_at: openShift.started_at, issues: 1, orders: [1] },
    {
      id: ENDED,
      started_at: endedShift.started_at,
      ended_at: endedShift.ended_at,
      issues: 1,
      orders: [],
    },
  ];
  const live = (over: Parameters<typeof loopState>[0] = {}) =>
    loopState({
      orders: [
        { id: 1, kind: 'sprint', ref: 'w50', state: 'active', open: 1, done: 0, issues: [tid(2)] },
      ],
      scope: [tid(2)],
      shift: openShift,
      shifts,
      slots: [{ handle: 'bs-w1', role: 'slot', issue: tid(2), phase: 'build' }],
      ...over,
    });
  const rowIds = () =>
    [...document.querySelectorAll('[data-loop-row]')].map((el) => el.getAttribute('data-loop-row'));
  const nodeIds = () =>
    [...document.querySelectorAll('[data-loop-node]')].map((el) =>
      el.getAttribute('data-loop-node'),
    );
  const shiftUrls = (urls: string[]) => urls.filter((u) => u.includes('?shift='));
  const events = () => new Response(JSON.stringify({ events: [] }));
  const running = (issue: string) => ({
    id: `r-${issue}`,
    issue,
    phase: 'build',
    slot: 'bs-w1',
    harness: 'claude',
    status: 'running' as const,
    started_at: '2026-11-28T09:55:12Z',
    heartbeat_at: '2026-11-28T10:00:07Z',
  });
  const marker = () =>
    m.shiftEnded(formatDate(endedShift.started_at), formatDate(endedShift.ended_at));
  const notFound = () =>
    new Response(JSON.stringify({ error: { code: 'not_found', message: 'no such shift' } }), {
      status: 404,
    });
  /** Antwortet auf `?shift=<ENDED>` mit der beendeten Schicht; zählt die Anfragen. */
  const fetchEnded = (urls: string[]) => async (url: string) => {
    urls.push(url);
    if (url === `/api/b/acme/loop?shift=${ENDED}`) {
      return new Response(
        JSON.stringify(loopState({ scope: [tid(3)], shift: endedShift, shifts })),
      );
    }
    if (url.startsWith('/api/b/acme/loop?shift=')) return notFound();
    return new Response(JSON.stringify({ events: [] }));
  };

  test('the shift select lists shifts newest first and navigates to the chosen one', async () => {
    const user = userEvent.setup();
    view({ state: live() });
    const select = screen.getByRole('combobox', { name: m.shift }) as HTMLSelectElement;
    expect(
      within(select)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual([
      m.shiftLabel(m.shiftRunningSince(formatDate(openShift.started_at)), 'sprint w50', '3f9a1c2e'),
      m.shiftLabel(formatDate(endedShift.started_at), '', '7b2d4e6f'),
    ]);
    expect(select.value).toBe(OPEN);
    await user.selectOptions(select, ENDED);
    expect(window.location.pathname).toBe(`/b/acme/loop/${ENDED}`);
    cleanup();
    // Die gewählte Schicht steht schon beim Laden in der Auswahl; die neueste führt auf die
    // Standardansicht, nicht auf ihre UUID.
    view({ state: live(), shift: ENDED, fetch: fetchEnded([]) });
    const chosen = screen.getByRole('combobox', { name: m.shift }) as HTMLSelectElement;
    expect(chosen.value).toBe(ENDED);
    await user.selectOptions(chosen, OPEN);
    expect(window.location.pathname).toBe('/b/acme/loop');
  });

  test('a route to the live shift asks nothing and follows its members live', async () => {
    localStorage.setItem('backe-ui:acme:loop-view', 'list');
    const urls: string[] = [];
    const t = view({
      state: live({ scope: [tid(2), tid(5)] }),
      shift: OPEN,
      issues: [testIssue(2), testIssue(4), testIssue(5)],
      fetch: async (url) => {
        urls.push(url);
        return events();
      },
    });
    // Nur Mitglieder: das offene Issue aus `scope`, das noch kein Tick aufgenommen hat, fehlt.
    await waitFor(() => expect(rowIds()).toEqual([tid(2)]));
    t.apply(
      live({
        scope: [tid(2), tid(5)],
        shift: {
          ...openShift,
          issues: [...openShift.issues, { id: tid(4), seen_at: '2026-11-28T09:30:00Z' }],
        },
      }),
    );
    expect([...rowIds()].sort()).toEqual([tid(2), tid(4)]);
    expect(shiftUrls(urls)).toEqual([]);
  });

  test('a chosen shift takes runs and workflows from its answer, not from the live state', async () => {
    const user = userEvent.setup();
    const past = {
      ...endedShift,
      issues: [
        { id: tid(1), seen_at: '2026-11-27T08:00:00Z' },
        { id: tid(3), seen_at: '2026-11-27T08:00:00Z' },
      ],
    };
    view({
      state: live({
        workflows: { default: ['spec', 'build'], other: ['plan', 'ship'] },
        issue_workflows: { [tid(1)]: 'default' },
        runs: [running(tid(3))],
      }),
      shift: ENDED,
      issues: [testIssue(1), testIssue(3)],
      fetch: async (url) =>
        url === `/api/b/acme/loop?shift=${ENDED}`
          ? new Response(
              JSON.stringify(
                loopState({
                  shift: past,
                  shifts,
                  issue_workflows: { [tid(1)]: 'other' },
                  runs: [running(tid(1))],
                }),
              ),
            )
          : events(),
    });
    await waitFor(() => expect(nodeIds()).toContain(tid(1)));
    await settle();
    const phases = [...document.querySelectorAll(`[data-loop-node="${tid(1)}"] [data-phase]`)].map(
      (el) => el.getAttribute('data-phase'),
    );
    expect(phases).toEqual(['plan', 'ship']);
    // »Nur aktiv« folgt den Läufen der Antwort: tid(1) läuft dort, tid(3) nur im Ist-Zustand.
    await user.click(screen.getByRole('checkbox', { name: m.activeOnly }));
    await settle();
    expect(nodeIds()).toEqual([tid(1)]);
  });

  test('a chosen shift older than the live list names its orders at the start from its answer', async () => {
    // Die Liste des Live-Zustands nennt nur die neuesten Schichten; die gewählte steht nur in der
    // Antwort.
    view({
      state: live({ shifts: [shifts[0] as (typeof shifts)[number]] }),
      shift: ENDED,
      issues: [testIssue(1)],
      fetch: async (url) =>
        url === `/api/b/acme/loop?shift=${ENDED}`
          ? new Response(
              JSON.stringify(
                loopState({
                  shift: endedShift,
                  shifts: [shifts[0], { ...shifts[1], orders: [1] }] as typeof shifts,
                }),
              ),
            )
          : events(),
    });
    await waitFor(() => expect(document.querySelector('[data-loop-start]')).not.toBeNull());
    expect(document.querySelector('[data-loop-start]')?.getAttribute('title')).toBe(
      m.shiftLabel(formatDate(endedShift.started_at), 'sprint w50', ENDED),
    );
  });

  test('another shift id fetches again', async () => {
    const urls: string[] = [];
    const t = view({ state: live(), shift: ENDED, fetch: fetchEnded(urls) });
    expect(await screen.findByText(marker())).toBeTruthy();
    t.showShift('nope');
    expect(await screen.findByText(m.shiftUnknown)).toBeTruthy();
    expect(shiftUrls(urls)).toEqual([
      `/api/b/acme/loop?shift=${ENDED}`,
      '/api/b/acme/loop?shift=nope',
    ]);
  });

  test('a route shift asks nothing before the live state, then exactly once for another shift', async () => {
    const urls: string[] = [];
    const t = view({ shift: ENDED, fetch: fetchEnded(urls) });
    await settle();
    expect(shiftUrls(urls)).toEqual([]);
    t.apply(live());
    expect(await screen.findByText(marker())).toBeTruthy();
    expect(shiftUrls(urls)).toEqual([`/api/b/acme/loop?shift=${ENDED}`]);
  });

  test('a failing shift request says so with its own title', async () => {
    view({
      state: live(),
      shift: ENDED,
      fetch: async (url) =>
        url.includes('?shift=')
          ? new Response(JSON.stringify({ error: { code: 'internal', message: 'boom' } }), {
              status: 500,
            })
          : events(),
    });
    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText(m.shiftLoadFailed)).toBeTruthy();
    expect(within(alert).getByText('boom')).toBeTruthy();
  });

  test('an ended shift shows the marker; the link to the current one only when a newer exists', async () => {
    // Die jüngste Schicht ist beendet: Marke, aber kein Link.
    view({ state: loopState({ shift: endedShift, shifts: shifts.slice(1) }) });
    expect(screen.getByText(marker())).toBeTruthy();
    expect(screen.queryByRole('link', { name: m.shiftCurrent })).toBeNull();
    cleanup();
    // Eine ältere Schicht per Route: Marke und Link zur aktuellen.
    view({ state: live(), shift: ENDED, fetch: fetchEnded([]) });
    expect(await screen.findByText(marker())).toBeTruthy();
    const link = screen.getByRole('link', { name: m.shiftCurrent });
    expect(link.getAttribute('href')).toBe('/b/acme/loop');
    cleanup();
    // Die offene Schicht trägt keine Marke.
    view({ state: live() });
    expect(screen.queryByText(marker())).toBeNull();
  });

  test('a chosen shift shows only its members while the sidebar stays live', async () => {
    localStorage.setItem('backe-ui:acme:loop-view', 'list');
    const urls: string[] = [];
    view({
      state: live(),
      shift: ENDED,
      issues: [testIssue(1, { state: 'done' }), testIssue(2), testIssue(3)],
      fetch: fetchEnded(urls),
    });
    await waitFor(() => expect(rowIds()).toEqual([tid(1)]));
    // Die Seitenleiste zeigt weiter den Ist-Zustand: Slot mit dem Issue der offenen Schicht.
    expect(within(region(m.slots)).getByText(tid(2))).toBeTruthy();
    expect(shiftUrls(urls)).toEqual([`/api/b/acme/loop?shift=${ENDED}`]);
  });

  test('an unknown shift shows a hint with a link to the current shift', async () => {
    const user = userEvent.setup();
    view({ state: live(), shift: 'nope', fetch: fetchEnded([]) });
    expect(await screen.findByText(m.shiftUnknown)).toBeTruthy();
    // Die Auswahl zeigt keine echte Schicht als gewählt, sondern einen gesperrten Platzhalter.
    const select = screen.getByRole('combobox', { name: m.shift }) as HTMLSelectElement;
    expect(select.value).toBe('nope');
    expect(select.selectedOptions[0]?.disabled).toBe(true);
    const link = screen.getByRole('link', { name: m.shiftCurrent });
    expect(link.getAttribute('href')).toBe('/b/acme/loop');
    await user.click(link);
    expect(window.location.pathname).toBe('/b/acme/loop');
  });

  test('the status line names the short id of the open shift', () => {
    view({ state: live() });
    expect(within(status()).getByText('3f9a1c2e')).toBeTruthy();
    cleanup();
    view({ state: loopState({ shift: endedShift, shifts: shifts.slice(1) }) });
    expect(within(status()).queryByText('7b2d4e6f')).toBeNull();
  });

  test('the shift texts exist in English and German', () => {
    expect(m.shiftLabel(m.shiftRunningSince('09:14'), 'sprint w50', '3f9a1c2e')).toBe(
      'running since 09:14 · sprint w50 · 3f9a1c2e',
    );
    expect(m.shiftLabel('09:14', '', '3f9a1c2e')).toBe('09:14 · 3f9a1c2e');
    expect(m.shiftEnded('08:00', '17:30')).toBe('Ended shift, 08:00 – 17:30');
    expect(m.shiftLoadFailed).toBe('Could not load the shift');
    setLocale('de');
    expect(m.shift).toBe('Schicht');
    expect(m.shiftLabel(m.shiftRunningSince('09:14'), 'sprint w50', '3f9a1c2e')).toBe(
      'läuft seit 09:14 · sprint w50 · 3f9a1c2e',
    );
    expect(m.shiftEnded('08:00', '17:30')).toBe('Abgeschlossene Schicht, 08:00 – 17:30');
    expect(m.shiftCurrent).toBe('Zur aktuellen Schicht');
    expect(m.shiftLoadFailed).toBe('Schicht konnte nicht geladen werden');
  });
});

describe('highlight', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }));
  afterEach(() => vi.useRealTimers());

  test('a changed slot stands out for 1.5 s, then fades', async () => {
    const t = view({ state: slotState() });
    const item = () => within(region(m.slots)).getAllByRole('listitem')[0] as HTMLElement;
    expect(item().dataset.live).toBeUndefined();
    t.apply({
      ...slotState(),
      slots: [
        { handle: 'bs-w1', role: 'slot', issue: tid(2) },
        { handle: 'bs-w2', role: 'slot' },
      ],
    });
    expect(item().dataset.live).toBe('fresh');
    act(() => vi.advanceTimersByTime(HIGHLIGHT_MS - 1));
    expect(item().dataset.live).toBe('fresh');
    act(() => vi.advanceTimersByTime(1));
    expect(item().dataset.live).toBeUndefined();
  });

  test('a new journal entry stands out, an old one does not', () => {
    const t = view({ state: loopState(), journal: [entry(1)] });
    const rows = () => within(region(m.journal)).getAllByRole('row').slice(1);
    expect(rows().map((r) => r.dataset.live)).toEqual([undefined]);
    act(() => t.loop.appendJournal([entry(2)]));
    expect(rows().map((r) => r.dataset.live)).toEqual(['fresh', undefined]);
    act(() => vi.advanceTimersByTime(HIGHLIGHT_MS));
    expect(rows().map((r) => r.dataset.live)).toEqual([undefined, undefined]);
  });
});

test('the texts come in German', () => {
  setLocale('de');
  view({
    state: loopState({
      paused: { all: true, repos: [] },
      slots: [{ handle: 'bs-w2', role: 'slot' }],
    }),
  });
  expect(screen.getByText('Loop läuft')).toBeTruthy();
  expect(screen.getByText('letzter Tick vor 12 s')).toBeTruthy();
  expect(screen.getByText('pausiert')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Weiter' })).toBeTruthy();
  expect(screen.getByText('frei')).toBeTruthy();
  expect(screen.getByRole('region', { name: 'Braucht dich' })).toBeTruthy();
  expect(screen.getByRole('region', { name: 'Von der Triage entschieden' })).toBeTruthy();
});

test('the texts come in English', () => {
  setLocale('en');
  view({ state: loopState() });
  expect(screen.getByText('Loop running')).toBeTruthy();
  expect(screen.getByText('last tick 12 s ago')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Pause' })).toBeTruthy();
  expect(screen.getByRole('region', { name: 'Needs you' })).toBeTruthy();
  expect(screen.getByRole('region', { name: 'Decided by the triage' })).toBeTruthy();
});
