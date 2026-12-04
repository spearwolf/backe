import type { Issue } from '../core/schemas.ts';
import { setLocale } from '../i18n/locale.ts';
import type { IssueDetail } from '../services/issue-show.ts';
import { decisionText } from './render-issue.ts';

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
