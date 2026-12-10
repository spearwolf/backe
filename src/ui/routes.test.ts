import { readRoute, writeRoute } from './routes.ts';

const url = (path: string) => new URL(path, 'http://127.0.0.1');

test.each([
  ['/api/backlogs', { kind: 'backlogs' }],
  ['/api/b/acme/state', { kind: 'state', backlog: 'acme' }],
  ['/api/b/acme/events', { kind: 'events', backlog: 'acme' }],
  ['/api/b/acme/issues/bk-12', { kind: 'issue', backlog: 'acme', id: 'bk-12' }],
  [
    '/api/b/acme/issues/bk-7f3k2/attachments',
    { kind: 'attachments', backlog: 'acme', id: 'bk-7f3k2' },
  ],
  [
    '/api/b/acme/issues/bk-12/attachments/a%20b.png',
    { kind: 'attachment', backlog: 'acme', id: 'bk-12', name: 'a b.png' },
  ],
  ['/api/b/acme/search?q=x', { kind: 'search', backlog: 'acme', q: 'x' }],
  ['/api/b/acme/search', { kind: 'search', backlog: 'acme', q: undefined }],
  ['/api/b/acme/loop', { kind: 'loop', backlog: 'acme' }],
  ['/api/b/acme/loop?shift=u1', { kind: 'loop', backlog: 'acme', shift: 'u1' }],
  ['/api/b/acme/loop?shift=', { kind: 'loop', backlog: 'acme' }],
  ['/api/b/acme/loop/journal', { kind: 'loop_journal', backlog: 'acme', limit: 100 }],
  [
    '/api/b/acme/loop/journal?issue=bk-1&before=40&limit=1000',
    { kind: 'loop_journal', backlog: 'acme', issue: 'bk-1', before: 40, limit: 1000 },
  ],
  [
    '/api/b/acme/loop/journal?limit=1001',
    {
      kind: 'loop_journal',
      backlog: 'acme',
      limit: 100,
      invalid: { name: 'limit', value: '1001' },
    },
  ],
  [
    '/api/b/acme/loop/journal?before=x',
    {
      kind: 'loop_journal',
      backlog: 'acme',
      limit: 100,
      invalid: { name: 'before', value: 'x' },
    },
  ],
])('maps GET %s', (path, expected) => {
  expect(readRoute('GET', url(path))).toEqual(expected);
  expect(readRoute('HEAD', url(path))).toEqual(expected);
});

test.each([
  ['POST', '/api/backlogs'],
  ['GET', '/api/b/ACME/state'],
  ['GET', '/api/b/acme/events/x'],
  ['GET', '/api/b/acme/issues/bk-1/attachments/%E0'],
  ['GET', '/api/b/acme/state/x'],
  ['GET', '/api/b/acme/loop/x'],
  ['GET', '/api/b/acme/loop/journal/x'],
  ['POST', '/api/b/acme/loop'],
  ['GET', '/api/backlogs/'],
  ['GET', '/api/b/%E0/state'],
  ['GET', '/api/b//state'],
  ['GET', '/api/b/acme/issues/%E0'],
  ['GET', '/api/b/acme/issues/bk-1/comments/x'],
  ['GET', '/api/b/acme'],
  ['GET', '/other'],
])('rejects %s %s', (method, path) => {
  expect(readRoute(method, url(path))).toBeUndefined();
});

test('tool and upload routes', () => {
  expect(writeRoute('POST', url('/api/b/acme/tools/issue_create'))).toEqual({
    kind: 'tool',
    backlog: 'acme',
    tool: 'issue_create',
  });
  expect(writeRoute('PUT', url('/api/b/acme/issues/bk-12/attachments/a%20b.png'))).toEqual({
    kind: 'upload',
    backlog: 'acme',
    id: 'bk-12',
    name: 'a b.png',
  });
});

test.each([
  ['GET', '/api/b/acme/tools/issue_create'],
  ['PUT', '/api/b/acme/tools/issue_create'],
  ['DELETE', '/api/b/acme/tools/issue_create'],
  ['POST', '/api/b/acme/issues/bk-12/attachments/x'],
  ['GET', '/api/b/acme/issues/bk-12/attachments/x'],
  ['POST', '/api/b/acme/tools'],
  ['POST', '/api/b/acme/tools/a/b'],
  ['POST', '/api/b/acme/tools/%E0'],
  ['POST', '/api/b/ACME/tools/issue_create'],
  ['POST', '/api/b//tools/issue_create'],
  ['POST', '/other/b/acme/tools/issue_create'],
  ['PUT', '/api/b/acme/issues/%E0/attachments/x'],
  ['PUT', '/api/b/acme/issues/bk-1/attachments/%E0'],
  ['PUT', '/api/b/acme/issues/bk-1/comments/x'],
  ['PUT', '/api/b/acme/issues/bk-1/attachments'],
])('other methods are no write route: %s %s', (method, path) => {
  expect(writeRoute(method, url(path))).toBeUndefined();
});
