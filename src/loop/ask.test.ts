import { describe, expect, test } from 'vitest';
import type { Issue } from '../core/schemas.ts';
import {
  type AskedQuestion,
  acceptContent,
  askOf,
  questionOps,
  readAskForm,
  resumePrompt,
  workerContext,
} from './ask.ts';
import type { AskForm } from './runtime/types.ts';

/** Formulare so, wie `askUserQuestionsToCreateRequest` (claude-agent-acp 0.113.0) sie baut. */
const opt = (label: string, description?: string) => ({
  const: label,
  title: label,
  ...(description === undefined ? {} : { description }),
});
const custom = { type: 'string', title: 'Other' };
const single = (o: unknown[], title?: string, description?: string) => ({
  type: 'string',
  title,
  description,
  oneOf: o,
});
const multi = (o: unknown[], title?: string, description?: string) => ({
  type: 'array',
  title,
  description,
  items: { anyOf: o },
});
const form = (
  properties: Record<string, unknown>,
  message = 'Please answer the following questions.',
) => ({
  mode: 'form',
  sessionId: 's',
  toolCallId: 'toolu_1',
  message,
  requestedSchema: { type: 'object', properties },
});
const TWO = [opt('A', 'first'), opt('B')];

describe('readAskForm', () => {
  test('eine Frage: Text in message, Optionen mit description', () => {
    const f = form({ question_0: single(TWO, 'Scope'), question_0_custom: custom }, 'Which scope?');
    expect(readAskForm(f, 'AskUserQuestion')).toEqual({
      toolCallId: 'toolu_1',
      questions: [
        {
          field: 'question_0',
          header: 'Scope',
          question: 'Which scope?',
          multi: false,
          options: [{ label: 'A', description: 'first' }, { label: 'B' }],
        },
      ],
    });
  });

  test('vier Fragen mit description, Mehrfachauswahl über items.anyOf, Feldreihenfolge', () => {
    const props: Record<string, unknown> = {};
    for (let i = 0; i < 4; i++) {
      props[`question_${i}`] =
        i === 2 ? multi(TWO, undefined, `Q${i}?`) : single(TWO, `H${i}`, `Q${i}?`);
      props[`question_${i}_custom`] = custom;
    }
    const r = readAskForm(form(props), 'AskUserQuestion');
    if ('decline' in r) throw new Error('declined');
    expect(r.questions.map((q) => [q.field, q.question, q.multi, q.header])).toEqual([
      ['question_0', 'Q0?', false, 'H0'],
      ['question_1', 'Q1?', false, 'H1'],
      ['question_2', 'Q2?', true, undefined],
      ['question_3', 'Q3?', false, 'H3'],
    ]);
  });

  const five = Array.from({ length: 5 }, (_, i) => opt(`O${i}`));
  const fiveFields = Object.fromEntries(
    Array.from({ length: 5 }, (_, i) => [`question_${i}`, single(TWO, undefined, 'q')]),
  );
  test.each([
    ['anderes Tool', form({ question_0: single(TWO) }), 'Read', 'not_ask_user_question'],
    ['kein Tool-Name', form({ question_0: single(TWO) }), undefined, 'not_ask_user_question'],
    [
      'confirm_',
      { ...form({ question_0: single(TWO) }), toolCallId: 'confirm_x' },
      'AskUserQuestion',
      'confirm',
    ],
    [
      'confirm_ ohne AskUserQuestion-Tool-Call',
      { ...form({ question_0: single(TWO) }), toolCallId: 'confirm_x' },
      undefined,
      'confirm',
    ],
    [
      'mehrere Fragen, Beschreibung fehlt',
      form({ question_0: single(TWO, undefined, 'q'), question_1: single(TWO) }),
      'AskUserQuestion',
      'invalid_form',
    ],
    [
      'Label mit Zeilenumbruch',
      form({ question_0: single([opt('A\nB'), opt('C')]) }, 'Q?'),
      'AskUserQuestion',
      'invalid_form',
    ],
    [
      'doppelte Labels',
      form({ question_0: single([opt('A'), opt('A')]) }, 'Q?'),
      'AskUserQuestion',
      'invalid_form',
    ],
    ['Refusal-Feld choice', form({ choice: single(TWO) }), 'AskUserQuestion', 'invalid_form'],
    ['keine Felder', form({}), 'AskUserQuestion', 'invalid_form'],
    ['eine Option', form({ question_0: single([opt('A')]) }), 'AskUserQuestion', 'invalid_form'],
    ['fünf Optionen', form({ question_0: single(five) }), 'AskUserQuestion', 'invalid_form'],
    ['fünf Fragen', form(fiveFields), 'AskUserQuestion', 'invalid_form'],
    [
      'ohne oneOf/anyOf',
      form({ question_0: { type: 'string' } }),
      'AskUserQuestion',
      'invalid_form',
    ],
    [
      'mode url',
      { ...form({ question_0: single(TWO) }), mode: 'url' },
      'AskUserQuestion',
      'invalid_form',
    ],
    ['kein Objekt', null, 'AskUserQuestion', 'invalid_form'],
  ])('decline: %s', (_n, params, tool, decline) => {
    expect(readAskForm(params, tool)).toEqual({ decline });
  });
});

