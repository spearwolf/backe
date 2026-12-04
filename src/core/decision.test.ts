import { describe, expect, test } from 'vitest';
import { decisionView, triagedQuestions } from './decision.ts';
import type { Issue } from './schemas.ts';

const options = [
  { key: 'A', title: 'Round down per receipt', consequence: '4.99 € give 4 points.' },
  { key: 'B', title: 'Collect cents', consequence: 'Fair over many small purchases.' },
];

describe('decisionView: options from props (backe.md §2.25)', () => {
  test('decision.options and decision.recommended win over the body', () => {
    const view = decisionView(
      { 'decision.options': options, 'decision.recommended': 'B' },
      '1. **Something else**',
    );
    expect(view).toEqual({ options, recommended: 'B', source: 'props' });
  });

  test('a JSON string in decision.options counts like the list', () => {
    const view = decisionView({ 'decision.options': JSON.stringify(options) }, '');
    expect(view.options).toEqual(options);
    expect(view.recommended).toBeUndefined();
  });

  test('a recommended key that names no option is dropped', () => {
    const view = decisionView({ 'decision.options': options, 'decision.recommended': 'Z' }, '');
    expect(view.recommended).toBeUndefined();
  });

  test('invalid options fall back to the body', () => {
    for (const bad of [
      [options[0]],
      [options[0], { ...options[0] }],
      [options[0], { key: 'b c', title: 'x', consequence: '' }],
      [options[0], { key: 'B', title: '', consequence: '' }],
      'not json',
    ]) {
      const view = decisionView({ 'decision.options': bad }, '1. **Fallback**');
      expect(view.source).toBe('body');
      expect(view.options.map((o) => o.key)).toEqual(['1']);
    }
  });
});

describe('decisionView: options from the body', () => {
  test('numbered lines with a bold title, the rest of the line is the consequence', () => {
    const view = decisionView(
      undefined,
      '1. **Keep it** — nothing changes.\n2. **Drop it**: gone.',
    );
    expect(view.options).toEqual([
      { key: '1', title: 'Keep it', consequence: 'nothing changes.' },
      { key: '2', title: 'Drop it', consequence: 'gone.' },
    ]);
    expect(view.source).toBe('body');
  });

  test('bullets with a lettered bold title, as workers write them; the marked one is the proposal', () => {
    const body = [
      '**Optionen:**',
      '- **A — Pro Bon auf ganze Euro abrunden (Vorschlag):** 4,99 € geben 4 Punkte.',
      '- **B — Cent-Reste sammeln:** gerecht über viele kleine Einkäufe.',
      '- **C: Kaufmännisch runden** 4,50 € geben 5 Punkte.',
      '- **Geprüft:** nichts davon ist eine Option.',
    ].join('\n');
    const view = decisionView({}, body);
    expect(view.options).toEqual([
      { key: 'A', title: 'Pro Bon auf ganze Euro abrunden', consequence: '4,99 € geben 4 Punkte.' },
      { key: 'B', title: 'Cent-Reste sammeln', consequence: 'gerecht über viele kleine Einkäufe.' },
      { key: 'C', title: 'Kaufmännisch runden', consequence: '4,50 € geben 5 Punkte.' },
    ]);
    expect(view.recommended).toBe('A');
  });

  test('a proposal line names the recommended key', () => {
    const body = '- **A — One:** x\n- **B — Two:** y\n\n**Vorschlag:** B. Weniger Zustand.';
    expect(decisionView({}, body).recommended).toBe('B');
  });

  test('lines under Options: as the Backstube writes them', () => {
    const body =
      'Question: x\n\nOptions:\n- approve: create them.\n- cancel: split nothing.\n\nAnswer: y';
    expect(decisionView({}, body).options).toEqual([
      { key: 'approve', title: 'approve', consequence: 'create them.' },
      { key: 'cancel', title: 'cancel', consequence: 'split nothing.' },
    ]);
  });

  test('a key counts once, and a body without options has none', () => {
    expect(decisionView({}, '1. **A**\n1. **B**').options.map((o) => o.title)).toEqual(['A']);
    expect(decisionView({}, 'Just text.')).toEqual({ options: [], source: 'none' });
  });
});

describe('triagedQuestions (ui.md §2.18, backstube.md §2.10.3)', () => {
  const NOW = Date.parse('2026-12-04T12:00:00Z');
  const question = (id: string, over: Partial<Issue> = {}): Issue =>
    ({
      id,
      title: `Q ${id}`,
      state: 'done',
      created: '2026-12-04T10:00:00Z',
      props: {
        kind: 'question',
        'backstube.route': 'answered',
        'backstube.asked_by': 'bk-w',
        'decision.chosen': 'B',
      },
      ...over,
    }) as Issue;

  test('answered and invalid questions of the last seven days without veto, newest first', () => {
    const invalid = question('b', {
      state: 'rejected',
      created: '2026-12-04T11:00:00Z',
      props: { kind: 'question', 'backstube.route': 'invalid' },
    });
    const list = triagedQuestions(
      [
        question('a'),
        invalid,
        question('old', { created: '2026-11-27T11:59:59Z' }),
        question('vetoed', {
          props: { kind: 'question', 'backstube.route': 'answered', 'backstube.vetoed': true },
        }),
        question('open', { state: 'todo' }),
        question('escalated', {
          state: 'todo',
          props: { kind: 'decision', 'backstube.route': 'escalated' },
        }),
      ],
      NOW,
    );
    expect(list).toEqual([
      { id: 'b', title: 'Q b', route: 'invalid', created: '2026-12-04T11:00:00Z' },
      {
        id: 'a',
        title: 'Q a',
        route: 'answered',
        chosen: 'B',
        asked_by: 'bk-w',
        created: '2026-12-04T10:00:00Z',
      },
    ]);
  });

  test('the chosen option carries its title from decision.options', () => {
    const titled = question('t', {
      props: {
        kind: 'question',
        'backstube.route': 'answered',
        'decision.chosen': 'B',
        'decision.options': [
          { key: 'A', title: 'Round down', consequence: '' },
          { key: 'B', title: 'Collect cents', consequence: '' },
        ],
      },
    });
    expect(triagedQuestions([titled], NOW)[0]).toMatchObject({
      chosen: 'B',
      chosen_title: 'Collect cents',
    });
    // Ohne Titel in den Optionen bleibt es beim Schlüssel.
    expect(triagedQuestions([question('k')], NOW)[0]).not.toHaveProperty('chosen_title');
  });

  test('at most ten', () => {
    const many = Array.from({ length: 12 }, (_, n) => question(`n${n}`));
    expect(triagedQuestions(many, NOW)).toHaveLength(10);
  });
});
