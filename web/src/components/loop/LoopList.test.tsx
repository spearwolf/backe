import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { formatTime } from '../../lib/format.ts';
import { scopeIssues, scopeState, T1, T2, T3 } from '../../test/loop-fixtures.ts';
import { entry, registerLoopViewHarness, settle, view } from '../../test/loop-view.tsx';
import { testIssue, tid } from '../../test/state.ts';
import { m } from '../../views/loop.messages.ts';

registerLoopViewHarness();

const rowIds = () =>
  [...document.querySelectorAll('[data-loop-row]')].map((el) => el.getAttribute('data-loop-row'));
const header = (name: string) => screen.getByRole('columnheader', { name });

async function showList(opts: Parameters<typeof view>[0] = {}) {
  localStorage.setItem('backe-ui:acme:loop-view', 'list');
  const v = view({ state: scopeState(), issues: scopeIssues(), ...opts });
  await settle();
  return v;
}

test('the list has id, title, phase, status, slot, round and marks', async () => {
  const issues = scopeIssues();
  issues[0] = testIssue(1, {
    title: 'Build the oven',
    state: 'blocked',
    props: {
      'backstube.workflow': 'default',
      'backstube.phase': 'build',
      'backstube.status': 'running',
      'backstube.round': 2,
    },
  });
  await showList({ issues });
  const table = screen.getByRole('table', { name: m.listLabel });
  expect(
    within(table)
      .getAllByRole('columnheader')
      .map((h) => h.textContent),
  ).toEqual([
    m.colId,
    m.colTitle,
    m.colPhase,
    m.colStatus,
    m.colSlot,
    m.colRound,
    m.colSettled,
    m.colMarks,
  ]);
  const row = document.querySelector(`[data-loop-row="${T1}"]`) as HTMLElement;
  const cells = within(row)
    .getAllByRole('cell')
    .map((c) => c.textContent);
  expect(cells.slice(0, 7)).toEqual([
    T1,
    'Build the oven',
    'build',
    m.statusRunning,
    'bs-w1',
    'r2/3',
    '',
  ]);
  expect(cells[7]).toContain(m.markBlocked);
});

test('a column header sorts the list, a second click reverses it', async () => {
  const user = userEvent.setup();
  await showList();
  expect(rowIds()).toEqual([T1, T2, T3]);
  expect(header(m.colTitle).getAttribute('aria-sort')).toBe('none');

  await user.click(within(header(m.colTitle)).getByRole('button'));
  // Bake, Build, Knead
  expect(rowIds()).toEqual([T3, T1, T2]);
  expect(header(m.colTitle).getAttribute('aria-sort')).toBe('ascending');

  await user.click(within(header(m.colTitle)).getByRole('button'));
  expect(rowIds()).toEqual([T2, T1, T3]);
  expect(header(m.colTitle).getAttribute('aria-sort')).toBe('descending');

  // Eine andere Spalte beginnt wieder aufsteigend; Zeilen ohne Wert stehen hinten.
  await user.click(within(header(m.colSlot)).getByRole('button'));
  expect(rowIds()).toEqual([T1, T2, T3]);
  expect(header(m.colSlot).getAttribute('aria-sort')).toBe('ascending');
  expect(header(m.colTitle).getAttribute('aria-sort')).toBe('none');
});

test('a click on a row filters the journal and opens the quick view', async () => {
  const user = userEvent.setup();
  await showList({ journal: [entry(1, { issue: T1 }), entry(2, { issue: T3 })] });
  await user.click(
    within(document.querySelector(`[data-loop-row="${T3}"]`) as HTMLElement).getByRole('button', {
      name: T3,
    }),
  );
  expect(within(screen.getByRole('dialog')).getByText('Bake the bread')).toBeTruthy();
  // Der offene Dialog verbirgt den Rest vor Hilfsmitteln.
  const journal = screen.getByRole('region', { name: m.journal, hidden: true });
  expect((within(journal).getByRole('combobox', { hidden: true }) as HTMLSelectElement).value).toBe(
    T3,
  );
  const row = (id: string) => document.querySelector(`[data-loop-row="${id}"]`) as HTMLElement;
  expect(row(T3).getAttribute('aria-current')).toBe('true');
  expect(row(T1).getAttribute('aria-current')).toBeNull();
  expect(screen.getByRole('button', { name: T3, hidden: true }).hasAttribute('aria-pressed')).toBe(
    false,
  );
  // Die Auswahl zeigt sich nicht nur in Farbe, und nicht wie eine frisch geänderte Zeile.
  expect(row(T3).querySelector('[data-selected-mark]')).toBeTruthy();
  expect(row(T1).querySelector('[data-selected-mark]')).toBeNull();
  expect(row(T3).className).not.toContain('bg-accent');
});

test('the list names how many issues it leaves out', async () => {
  const many = Array.from({ length: 152 }, (_, i) => testIssue(i + 1));
  await showList({
    issues: many,
    state: scopeState({ scope: many.map((i) => i.id), slots: [], runs: [] }),
  });
  expect(rowIds()).toHaveLength(150);
  expect(screen.getByText(m.moreIssues(2))).toBeTruthy();
});

test('the list has a sortable column for settled', async () => {
  const user = userEvent.setup();
  const at = (n: number) => new Date(Date.UTC(2026, 11, 10, 10, n)).toISOString();
  await showList({
    issues: [...scopeIssues(), testIssue(4, { state: 'done' }), testIssue(5, { state: 'done' })],
    state: scopeState({
      shift: {
        id: 'u1',
        started_at: at(0),
        issues: [
          { id: tid(4), seen_at: at(0), settled_at: at(5) },
          { id: tid(5), seen_at: at(0), settled_at: at(2) },
        ],
      },
    }),
  });
  const cell = (id: string) =>
    document.querySelector(`[data-loop-row="${id}"] td:nth-child(7)`)?.textContent;
  expect(cell(tid(5))).toBe(`#1 · ${formatTime(at(2))}`);
  expect(cell(tid(4))).toBe(`#2 · ${formatTime(at(5))}`);
  await user.click(within(header(m.colSettled)).getByRole('button'));
  expect(header(m.colSettled).getAttribute('aria-sort')).toBe('ascending');
  expect(rowIds().slice(0, 2)).toEqual([tid(5), tid(4)]);
});
