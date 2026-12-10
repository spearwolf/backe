import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { within } from '@testing-library/react';
import {
  type DecisionNode,
  type DecisionStand,
  type MergeNode,
  mergeNodeId,
  START_ID,
  type StartNode,
} from '../../app/loop-model.ts';
import { formatTime } from '../../lib/format.ts';
import { passRuns, run, scopeIssues, scopeState, T1, T2, T3 } from '../../test/loop-fixtures.ts';
import { showGraph } from '../../test/loop-graph.tsx';
import { registerLoopViewHarness, settle, view } from '../../test/loop-view.tsx';
import { testIssue, tid } from '../../test/state.ts';
import { m } from '../../views/loop.messages.ts';
import { TONES } from './loop-badges.tsx';

registerLoopViewHarness();

const node = (id: string) => {
  const el = document.querySelector(`[data-loop-node="${id}"]`);
  if (!(el instanceof HTMLElement)) throw new Error(`no node ${id}`);
  return el;
};
const runningIcon = (id: string) => node(id).querySelector('[data-running-icon]');

function stubReducedMotion(reduce: boolean) {
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({
      matches: reduce && query === '(prefers-reduced-motion: reduce)',
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    })),
  );
}

afterEach(() => vi.unstubAllGlobals());

test('a node shows id, title, stepper, slot, runtime, round and marks as icon and text', async () => {
  const issues = scopeIssues();
  issues[0] = testIssue(1, {
    title: 'Build the oven',
    state: 'blocked',
    props: {
      'backstube.workflow': 'default',
      'backstube.phase': 'build',
      'backstube.status': 'running',
      'backstube.round': 1,
    },
  });
  view({
    issues,
    state: scopeState({
      attention: [{ issue: T1, kind: 'escalated', reason: 'three rounds' }],
      queues: [
        {
          repo: 'webapp',
          target: 'main',
          paused: false,
          pending: [
            { id: 7, issue: T2, kind: 'issue' },
            { id: 8, issue: T1, kind: 'issue' },
          ],
        },
      ],
    }),
  });
  await settle();
  const n = node(T1);
  expect(within(n).getByText(T1)).toBeTruthy();
  expect(within(n).getByText('Build the oven')).toBeTruthy();

  const stepper = within(n).getByRole('list', { name: m.stepper });
  const phases = within(stepper).getAllByRole('listitem');
  expect(phases.map((p) => p.getAttribute('data-phase'))).toEqual(['spec', 'build']);
  expect(phases[0]?.getAttribute('data-state')).toBe('done');
  expect(within(phases[0] as HTMLElement).getByText(m.phaseDone)).toBeTruthy();
  expect(phases[1]?.getAttribute('data-state')).toBe('current');
  expect(
    within(phases[1] as HTMLElement).getByText(m.stepperMarks('build', [m.statusRunning])),
  ).toBeTruthy();

  expect(within(n).getByText('bs-w1')).toBeTruthy();
  // Lauf seit 09:55:12, die Uhr steht auf 10:00:12.
  expect(within(n).getByText(m.runtime('5 min'))).toBeTruthy();
  expect(within(n).getByText('r1/3')).toBeTruthy();

  const marks = within(n).getByRole('list', { name: m.colMarks });
  expect(within(marks).getByText(m.attentionEscalated)).toBeTruthy();
  expect(within(marks).getByText(m.markBlocked)).toBeTruthy();
  // Den Platz in der Merge-Queue zeigt im Graphen der Merge-Knoten (ui.md §2.18).
  expect(within(marks).queryByText(m.markQueued(2, 'webapp'))).toBeNull();
  // Jede Marke trägt ein Icon neben dem Text.
  for (const item of within(marks).getAllByRole('listitem')) {
    expect(item.querySelector('svg')).toBeTruthy();
  }

  // Ohne Workflow kein Stepper, ohne Lauf keine Laufzeit.
  expect(within(node(T2)).queryByRole('list', { name: m.stepper })).toBeNull();
  expect(within(node(T2)).queryByText(/running/)).toBeNull();
});

