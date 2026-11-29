import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { catchErrAsync } from '../../test/helpers/catch.ts';
import { revParse, type TestBacklog, testBacklog, testKey } from '../../test/helpers/git.ts';
import type { ResolvedContext } from '../context/resolve.ts';
import type { PropDeclaration } from '../core/schemas.ts';
import { BACKLOG_CONFIG } from '../store/layout.ts';
import { loadSnapshot } from '../store/snapshot.ts';
import { declareProps } from './props-declare.ts';
import { verifyBacklog } from './verify.ts';
import { executeWrite } from './write.ts';

const SKIP: PropDeclaration = { type: 'boolean', description: 'Issue nicht anfassen' };
const ROUND: PropDeclaration = { type: 'integer', description: 'Zähler' };

let b: TestBacklog;
let ctx: ResolvedContext;

beforeEach(async () => {
  b = await testBacklog();
  ctx = await b.context();
});

test('declareProps commits new keys, a second call adds nothing and writes nothing', async () => {
  const first = await declareProps(ctx, { 'backstube.skip': SKIP, 'backstube.round': ROUND });
  expect(first.added).toEqual(['backstube.skip', 'backstube.round']);
  expect(first.commit).toBe(await revParse(b.root, 'HEAD'));
  expect((await loadSnapshot(b.root)).config.props).toEqual({
    'backstube.skip': SKIP,
    'backstube.round': ROUND,
  });

  const second = await declareProps(ctx, { 'backstube.skip': SKIP, 'backstube.round': ROUND });
  expect(second).toEqual({ added: [] });
  expect(await revParse(b.root, 'HEAD')).toBe(first.commit);

  const report = await verifyBacklog(ctx, {});
  expect(report.invalid).toEqual([]);
});

test('declareProps keeps comments in backlog.jsonc', async () => {
  const file = join(b.root, BACKLOG_CONFIG);
  const commented = (await readFile(file, 'utf8')).replace('{', '{\n  // keep me');
  await executeWrite(ctx, {
    kind: 'manual',
    subject: 'comment',
    changes: [{ path: BACKLOG_CONFIG, content: commented }],
  });
  await declareProps(ctx, { 'backstube.skip': SKIP });
  expect(await readFile(file, 'utf8')).toContain('// keep me');
});

test('a non-admin gets a policy violation and nothing is written', async () => {
  const bob = await testKey('bob');
  await executeWrite(ctx, {
    kind: 'op',
    op: { op: 'user.add', handle: 'bob', name: 'Bob', kind: 'human', keys: [bob.line] },
  });
  const file = join(b.root, BACKLOG_CONFIG);
  const config = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
  await executeWrite(ctx, {
    kind: 'manual',
    subject: 'admins',
    changes: [
      { path: BACKLOG_CONFIG, content: `${JSON.stringify({ ...config, admins: ['bob'] })}\n` },
    ],
  });
  const head = await revParse(b.root, 'HEAD');

  const err = await catchErrAsync(() => declareProps(ctx, { 'backstube.skip': SKIP }));

  expect(err.details).toEqual({ reason: 'policy' });
  expect(await revParse(b.root, 'HEAD')).toBe(head);
});
