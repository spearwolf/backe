import type { LoopState } from '@backe/loop/read-model-types.ts';
import { act, cleanup, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { mergeNodeId, START_ID } from '../../app/loop-model.ts';
import { run, scopeIssues, scopeState, T1, T2, T3 } from '../../test/loop-fixtures.ts';
import { entry, registerLoopViewHarness, settle, view } from '../../test/loop-view.tsx';
import { testIssue, tid } from '../../test/state.ts';
import { m as deps } from '../../views/deps.messages.ts';
import { m } from '../../views/loop.messages.ts';
import { READABLE_ZOOM } from '../deps/DepGraph.tsx';
import { layoutDeps } from '../deps/dep-layout.ts';
import { LOOP_DECISION_SIZE } from './LoopDecisionNode.tsx';
import { LOOP_MERGE_SIZE } from './LoopMergeNode.tsx';
import { LOOP_NODE_SIZE } from './LoopNode.tsx';
import { LOOP_START_SIZE } from './LoopStartNode.tsx';

vi.mock('../deps/dep-layout.ts', async (original) => {
  const mod = await original<typeof import('../deps/dep-layout.ts')>();
  return { ...mod, layoutDeps: vi.fn(mod.layoutDeps) };
});

registerLoopViewHarness();

const nodeIds = () =>
  [...document.querySelectorAll('[data-loop-node]')].map((el) => el.getAttribute('data-loop-node'));
const rowIds = () =>
  [...document.querySelectorAll('[data-loop-row]')].map((el) => el.getAttribute('data-loop-row'));
const nodeButton = (id: string) => {
  const el = document.querySelector(`[data-loop-node="${id}"] button`);
  if (!(el instanceof HTMLElement)) throw new Error(`no node ${id}`);
  return el;
};
const nodeEl = (id: string) => {
  const el = document.querySelector(`[data-loop-node="${id}"]`);
  if (!(el instanceof HTMLElement)) throw new Error(`no node ${id}`);
  return el;
};
const journal = () => screen.getByRole('region', { name: m.journal });
const journalIssues = () =>
  within(journal())
    .getAllByRole('row')
    .slice(1)
    .map((row) => within(row).queryAllByRole('link')[0]?.textContent);

async function show(opts: Parameters<typeof view>[0] = {}) {
  const v = view({ state: scopeState(), issues: scopeIssues(), ...opts });
  await settle();
  return v;
}

test('graph and list show the same issues of the scope', async () => {
  const user = userEvent.setup();
  await show();
  expect(nodeIds()).toEqual([T1, T2, T3]);
  await user.click(screen.getByRole('button', { name: m.viewList }));
  expect(rowIds()).toEqual([T1, T2, T3]);
  expect(document.querySelector('[data-loop-node]')).toBeNull();
});

test('the graph shares the dependency graph: edges, legend and controls', async () => {
  await show();
  const graph = screen.getByRole('application', { name: m.graphLabel });
  expect(within(graph).getByRole('button', { name: deps.fitView })).toBeTruthy();
  expect(screen.getByRole('list', { name: deps.legend })).toBeTruthy();
  expect(
    document.querySelector(`[data-id="${T1}>${T3}:depends_on"] path.react-flow__edge-path`),
  ).toBeTruthy();
  expect(document.querySelectorAll('.react-flow__edge')).toHaveLength(1);
});

test('a click on a node filters the journal and opens the quick view', async () => {
  const user = userEvent.setup();
  await show({ journal: [entry(1, { issue: T1 }), entry(2, { issue: T2 })] });
  expect(journalIssues()).toEqual([T2, T1]);
  await user.click(nodeButton(T2));
  expect(within(screen.getByRole('dialog')).getByText('Knead the dough')).toBeTruthy();
  expect(nodeEl(T2).getAttribute('aria-current')).toBe('true');
  expect(nodeEl(T1).getAttribute('aria-current')).toBeNull();
  expect(nodeButton(T2).hasAttribute('aria-pressed')).toBe(false);

  await user.click(screen.getByRole('button', { name: m.closeQuickView }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(journalIssues()).toEqual([T2]);
  expect(
    (within(journal()).getByRole('combobox', { name: m.journalFilter }) as HTMLSelectElement).value,
  ).toBe(T2);
});

test('graph or list stays per backlog after the view is rebuilt', async () => {
  const user = userEvent.setup();
  await show();
  await user.click(screen.getByRole('button', { name: m.viewList }));
  expect(localStorage.getItem('backe-ui:acme:loop-view')).toBe('list');
  cleanup();

  await show();
  expect(screen.getByRole('button', { name: m.viewList }).getAttribute('aria-pressed')).toBe(
    'true',
  );
  expect(rowIds()).toEqual([T1, T2, T3]);
  cleanup();

  // Ein anderes Backlog hat seinen eigenen Stand; ein kaputter Wert fällt auf den Graphen zurück.
  await show({ backlog: 'other' });
  expect(nodeIds()).toEqual([T1, T2, T3]);
  cleanup();
  localStorage.setItem('backe-ui:acme:loop-view', 'kaputt');
  await show();
  expect(nodeIds()).toEqual([T1, T2, T3]);
});

test('the order select and only-active narrow graph and list alike', async () => {
  const user = userEvent.setup();
  await show();
  await user.selectOptions(screen.getByRole('combobox', { name: m.order }), '1');
  expect(nodeIds()).toEqual([T2]);
  await user.selectOptions(screen.getByRole('combobox', { name: m.order }), '');
  expect(nodeIds()).toEqual([T1, T2, T3]);

  // Nur T1 läuft; T3 hängt an ihm und bleibt als direkter Nachbar.
  await user.click(screen.getByRole('checkbox', { name: m.activeOnly }));
  expect(nodeIds()).toEqual([T1, T3]);
  await user.click(screen.getByRole('button', { name: m.viewList }));
  expect(rowIds()).toEqual([T1, T3]);
});

test('an empty scope says so and loads no graph', async () => {
  await show({ state: scopeState({ scope: [], slots: [], runs: [] }) });
  expect(screen.getByText(m.emptyScope)).toBeTruthy();
  expect(document.querySelector('.react-flow')).toBeNull();
});

test('a new loop state updates the nodes live', async () => {
  const { apply } = await show();
  expect(nodeIds()).toEqual([T1, T2, T3]);
  apply(scopeState({ scope: [T2, T3], slots: [], runs: [] }));
  await settle();
  expect(nodeIds()).toEqual([T2, T3]);
});

test('a node whose content changes stands out, the others do not', async () => {
  const { apply } = await show();
  const live = (id: string) =>
    document.querySelector(`[data-loop-node="${id}"]`)?.getAttribute('data-live');
  expect(live(T2)).toBeNull();
  apply(
    scopeState({
      slots: [
        { handle: 'bs-w1', role: 'slot', issue: T1, phase: 'build', run: 'r1' },
        { handle: 'bs-rv', role: 'reviewer', issue: T2 },
      ],
    }),
  );
  await settle();
  expect(live(T2)).toBe('fresh');
  expect(
    within(document.querySelector(`[data-loop-node="${T2}"]`) as HTMLElement).getByText('bs-rv'),
  ).toBeTruthy();
  expect(live(T1)).toBeNull();
  expect(live(T3)).toBeNull();
});

const numbers = (s: string | undefined) =>
  [...(s ?? '').matchAll(/-?[\d.]+/g)].map((x) => Number(x[0]));
const viewport = () => {
  const el = document.querySelector('.react-flow__viewport') as HTMLElement | null;
  const [x = 0, y = 0, zoom = 0] = numbers(el?.style.transform);
  return { x, y, zoom };
};
const placed = (id: string) => {
  const el = document.querySelector(`.react-flow__node[data-id="${id}"]`) as HTMLElement | null;
  const [x = 0, y = 0] = numbers(el?.style.transform);
  return { x, y };
};
/** Acht Issues nebeneinander: Eingepasst wären sie unlesbar klein. */
const wide = Array.from({ length: 8 }, (_, i) => testIssue(i + 1));

test('the loop graph fills the main area instead of the fixed frame of the issue tab', async () => {
  await show();
  const frame = document.querySelector('.react-flow')?.parentElement;
  expect(frame?.className).toContain('h-[min(70vh,48rem)]');
  expect(frame?.className).not.toContain('h-96');
});

test('an unreadable graph centres the first issue with a running phase', async () => {
  await show({
    issues: wide,
    state: scopeState({
      scope: wide.map((i) => i.id),
      slots: [{ handle: 'bs-w1', role: 'slot', issue: tid(6), phase: 'build', run: 'r6' }],
      runs: [run('r6', tid(6))],
    }),
  });
  const { x, y, zoom } = viewport();
  expect(zoom).toBe(READABLE_ZOOM);
  const node = placed(tid(6));
  // Die Fläche ist in den Stubs 800 × 384 groß.
  expect(x + (node.x + LOOP_NODE_SIZE.width / 2) * zoom).toBeCloseTo(400);
  expect(y + (node.y + LOOP_NODE_SIZE.height / 2) * zoom).toBeCloseTo(192);
});

test('without a running phase the graph is fitted, whatever comes first in the scope', async () => {
  await show({
    issues: wide,
    state: scopeState({ scope: wide.map((i) => i.id), slots: [], runs: [] }),
  });
  expect(viewport().zoom).toBeLessThan(READABLE_ZOOM);
});

test('LoopGraph marks its frame for gliding nodes unless motion is reduced', async () => {
  await show();
  const frame = document.querySelector('.react-flow')?.parentElement;
  const classes = frame?.className.split(' ') ?? [];
  // Knoten gleiten nur nach einem neuen Layout bei gleicher Ansicht, nie zur Startansicht.
  expect(classes).toContain(
    'motion-safe:data-relayout:[&_.react-flow\\_\\_node]:[transition:transform_200ms]',
  );
  // Kanten folgen keinem Übergang: verborgen, solange die Knoten gleiten, danach eingeblendet. Zwei
  // gleiche Keyframes im Wechsel starten die Animation bei jedem neuen Layout neu.
  expect(classes).toContain(
    'motion-safe:data-[relayout=a]:[&_.react-flow\\_\\_edges]:animate-[loop-edges-a_320ms]',
  );
  expect(classes).toContain(
    'motion-safe:data-[relayout=b]:[&_.react-flow\\_\\_edges]:animate-[loop-edges-b_320ms]',
  );
  // Die Ansicht gleitet nur, solange sie einem Anker folgt, sonst hinkte sie dem Schwenken nach.
  expect(classes).toContain(
    'motion-safe:data-gliding:[&_.react-flow\\_\\_viewport]:[transition:transform_200ms]',
  );
  // Ohne `motion-safe:` gleitet und blendet nichts.
  expect(
    classes.filter((c) => /transition|animate/.test(c) && !c.startsWith('motion-safe:')),
  ).toEqual([]);
});

test('a new edge between the same nodes lays out again', async () => {
  const { store } = await show();
  vi.mocked(layoutDeps).mockClear();
  act(() => store.issues.upsert([testIssue(2, { title: 'Knead the dough', depends_on: [T1] })]));
  await settle();
  expect(nodeIds()).toEqual([T1, T2, T3]);
  expect(document.querySelector(`[data-id="${T1}>${T2}:depends_on"]`)).not.toBeNull();
  expect(layoutDeps).toHaveBeenCalledTimes(1);
  const frame = document.querySelector('.react-flow')?.parentElement as HTMLElement;
  expect(frame.dataset.relayout).toBe('a');
});

test('a growing loop graph keeps its view, a filter change sets the start view again', async () => {
  const user = userEvent.setup();
  const { apply } = await show({
    issues: wide,
    state: scopeState({ scope: wide.map((i) => i.id), slots: [], runs: [] }),
  });
  const fitted = viewport().zoom;
  expect(fitted).toBeLessThan(READABLE_ZOOM);

  // Neue Struktur mit laufender Phase: Eine Startansicht stellte tid(6) bei READABLE_ZOOM in die
  // Mitte; die Ansicht bleibt aber beim Zoom des Menschen. Gerechnet wird neu.
  vi.mocked(layoutDeps).mockClear();
  apply(
    scopeState({
      scope: wide.slice(0, 7).map((i) => i.id),
      slots: [{ handle: 'bs-w1', role: 'slot', issue: tid(6), phase: 'build', run: 'r6' }],
      runs: [run('r6', tid(6))],
    }),
  );
  await settle();
  expect(nodeIds()).toHaveLength(7);
  expect(layoutDeps).toHaveBeenCalledTimes(1);
  expect(viewport().zoom).toBe(fitted);
  const frame = document.querySelector('.react-flow')?.parentElement as HTMLElement;
  expect(frame.dataset.relayout).toBe('a');

  // »Nur aktiv« ist ein neuer Filter: Startansicht für den einen Knoten, ohne Gleiten der Knoten
  // und ohne Einblenden der Kanten.
  await user.click(screen.getByRole('checkbox', { name: m.activeOnly }));
  await settle();
  expect(nodeIds()).toEqual([tid(6)]);
  expect(viewport().zoom).toBeGreaterThanOrEqual(READABLE_ZOOM);
  expect(frame.dataset.relayout).toBeUndefined();
  expect(frame.dataset.gliding).toBeUndefined();
});

const SEEN = '2026-11-28T09:00:00Z';
const shiftOf = (id: string, members: { id: string; settled_at?: string }[]) => ({
  id,
  started_at: SEEN,
  issues: members.map((member) => ({ seen_at: SEEN, ...member })),
});

test('another order sets the start view again', async () => {
  const user = userEvent.setup();
  await show({
    issues: wide,
    state: scopeState({ scope: wide.map((i) => i.id), slots: [], runs: [] }),
  });
  const fitted = viewport().zoom;
  expect(fitted).toBeLessThan(READABLE_ZOOM);
  await user.selectOptions(screen.getByRole('combobox', { name: m.order }), '1');
  await settle();
  expect(nodeIds()).toEqual([tid(2)]);
  expect(viewport().zoom).toBeGreaterThanOrEqual(READABLE_ZOOM);
  expect(document.querySelector('.react-flow')?.parentElement?.dataset.relayout).toBeUndefined();
});

test('another shown shift sets the start view again', async () => {
  const all = wide.map((i) => ({ id: i.id }));
  const { apply } = await show({
    issues: wide,
    state: scopeState({ scope: [], slots: [], runs: [], shift: shiftOf('s1', all) }),
  });
  const fitted = viewport().zoom;
  expect(fitted).toBeLessThan(READABLE_ZOOM);
  // Der Live-Zustand öffnet eine neue Schicht mit zwei Mitgliedern: Startansicht für sie, nicht
  // der Zoom der alten.
  apply(scopeState({ scope: [], slots: [], runs: [], shift: shiftOf('s2', all.slice(0, 2)) }));
  await settle();
  expect(nodeIds()).toHaveLength(2);
  expect(viewport().zoom).toBeGreaterThan(fitted);
  expect(document.querySelector('.react-flow')?.parentElement?.dataset.relayout).toBeUndefined();
});

test('settling a member moves no node: same order, same places, no new layout, no glide', async () => {
  const T4 = tid(4);
  const members = (t2?: string) => [
    { id: T1 },
    { id: T2, ...(t2 === undefined ? {} : { settled_at: t2 }) },
    { id: T3 },
    { id: T4, settled_at: '2026-11-28T09:30:00Z' },
  ];
  const { apply, store } = await show({
    issues: [...scopeIssues(), testIssue(4, { state: 'done' })],
    state: scopeState({ shift: shiftOf('s1', members()) }),
  });
  const elements = () => [...document.querySelectorAll<HTMLElement>('.react-flow__node')];
  const before = elements();
  const places = before.map((el) => el.style.transform);
  const view = viewport();
  const frame = document.querySelector('.react-flow')?.parentElement as HTMLElement;
  const unchanged = () => {
    const now = elements();
    expect(now).toHaveLength(before.length);
    expect(now.every((el, i) => el === before[i])).toBe(true);
    expect(now.map((el) => el.style.transform)).toEqual(places);
    expect(viewport()).toEqual(view);
    expect(frame.dataset.gliding).toBeUndefined();
    expect(frame.dataset.relayout).toBeUndefined();
  };
  vi.mocked(layoutDeps).mockClear();

  // Erst meldet das Backlog »erledigt«, die Zeit kommt danach mit dem Zustand des Loops.
  act(() => store.issues.upsert([testIssue(2, { title: 'Knead the dough', state: 'done' })]));
  await settle();
  unchanged();
  apply(scopeState({ shift: shiftOf('s1', members('2026-11-28T09:59:00Z')) }));
  await settle();
  unchanged();
  expect(layoutDeps).not.toHaveBeenCalled();
  // Nur das Aussehen des Knotens ändert sich: Er trägt jetzt Nummer und Zeit.
  expect(nodeEl(T2).querySelector('[data-settled-stamp]')?.textContent).toContain('#2');
});

type Job = LoopState['merges'][number];
const job = (over: Partial<Job>): Job => ({
  id: 1,
  issue: T1,
  kind: 'issue',
  repo: 'webapp',
  target: 'main',
  status: 'pending',
  created_at: SEEN,
  updated_at: SEEN,
  ...over,
});
const queue = (over: Partial<LoopState['queues'][number]>): LoopState['queues'][number] => ({
  repo: 'webapp',
  target: 'main',
  paused: false,
  pending: [],
  ...over,
});
const flowNode = (id: string) =>
  document.querySelector(`.react-flow__node[data-id="${id}"]`) as HTMLElement | null;
const T4 = tid(4);
/** Schicht mit Issues, einer Entscheidung und einem Merge in der Queue: alle Knotenarten im Bild. */
const allKinds = (status: Job['status'] = 'pending') => ({
  issues: [
    ...scopeIssues(),
    testIssue(4, { title: 'Rye?', type: 'decision' as const, decision: { options: [] } }),
  ],
  state: scopeState({
    scope: [T1, T2, T3, T4],
    shift: shiftOf('s1', [{ id: T1 }, { id: T2 }, { id: T3 }, { id: T4 }]),
    merges: [job({ status, ...(status === 'merged' ? { new_sha: 'abc1234def' } : {}) })],
    queues: [queue({ pending: status === 'pending' ? [{ id: 1, issue: T1, kind: 'issue' }] : [] })],
  }),
});

test('passes the kinds to the flow graph', async () => {
  const { issues, state } = allKinds();
  const { apply } = await show({ issues, state });
  const sizes = [
    [START_ID, 'start', LOOP_START_SIZE],
    [mergeNodeId(T1), 'merge', LOOP_MERGE_SIZE],
    [T4, 'decision', LOOP_DECISION_SIZE],
    [T1, 'issue', LOOP_NODE_SIZE],
  ] as const;
  for (const [id, kind, size] of sizes) {
    const el = flowNode(id);
    expect(el?.classList.contains(`react-flow__node-${kind}`)).toBe(true);
    expect([el?.style.width, el?.style.height]).toEqual([`${size.width}px`, `${size.height}px`]);
  }
  const rendered = () => [
    document.querySelector('[data-loop-start]'),
    document.querySelector(`[data-loop-merge="${T1}"]`),
    document.querySelector(`[data-loop-node="${T4}"]`),
    document.querySelector(`[data-loop-node="${T1}"]`),
  ];
  const before = rendered();
  expect(before.every((el) => el !== null)).toBe(true);
  expect(before[2]?.getAttribute('data-stand')).toBe('other');

  // Dieselben Arten bei jedem Render: Bei unverändertem Graphen bleibt jedes Element dasselbe, und
  // das Layout rechnet nicht neu (es hängt an der Identität von `kinds`). Ein neuer Tick rendert
  // den Graphen neu, ohne ihn zu ändern.
  vi.mocked(layoutDeps).mockClear();
  apply({ ...state, instance: { ...state.instance, last_tick: '2026-11-28T10:00:10Z' } });
  await settle();
  for (const [i, el] of rendered().entries()) expect(el).toBe(before[i]);
  expect(layoutDeps).not.toHaveBeenCalled();
});

test('an issue node in the graph shows no queue or merge mark', async () => {
  const user = userEvent.setup();
  const running = {
    issue: T2,
    kind: 'issue' as const,
    step: 'verify',
    base_sha: null,
    started_at: SEEN,
  };
  await show({
    state: scopeState({
      merges: [job({ id: 1, issue: T2, status: 'running', step: 'verify' }), job({ id: 2 })],
      queues: [queue({ running, pending: [{ id: 2, issue: T1, kind: 'issue' }] })],
    }),
  });
  // Der Merge-Knoten zeigt Platz und Schritt (ui.md §2.18), das Issue nicht.
  for (const id of [T1, T2]) {
    expect(within(nodeEl(id)).queryByRole('list', { name: m.colMarks })).toBeNull();
  }
  expect(
    within(document.querySelector(`[data-loop-merge="${T1}"]`) as HTMLElement).getByText(
      m.mergeQueue(1),
    ),
  ).toBeTruthy();
  expect(
    within(document.querySelector(`[data-loop-merge="${T2}"]`) as HTMLElement).getByText(
      '3/5 verify',
    ),
  ).toBeTruthy();
  // Die Liste behält die Marken.
  await user.click(screen.getByRole('button', { name: m.viewList }));
  const row = (id: string) => document.querySelector(`[data-loop-row="${id}"]`) as HTMLElement;
  expect(within(row(T1)).getByText(m.markQueued(1, 'webapp'))).toBeTruthy();
  expect(within(row(T2)).getByText(m.markMerging('webapp', '3/5 verify'))).toBeTruthy();
});

test('a merge circle takes the depends_on edge of its issue', async () => {
  const issues = scopeIssues();
  issues[1] = testIssue(2, { title: 'Knead the dough', depends_on: [T1] });
  await show({ issues, state: scopeState({ merges: [job({ status: 'merged' })] }) });
  const edge = (id: string) => document.querySelector(`.react-flow__edge[data-id="${id}"]`);
  expect(edge(`${T1}>${mergeNodeId(T1)}:merge`)).not.toBeNull();
  expect(edge(`${mergeNodeId(T1)}>${T2}:depends_on`)).not.toBeNull();
  expect(edge(`${T1}>${T2}:depends_on`)).toBeNull();
});

const onScreen = (id: string) => {
  const v = viewport();
  const p = placed(id);
  return { x: v.x + p.x * v.zoom, y: v.y + p.y * v.zoom };
};

test.each<[string, string, LoopState]>([
  ['a merge circle', mergeNodeId(T2), scopeState({ merges: [job({ issue: T2 })] })],
  ['a decision', T4, scopeState({ scope: [T1, T2, T3, T4] })],
])('%s appearing lays out again and keeps the anchor in place', async (_, id, next) => {
  // Issue 2 wartet auf die Entscheidung: Kommt sie ins Bild, rückt es unter sie.
  const [first, , third] = scopeIssues();
  const issues = [
    first,
    testIssue(2, { title: 'Knead the dough', state: 'blocked', blocked_by: [T4] }),
    third,
    testIssue(4, { title: 'Rye?', type: 'decision' as const, decision: { options: [] } }),
  ].filter((i) => i !== undefined);
  const { apply } = await show({ issues, state: scopeState() });
  const ids = [T1, T2, T3];
  const before = ids.map(onScreen);
  const flowBefore = ids.map(placed);
  const { zoom } = viewport();
  // Anker ist der Knoten, dessen Mitte der Bildmitte (400, 192, die Fläche der Stubs) am nächsten
  // liegt, bei Gleichstand der erste nach ID; die Startansicht steht mittig, Gleichstand ist hier
  // die Regel, und Rundung macht ihn ungenau.
  const distance = ({ x, y }: { x: number; y: number }) =>
    Math.hypot(
      x + (LOOP_NODE_SIZE.width / 2) * zoom - 400,
      y + (LOOP_NODE_SIZE.height / 2) * zoom - 192,
    );
  const distances = before.map(distance);
  const nearest = Math.min(...distances);
  const anchor = ids[distances.findIndex((d) => d - nearest < 1e-3)] as string;
  const frame = document.querySelector('.react-flow')?.parentElement as HTMLElement;
  expect(frame.dataset.relayout).toBeUndefined();
  vi.mocked(layoutDeps).mockClear();

  apply(next);
  await settle();
  expect(flowNode(id)).not.toBeNull();
  expect(layoutDeps).toHaveBeenCalledTimes(1);
  expect(frame.dataset.relayout).toBe('a');
  // Das neue Layout hat den Anker verschoben, sonst prüfte das Stillstehen nichts.
  expect(placed(anchor)).not.toEqual(flowBefore[ids.indexOf(anchor)]);
  // Der Anker steht auf dem Bildschirm still.
  const was = before[ids.indexOf(anchor)] as { x: number; y: number };
  expect(onScreen(anchor).x).toBeCloseTo(was.x);
  expect(onScreen(anchor).y).toBeCloseTo(was.y);
});

test('a merge changing its state moves nothing: no new layout, no glide', async () => {
  const { issues, state } = allKinds('pending');
  const { apply } = await show({ issues, state });
  const elements = () => [...document.querySelectorAll<HTMLElement>('.react-flow__node')];
  const before = elements();
  const places = before.map((el) => el.style.transform);
  const frame = document.querySelector('.react-flow')?.parentElement as HTMLElement;
  vi.mocked(layoutDeps).mockClear();

  apply(allKinds('running').state);
  await settle();
  apply(allKinds('merged').state);
  await settle();
  expect(layoutDeps).not.toHaveBeenCalled();
  expect(elements()).toHaveLength(before.length);
  expect(elements().every((el, i) => el === before[i])).toBe(true);
  expect(elements().map((el) => el.style.transform)).toEqual(places);
  expect(frame.dataset.relayout).toBeUndefined();
  expect(document.querySelector(`[data-loop-merge="${T1}"]`)?.getAttribute('data-state')).toBe(
    'merged',
  );
});
