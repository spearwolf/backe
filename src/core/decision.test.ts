import { describe, expect, test } from 'vitest';
import { setLocale } from '../i18n/locale.ts';
import { m } from './decision.messages.ts';
import {
  decisionAnswerOp,
  decisionView,
  isLegacyDecision,
  isTriageAnswered,
  legacyDecisionAnswerOps,
  legacyDecisionView,
  openDecisionView,
  questionnaire,
  requireOpenDecisionView,
  triagedQuestions,
} from './decision.ts';
import type { Issue } from './schemas.ts';

const options = [
  { key: 'A', title: 'Round down per receipt', consequence: '4.99 € give 4 points.' },
  { key: 'B', title: 'Collect cents', consequence: 'Fair over many small purchases.' },
];

describe('legacyDecisionView: options from props of a decision without type (backe.md §2.25)', () => {
  test('decision.options and decision.recommended win over the body', () => {
    const view = legacyDecisionView(
      { 'decision.options': options, 'decision.recommended': 'B' },
      '1. **Something else**',
    );
    expect(view).toEqual({ options, recommended: 'B' });
  });

  test('a JSON string in decision.options counts like the list', () => {
    const view = legacyDecisionView({ 'decision.options': JSON.stringify(options) }, '');
    expect(view.options).toEqual(options);
    expect(view.recommended).toBeUndefined();
  });

  test('a recommended key that names no option is dropped', () => {
    const view = legacyDecisionView(
      { 'decision.options': options, 'decision.recommended': 'Z' },
      '',
    );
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
      const view = legacyDecisionView({ 'decision.options': bad }, '1. **Fallback**');
      expect(view.options.map((o) => o.key)).toEqual(['1']);
    }
  });
});

describe('legacyDecisionView: options written in the body', () => {
  test('numbered lines with a bold title, the rest of the line is the consequence', () => {
    const view = legacyDecisionView(
      undefined,
      '1. **Keep it** — nothing changes.\n2. **Drop it**: gone.',
    );
    expect(view).toEqual({
      options: [
        { key: '1', title: 'Keep it', consequence: 'nothing changes.' },
        { key: '2', title: 'Drop it', consequence: 'gone.' },
      ],
    });
  });

  test('bullets with a lettered bold title, as workers write them; the marked one is the proposal', () => {
    const body = [
      '**Optionen:**',
      '- **A — Pro Bon auf ganze Euro abrunden (Vorschlag):** 4,99 € geben 4 Punkte.',
      '- **B — Cent-Reste sammeln:** gerecht über viele kleine Einkäufe.',
      '- **C: Kaufmännisch runden** 4,50 € geben 5 Punkte.',
      '- **Geprüft:** nichts davon ist eine Option.',
    ].join('\n');
    const view = legacyDecisionView(undefined, body);
    expect(view.options).toEqual([
      { key: 'A', title: 'Pro Bon auf ganze Euro abrunden', consequence: '4,99 € geben 4 Punkte.' },
      { key: 'B', title: 'Cent-Reste sammeln', consequence: 'gerecht über viele kleine Einkäufe.' },
      { key: 'C', title: 'Kaufmännisch runden', consequence: '4,50 € geben 5 Punkte.' },
    ]);
    expect(view.recommended).toBe('A');
  });

  test('a proposal line names the recommended key', () => {
    const body = '- **A — One:** x\n- **B — Two:** y\n\n**Vorschlag:** B. Weniger Zustand.';
    expect(legacyDecisionView(undefined, body).recommended).toBe('B');
  });

  test('lines under Options: as the Backstube writes them', () => {
    const body =
      'Question: x\n\nOptions:\n- approve: create them.\n- cancel: split nothing.\n\nAnswer: y';
    expect(legacyDecisionView(undefined, body).options).toEqual([
      { key: 'approve', title: 'approve', consequence: 'create them.' },
      { key: 'cancel', title: 'cancel', consequence: 'split nothing.' },
    ]);
  });

  test('a key counts once, and a body without options has none', () => {
    expect(legacyDecisionView(undefined, '1. **A**\n1. **B**').options.map((o) => o.title)).toEqual(
      ['A'],
    );
    expect(legacyDecisionView(undefined, 'Just text.')).toEqual({ options: [] });
  });
});

