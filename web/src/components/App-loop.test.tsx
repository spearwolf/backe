import { act, screen, within } from '@testing-library/react';
import { m as app } from '../app/app.messages.ts';
import { preload } from '../test/chunks.ts';
import { json, registerCreateHarness, setup } from '../test/create-issue.tsx';
import { loopState } from '../test/loop-view.tsx';
import { testIssue, testState, tid } from '../test/state.ts';
import { m } from '../views/loop.messages.ts';

registerCreateHarness();
preload(() => import('../views/LoopView.tsx'));

const loopTab = () => screen.queryByRole('tab', { name: app.tabLoop });

test('the Loop tab appears only once the loop exists', async () => {
  const { es } = await setup('/b/acme/backlog');
  expect(loopTab()).toBeNull();
  await act(async () => es?.emitEvent('loop', loopState()));
  expect(loopTab()).toBeTruthy();
  expect(loopTab()?.getAttribute('href')).toBe('/b/acme/loop');
});

test('the Loop tab opens the view as a lazy chunk', async () => {
  const { es, user } = await setup('/b/acme/backlog');
  await act(async () => es?.emitEvent('loop', loopState()));
  await user.click(loopTab() as HTMLElement);
  expect(await screen.findByRole('region', { name: m.statusLine })).toBeTruthy();
  expect(loopTab()?.getAttribute('aria-selected')).toBe('true');
  expect(window.location.pathname).toBe('/b/acme/loop');
});

test('opening the route directly shows the view once the loop state arrives', async () => {
  const { es } = await setup('/b/acme/loop');
  await act(async () => es?.emitEvent('loop', loopState()));
  expect(await screen.findByRole('region', { name: m.statusLine })).toBeTruthy();
});

test('opening the route without a loop shows the not-found page, not a blank one', async () => {
  await setup('/b/acme/loop');
  expect(screen.getByRole('heading', { name: app.notFound })).toBeTruthy();
  expect(loopTab()).toBeNull();
});

test('a direct visit asks GET /loop once and shows the view on 200', async () => {
  let asked = 0;
  await setup('/b/acme/loop', {
    answer: (call) => {
      if (call.url !== '/api/b/acme/loop') return undefined;
      asked++;
      return json(loopState());
    },
  });
  expect(await screen.findByRole('region', { name: m.statusLine })).toBeTruthy();
  expect(asked).toBe(1);
  expect(loopTab()).toBeTruthy();
});

test('switching the backlog closes the details and clears the journal filter', async () => {
  // Die Liste statt des Graphen: Dieser Test braucht den Graph-Chunk nicht.
  localStorage.setItem('backe-ui:acme:loop-view', 'list');
  localStorage.setItem('backe-ui:ops:loop-view', 'list');
  const backlog = (name: string, current: boolean) => ({
    name,
    current,
    can_write: true,
    user: 'spw',
    prefix: 'bk',
  });
  // Beide Backlogs haben ein Issue mit derselben ID im Bereich ihres Loops.
  const { user, sources } = await setup('/b/acme/loop', {
    answer: ({ url }) => {
      if (url === '/api/backlogs') {
        return json({ backlogs: [backlog('acme', true), backlog('ops', false)], lang: 'en' });
      }
      if (url === '/api/b/acme/loop' || url === '/api/b/ops/loop') {
        return json(loopState({ scope: [tid(1)] }));
      }
      if (url === '/api/b/ops/state') return json(testState([testIssue(1)]));
      return undefined;
    },
  });
  await user.click(await screen.findByRole('button', { name: tid(1) }));
  expect(screen.getByRole('region', { name: m.detailsOf(tid(1)) })).toBeTruthy();
  const filter = () =>
    within(screen.getByRole('region', { name: m.journal })).getByRole(
      'combobox',
    ) as HTMLSelectElement;
  expect(filter().value).toBe(tid(1));

  await act(async () => {
    window.history.pushState(null, '', '/b/ops/loop');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await act(async () => {
    const es = sources.all.filter((s) => !s.closed)[0];
    expect(es?.url).toBe('/api/b/ops/events');
    es?.emitOpen();
    es?.emitEvent('hello', { rev: 1, head: 'h1' });
    for (let i = 0; i < 10; i++) await Promise.resolve();
  });
  expect(await screen.findByRole('button', { name: tid(1) })).toBeTruthy();
  expect(screen.queryByRole('region', { name: m.detailsOf(tid(1)) })).toBeNull();
  expect(filter().value).toBe('');
});
