import { act, cleanup, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { flush, ID, registerReadIssueViewHarness, served, view } from '../test/read-issue-view.tsx';
import { testConfig, testIssue, testPatch, tid } from '../test/state.ts';
import { WIDE_LAYOUT } from './IssueView.tsx';
import { m } from './issue.messages.ts';

// Das Markdown-Chunk testet die Markdown-Komponente selbst; hier zählt, was die Ansicht übergibt.
// Wie die echte Komponente per `memo` verpackt; `renders` zählt, wie oft ein Text neu gerendert wird.
const markdownRenders = vi.hoisted(() => ({ count: 0 }));
vi.mock('../markdown/index.tsx', async () => {
  const { memo } = await import('react');
  return {
    Markdown: memo(({ source }: { source: string }) => {
      markdownRenders.count++;
      return <div data-testid="markdown">{source}</div>;
    }),
  };
});

registerReadIssueViewHarness();

test('shows fields from the store', async () => {
  view(
    [
      testIssue(1, {
        title: 'Hauptsache',
        state: 'in_progress',
        assignee: 'ada',
        projects: ['web'],
        sprints: ['s1'],
        repos: ['core@main'],
        props: { prio: 'high', meta: { a: 1 } },
      }),
    ],
    {
      users: [{ handle: 'ada', name: 'Ada Lovelace', kind: 'human', admin: false }],
      config: testConfig({ props: { prio: { type: 'string', description: 'Wie dringend' } } }),
    },
  );
  await flush();
  // Kopf: ID zum Kopieren und Titel.
  const title = screen.getByRole('heading', { level: 1, name: 'Hauptsache' });
  const head = title.closest('header') as HTMLElement;
  expect(within(head).getByText(ID)).toBeTruthy();
  expect(within(head).getByRole('button', { name: m.copyId })).toBeTruthy();
  const fields = screen.getByText(m.fieldState).closest('dl') as HTMLElement;
  expect(within(fields).getByText('in_progress')).toBeTruthy();
  expect(within(fields).getByText('ada').getAttribute('title')).toBe('Ada Lovelace');
  expect(within(fields).getByText('web')).toBeTruthy();
  expect(within(fields).getByText('core')).toBeTruthy();
  expect(within(fields).getByText('main')).toBeTruthy();
  const props = screen.getByRole('region', { name: m.fieldProps });
  expect(within(props).getByText('prio')).toBeTruthy();
  expect(within(props).getByText('Wie dringend')).toBeTruthy();
  expect(within(props).getByText('{\n  "a": 1\n}', { normalizer: (t) => t })).toBeTruthy();
});

const NARROW_ORDER = [
  'fields',
  'decision',
  'description',
  'relations',
  'props',
  'attachments',
  'dependencies',
  'timeline',
];

/** Ein Issue, das jeden Teil füllt: Felder, Entscheidung, Beziehungen, Properties, Zeitleiste. */
async function fullIssue(opts: { canWrite?: boolean } = {}) {
  served.body = '1. **Roggen**\n2. **Weizen**';
  served.comments = [
    { file: 'a.md', author: 'spw', created: '2026-11-18T10:00:00Z', body: 'ein Kommentar' },
  ];
  view(
    [
      testIssue(1, {
        parent: tid(2),
        assignee: 'spw',
        props: { kind: 'decision', note: 'x' },
        depends_on: [tid(2)],
      }),
      testIssue(2),
    ],
    {},
    ID,
    opts,
  );
  await flush();
}

const domParts = () =>
  [...document.querySelectorAll<HTMLElement>('[data-part]')].map((el) => el.dataset.part);
const part = (name: string) => document.querySelector(`[data-part="${name}"]`) as HTMLElement;

/**
 * `matchMedia` für die Breite der Ansicht: `wide` gilt für die Breite ab 1024 px; `resize` meldet
 * einen Wechsel wie der Browser über `change`.
 */
function stubWidth(wide: boolean) {
  let matches = wide;
  const listeners = new Set<() => void>();
  vi.stubGlobal('matchMedia', (query: string) => ({
    media: query,
    get matches() {
      return query === WIDE_LAYOUT && matches;
    },
    addEventListener: (_: string, f: () => void) => listeners.add(f),
    removeEventListener: (_: string, f: () => void) => listeners.delete(f),
  }));
  return (next: boolean) =>
    act(() => {
      matches = next;
      for (const f of listeners) f();
    });
}

test('narrow, the DOM holds the parts in the order of the spec, so focus follows the picture', async () => {
  await fullIssue();
  // Schmal stehen die Teile untereinander (ui.md §2.9 »Aufbau«); Tab-Taste und Screenreader folgen
  // dem DOM, darum steht es selbst in dieser Reihenfolge, nicht nur das Bild per CSS `order`.
  expect(domParts()).toEqual(NARROW_ORDER);
  for (const el of document.querySelectorAll<HTMLElement>('[data-part]')) {
    expect(el.style.order).toBe('');
  }
  expect(within(part('fields')).getByText(m.fieldState)).toBeTruthy();
  expect(within(part('decision')).getByRole('region', { name: m.answerTitle })).toBeTruthy();
  expect(within(part('relations')).getByRole('region', { name: 'depends_on' })).toBeTruthy();
  expect(within(part('props')).getByRole('region', { name: m.fieldProps })).toBeTruthy();
  expect(within(part('description')).getByRole('region', { name: m.description })).toBeTruthy();
  expect(within(part('timeline')).getByRole('region', { name: m.timeline })).toBeTruthy();
});

test('from 1024 px the side column holds fields, decision, relations and properties, the main column the rest', async () => {
  stubWidth(true);
  await fullIssue();
  expect(domParts()).toEqual([
    'fields',
    'decision',
    'relations',
    'props',
    'description',
    'attachments',
    'dependencies',
    'timeline',
  ]);
  const column = (name: string) => part(name).dataset.column;
  for (const name of ['fields', 'decision', 'relations', 'props'])
    expect(column(name)).toBe('side');
  for (const name of ['description', 'attachments', 'dependencies', 'timeline']) {
    expect(column(name)).toBe('main');
  }
  expect(part('description').contains(screen.getByRole('heading', { level: 1 }))).toBe(false);
});

test('crossing 1024 px reorders the parts without remounting them: an open draft stays', async () => {
  const resize = stubWidth(false);
  await fullIssue({ canWrite: true });
  await userEvent.click(screen.getByRole('button', { name: m.editNamed(m.description) }));
  const draft = screen.getByRole('textbox', { name: m.description });
  await userEvent.type(draft, ' Entwurf');
  resize(true);
  expect(domParts()).not.toEqual(NARROW_ORDER);
  expect(screen.getByRole('textbox', { name: m.description })).toBe(draft);
  resize(false);
  expect(domParts()).toEqual(NARROW_ORDER);
  expect((draft as HTMLTextAreaElement).value).toContain(' Entwurf');
});

test('properties group by namespace, never cut, JSON formatted and foldable from three lines', async () => {
  const user = userEvent.setup();
  const options = [
    { key: 'a', title: 'A', consequence: 'Eins.' },
    { key: 'b', title: 'B', consequence: 'Zwei.' },
  ];
  const issues = [
    testIssue(1, {
      props: {
        prio: 'high',
        tags: [],
        'backstube.phase': 'build',
        'backstube.session': 'eine-sehr-lange-session-ohne-ende-und-ohne-leerzeichen',
        'decision.options': options,
      },
    }),
  ];
  view(issues);
  await flush();
  const props = screen.getByRole('region', { name: m.fieldProps });
  expect(props.querySelector('.truncate')).toBeNull();
  const groups = [...props.querySelectorAll('details[data-group]')] as HTMLDetailsElement[];
  expect(groups.map((g) => g.dataset.group)).toEqual(['backstube', 'decision']);
  // Ohne Punkt vorn und ohne Gruppe; in der Gruppe steht der Name ohne Namespace.
  expect(props.textContent?.indexOf('prio')).toBeLessThan(
    props.textContent?.indexOf('backstube') ?? 0,
  );
  const backstube = groups[0] as HTMLDetailsElement;
  expect(backstube.open).toBe(true);
  expect(within(backstube).getByText('phase')).toBeTruthy();
  expect(within(backstube).queryByText('backstube.phase')).toBeNull();
  expect(within(props).getByText('[]')).toBeTruthy();
  const text = JSON.stringify(options, null, 2);
  const folded = within(groups[1] as HTMLElement)
    .getByText(m.jsonLines(text.split('\n').length))
    .closest('details') as HTMLDetailsElement;
  expect(folded.open).toBe(false);

  // Eingeklappt bleibt eingeklappt, je Backlog.
  await user.click(within(backstube).getByText('backstube'));
  expect(backstube.open).toBe(false);
  cleanup();
  view(issues);
  await flush();
  const again = document.querySelector('details[data-group="backstube"]') as HTMLDetailsElement;
  expect(again.open).toBe(false);
});

test('shows the reason of the last transition and the body', async () => {
  served.lastReason = {
    file: 'c.md',
    author: 'spw',
    created: '2026-11-18T10:00:00Z',
    kind: 'transition',
    from: 'todo',
    to: 'blocked',
    body: 'wartet auf Freigabe',
  };
  served.body = 'Langer Text';
  view([testIssue(1, { state: 'blocked', blocked_by: [tid(2)] }), testIssue(2)]);
  await flush();
  const texts = screen.getAllByTestId('markdown').map((e) => e.textContent);
  expect(texts).toContain('wartet auf Freigabe');
  expect(texts).toContain('Langer Text');
});

test('hides a last reason that no longer matches the live state', async () => {
  served.lastReason = {
    file: 'c.md',
    author: 'spw',
    created: '2026-11-18T10:00:00Z',
    kind: 'transition',
    from: 'todo',
    to: 'blocked',
    body: 'wartet auf Freigabe',
  };
  const { store } = view([testIssue(1, { state: 'blocked', blocked_by: [tid(2)] }), testIssue(2)]);
  await flush();
  expect(screen.getAllByTestId('markdown').map((e) => e.textContent)).toContain(
    'wartet auf Freigabe',
  );
  act(() => {
    store.applyPatch(
      testPatch(2, { upsert: { issues: [testIssue(1, { state: 'in_progress' })] } }),
    );
  });
  await flush();
  expect(screen.queryAllByTestId('markdown').map((e) => e.textContent)).not.toContain(
    'wartet auf Freigabe',
  );
});

test('a patch to an unrelated issue does not render the description again', async () => {
  served.body = 'Langer Text';
  const { store } = view([testIssue(1), testIssue(2)]);
  await flush();
  expect(screen.getByText('Langer Text')).toBeTruthy();
  markdownRenders.count = 0;
  act(() => {
    store.applyPatch(testPatch(2, { upsert: { issues: [testIssue(2, { title: 'Anderes' })] } }));
  });
  await flush();
  expect(markdownRenders.count).toBe(0);
});

test('shows relations with states', async () => {
  view([
    testIssue(1, { depends_on: [tid(2), 'bk-gone'], parent: tid(3) }),
    testIssue(2, { state: 'done' }),
    testIssue(3),
    testIssue(4, { parent: ID, state: 'done' }),
    testIssue(5, { parent: ID }),
    testIssue(6, { depends_on: [ID] }),
  ]);
  await flush();
  const deps = screen.getByRole('region', { name: 'depends_on' });
  const link = within(deps).getByRole('link', { name: /Issue 2/ });
  expect(within(link).getByText('done')).toBeTruthy();
  expect(within(deps).getByText('bk-gone')).toBeTruthy();
  expect(within(deps).getByText(m.missing)).toBeTruthy();
  expect(screen.getByRole('region', { name: m.dependents })).toBeTruthy();
  expect(screen.getByText(m.progress(1, 2))).toBeTruthy();
  expect(screen.queryByRole('region', { name: 'blocked_by' })).toBeNull();
});

test('the parent path runs from the root to the direct parent', async () => {
  view([testIssue(1, { parent: tid(2) }), testIssue(2, { parent: tid(3) }), testIssue(3)]);
  await flush();
  const path = screen.getByRole('navigation', { name: m.parents });
  expect(
    within(path)
      .getAllByRole('link')
      .map((a) => a.textContent),
  ).toEqual([expect.stringContaining(tid(3)), expect.stringContaining(tid(2))]);
});

test('a related issue opens its tab', async () => {
  const { router } = view([testIssue(1, { depends_on: [tid(2)] }), testIssue(2)]);
  await flush();
  await userEvent.click(screen.getByRole('link', { name: /Issue 2/ }));
  expect(router.location.get().pathname).toBe(`/b/acme/issue/${tid(2)}`);
});

test('timeline lists comments and transitions in order', async () => {
  served.comments = [
    {
      file: 'a.md',
      author: 'ada',
      created: '2026-11-18T10:00:00Z',
      kind: 'transition',
      from: 'todo',
      to: 'in_progress',
      body: 'los geht es',
    },
    { file: 'b.md', author: 'spw', created: '2026-11-18T11:00:00Z', body: 'ein Kommentar' },
  ];
  view([testIssue(1)], {
    users: [{ handle: 'spw', name: 'Wolfger', kind: 'human', admin: true }],
  });
  await flush();
  const items = within(screen.getByRole('list', { name: m.timeline })).getAllByRole('listitem');
  expect(items).toHaveLength(2);
  expect(items[0]?.textContent).toContain('todo');
  expect(items[0]?.textContent).toContain('in_progress');
  expect(items[0]?.textContent).toContain('los geht es');
  expect(items[1]?.textContent).toContain('ein Kommentar');
  expect(
    within(items[1] as HTMLElement)
      .getByText('spw')
      .getAttribute('title'),
  ).toBe('Wolfger');
  expect(items[1]?.querySelector('time')?.getAttribute('datetime')).toBe('2026-11-18T11:00:00Z');
});
