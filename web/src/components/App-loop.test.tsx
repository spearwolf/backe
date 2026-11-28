import { act, screen } from '@testing-library/react';
import { m as app } from '../app/app.messages.ts';
import { preload } from '../test/chunks.ts';
import { json, registerCreateHarness, setup } from '../test/create-issue.tsx';
import { loopState } from '../test/loop-view.tsx';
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
