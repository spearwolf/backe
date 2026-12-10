import { setLocale } from '@backe/i18n/locale.ts';
import { cleanup, within } from '@testing-library/react';
import type { DecisionNode, DecisionStand } from '../../app/loop-model.ts';
import { formatTime } from '../../lib/format.ts';
import { scopeIssues, scopeState, T2, T3 } from '../../test/loop-fixtures.ts';
import { showGraph } from '../../test/loop-graph.tsx';
import { registerLoopViewHarness, settle, view } from '../../test/loop-view.tsx';
import { testIssue } from '../../test/state.ts';
import { m } from '../../views/loop.messages.ts';

registerLoopViewHarness();
afterEach(() => setLocale('de'));

const AT = '2026-11-28T09:40:00Z';
const decision = (over: Partial<DecisionNode>): DecisionNode => ({
  kind: 'decision',
  id: T2,
  title: 'Which flour?',
  question: false,
  stand: 'other',
  faded: false,
  ...over,
});
const node = (id = T2) => {
  const el = document.querySelector(`[data-loop-node="${id}"]`);
  if (!(el instanceof HTMLElement)) throw new Error(`no node ${id}`);
  return el;
};
const standLine = () => node().querySelector<HTMLElement>('[data-stand-line]');
const settled = { faded: true, at: AT };

test.each<[DecisionStand, Partial<DecisionNode>, () => string, () => string]>([
  [
    'triage',
    // Lauf seit 09:58:12, die Uhr steht auf 10:00:12.
    { who: 'bs-triage', since: '2026-11-28T09:58:12Z' },
    () => 'Triage prüft · bs-triage · 2 min',
    () => 'triage reviewing · bs-triage · 2 min',
  ],
  ['vetoed', {}, () => 'Veto, wieder offen', () => 'vetoed, open again'],
  ['pending', { who: 'bs-triage' }, () => 'wartet auf die Triage', () => 'waiting for the triage'],
  ['escalated', {}, () => 'von der Triage an dich', () => 'from the triage to you'],
  ['answer', {}, () => 'braucht deine Antwort', () => 'needs your answer'],
  ['other', { who: 'alice' }, () => 'Entscheidung für alice', () => 'decision for alice'],
  [
    'triaged',
    { ...settled, chosen: 'b' },
    () => `Triage: b · ${formatTime(AT)}`,
    () => `triage: b · ${formatTime(AT)}`,
  ],
  [
    'invalid',
    settled,
    () => `Triage: ungültig · ${formatTime(AT)}`,
    () => `triage: invalid · ${formatTime(AT)}`,
  ],
  [
    'cancelled',
    settled,
    () => `abgebrochen · ${formatTime(AT)}`,
    () => `cancelled · ${formatTime(AT)}`,
  ],
  [
    'answered',
    { ...settled, who: 'spw', chosen: 'b, c' },
    () => `spw: b, c · ${formatTime(AT)}`,
    () => `spw: b, c · ${formatTime(AT)}`,
  ],
])('a decision %s names its stand in icon, text and colour', async (stand, over, de, en) => {
  await showGraph([decision({ stand, ...over })]);
  expect(node().dataset.stand).toBe(stand);
  const line = standLine() as HTMLElement;
  expect(within(line).getByText(de())).toBeTruthy();
  expect(line.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
  // Farbe zusätzlich zu Icon und Text (ui.md §2.13): Lila die Triage, Bernstein du, sonst gedämpft.
  const colour = /\[--tone:var\(--([\w-]+)\)\]/.exec(node().className)?.[1];
  const expected =
    stand === 'triage'
      ? 'brand'
      : stand === 'answer' || stand === 'escalated'
        ? 'attention'
        : 'muted-foreground';
  expect(colour).toBe(expected);
  // Erledigt: abgeschwächt wie ein erledigtes Issue.
  expect(node().className.includes('border-dashed')).toBe(over.faded === true);
  cleanup();

  setLocale('en');
  await showGraph([decision({ stand, ...over })]);
  expect(within(standLine() as HTMLElement).getByText(en())).toBeTruthy();
});

test('a question is labelled Rückfrage, any other decision Entscheidung', async () => {
  await showGraph([decision({ question: true }), decision({ id: T3, question: false })]);
  expect(within(node(T2)).getByText('Rückfrage')).toBeTruthy();
  expect(within(node(T3)).getByText('Entscheidung')).toBeTruthy();
  for (const id of [T2, T3]) {
    expect(within(node(id)).getByText(id)).toBeTruthy();
    expect(within(node(id)).getByText('Which flour?')).toBeTruthy();
  }
  cleanup();

  setLocale('en');
  await showGraph([decision({ question: true }), decision({ id: T3, question: false })]);
  expect(within(node(T2)).getByText('question')).toBeTruthy();
  expect(within(node(T3)).getByText('decision')).toBeTruthy();
});

test('the button of a decision is described by its stand and shows its focus ring inside', async () => {
  await showGraph([decision({ stand: 'answer' })]);
  const button = within(node()).getByRole('button', {
    name: new RegExp(`${T2}.*Which flour\\?`),
    description: m.toneAnswer,
  });
  // Der Knoten schneidet über `overflow-hidden` ab, was außen liegt: Der Ring liegt innen.
  expect(button.className).toContain('focus-visible:after:ring-inset');
});

test('while the triage reviews, its icon moves; reduced motion stops it', async () => {
  const triage = decision({ stand: 'triage', who: 'bs-triage', since: '2026-11-28T09:58:12Z' });
  const icon = () => standLine()?.querySelector('[data-running-icon]');
  await showGraph([triage]);
  expect(icon()?.getAttribute('data-motion')).toBe('on');
  expect(icon()?.getAttribute('aria-hidden')).toBe('true');
  cleanup();
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)',
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    })),
  );
  try {
    await showGraph([triage]);
    expect(icon()?.getAttribute('data-motion')).toBe('off');
  } finally {
    vi.unstubAllGlobals();
  }
});

test('a decision to you is its own node in the loop graph and needs your answer', async () => {
  const issues = scopeIssues();
  issues[1] = testIssue(2, { title: 'Which flour?', assignee: 'spw', props: { kind: 'decision' } });
  view({ issues, state: scopeState() });
  await settle();
  expect(node().dataset.stand).toBe('answer');
  expect(within(standLine() as HTMLElement).getByText(m.toneAnswer)).toBeTruthy();
  expect(standLine()?.querySelector('svg')).toBeTruthy();
  // Ein Knopf: Er öffnet die Schnellansicht der Entscheidung.
  expect(within(node()).getByRole('button', { description: m.toneAnswer })).toBeTruthy();
});