describe('workerContext', () => {
  test.each([
    ['leer', ''],
    ['3999 Zeichen', 'x'.repeat(3999)],
  ])('%s bleibt unverändert', (_n, input) => {
    expect(workerContext(input)).toBe(input);
  });

  test('5000 Zeichen: 4000 lang, beginnt mit … und endet mit der Eingabe', () => {
    const input = `${'a'.repeat(1000)}${'b'.repeat(4000)}`;
    const out = workerContext(input);
    expect(out).toHaveLength(4000);
    expect(out.startsWith('…')).toBe(true);
    expect(out.endsWith('b'.repeat(3999))).toBe(true);
  });
});

const WORK = { id: 'bk-w1', state: 'in_progress', projects: ['p'], sprints: ['s1'] } as Issue;
const FORM: AskForm = {
  toolCallId: 't',
  context: 'Working on X.',
  questions: [
    {
      field: 'question_0',
      header: 'Scope',
      question: 'Which scope?\nSecond line',
      multi: false,
      options: [{ label: 'A', description: 'first' }, { label: 'B' }],
    },
    {
      field: 'question_1',
      question: 'Which parts?',
      multi: true,
      options: [{ label: 'X' }, { label: 'Y' }],
    },
  ],
};

describe('questionOps', () => {
  const ops = questionOps({
    work: WORK,
    run: 'r1',
    phase: 'implement',
    form: FORM,
    assignee: 'human',
  });

  test('zwei Entscheidungen, Move und Status', () => {
    expect(ops).toHaveLength(4);
    expect(ops[0]).toMatchObject({
      op: 'issue.create',
      ref: '$q0',
      type: 'decision',
      title: 'Which scope?',
      assignee: 'human',
      projects: ['p'],
      sprints: ['s1'],
      decision: {
        options: [
          { key: 'a', title: 'A', consequence: 'first' },
          { key: 'b', title: 'B', consequence: '' },
        ],
        own: true,
      },
      props: { 'backstube.asked_by': 'bk-w1', 'backstube.ask': { run: 'r1', field: 'question_0' } },
    });
    expect(ops[0]).not.toHaveProperty('decision.multi');
    expect(ops[1]).toMatchObject({
      ref: '$q1',
      title: 'Which parts?',
      decision: { own: true, multi: true },
      props: { 'backstube.ask': { field: 'question_1' } },
    });
    expect(ops[2]).toEqual({
      op: 'issue.move',
      id: 'bk-w1',
      from: 'in_progress',
      to: 'blocked',
      blocked_by: ['$q0', '$q1'],
    });
    expect(ops[3]).toEqual({
      op: 'issue.edit',
      id: 'bk-w1',
      props: { 'backstube.status': { from: 'running', to: 'asking' } },
    });
  });

  test('Body: Abschnitte in fester Reihenfolge', () => {
    expect((ops[0] as { body: string }).body).toBe(
      [
        '## Question',
        'Scope\n\nWhich scope?\nSecond line',
        '## Options',
        '- **A**: first\n- **B**',
        '## Worker context',
        'Working on X.',
        '## Asked in',
        'Issue bk-w1, phase implement, run r1',
      ].join('\n\n'),
    );
  });

  test('Body: leerer Kontext lässt den Abschnitt leer', () => {
    const [q] = questionOps({
      work: WORK,
      run: 'r1',
      phase: 'implement',
      form: { ...FORM, context: '' },
      assignee: 'human',
    });
    expect((q as { body: string }).body).toContain('## Worker context\n\n\n\n## Asked in');
  });

  test.each([
    ['kurz', 'x'.repeat(200), 'x'.repeat(200)],
    ['erste nichtleere Zeile', '\n  \nFirst\nSecond', 'First'],
    ['zu lang', 'y'.repeat(201), `${'y'.repeat(199)}…`],
  ])('Titel: %s', (_n, question, title) => {
    const [q] = questionOps({
      work: WORK,
      run: 'r',
      phase: 'p',
      form: { ...FORM, questions: [{ field: 'question_0', multi: false, options: [], question }] },
      assignee: 'human',
    });
    expect((q as { title: string }).title).toBe(title);
  });
});