test('a node names its tone in icon and text and carries it for the colour', async () => {
  const issues = scopeIssues();
  issues[1] = testIssue(2, { title: 'Which flour?', assignee: 'spw', props: { kind: 'decision' } });
  issues[2] = testIssue(3, { title: 'Bake the bread', state: 'blocked', blocked_by: [T2] });
  view({
    issues,
    state: scopeState({
      attention: [{ issue: T3, kind: 'decision', reason: 'r', decision: T2 }],
    }),
  });
  await settle();
  const tone = (id: string) => node(id).querySelector('[data-tone-label]');
  expect(node(T1).getAttribute('data-tone')).toBe('working');
  expect(tone(T1)?.textContent).toBe(`${m.toneWorking} · ${m.phasePass('build', 1)}`);
  // Die Entscheidung selbst ist im Graphen ein eigener Knoten (ui.md §2.18), kein Issue-Knoten.
  expect(node(T3).getAttribute('data-tone')).toBe('waiting');
  expect(tone(T3)?.textContent).toBe(m.toneWaiting(T2));
  for (const id of [T1, T3]) expect(tone(id)?.querySelector('svg')).toBeTruthy();
});

test('the button of a node is described by its tone line and shows its focus ring inside', async () => {
  view({ issues: scopeIssues(), state: scopeState() });
  await settle();
  // Wer per Tab durch den Graphen geht, hört mit dem Namen auch den Ton.
  const button = within(node(T1)).getByRole('button', {
    description: `${m.toneWorking} · ${m.phasePass('build', 1)}`,
  });
  // Der Knoten schneidet über `overflow-hidden` ab, was außen liegt: Der Ring liegt innen.
  expect(button.className).toContain('focus-visible:after:ring-inset');
  // Ohne Ton keine Beschreibung.
  expect(within(node(T2)).getByRole('button').hasAttribute('aria-describedby')).toBe(false);
});

test('a node waiting on the triage says so in lilac, with the questions', async () => {
  const issues = scopeIssues();
  issues[1] = testIssue(2, {
    title: 'Rye?',
    assignee: 'bs-triage',
    type: 'decision',
    decision: { options: [] },
  });
  issues[2] = testIssue(3, { title: 'Bake the bread', state: 'blocked', blocked_by: [T2] });
  const slots = [...scopeState().slots, { handle: 'bs-triage', role: 'triage' as const }];
  view({ issues, state: scopeState({ slots }) });
  await settle();
  expect(node(T3).getAttribute('data-tone')).toBe('triage');
  const label = node(T3).querySelector('[data-tone-label]');
  expect(label?.textContent).toBe(m.toneTriage(T2));
  expect(label?.querySelector('svg')).toBeTruthy();
  expect(node(T3).className).toContain('border-l-brand');
});

test('a stalled node says so without an accent colour, the Backstube handles it itself', async () => {
  const issues = scopeIssues();
  issues[1] = testIssue(2, { state: 'in_progress', props: { 'backstube.status': 'stalled' } });
  view({
    issues,
    state: scopeState({ attention: [{ issue: T2, kind: 'stalled', reason: 'x' }] }),
  });
  await settle();
  expect(node(T2).getAttribute('data-tone')).toBe('stalled');
  const label = node(T2).querySelector('[data-tone-label]');
  expect(label?.textContent).toBe(m.attentionStalled);
  expect(label?.querySelector('svg')).toBeTruthy();
  // Bernstein heißt »du bist dran«, Lila »arbeitet«, Rot »gescheitert« (ui.md §2.13).
  expect(node(T2).className).not.toMatch(/attention|brand|destructive/);
});

test('a node in a running merge job says »working«, the step stands on the merge node', async () => {
  const running = {
    issue: T2,
    kind: 'issue' as const,
    step: 'verify',
    base_sha: 'abc1234',
    started_at: '2026-11-28T09:58:12Z',
  };
  view({
    issues: scopeIssues(),
    state: scopeState({
      queues: [{ repo: 'webapp', target: 'main', paused: false, running, pending: [] }],
    }),
  });
  await settle();
  expect(node(T2).getAttribute('data-tone')).toBe('working');
  expect(within(node(T2)).queryByRole('list', { name: m.colMarks })).toBeNull();
  expect(within(node(T2)).getByText(m.runtime('2 min'))).toBeTruthy();
});

