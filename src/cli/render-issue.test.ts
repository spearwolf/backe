import type { Issue } from '../core/schemas.ts';
import { setLocale } from '../i18n/locale.ts';
import type { IssueDetail } from '../services/issue-show.ts';
import { decisionText, issueDetailText } from './render-issue.ts';

const detail = (issue: Partial<Issue>, body = 'Weiter?\n'): IssueDetail => ({
  issue: {
    id: 'bk-d1',
    title: 'Stuck',
    state: 'todo',
    creator: 'backstube',
    created: '2026-12-04T08:00:00Z',
    ...issue,
  } as Issue,
  body,
  raw: '',
  parents: [],
  blockedBy: [],
  dependsOn: [],
  dependents: [],
  children: [],
  commentsCount: 0,
  comments: [],
  rawComments: [],
  notices: [],
  formatVersion: 1,
});

beforeEach(() => setLocale('en'));
afterEach(() => setLocale('de'));

test('an escalation of the Backstube without options lists continue, the one key it takes', () => {
  const text = decisionText(detail({ props: { kind: 'decision' } }), false);
  expect(text).toContain('\n  continue\n');
  expect(text).toContain('Answer: backe issue decide bk-d1 <option> [--reason <text>]\n');
});

test('a decision without options shows only the own answer', () => {
  const text = decisionText(detail({ creator: 'spw', props: { kind: 'decision' } }), false);
  expect(text).toContain('Answer: backe issue decide bk-d1 --own <text> [--reason <text>]\n');
  expect(text).not.toContain('<option>');
});

test('in a backlog of version 2 props.kind shows no options and no hint to decide', () => {
  const d = detail({ creator: 'spw', props: { kind: 'decision' } }, '1. **Keep**\n2. **Drop**\n');
  expect(issueDetailText(d, false)).toMatch(/^options +1 +Keep$/m);
  const text = issueDetailText({ ...d, formatVersion: 2 }, false);
  expect(text).not.toMatch(/^options /m);
  expect(text).not.toContain('backe issue decide');
});

const OPTIONS = [
  { key: 'a', title: 'Alpha', consequence: 'First.' },
  { key: 'b', title: 'Beta', consequence: '' },
];

describe('typed decisions (rueckfragen.md §2.11.3, §2.11.5)', () => {
  const open = (questionnaire: IssueDetail['questionnaire']) => ({
    ...detail({
      creator: 'spw',
      type: 'decision',
      decision: { options: OPTIONS, recommended: 'a', multi: true },
    }),
    ...(questionnaire === undefined ? {} : { questionnaire }),
  });

  test('an open decision lists its options and the other open questions of its questionnaire', () => {
    const others = [
      { id: 'bk-d2', state: 'todo' as const, title: 'Second question' },
      { id: 'bk-d10', state: 'on_hold' as const, title: 'Third question' },
    ];
    const text = decisionText(open(others), false);
    expect(text).toContain('\n  a  Alpha (recommended) — First.\n  b  Beta\n');
    expect(text).toContain('Answer: backe issue decide bk-d1 <option>... [--reason <text>]\n');
    expect(text).toContain(
      '\nAlso open in this questionnaire:\n  bk-d2   Second question\n  bk-d10  Third question\n',
    );
    const shown = issueDetailText(open(others), false);
    expect(shown).toMatch(/^type {8}decision$/m);
    expect(shown).toContain('options     a  Alpha (recommended) — First.\n');
    expect(shown).toContain('            Also open in this questionnaire:\n');
    expect(shown).toContain('              bk-d2   Second question\n');
  });

  test('without other open questions there is no questionnaire line', () => {
    expect(decisionText(open([]), false)).not.toContain('questionnaire');
  });

  test('a decided decision shows the answer with by, at and reason instead of the options', () => {
    const decided = detail({
      creator: 'spw',
      state: 'done',
      type: 'decision',
      decision: { options: OPTIONS, multi: true },
      answer: {
        chosen: ['a', 'b'],
        by: 'spw',
        at: '2026-12-08T10:40:00Z',
        reason: 'Both fit.\nSecond line.',
      },
    });
    const text = issueDetailText(decided, false);
    expect(text).toContain(
      [
        'answer      a · Alpha, b · Beta',
        '            by spw at 2026-12-08T10:40:00Z',
        '            Both fit.',
        '            Second line.',
      ].join('\n'),
    );
    expect(text).not.toContain('options');
  });

  test('an own answer stands as written', () => {
    const decided = detail({
      creator: 'spw',
      state: 'done',
      type: 'decision',
      decision: { options: OPTIONS, own: true },
      answer: { own: 'Neither of them', by: 'alice', at: '2026-12-08T10:40:00Z' },
    });
    expect(issueDetailText(decided, false)).toContain(
      'answer      Neither of them\n            by alice at 2026-12-08T10:40:00Z\n',
    );
  });
});
