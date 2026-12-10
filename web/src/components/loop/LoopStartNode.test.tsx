import { setLocale } from '@backe/i18n/locale.ts';
import { cleanup, within } from '@testing-library/react';
import { START_ID, type StartNode } from '../../app/loop-model.ts';
import { formatDate, formatTime } from '../../lib/format.ts';
import { showGraph } from '../../test/loop-graph.tsx';
import { registerLoopViewHarness } from '../../test/loop-view.tsx';

registerLoopViewHarness();
afterEach(() => setLocale('de'));

const AT = '2026-12-10T09:14:00Z';
const UUID = '3f9a1c2e-7b4d-4e1a-9c3b-2d5e6f708192';
const start: StartNode = {
  kind: 'start',
  id: START_ID,
  at: AT,
  shift: UUID,
  orders: ['sprint w50', 'issue bck-1a2b'],
};
const startNode = () => {
  const el = document.querySelector('[data-loop-start]');
  if (!(el instanceof HTMLElement)) throw new Error('no start node');
  return el;
};

test('shows the start time; title carries date, orders and uuid', async () => {
  await showGraph([start]);
  expect(within(startNode()).getByText(`Start ${formatTime(AT)}`)).toBeTruthy();
  const title = `${formatDate(AT)} · sprint w50, issue bck-1a2b · ${UUID}`;
  expect(startNode().getAttribute('title')).toBe(title);
  // Der Titel steht auch für Screenreader da; das Icon ist verborgen, der Text nennt den Start.
  expect(within(startNode()).getByText(title).className).toContain('sr-only');
  expect(startNode().querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
  // Der Start hat keinen Klick.
  expect(within(startNode()).queryByRole('button')).toBeNull();
  cleanup();

  setLocale('en');
  await showGraph([start]);
  expect(within(startNode()).getByText(`Start ${formatTime(AT)}`)).toBeTruthy();
  expect(startNode().getAttribute('title')).toBe(
    `${formatDate(AT)} · sprint w50, issue bck-1a2b · ${UUID}`,
  );
});
