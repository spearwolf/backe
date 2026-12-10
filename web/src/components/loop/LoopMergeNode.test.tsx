import { setLocale } from '@backe/i18n/locale.ts';
import { cleanup, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { type MergeNode, mergeNodeId } from '../../app/loop-model.ts';
import { formatTime } from '../../lib/format.ts';
import { T1 } from '../../test/loop-fixtures.ts';
import { showGraph } from '../../test/loop-graph.tsx';
import { registerLoopViewHarness } from '../../test/loop-view.tsx';

registerLoopViewHarness();
afterEach(() => setLocale('de'));

const AT = '2026-12-10T10:20:00Z';
const SHA = '3e1f9a27c4d5e6f708192a3b4c5d6e7f80912345';
const merge = (over: Partial<MergeNode>): MergeNode => ({
  kind: 'merge',
  id: mergeNodeId(T1),
  issue: T1,
  state: 'queued',
  target: 'main',
  attempts: 1,
  ...over,
});
const mergeNode = () => {
  const el = document.querySelector(`[data-loop-merge="${T1}"]`);
  if (!(el instanceof HTMLElement)) throw new Error('no merge node');
  return el;
};
const landed = () => `main · 3e1f9a2 · ${formatTime(AT)}`;

test.each<[MergeNode['state'], Partial<MergeNode>, () => string, () => string]>([
  ['queued', { position: 2 }, () => 'Queue 2', () => 'queue 2'],
  ['running', { step: '3/5 verify' }, () => '3/5 verify', () => '3/5 verify'],
  ['merged', { sha: SHA, at: AT }, landed, landed],
  [
    'conflict',
    { attempts: 2, at: AT },
    () => `Konflikt, Versuch 2 · ${formatTime(AT)}`,
    () => `conflict, attempt 2 · ${formatTime(AT)}`,
  ],
  [
    'verify_failed',
    { attempts: 2, at: AT },
    () => `Verify gescheitert, Versuch 2 · ${formatTime(AT)}`,
    () => `verify failed, attempt 2 · ${formatTime(AT)}`,
  ],
  [
    'push_rejected',
    { attempts: 3, at: AT },
    () => `Push abgelehnt, Versuch 3 · ${formatTime(AT)}`,
    () => `push rejected, attempt 3 · ${formatTime(AT)}`,
  ],
  [
    'reverted',
    { sha: SHA, at: AT },
    () => `zurückgenommen · ${landed()}`,
    () => `reverted · ${landed()}`,
  ],
])('a merge %s shows its state as icon and text', async (state, over, de, en) => {
  await showGraph([merge({ state, ...over })]);
  expect(mergeNode().dataset.state).toBe(state);
  // Der Knopf nennt Issue und Stand; die Zahl der Versuche steht nur einmal darin.
  expect(
    within(mergeNode()).getByRole('button', { name: `Merge von ${T1}: ${de()}` }),
  ).toBeTruthy();
  expect(mergeNode().querySelector('[data-merge-label]')?.getAttribute('title')).toBe(de());
  // Das Icon steht verborgen neben dem Text, nie allein.
  expect(mergeNode().querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
  cleanup();

  setLocale('en');
  await showGraph([merge({ state, ...over })]);
  expect(within(mergeNode()).getByRole('button', { name: `merge of ${T1}: ${en()}` })).toBeTruthy();
  expect(mergeNode().querySelector('[data-merge-label]')?.getAttribute('title')).toBe(en());
});

test.each<[MergeNode['state'], () => string]>([
  ['merged', () => `release/2026-12-winter-hotfix-candidate · 3e1f9a2 · ${formatTime(AT)}`],
  [
    'reverted',
    () => `zurückgenommen · release/2026-12-winter-hotfix-candidate · 3e1f9a2 · ${formatTime(AT)}`,
  ],
])(
  'a %s merge with a long branch gives way in the branch, never in sha and time',
  async (state, full) => {
    const target = 'release/2026-12-winter-hotfix-candidate';
    await showGraph([merge({ state, target, sha: SHA, at: AT })]);
    const label = mergeNode().querySelector('[data-merge-label]') as HTMLElement;
    expect(label.getAttribute('title')).toBe(full());
    // Nur der Branch kürzt; Commit und Zeit stehen in einem Teil, der nie kürzt.
    expect(within(label).getByText(target).className).toMatch(/(^|\s)truncate(\s|$)/);
    const kept = within(label).getByText(`· 3e1f9a2 · ${formatTime(AT)}`, {
      normalizer: (s) => s.trim(),
    });
    expect(kept.className).toContain('shrink-0');
    expect(label.className).not.toContain('line-clamp');
  },
);

test('a reverted merge does not look like a merged one', async () => {
  await showGraph([merge({ state: 'merged', sha: SHA, at: AT })]);
  const merged = mergeNode();
  const mergedIcon = merged.querySelector('svg')?.getAttribute('class');
  expect(merged.className).not.toContain('border-dashed');
  cleanup();
  await showGraph([merge({ state: 'reverted', sha: SHA, at: AT })]);
  expect(mergeNode().className).toContain('border-dashed');
  expect(mergeNode().querySelector('svg')?.getAttribute('class')).not.toBe(mergedIcon);
});

test('several attempts are one circle with a counter', async () => {
  await showGraph([merge({ state: 'merged', sha: SHA, at: AT, attempts: 2 })]);
  expect(within(mergeNode()).getByText('2').getAttribute('aria-hidden')).toBe('true');
  expect(
    within(mergeNode()).getByRole('button', {
      name: `Merge von ${T1}, 2 Versuche: main · 3e1f9a2 · ${formatTime(AT)}`,
    }),
  ).toBeTruthy();
});

test('a click selects the issue', async () => {
  const user = userEvent.setup();
  const { onSelect } = await showGraph([merge({ state: 'running', step: '3/5 verify' })]);
  // Der Knopf nennt, wessen Merge es ist.
  const button = within(mergeNode()).getByRole('button', { name: `Merge von ${T1}: 3/5 verify` });
  await user.click(button);
  expect(onSelect).toHaveBeenCalledExactlyOnceWith(T1);
});
