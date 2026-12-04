import { describe, expect, test } from 'vitest';
import { setLocale } from '../i18n/locale.ts';
import { m } from './decision.messages.ts';
import { decisionAnswerOps, decisionView, triagedQuestions } from './decision.ts';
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

describe('decisionAnswerOps: one answer batch for CLI and UI (backe.md §2.25)', () => {
  const OPTIONS = [
    { key: 'A', title: 'Round down', consequence: '4.99 € give 4 points.' },
    { key: 'B', title: 'Collect cents', consequence: 'Fair for small purchases.' },
  ];
  const decision = (over: Partial<Issue> = {}): Issue =>
    ({
      id: 'bk-d1',
      title: 'Round?',
      state: 'todo',
      creator: 'bs-w1',
      created: '2026-12-04T08:00:00Z',
      props: { kind: 'decision', 'decision.options': OPTIONS },
      ...over,
    }) as Issue;

  test('an option writes comment, decision.chosen and done', () => {
    expect(decisionAnswerOps(decision(), '', { choice: 'B', reason: 'Brezeln' })).toEqual([
      {
        op: 'comment.add',
        id: 'bk-d1',
        body: `${m.answerComment('B · Collect cents')}\n\nBrezeln`,
      },
      { op: 'issue.edit', id: 'bk-d1', props: { 'decision.chosen': { from: null, to: 'B' } } },
      { op: 'issue.move', id: 'bk-d1', from: 'todo', to: 'done' },
    ]);
  });

  test('the comment names the option in the language of the caller', () => {
    setLocale('en');
    try {
      expect(decisionAnswerOps(decision(), '', { choice: 'A' })[0]).toMatchObject({
        body: 'Answer: A · Round down',
      });
    } finally {
      setLocale('de');
    }
    expect(decisionAnswerOps(decision(), '', { choice: 'A' })[0]).toMatchObject({
      body: 'Antwort: A · Round down',
    });
  });

  test('an option without its own title is named by its key', () => {
    // Entscheidungen der Backstube: `- <wert>: <Text>` unter `Options:` (backstube.md §2.10.1).
    const split = decision({
      creator: 'backstube',
      props: { kind: 'decision', 'backstube.asked_by': 'bk-w1' },
    });
    const body = 'Options:\n- approve: create the sub-issues.\n- cancel: split nothing.';
    expect(decisionAnswerOps(split, body, { choice: 'approve' })[0]).toMatchObject({
      body: m.answerComment('approve'),
    });
  });

  test('an own answer is the chosen value, but not on a decision of the Backstube', () => {
    expect(decisionAnswerOps(decision(), '', { own: ' Round half up ' })).toEqual([
      { op: 'comment.add', id: 'bk-d1', body: m.answerComment('Round half up') },
      {
        op: 'issue.edit',
        id: 'bk-d1',
        props: { 'decision.chosen': { from: null, to: 'Round half up' } },
      },
      { op: 'issue.move', id: 'bk-d1', from: 'todo', to: 'done' },
    ]);
    expect(() => decisionAnswerOps(decision({ creator: 'backstube' }), '', { own: 'x' })).toThrow(
      expect.objectContaining({ code: 'validation' }),
    );
  });

  test('a changed answer names the previous one as from', () => {
    const answered = decision({
      props: { kind: 'decision', 'decision.options': OPTIONS, 'decision.chosen': 'A' },
    });
    expect(decisionAnswerOps(answered, '', { choice: 'B' })[1]).toEqual({
      op: 'issue.edit',
      id: 'bk-d1',
      props: { 'decision.chosen': { from: 'A', to: 'B' } },
    });
  });

  test('an unknown option, a settled or no decision, and choice with own are refused', () => {
    const refused = (issue: Issue, input: { choice?: string; own?: string }) => {
      try {
        decisionAnswerOps(issue, '', input);
      } catch (e) {
        return (e as { code: string }).code;
      }
      return 'written';
    };
    expect(refused(decision(), { choice: 'C' })).toBe('validation');
    expect(refused(decision({ state: 'done' }), { choice: 'A' })).toBe('validation');
    expect(refused(decision({ state: 'cancelled' }), { choice: 'A' })).toBe('validation');
    expect(refused(decision({ props: { kind: 'task' } }), { choice: 'A' })).toBe('validation');
    expect(refused(decision(), { choice: 'A', own: 'x' })).toBe('usage');
    expect(refused(decision(), { own: '  ' })).toBe('usage');
    expect(refused(decision(), {})).toBe('usage');
  });

  test('a decision without options refuses an option with the hint on an own answer', () => {
    setLocale('en');
    try {
      const bare = decision({ props: { kind: 'decision' } });
      expect(() => decisionAnswerOps(bare, 'Text', { choice: 'A' })).toThrow(
        "Decision 'bk-d1' has no options; answer with --own <text>",
      );
    } finally {
      setLocale('de');
    }
  });

  test('an escalation of the Backstube without options takes continue, named by its key', () => {
    const legacy = decision({ creator: 'backstube', props: { kind: 'decision' } });
    const ops = decisionAnswerOps(legacy, 'Text', { choice: 'continue' });
    expect(ops[0]).toMatchObject({ body: m.answerComment('continue') });
    expect(ops[2]).toMatchObject({ to: 'done' });
  });

  test('in a strict backlog the answer walks the main line to done', () => {
    const ops = decisionAnswerOps(decision({ state: 'backlog' }), '', { choice: 'A' }, true);
    expect(ops.filter((o) => o.op === 'issue.move')).toEqual([
      { op: 'issue.move', id: 'bk-d1', from: 'backlog', to: 'todo' },
      { op: 'issue.move', id: 'bk-d1', from: 'todo', to: 'in_progress' },
      { op: 'issue.move', id: 'bk-d1', from: 'in_progress', to: 'review' },
      { op: 'issue.move', id: 'bk-d1', from: 'review', to: 'done' },
    ]);
  });
});
