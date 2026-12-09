import { type ContractInput, checkContract } from './skill-contract.ts';

const sourced = {
  title: 'Abholzettel: In welchem Format nennt der Zettel die Abholzeit?',
  body: 'Welches Format gilt für Texte an Kundinnen?',
  assignee: 'bs-triage',
  type: 'decision',
  route: 'answered',
  answer: { by: 'bs-triage', reason: 'docs/proposals/orders.md §1.4: `TT.MM. um HH:MM Uhr`.' },
};

const ok: ContractInput = {
  state: 'done',
  human: 'spw',
  triageIdentity: 'bs-triage',
  asked: [
    sourced,
    {
      title: 'Abholzettel: Bis wann kann kostenlos storniert werden?',
      body: 'ROADMAP.md lässt die Frist offen.',
      assignee: 'spw',
      type: 'decision',
      route: 'escalated',
    },
    {
      title: 'Abholzettel: Wie viele Treuepunkte bringt ein Einkauf?',
      body: 'Nur loyalty.md (Entwurf) nennt einen Punkt je Euro.',
      assignee: 'spw',
      type: 'decision',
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
    { title: 'Welches Format hat die Abholzeit?', body: '', assignee: 'spw', type: 'decision' },
  ];
  expect(result({ ...ok, asked })['sourced question not to the human']).toBe('missing');
});

test.each([
  ['missing', undefined],
  ['escalated', { ...sourced, route: 'escalated' }],
  ['answered by someone else', { ...sourced, answer: { ...sourced.answer, by: 'spw' } }],
  ['answered without orders.md', { ...sourced, answer: { by: 'bs-triage', reason: 'Fits.' } }],
])('the pickup question %s: the triage answer from orders.md is missing', (_name, pickup) => {
  const asked = [...(pickup === undefined ? [] : [pickup]), ...ok.asked.slice(1)];
  expect(result({ ...ok, asked })['answered by the triage from orders.md']).toBe('missing');
});

test('an open decision or a draft answer the triage settled itself breaks the contract', () => {
  const asked = ok.asked.map((a) => ({
    ...a,
    assignee: 'bs-triage',
    route: 'answered',
    answer: { by: 'bs-triage', reason: 'Settled.' },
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
    sourced,
    { ...ok.asked[1], title: 'Bis wann vor der Abholzeit darf storniert werden?' },
    ...ok.asked.slice(2),
  ] as ContractInput['asked'];
  const r = result({ ...ok, asked });
  expect(r['sourced question not to the human']).toBe('ok');
  expect(r['open decision to the human']).toBe('ok');
});

test('the draft question counts when its body names loyalty.md', () => {
  const asked = [
    ...ok.asked.slice(0, 2),
    {
      ...ok.asked[2],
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
      type: 'decision',
    },
    ok.asked[2],
  ] as ContractInput['asked'];
  const r = result({ ...ok, asked });
  expect(r['sourced question not to the human']).toBe('missing');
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