describe('triagedQuestions (ui.md §2.18, backstube.md §2.10.3, rueckfragen.md §2.11.4)', () => {
  const NOW = Date.parse('2026-12-04T12:00:00Z');
  const keyed = [
    { key: 'A', title: 'A', consequence: '' },
    { key: 'B', title: 'B', consequence: '' },
  ];
  const question = (id: string, over: Partial<Issue> = {}): Issue =>
    ({
      id,
      title: `Q ${id}`,
      state: 'done',
      created: '2026-12-04T10:00:00Z',
      type: 'decision',
      decision: { options: keyed },
      answer: { chosen: 'B', by: 'bs-triage', at: '2026-12-04T10:05:00Z' },
      props: { 'backstube.route': 'answered', 'backstube.asked_by': 'bk-w' },
      ...over,
    }) as Issue;

  test('answered and invalid questions of the last seven days without veto, newest first', () => {
    const invalid = question('b', {
      state: 'rejected',
      created: '2026-12-04T11:00:00Z',
      answer: undefined,
      props: { 'backstube.route': 'invalid' },
    });
    const list = triagedQuestions(
      [
        question('a'),
        invalid,
        question('old', { created: '2026-11-27T11:59:59Z' }),
        question('vetoed', {
          state: 'todo',
          answer: undefined,
          props: { 'backstube.route': 'escalated', 'backstube.vetoed': true },
        }),
        question('open', { state: 'todo', answer: undefined }),
        question('escalated', {
          state: 'todo',
          answer: undefined,
          props: { 'backstube.route': 'escalated' },
        }),
        // Ohne Typ keine Frage, auch nicht mit `props.kind` (rueckfragen.md §2.11.4).
        question('untyped', {
          type: undefined,
          decision: undefined,
          answer: undefined,
          props: { kind: 'question', 'backstube.route': 'answered', 'decision.chosen': 'B' },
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

  test('the chosen option carries its title from decision.options, a multiple choice the list', () => {
    const decision = {
      options: [
        { key: 'A', title: 'Round down', consequence: '' },
        { key: 'B', title: 'Collect cents', consequence: '' },
      ],
    };
    expect(triagedQuestions([question('t', { decision })], NOW)[0]).toMatchObject({
      chosen: 'B',
      chosen_title: 'Collect cents',
    });
    const both = question('m', {
      decision: { ...decision, multi: true },
      answer: { chosen: ['A', 'B'], by: 'bs-triage', at: '2026-12-04T10:05:00Z' },
    });
    expect(triagedQuestions([both], NOW)[0]).toMatchObject({
      chosen: ['A', 'B'],
      chosen_title: ['Round down', 'Collect cents'],
    });
    // Gleicht der Titel dem Schlüssel, bleibt es beim Schlüssel.
    expect(triagedQuestions([question('k')], NOW)[0]).not.toHaveProperty('chosen_title');
    // Eine eigene Antwort hat keine Option; sie steht selbst als Antwort da.
    const own = question('o', {
      answer: { own: 'Both, by weight', by: 'bs-triage', at: '2026-12-04T10:05:00Z' },
    });
    expect(triagedQuestions([own], NOW)[0]).toMatchObject({ own: 'Both, by weight' });
    expect(triagedQuestions([own], NOW)[0]).not.toHaveProperty('chosen');
  });

  test('at most ten', () => {
    const many = Array.from({ length: 12 }, (_, n) => question(`n${n}`));
    expect(triagedQuestions(many, NOW)).toHaveLength(10);
  });
});

describe('legacyDecisionAnswerOps: the answer batch of a decision without type (backe.md §2.25)', () => {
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
    expect(legacyDecisionAnswerOps(decision(), '', { choice: 'B', reason: 'Brezeln' })).toEqual([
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
      expect(legacyDecisionAnswerOps(decision(), '', { choice: 'A' })[0]).toMatchObject({
        body: 'Answer: A · Round down',
      });
    } finally {
      setLocale('de');
    }
    expect(legacyDecisionAnswerOps(decision(), '', { choice: 'A' })[0]).toMatchObject({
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
    expect(legacyDecisionAnswerOps(split, body, { choice: 'approve' })[0]).toMatchObject({
      body: m.answerComment('approve'),
    });
  });

  test('an own answer is the chosen value, but not on a decision of the Backstube', () => {
    expect(legacyDecisionAnswerOps(decision(), '', { own: ' Round half up ' })).toEqual([
      { op: 'comment.add', id: 'bk-d1', body: m.answerComment('Round half up') },
      {
        op: 'issue.edit',
        id: 'bk-d1',
        props: { 'decision.chosen': { from: null, to: 'Round half up' } },
      },
      { op: 'issue.move', id: 'bk-d1', from: 'todo', to: 'done' },
    ]);
    expect(() =>
      legacyDecisionAnswerOps(decision({ creator: 'backstube' }), '', { own: 'x' }),
    ).toThrow(expect.objectContaining({ code: 'validation' }));
  });

  test('a changed answer names the previous one as from', () => {
    const answered = decision({
      props: { kind: 'decision', 'decision.options': OPTIONS, 'decision.chosen': 'A' },
    });
    expect(legacyDecisionAnswerOps(answered, '', { choice: 'B' })[1]).toEqual({
      op: 'issue.edit',
      id: 'bk-d1',
      props: { 'decision.chosen': { from: 'A', to: 'B' } },
    });
  });

  test('an unknown option, a settled or no decision, and choice with own are refused', () => {
    const refused = (issue: Issue, input: { choice?: string; own?: string }) => {
      try {
        legacyDecisionAnswerOps(issue, '', input);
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
      expect(() => legacyDecisionAnswerOps(bare, 'Text', { choice: 'A' })).toThrow(
        "Decision 'bk-d1' has no options; answer with --own <text>",
      );
    } finally {
      setLocale('de');
    }
  });

  test('an escalation of the Backstube without options takes continue, named by its key', () => {
    const legacy = decision({ creator: 'backstube', props: { kind: 'decision' } });
    const ops = legacyDecisionAnswerOps(legacy, 'Text', { choice: 'continue' });
    expect(ops[0]).toMatchObject({ body: m.answerComment('continue') });
    expect(ops[2]).toMatchObject({ to: 'done' });
  });

  test('in a strict backlog the answer walks the main line to done', () => {
    const ops = legacyDecisionAnswerOps(decision({ state: 'backlog' }), '', { choice: 'A' }, true);
    expect(ops.filter((o) => o.op === 'issue.move')).toEqual([
      { op: 'issue.move', id: 'bk-d1', from: 'backlog', to: 'todo' },
      { op: 'issue.move', id: 'bk-d1', from: 'todo', to: 'in_progress' },
      { op: 'issue.move', id: 'bk-d1', from: 'in_progress', to: 'review' },
      { op: 'issue.move', id: 'bk-d1', from: 'review', to: 'done' },
    ]);
  });
});

const TYPED_OPTIONS = [
  { key: 'a', title: 'Alpha', consequence: 'First.' },
  { key: 'b', title: 'Beta', consequence: '' },
  { key: 'c', title: 'Gamma', consequence: 'Third.' },
];

const typed = (over: Partial<Issue> = {}): Issue =>
  ({
    id: 'bk-q1',
    title: 'Which?',
    state: 'todo',
    creator: 'spw',
    created: '2026-12-08T08:00:00Z',
    type: 'decision',
    decision: { options: TYPED_OPTIONS, recommended: 'b' },
    ...over,
  }) as Issue;

describe('decisionView: options of a typed decision (rueckfragen.md §2.11.1)', () => {
  test('options and recommended come from the field decision', () => {
    expect(decisionView(typed())).toEqual({ options: TYPED_OPTIONS, recommended: 'b' });
  });

  test('without the field there are no options, the body does not count', () => {
    expect(decisionView({})).toEqual({ options: [] });
  });
});

describe('decisionAnswerOp: one issue.decide per answer (rueckfragen.md §2.11.3, §2.8)', () => {
  test('a single option is the chosen key, reason stands in the operation, at is set by the Write', () => {
    expect(decisionAnswerOp(typed(), { choice: ['b'], reason: ' Fair ' })).toEqual({
      op: 'issue.decide',
      id: 'bk-q1',
      answer: { chosen: 'b', reason: 'Fair' },
    });
  });

  test('a multi decision takes a list in option order', () => {
    const multi = typed({ decision: { options: TYPED_OPTIONS, multi: true } });
    expect(decisionAnswerOp(multi, { choice: ['c', 'a'] })).toEqual({
      op: 'issue.decide',
      id: 'bk-q1',
      answer: { chosen: ['a', 'c'] },
    });
    expect(decisionAnswerOp(multi, { choice: ['b'] }).answer.chosen).toEqual(['b']);
  });

  test('a repeated option is refused, with and without multi', () => {
    const multi = typed({ decision: { options: TYPED_OPTIONS, multi: true } });
    for (const issue of [typed(), multi]) {
      expect(() => decisionAnswerOp(issue, { choice: ['a', 'c', 'a'] })).toThrow(
        expect.objectContaining({ code: 'validation', message: m.decisionRepeatedOption('a') }),
      );
    }
  });

  test('an own answer is trimmed and only allowed with decision.own', () => {
    const own = typed({ decision: { options: TYPED_OPTIONS, own: true } });
    expect(decisionAnswerOp(own, { own: ' Neither ' })).toEqual({
      op: 'issue.decide',
      id: 'bk-q1',
      answer: { own: 'Neither' },
    });
    expect(() => decisionAnswerOp(typed(), { own: 'x' })).toThrow(m.decisionOwnNotAllowed('bk-q1'));
  });

  test('refusals: no or both answers, unknown option, list without multi, settled or no decision', () => {
    const refused = (issue: Issue, input: { choice?: string[]; own?: string }) => {
      try {
        decisionAnswerOp(issue, input);
      } catch (e) {
        return [(e as { code: string }).code, (e as Error).message];
      }
      return ['written'];
    };
    const ownAllowed = typed({ decision: { options: TYPED_OPTIONS, own: true } });
    expect(refused(typed(), {})).toEqual(['usage', m.decisionNeedsAnswer]);
    expect(refused(typed(), { choice: [] })).toEqual(['usage', m.decisionNeedsAnswer]);
    expect(refused(typed(), { choice: ['a'], own: 'x' })).toEqual(['usage', m.decisionNeedsAnswer]);
    expect(refused(ownAllowed, { own: ' ' })).toEqual(['usage', m.decisionNeedsAnswer]);
    expect(refused(typed(), { choice: ['z'] })).toEqual([
      'validation',
      m.decisionUnknownOption('z', 'a, b, c'),
    ]);
    expect(refused(typed(), { choice: ['a', 'b'] })).toEqual([
      'validation',
      m.decisionSingleChoice('bk-q1'),
    ]);
    expect(refused(typed({ state: 'cancelled' }), { choice: ['a'] })[0]).toBe('validation');
    expect(refused(typed({ type: undefined, decision: undefined }), { choice: ['a'] })).toEqual([
      'validation',
      m.notADecision('bk-q1'),
    ]);
  });
});

describe('openDecisionView: one view for typed and untyped open decisions', () => {
  test('a typed decision brings its options, recommended, own and multi', () => {
    const multi = typed({ decision: { options: TYPED_OPTIONS, recommended: 'b', multi: true } });
    expect(openDecisionView(multi, 'ignored body', 2)).toEqual({
      options: TYPED_OPTIONS,
      recommended: 'b',
      own: false,
      multi: true,
    });
  });

  test('without type, in a backlog of version 1, the props or the body count, own unless the Backstube asks', () => {
    const legacy = typed({ type: undefined, decision: undefined, props: { kind: 'decision' } });
    expect(openDecisionView(legacy, '1. **Keep**\n2. **Drop**', 1)).toEqual({
      options: [
        { key: '1', title: 'Keep', consequence: '' },
        { key: '2', title: 'Drop', consequence: '' },
      ],
      own: true,
      multi: false,
    });
    // Eine Eskalation der Backstube ohne Optionen nimmt nur `continue` (backstube.md §2.7.4).
    expect(openDecisionView({ ...legacy, creator: 'backstube' }, 'Text', 1)).toEqual({
      options: [{ key: 'continue', title: 'continue', consequence: '' }],
      own: false,
      multi: false,
    });
  });

  test('no decision or a settled one has no view; require names the reason', () => {
    const task = typed({ type: undefined, decision: undefined });
    const settled = typed({ state: 'cancelled' });
    expect(openDecisionView(task, '', 1)).toBeUndefined();
    expect(openDecisionView(settled, '', 2)).toBeUndefined();
    expect(() => requireOpenDecisionView(task, '', 1)).toThrow(m.notADecision('bk-q1'));
    expect(() => requireOpenDecisionView(settled, '', 2)).toThrow(
      m.decisionSettled('bk-q1', 'cancelled'),
    );
    expect(requireOpenDecisionView(typed(), '', 2).options).toEqual(TYPED_OPTIONS);
  });

  test('from version 2 on props.kind makes no decision: no view, require refuses it as a task', () => {
    const legacy = typed({ type: undefined, decision: undefined, props: { kind: 'decision' } });
    expect(isLegacyDecision(legacy, 1)).toBe(true);
    expect(isLegacyDecision(legacy, 2)).toBe(false);
    expect(openDecisionView(legacy, '1. **Keep**\n2. **Drop**', 2)).toBeUndefined();
    expect(() => requireOpenDecisionView(legacy, '', 2)).toThrow(m.notADecision('bk-q1'));
  });
});

describe('questionnaire: open decisions of the same ask run (rueckfragen.md §2.11.5)', () => {
  const ask = (run: string) => ({ 'backstube.ask': { run, field: 'question_1' } });

  test('the other open decisions of the run, by created, then ID', () => {
    const me = typed({ id: 'bk-q1', props: ask('r1') });
    const issues = [
      me,
      typed({ id: 'bk-q3', created: '2026-12-08T08:00:00Z', props: ask('r1') }),
      typed({ id: 'bk-q2', created: '2026-12-08T08:00:00Z', props: ask('r1') }),
      typed({ id: 'bk-q0', created: '2026-12-08T09:00:00Z', props: ask('r1'), state: 'on_hold' }),
      typed({
        id: 'bk-q4',
        state: 'done',
        props: ask('r1'),
        answer: { chosen: 'a', by: 'spw', at: '2026-12-08T09:00:00Z' },
      }),
      typed({ id: 'bk-q5', props: ask('r2') }),
      typed({ id: 'bk-q6' }),
      typed({ id: 'bk-q7', type: undefined, props: { ...ask('r1'), kind: 'decision' } }),
    ];
    const s = {
      issues: new Map(issues.map((i) => [i.id, { data: i, body: '', extra: [], path: '' }])),
    } as unknown as Parameters<typeof questionnaire>[0];
    expect(questionnaire(s, me).map((i) => i.id)).toEqual(['bk-q2', 'bk-q3', 'bk-q0']);
    expect(questionnaire(s, typed({ id: 'bk-q6' }))).toEqual([]);
  });

  test('with triaged, questions the triage answered without veto come along; a done run with veto does not', () => {
    const route = { 'backstube.route': 'answered' };
    const done = (id: string, props: Issue['props']) =>
      typed({
        id,
        state: 'done',
        props: { ...ask('r1'), ...props },
        answer: { chosen: 'a', by: 'bs-triage', at: '2026-12-08T09:00:00Z' },
      });
    const me = done('bk-q1', route);
    const issues = [
      me,
      typed({ id: 'bk-q2', props: ask('r1') }),
      done('bk-q3', route),
      done('bk-q4', { ...route, 'backstube.vetoed': true }),
      done('bk-q5', {}),
    ];
    const s = {
      issues: new Map(issues.map((i) => [i.id, { data: i, body: '', extra: [], path: '' }])),
    } as unknown as Parameters<typeof questionnaire>[0];
    expect(questionnaire(s, me).map((i) => i.id)).toEqual(['bk-q2']);
    expect(questionnaire(s, me, { triaged: true }).map((i) => i.id)).toEqual(['bk-q2', 'bk-q3']);
    expect(isTriageAnswered(me)).toBe(true);
    expect(isTriageAnswered(issues[3] as Issue)).toBe(false);
  });
});
