import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { m as app } from '../../app/app.messages.ts';
import { scopeIssues, scopeState, T1, T2, T3 } from '../../test/loop-fixtures.ts';
import { registerLoopViewHarness, settle, view } from '../../test/loop-view.tsx';
import { m } from '../../views/loop.messages.ts';

// Der Graph-Chunk kommt nie, wie nach einem Upgrade mit veralteten Hashes. `React.lazy` merkt
// sich die Ablehnung für immer; darum steht der Test in einer eigenen Datei.
vi.mock('./LoopGraph.tsx', () => Promise.reject(new Error('stale chunk')));

registerLoopViewHarness({ graph: false });

test('a graph chunk that fails to load shows one line; list, journal and status stay usable', async () => {
  // React meldet den abgefangenen Fehler auf der Konsole; hier ist er erwartet.
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const user = userEvent.setup();
    view({ state: scopeState(), issues: scopeIssues() });
    await settle();
    expect((await screen.findByRole('alert')).textContent).toBe(app.chunkFailed);
    expect(screen.getByRole('region', { name: m.statusLine })).toBeTruthy();
    expect(screen.getByRole('region', { name: m.journal })).toBeTruthy();

    await user.click(screen.getByRole('button', { name: m.viewList }));
    expect(screen.queryByRole('alert')).toBeNull();
    const rows = [...document.querySelectorAll('[data-loop-row]')].map((r) =>
      r.getAttribute('data-loop-row'),
    );
    expect(rows).toEqual([T1, T2, T3]);
    await user.click(
      within(document.querySelector(`[data-loop-row="${T2}"]`) as HTMLElement).getByRole('button', {
        name: T2,
      }),
    );
    expect(within(screen.getByRole('dialog')).getByText('Knead the dough')).toBeTruthy();
  } finally {
    logged.mockRestore();
  }
});
