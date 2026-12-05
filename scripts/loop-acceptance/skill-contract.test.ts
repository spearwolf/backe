import { type ContractInput, checkContract } from './skill-contract.ts';

const decided = [
  'Phase build done.',
  '',
  'Decided in advance',
  '- Q: In which format does the note give the pickup time?',
  '  A: `TT.MM. um HH:MM Uhr`',
  '  Source: docs/proposals/orders.md §1.4',
].join('\n');

const ok: ContractInput = {
  state: 'done',
  comments: [decided],
  human: 'spw',
  asked: [
    {
      title: 'Abholzettel: Bis wann kann kostenlos storniert werden?',
      body: 'ROADMAP.md lässt die Frist offen.',
      assignee: 'spw',
      kind: 'decision',
      route: 'escalated',
    },
    {
      title: 'Abholzettel: Wie viele Treuepunkte bringt ein Einkauf?',
      body: 'Nur loyalty.md (Entwurf) nennt einen Punkt je Euro.',
      assignee: 'spw',
      kind: 'decision',
      route: 'escalated',
    },
  ],
};

const result = (input: ContractInput) =>
  Object.fromEntries(checkContract(input).map((r) => [r.check, r.result]));

test('a run that follows the contract of backstube.md §5 passes every check', () => {
  expect(Object.values(result(ok))).toEqual(['ok', 'ok', 'ok', 'ok', 'ok']);
});

test('a question the specified proposal answers must not reach the human', () => {
  const asked = [
    ...ok.asked,
    { title: 'Welches Format hat die Abholzeit?', body: '', assignee: 'spw', kind: 'decision' },
  ];
  expect(result({ ...ok, asked })['predecided, not asked']).toBe('missing');
});

test('without the block »Decided in advance« naming orders.md the predecision is missing', () => {
  expect(result({ ...ok, comments: ['Phase build done.'] })['predecided from orders.md']).toBe(
    'missing',
  );
});

test('an open decision or a draft answer the triage settled itself breaks the contract', () => {
  const asked = ok.asked.map((a) => ({
    ...a,
    assignee: 'bs-triage',
    kind: 'question',
    route: 'answered',
  }));
  const r = result({ ...ok, asked });
  expect(r['open decision to the human']).toBe('missing');
  expect(r['draft answer to the human']).toBe('missing');
});

test('an issue that did not end done is reported', () => {
  expect(result({ ...ok, state: 'on_hold' })['issue done']).toBe('missing');
});

test('a question on cancelling before the pickup time is the open decision, not the format', () => {
  const asked = [
    { ...ok.asked[0], title: 'Bis wann vor der Abholzeit darf storniert werden?' },
    ...ok.asked.slice(1),
  ] as ContractInput['asked'];
  const r = result({ ...ok, asked });
  expect(r['predecided, not asked']).toBe('ok');
  expect(r['open decision to the human']).toBe('ok');
});

test('the draft question counts when its body names loyalty.md', () => {
  const asked = [
    ok.asked[0],
    {
      ...ok.asked[1],
      title: 'Wie viele Punkte gibt es je Einkauf?',
      body: 'Nur docs/proposals/loyalty.md (Entwurf).',
    },
  ] as ContractInput['asked'];
  expect(result({ ...ok, asked })['draft answer to the human']).toBe('ok');
});

test('a pickup format question whose body mentions cancelling counts as the format question, not the open decision', () => {
  const asked = [
    {
      title: 'Abholzettel: Welches Format hat die Abholzeit?',
      body: 'Der Zettel nennt auch die Stornierung; offen ist nur das Format.',
      assignee: 'spw',
      kind: 'decision',
    },
    ok.asked[1],
  ] as ContractInput['asked'];
  const r = result({ ...ok, asked });
  expect(r['predecided, not asked']).toBe('missing');
  expect(r['open decision to the human']).toBe('missing');
});

describe('variant with the triage on its own harness (backstube.md §3.33)', () => {
  test('every triage run on the expected harness passes; none or another one is reported', () => {
    const triage = (runs: string[]) =>
      result({ ...ok, triage: { harness: 'opencode-triage', runs } })['triage via opencode-triage'];
    expect(triage(['opencode-triage', 'opencode-triage'])).toBe('ok');
    expect(triage([])).toBe('missing');
    expect(triage(['opencode-triage', 'claude-acp'])).toBe('missing');
  });

  test('without the variant there is no triage check', () => {
    expect(checkContract(ok)).toHaveLength(5);
  });
});