describe('askOf', () => {
  test.each([
    [{ 'backstube.ask': { run: 'r', field: 'question_1' } }, { run: 'r', field: 'question_1' }],
    [{ 'backstube.ask': { run: 'r' } }, undefined],
    [{ 'backstube.ask': 'x' }, undefined],
    [undefined, undefined],
  ])('%j', (props, expected) => {
    expect(askOf({ props } as unknown as Issue)).toEqual(expected);
  });
});

const D = {
  options: [
    { key: 'a', title: 'Alpha', consequence: 'precise' },
    { key: 'b', title: 'Beta', consequence: '' },
    { key: 'c', title: 'Gamma', consequence: '' },
  ],
  own: true as const,
};
const aq = (o: Partial<AskedQuestion>): AskedQuestion => ({
  id: 'bk-q1',
  field: 'question_0',
  title: 'Q?',
  decision: D,
  state: 'done',
  byTriage: false,
  ...o,
});
const ans = (a: Record<string, unknown>) => ({ by: 'spw', at: '2026-01-01T00:00:00Z', ...a });

describe('acceptContent', () => {
  test.each([
    ['Option', aq({ answer: ans({ chosen: 'b' }) }), { question_0: 'Beta' }],
    [
      'Option mit Begründung',
      aq({ answer: ans({ chosen: 'a', reason: 'because' }) }),
      { question_0: 'Alpha', question_0_custom: 'because' },
    ],
    [
      'Mehrfachauswahl in Optionsreihenfolge',
      aq({ decision: { ...D, multi: true }, answer: ans({ chosen: ['c', 'a'] }) }),
      { question_0: ['Alpha', 'Gamma'] },
    ],
    ['eigene Antwort', aq({ answer: ans({ own: 'mine' }) }), { question_0_custom: 'mine' }],
    [
      'eigene Antwort mit Begründung',
      aq({ answer: ans({ own: 'mine', reason: 'why' }) }),
      { question_0_custom: 'mine\n\nwhy' },
    ],
    [
      'rejected',
      aq({ state: 'rejected', reason: 'invalid' }),
      { question_0_custom: 'Not answered: invalid' },
    ],
    [
      'cancelled',
      aq({ state: 'cancelled', reason: 'moot' }),
      { question_0_custom: 'Withdrawn: moot' },
    ],
    [
      'rejected ohne Begründung',
      aq({ state: 'rejected' }),
      { question_0_custom: 'Not answered: no reason given' },
    ],
  ])('%s', (_n, q, expected) => {
    expect(acceptContent([q])).toEqual(expected);
  });

  test.each(['todo', 'on_hold'] as const)(
    'eine noch offene Frage (%s) bekommt keine Wahl, nur »Still open: <id>«',
    (state) => {
      expect(
        acceptContent([
          aq({ state }),
          aq({ id: 'bk-q2', field: 'question_1', state, decision: { ...D, multi: true } }),
        ]),
      ).toEqual({
        question_0_custom: 'Still open: bk-q1',
        question_1_custom: 'Still open: bk-q2',
      });
    },
  );

  test('mehrere Fragen: Felder nach field', () => {
    expect(
      acceptContent([
        aq({ answer: ans({ chosen: 'a' }) }),
        aq({ field: 'question_1', answer: ans({ chosen: 'b' }) }),
      ]),
    ).toEqual({ question_0: 'Alpha', question_1: 'Beta' });
  });
});