test('a split issue shows the progress of its parts', async () => {
  view({
    issues: [
      ...scopeIssues(),
      testIssue(4, { parent: T2, state: 'done' }),
      testIssue(5, { parent: T2 }),
    ],
    state: scopeState(),
  });
  await settle();
  expect(within(node(T2)).getByText('1/2')).toBeTruthy();
});

test('the icon of a running phase moves', async () => {
  stubReducedMotion(false);
  view({ issues: scopeIssues(), state: scopeState() });
  await settle();
  expect(runningIcon(T1)?.getAttribute('data-motion')).toBe('on');
  expect(runningIcon(T1)?.getAttribute('class')).toContain('animate-spin');
});

test('prefers-reduced-motion stops the running icon', async () => {
  stubReducedMotion(true);
  view({ issues: scopeIssues(), state: scopeState() });
  await settle();
  expect(runningIcon(T1)?.getAttribute('data-motion')).toBe('off');
  expect(runningIcon(T1)?.getAttribute('class')).not.toContain('animate-spin');
});

test('a waiting phase has no moving icon', async () => {
  const issues = scopeIssues();
  issues[0] = testIssue(1, {
    props: {
      'backstube.workflow': 'default',
      'backstube.phase': 'build',
      'backstube.status': 'waiting',
    },
  });
  view({ issues, state: scopeState({ runs: [run('r1', T1, { status: 'waiting' })] }) });
  await settle();
  expect(runningIcon(T1)).toBeNull();
  expect(within(node(T1)).getByText(m.stepperMarks('build', [m.stepAsking]))).toBeTruthy();
});

/** Der Workflow des Screenshots, `build → review → merge`, mit `builds` Durchgängen. */
const passesState = (builds: number) =>
  scopeState({ workflows: { default: ['build', 'review', 'merge'] }, runs: passRuns(T1, builds) });
const phaseItems = (id: string) =>
  within(within(node(id)).getByRole('list', { name: m.stepper })).getAllByRole('listitem');
const marksOf = (id: string) =>
  phaseItems(id).map((li) => li.querySelector('[data-marks]')?.textContent);

test('renders one mark per pass', async () => {
  view({ issues: scopeIssues(), state: passesState(3) });
  await settle();
  // Zwei Builds fertig, der dritte läuft; zwei Reviews zurückgewiesen, das dritte steht aus.
  // `↩` mit Textselektor, sonst malt Chromium ein farbiges Emoji.
  const back = '↩\uFE0E';
  expect(marksOf(T1)).toEqual(['●●◐', `${back}${back}○`, '○']);
});

test('a phase cut for room ends in an ellipsis, the current one is never cut', async () => {
  view({ issues: scopeIssues(), state: passesState(3) });
  await settle();
  // Ohne Auslassungszeichen läse sich `build ●●✕` abgeschnitten als `build ●●`.
  for (const li of phaseItems(T1)) {
    const shown = li.querySelector('[data-marks]')?.closest('[aria-hidden="true"]');
    if (li.dataset.state === 'current') expect(li.className).toContain('shrink-0');
    else expect(shown?.className).toMatch(/(^|\s)truncate(\s|$)/);
  }
});

test('without a course a phase cut for room ends in an ellipsis too', async () => {
  view({ issues: scopeIssues(), state: scopeState({ runs: [] }) });
  await settle();
  const spec = phaseItems(T1).find((li) => li.dataset.phase === 'spec');
  expect(within(spec as HTMLElement).getByText('spec').className).toMatch(/(^|\s)truncate(\s|$)/);
});

test('from the fifth pass on a count', async () => {
  view({ issues: scopeIssues(), state: passesState(5) });
  await settle();
  expect(marksOf(T1)).toEqual(['5×◐', '5×○', '○']);
  // Auch gezählt bewegt sich das Zeichen der laufenden Phase.
  expect(runningIcon(T1)?.textContent).toBe('◐');
});

test('the tone line names phase and pass', async () => {
  view({ issues: scopeIssues(), state: passesState(3) });
  await settle();
  expect(node(T1).querySelector('[data-tone-label]')?.textContent).toBe(
    `${m.toneWorking} · ${m.phasePass('build', 3)}`,
  );
});

