import { decisionOptions } from './decision.ts';

test('options are numbered lines starting with a bold title, as workers write questions', () => {
  const body = [
    '**Frage:** Bis wann kann storniert werden?',
    '',
    '**Optionen**',
    '1. **Bis 18:00 Uhr am Vortag der Abholung** (Vorschlag). Passt zum Backen.',
    '2. **Bis 24 Stunden vor der Abholzeit.** Leicht zu merken.',
    '   3. **Bis 2 Stunden vor der Abholzeit.** Sehr kundenfreundlich.',
    '4. ohne fetten Titel zählt nicht',
    '',
    '**Vorschlag:** Option 1.',
  ].join('\n');
  expect(decisionOptions(body)).toEqual([
    { key: '1', label: 'Bis 18:00 Uhr am Vortag der Abholung' },
    { key: '2', label: 'Bis 24 Stunden vor der Abholzeit' },
    { key: '3', label: 'Bis 2 Stunden vor der Abholzeit' },
  ]);
});

test('a body without options has none, and a number counts once', () => {
  expect(decisionOptions('Weiter?')).toEqual([]);
  expect(decisionOptions('1. **A**\n1. **B**')).toEqual([{ key: '1', label: 'A' }]);
});

test('options of the Backstube are the lines below »Options:«, keyed by their first word', () => {
  const body = [
    'Question: Split bk-1 into 2 sub-issues as proposed by its plan set?',
    '',
    'Parts:',
    '- p1 First: one',
    '',
    'Options:',
    '- approve: create the sub-issues as listed; the approval covers the whole set.',
    '- revise: send it back; add your hint as a comment here.',
    '- cancel: split nothing; bk-1 goes on_hold until you resume it.',
    '',
    'Answer: set decision.chosen to approve, revise or cancel, then mark this decision done.',
  ].join('\n');
  expect(decisionOptions(body)).toEqual([
    { key: 'approve', label: 'create the sub-issues as listed; the approval covers the whole set' },
    { key: 'revise', label: 'send it back; add your hint as a comment here' },
    { key: 'cancel', label: 'split nothing; bk-1 goes on_hold until you resume it' },
  ]);
});
