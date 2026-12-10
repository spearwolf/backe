import { act, screen, within } from '@testing-library/react';
import { m as app } from '../app/app.messages.ts';
import { formatDate } from '../lib/format.ts';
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

test('a shift route asks for that shift and keeps the Loop tab selected', async () => {
  const id = '7b2d4e6f-1a3c-4b5d-8e6f-1a3c4b5d8e6f';
  const ended = {
    id,
    started_at: '2026-11-27T08:00:00Z',
    ended_at: '2026-11-27T17:30:00Z',
    issues: [],
  };
  const shifts = [
    { id: 'u-new', started_at: '2026-11-28T09:14:00Z', issues: 0, orders: [] },
    { id, started_at: ended.started_at, ended_at: ended.ended_at, issues: 0, orders: [] },
  ];
  const asked: string[] = [];
  await setup(`/b/acme/loop/${id}`, {
    answer: ({ url }) => {
      if (!url.startsWith('/api/b/acme/loop')) return undefined;
      asked.push(url);
      if (url === '/api/b/acme/loop') return json(loopState({ shifts }));
      if (url === `/api/b/acme/loop?shift=${id}`) return json(loopState({ shift: ended, shifts }));
      return json({ events: [] });
    },
  });
  expect(
    await screen.findByText(m.shiftEnded(formatDate(ended.started_at), formatDate(ended.ended_at))),
  ).toBeTruthy();
  // Die App läuft unter StrictMode, die den Effekt beim Einhängen doppelt ausführt; dass die
  // Ansicht je ID genau einmal fragt, prüft LoopView.test.tsx ohne StrictMode.
  expect(new Set(asked.filter((u) => u.includes('?shift=')))).toEqual(
    new Set([`/api/b/acme/loop?shift=${id}`]),
  );
  expect(loopTab()?.getAttribute('aria-selected')).toBe('true');
});

test('switching the backlog closes the quick view and clears the journal filter', async () => {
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
  expect(screen.getByRole('dialog')).toBeTruthy();
  const filter = () =>
    within(screen.getByRole('region', { name: m.journal, hidden: true })).getByRole('combobox', {
      hidden: true,
    }) as HTMLSelectElement;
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
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(filter().value).toBe('');
});