test('each phase has a sentence for screen readers', async () => {
  view({ issues: scopeIssues(), state: passesState(3) });
  await settle();
  const sentences = phaseItems(T1).map((li) => li.querySelector('.sr-only')?.textContent);
  expect(sentences).toEqual([
    m.stepperMarks('build', [m.statusDone, m.statusDone, m.statusRunning]),
    m.stepperMarks('review', [m.stepRejected, m.stepRejected, m.phaseTodo]),
    m.stepperMarks('merge', [m.phaseTodo]),
  ]);
  // Name und Zeichen sind für Hilfsmittel verborgen, sonst stünde die Phase doppelt da.
  for (const li of phaseItems(T1)) {
    expect(li.querySelector('[data-marks]')?.closest('[aria-hidden="true"]')).toBeTruthy();
  }
});

test('a settled prerequisite is faded with a dashed border', async () => {
  view({
    issues: [...scopeIssues(), testIssue(4, { state: 'done' })].map((i) =>
      i.id === T3 ? { ...i, depends_on: [T1, tid(4)] } : i,
    ),
    state: scopeState({ scope: [T1, T2, T3, tid(4)] }),
  });
  await settle();
  const faded = node(tid(4));
  expect(faded.getAttribute('data-faded')).toBe('true');
  expect(faded.className).toContain('border-dashed');
  expect(within(faded).getByText(m.statusDone)).toBeTruthy();
});

const settledAt = (minute: number) => new Date(Date.UTC(2026, 11, 10, 10, minute)).toISOString();
const shiftOf = (...issues: { id: string; settled_at?: string }[]) => ({
  id: 'u1',
  started_at: settledAt(0),
  issues: issues.map((i) => ({ seen_at: settledAt(0), ...i })),
});

test('a settled member shows outcome, number and time', async () => {
  view({
    issues: [
      ...scopeIssues(),
      testIssue(4, { state: 'done' }),
      testIssue(5, { state: 'cancelled' }),
      testIssue(6, { state: 'rejected' }),
    ],
    state: scopeState({
      shift: shiftOf(
        { id: tid(4), settled_at: settledAt(2) },
        { id: tid(5), settled_at: settledAt(3) },
        { id: tid(6), settled_at: settledAt(4) },
      ),
    }),
  });
  await settle();
  const done = node(tid(4));
  expect(within(done).getByText(m.statusDone)).toBeTruthy();
  expect(within(done).getByText(`#1 · ${formatTime(settledAt(2))}`)).toBeTruthy();
  expect(within(node(tid(5))).getByText(m.outcomeCancelled)).toBeTruthy();
  expect(within(node(tid(5))).getByText(`#2 · ${formatTime(settledAt(3))}`)).toBeTruthy();
  expect(within(node(tid(6))).getByText(m.outcomeRejected)).toBeTruthy();
});

test('a context prerequisite shows neither number nor time', async () => {
  view({
    issues: [...scopeIssues(), testIssue(7, { state: 'done' })].map((i) =>
      i.id === T3 ? { ...i, depends_on: [T1, tid(7)] } : i,
    ),
    state: scopeState({ shift: shiftOf({ id: T1 }, { id: T2 }, { id: T3 }) }),
  });
  await settle();
  const context = node(tid(7));
  expect(within(context).getByText(m.statusDone)).toBeTruthy();
  expect(context.querySelector('[data-settled-stamp]')).toBeNull();
});

// --- Kontrast der Töne (ui.md §2.13: WCAG AA in beiden Themes) --------------------------------

type Rgb = readonly [number, number, number];

