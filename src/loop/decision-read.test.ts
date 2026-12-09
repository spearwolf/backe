import { issue } from '../../test/helpers/loop-arbitraries.ts';
import type { Comment } from '../core/schemas.ts';
import { chosenOf, isDecision, vetoedLabel } from './decision-read.ts';

/**
 * Wie die Backstube Entscheidungen liest (rueckfragen.md §2.11.4): am Typ, die Wahl aus `answer`,
 * das alte Label eines Vetos aus dem jüngsten Transition-Kommentar mit `answer` (§2.11.2).
 */

const OPTIONS = [
  { key: 'a', title: 'Nur Top-Level', consequence: '' },
  { key: 'b', title: 'Mit Sub-Issues', consequence: '' },
];

const typed = (over = {}) =>
  issue('bck-00001', { type: 'decision', decision: { options: OPTIONS }, ...over });

const transition = (answer?: Comment['answer']): Comment => ({
  author: 'spw',
  created: '2026-06-01T09:00:00.000Z',
  kind: 'transition',
  from: 'done',
  to: 'todo',
  ...(answer === undefined ? {} : { answer }),
});

describe('isDecision and chosenOf', () => {
  test('a decision is an issue with type decision; props.kind no longer counts', () => {
    expect(isDecision(typed())).toBe(true);
    expect(isDecision(issue('bck-00002', { props: { kind: 'decision' } }))).toBe(false);
    expect(isDecision(issue('bck-00003'))).toBe(false);
  });

  test('the choice comes from answer.chosen, a list with multi, nothing without an answer', () => {
    const at = '2026-06-01T09:00:00.000Z';
    expect(chosenOf(typed({ state: 'done', answer: { chosen: 'b', by: 'spw', at } }))).toBe('b');
    expect(
      chosenOf(typed({ state: 'done', answer: { chosen: ['a', 'b'], by: 'spw', at } })),
    ).toEqual(['a', 'b']);
    expect(chosenOf(typed({ state: 'done', answer: { own: 'C', by: 'spw', at } }))).toBeUndefined();
    expect(chosenOf(typed())).toBeUndefined();
    expect(chosenOf(issue('bck-00002', { props: { 'decision.chosen': 'a' } }))).toBeUndefined();
  });
});

describe('vetoedLabel', () => {
  const at = '2026-06-01T08:30:00.000Z';

  test('names the option title of the answer in the latest transition, past plain comments', () => {
    const comments = [
      transition({ chosen: 'a', by: 'bs-triage', at }),
      transition({ chosen: 'b', by: 'bs-triage', at }),
      { author: 'spw', created: at, kind: 'comment' } as Comment,
    ];
    expect(vetoedLabel(typed(), comments)).toBe('Mit Sub-Issues');
  });

  test('a younger transition without answer has no old label, an older answer does not count', () => {
    // Veto auf `invalid`: `rejected → todo` trägt keine Antwort; die ältere ist nicht die vetierte.
    const comments = [transition({ chosen: 'b', by: 'bs-triage', at }), transition()];
    expect(vetoedLabel(typed(), comments)).toBeUndefined();
  });

  test('lists the titles of a multiple choice, takes an own answer as it stands and a gone key as is', () => {
    expect(vetoedLabel(typed(), [transition({ chosen: ['a', 'b'], by: 'x', at })])).toBe(
      'Nur Top-Level, Mit Sub-Issues',
    );
    expect(vetoedLabel(typed(), [transition({ own: 'Beides', by: 'x', at })])).toBe('Beides');
    expect(vetoedLabel(typed(), [transition({ chosen: 'z', by: 'x', at })])).toBe('z');
  });

  test('without a transition comment that carries an answer there is no old label', () => {
    expect(vetoedLabel(typed(), [transition()])).toBeUndefined();
    expect(vetoedLabel(typed(), [])).toBeUndefined();
  });
});