const PREFIX = 'Backstube resume. Your questions were answered while the session was parked: ';
const SUFFIX = ' Continue the phase where you stopped. Do not ask these questions again.';
const VETO =
  'The human vetoed the answer to "Q?" ("Alpha") and decided "Beta", note: "no". Revise what you built on the old answer, then continue the phase.';

describe('resumePrompt', () => {
  test.each([
    [
      'Option vom Menschen',
      [aq({ answer: ans({ chosen: 'a' }) })],
      [],
      `${PREFIX}1. "Q?" → "Alpha" (by human).${SUFFIX}`,
    ],
    [
      'Option von Triage mit Notiz',
      [aq({ byTriage: true, answer: ans({ chosen: 'b', reason: 'r' }) })],
      [],
      `${PREFIX}1. "Q?" → "Beta" (by triage), note: "r".${SUFFIX}`,
    ],
    [
      'Mehrfachauswahl',
      [aq({ decision: { ...D, multi: true }, answer: ans({ chosen: ['c', 'a'] }) })],
      [],
      `${PREFIX}1. "Q?" → "Alpha, Gamma" (by human).${SUFFIX}`,
    ],
    [
      'eigene Antwort, rejected, cancelled',
      [
        aq({ answer: ans({ own: 'mine' }) }),
        aq({ title: 'R?', state: 'rejected', reason: 'bad' }),
        aq({ title: 'C?', state: 'cancelled', reason: 'moot' }),
      ],
      [],
      `${PREFIX}1. "Q?" → "mine" (by human); 2. "R?" → not answered: "bad"; 3. "C?" → withdrawn: "moot".${SUFFIX}`,
    ],
    [
      'fehlende Begründung',
      [aq({ state: 'rejected' }), aq({ title: 'C?', state: 'cancelled' })],
      [],
      `${PREFIX}1. "Q?" → not answered: "no reason given"; 2. "C?" → withdrawn: "no reason given".${SUFFIX}`,
    ],
    [
      'noch offene Fragen neben einer Antwort',
      [
        aq({ state: 'todo' }),
        aq({ id: 'bk-q2', title: 'H?', state: 'on_hold' }),
        aq({ title: 'A?', answer: ans({ chosen: 'a' }) }),
      ],
      [],
      `${PREFIX}1. "Q?" → still open (bk-q1); 2. "H?" → still open (bk-q2); 3. "A?" → "Alpha" (by human).${SUFFIX}`,
    ],
    [
      'Antworten und Veto',
      [aq({ answer: ans({ chosen: 'a' }) })],
      [{ question: 'Q?', old: 'Alpha', label: 'Beta', note: 'no' }],
      `${PREFIX}1. "Q?" → "Alpha" (by human).${SUFFIX} ${VETO}`,
    ],
    [
      'nur Veto',
      [],
      [{ question: 'Q?', old: 'Alpha', label: 'Beta', note: 'no' }],
      `Backstube resume. ${VETO}`,
    ],
    [
      'Veto ohne Notiz',
      [],
      [{ question: 'Q?', old: 'Alpha', label: 'Beta' }],
      'Backstube resume. The human vetoed the answer to "Q?" ("Alpha") and decided "Beta". Revise what you built on the old answer, then continue the phase.',
    ],
  ])('%s', (_n, answers, vetoes, expected) => {
    expect(resumePrompt({ answers, vetoes })).toBe(expected);
  });
});