/** OKLCH nach sRGB (0…1), wie der Browser die Tokens aus `styles.css` malt. */
function oklchToSrgb(l: number, c: number, h: number): Rgb {
  const a = c * Math.cos((h * Math.PI) / 180);
  const b = c * Math.sin((h * Math.PI) / 180);
  const l3 = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m3 = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s3 = (l - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const linear = [
    4.0767416621 * l3 - 3.3077115913 * m3 + 0.2309699292 * s3,
    -1.2684380046 * l3 + 2.6097574011 * m3 - 0.3413193965 * s3,
    -0.0041960863 * l3 - 0.7034186147 * m3 + 1.707614701 * s3,
  ];
  const gamma = (x: number) => (x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055);
  const [r, g, bl] = linear.map((x) => gamma(Math.min(1, Math.max(0, x))));
  return [r ?? 0, g ?? 0, bl ?? 0];
}

function luminance([r, g, b]: Rgb): number {
  const lin = (x: number) => (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function contrast(a: Rgb, b: Rgb): number {
  const [la, lb] = [luminance(a), luminance(b)];
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** Eine Fläche mit Deckkraft `alpha` über `under`, gemischt in sRGB wie im Browser. */
const over = (top: Rgb, under: Rgb, alpha: number): Rgb => [
  top[0] * alpha + under[0] * (1 - alpha),
  top[1] * alpha + under[1] * (1 - alpha),
  top[2] * alpha + under[2] * (1 - alpha),
];

// Vitest ersetzt CSS-Importe durch leere Texte, auch `?raw`; darum direkt von der Platte, relativ
// zur Wurzel des Repos, in der Vitest läuft (unter jsdom ist `import.meta.url` keine Datei).
const STYLES = readFileSync(join(process.cwd(), 'web/src/styles.css'), 'utf8');
const OKLCH_TOKEN = /--([\w-]+):\s*oklch\(([\d.]+) ([\d.]+) ([\d.]+)\)/g;
const VAR_TOKEN = /--([\w-]+):\s*var\(--([\w-]+)\)/g;

/** Die deckenden Farb-Tokens eines Theme-Blocks aus `styles.css`, `var()`-Verweise aufgelöst. */
function themeTokens(selector: string, base = new Map<string, Rgb>()): Map<string, Rgb> {
  const start = STYLES.indexOf(`${selector} {`);
  const block = STYLES.slice(start, STYLES.indexOf('}', start));
  const out = new Map(base);
  for (const [, name, l, c, h] of block.matchAll(OKLCH_TOKEN)) {
    out.set(name as string, oklchToSrgb(Number(l), Number(c), Number(h)));
  }
  for (const [, name, ref] of block.matchAll(VAR_TOKEN)) {
    const value = out.get(ref as string);
    if (value !== undefined) out.set(name as string, value);
  }
  return out;
}

const LIGHT = themeTokens(':root');
const THEMES = { light: LIGHT, dark: themeTokens('[data-theme="dark"]', LIGHT) };

const token = (t: Map<string, Rgb>, name: string): Rgb => {
  const value = t.get(name);
  if (value === undefined) throw new Error(`no token --${name}`);
  return value;
};

/** Hintergrund eines Knotens aus seinen Klassen; ohne eigene Fläche scheint die Ebene durch. */
function nodeBackground(cls: string, t: Map<string, Rgb>): Rgb {
  const pane = token(t, 'background');
  const tint = /(?:^|\s)bg-([a-z-]+)\/(\d+)(?=\s|$)/.exec(cls);
  if (tint !== null) return over(token(t, tint[1] ?? ''), pane, Number(tint[2]) / 100);
  const solid = /(?:^|\s)bg-([a-z-]+)(?=\s|$)/.exec(cls)?.[1];
  return solid === undefined ? pane : token(t, solid);
}

/** Texte unter AA (4,5:1) in beiden Themes, je mit dem Namen ihres Knotens. */
function belowAA(els: readonly HTMLElement[], nameOf: (el: HTMLElement) => string): string[] {
  const below: string[] = [];
  for (const el of els) {
    for (const [theme, t] of Object.entries(THEMES)) {
      const bg = nodeBackground(el.className, t);
      for (const name of textTokens(el, t)) {
        const ratio = contrast(token(t, name), bg);
        if (ratio < 4.5) below.push(`${nameOf(el)} ${theme} ${name} ${ratio.toFixed(2)}:1`);
      }
    }
  }
  return below;
}

/** Textfarben im Knoten: Vordergrund und Gedämpftes immer, dazu jede Farbklasse darin. */
function textTokens(el: HTMLElement, t: Map<string, Rgb>): string[] {
  const tone = /\[--tone:var\(--([\w-]+)\)\]/.exec(el.className)?.[1];
  const found = new Set(['card-foreground', 'muted-foreground']);
  for (const x of [el, ...el.querySelectorAll('[class]')]) {
    for (const [, name] of (x.getAttribute('class') ?? '').matchAll(/(?:^|\s)text-(\S+)/g)) {
      if (name === '(--tone)' && tone !== undefined) found.add(tone);
      else if (name !== undefined && t.has(name)) found.add(name);
    }
  }
  return [...found];
}

test('every text on a toned node keeps AA contrast in both themes', async () => {
  const issues = [
    ...scopeIssues(),
    testIssue(4, { state: 'blocked', blocked_by: [tid(5)] }),
    testIssue(5, { assignee: 'bs-triage', type: 'decision', decision: { options: [] } }),
    testIssue(6, { state: 'on_hold' }),
    testIssue(7, {
      props: {
        'backstube.workflow': 'default',
        'backstube.phase': 'spec',
        'backstube.status': 'failed',
      },
    }),
    testIssue(8, { state: 'in_progress', props: { 'backstube.status': 'stalled' } }),
  ];
  issues[1] = testIssue(2, { assignee: 'spw', props: { kind: 'decision' } });
  issues[2] = testIssue(3, { state: 'blocked', blocked_by: [T2] });
  view({
    issues,
    state: scopeState({
      scope: [T1, T2, T3, tid(4), tid(5), tid(6), tid(7), tid(8)],
      slots: [...scopeState().slots, { handle: 'bs-triage', role: 'triage' }],
      attention: [
        { issue: T3, kind: 'decision', reason: 'r', decision: T2 },
        { issue: tid(6), kind: 'on_hold', reason: 'r' },
        { issue: tid(8), kind: 'stalled', reason: 'r' },
      ],
    }),
  });
  await settle();

  const toned = [...document.querySelectorAll<HTMLElement>('[data-loop-node]')].filter(
    (el) => el.dataset.tone !== undefined && el.dataset.tone in TONES,
  );
  // Jeder Ton eines Issue-Knotens steht im Bild, auch ein neuer. Die Töne einer Entscheidung
  // trägt kein Issue-Knoten: Sie ist im Graphen ein eigener Knoten (ui.md §2.18).
  const own = Object.keys(TONES).filter((t) => t !== 'answer' && t !== 'decision');
  expect(new Set(toned.map((el) => el.dataset.tone))).toEqual(new Set(own));
  expect(belowAA(toned, (el) => el.dataset.tone ?? '')).toEqual([]);
});

/** Jeder Stand eines Merges und einer Entscheidung, vollständig dank `satisfies`. */
const MERGE_STATES = Object.keys({
  queued: 1,
  running: 1,
  merged: 1,
  conflict: 1,
  verify_failed: 1,
  push_rejected: 1,
  reverted: 1,
} satisfies Record<MergeNode['state'], 1>) as MergeNode['state'][];
const DONE_STANDS = { triaged: 1, invalid: 1, cancelled: 1, answered: 1 } as const;
const STANDS = Object.keys({
  triage: 1,
  vetoed: 1,
  pending: 1,
  escalated: 1,
  answer: 1,
  other: 1,
  ...DONE_STANDS,
} satisfies Record<DecisionStand, 1>) as DecisionStand[];

test('every text on a start, merge or decision node keeps AA contrast in both themes', async () => {
  const at = '2026-11-28T09:40:00Z';
  const merges = MERGE_STATES.map(
    (state): MergeNode => ({
      kind: 'merge',
      id: mergeNodeId(state),
      issue: state,
      state,
      position: 1,
      step: '3/5 verify',
      target: 'main',
      sha: 'abc1234def',
      at,
      attempts: 2,
    }),
  );
  const decisions = STANDS.map(
    (stand): DecisionNode => ({
      kind: 'decision',
      id: stand,
      title: 'Which flour?',
      question: true,
      stand,
      who: 'alice',
      chosen: 'b',
      since: at,
      at,
      faded: stand in DONE_STANDS,
    }),
  );
  const start: StartNode = { kind: 'start', id: START_ID, at, shift: 'u1', orders: ['sprint w50'] };
  await showGraph([start, ...merges, ...decisions]);
  const els = [
    ...document.querySelectorAll<HTMLElement>('[data-loop-start], [data-loop-merge], [data-stand]'),
  ];
  const name = (el: HTMLElement) => el.dataset.state ?? el.dataset.stand ?? 'start';
  // Jeder Stand steht im Bild, auch ein neuer.
  expect(new Set(els.map(name))).toEqual(new Set([...MERGE_STATES, ...STANDS, 'start']));
  expect(belowAA(els, name)).toEqual([]);
});
