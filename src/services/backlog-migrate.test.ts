import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { catchErrAsync } from '../../test/helpers/catch.ts';
import { OPTIONS, type V1Backlog, v1Backlog, v1Variants } from '../../test/helpers/decisions-v1.ts';
import {
  lastCommitOps,
  logTrailers,
  otherHost,
  rawCommit,
  revParse,
  testKey,
} from '../../test/helpers/git.ts';
import type { Issue } from '../core/schemas.ts';
import { git } from '../git/exec.ts';
import { encodeOp, type OpOf } from '../ops/operation.ts';
import { BACKLOG_CONFIG, issueFile } from '../store/layout.ts';
import { loadSnapshot } from '../store/snapshot.ts';
import { migrateBacklog } from './backlog-migrate.ts';
import { syncNow } from './sync.ts';
import { verifyRange } from './verify.ts';
import { executeWrite } from './write.ts';

let v: V1Backlog;

beforeEach(async () => {
  v = await v1Backlog();
});

const head = () => revParse(v.b.root, 'HEAD');
const issue = async (id: string): Promise<Issue> =>
  (await loadSnapshot(v.b.root)).issues.get(id)?.data as Issue;
const version = async () =>
  (JSON.parse(await readFile(join(v.b.root, BACKLOG_CONFIG), 'utf8')) as { version: number })
    .version;

describe('backe backlog migrate', () => {
  test('--dry-run writes nothing and reports what it would migrate and skip', async () => {
    const ids = await v1Variants(v);
    const before = await head();

    const r = await migrateBacklog(v.as.spw, { dryRun: true });

    expect(await head()).toBe(before);
    expect(r.commit).toBeUndefined();
    expect(r.dry_run).toBe(true);
    expect(r.migrated.sort()).toEqual(
      [
        ids.options,
        ids.body,
        ids.escalation,
        ids.asked,
        ids.blocked,
        ids.held,
        ids.doneKey,
        ids.doneOwn,
        ids.multi,
      ].sort(),
    );
    expect(r.skipped).toEqual(
      expect.arrayContaining([
        { id: ids.noChosen, reason: 'done_without_answer' },
        { id: ids.parent, reason: 'has_children' },
        { id: ids.noOptions, reason: 'no_options' },
      ]),
    );
    expect(r.skipped).toHaveLength(3);
  });

  test('migrates every variant in one signed commit and raises the version', async () => {
    const ids = await v1Variants(v);
    const answered = await head();

    const r = await migrateBacklog(v.as.spw, { dryRun: false });

    expect(r.commit).toBe(await head());
    expect((await logTrailers(v.b.root))[0]).toMatchObject({ actor: 'spw' });
    expect((await lastCommitOps(v.b.root)).ops[0]?.op).toBe('backlog.migrate');
    expect(await version()).toBe(2);
    const doneKey = await issue(ids.doneKey);
    expect([doneKey.type, doneKey.props, doneKey.answer]).toEqual([
      'decision',
      undefined,
      expect.objectContaining({ chosen: 'b', by: 'bob', reason: 'Der Report braucht beides.' }),
    ]);
    expect((await issue(ids.doneOwn)).answer).toMatchObject({ own: 'Erst nach dem Release' });
    expect((await issue(ids.multi)).answer).toMatchObject({ chosen: ['a', 'b'], by: 'bob' });
    expect((await issue(ids.body)).decision?.options.map((o) => o.key)).toEqual(['1', '2']);
    expect((await issue(ids.body)).state).toBe('todo');
    expect((await issue(ids.escalation)).decision).toMatchObject({ recommended: 'continue' });
    expect((await issue(ids.asked)).decision?.own).toBeUndefined();
    const blocked = await issue(ids.blocked);
    expect([blocked.state, blocked.blocked_by, blocked.paused_from]).toEqual([
      'todo',
      undefined,
      undefined,
    ]);
    expect(await issue(ids.held)).toMatchObject({ state: 'on_hold', paused_from: 'todo' });
    expect((await issue(ids.noChosen)).props?.kind).toBe('decision');
    expect(answered).not.toBe(r.commit);

    const report = await verifyRange(v.b.root);
    expect(report.invalid).toEqual([]);
  });

  test('a non-admin is refused and nothing is written', async () => {
    await v1Variants(v);
    const before = await head();

    const err = await catchErrAsync(() => migrateBacklog(v.as.bob, { dryRun: false }));

    expect(err.details).toMatchObject({ reason: 'policy' });
    expect(await head()).toBe(before);
  });
});

const PROPS = { kind: 'decision', 'decision.options': OPTIONS };
const noSleep = { sleep: async () => {} };

describe('backe backlog migrate around other commits', () => {
  test('a sync round brings in remote and unpushed local decisions first, then pushes the migration', async () => {
    v = await v1Backlog({ remote: true });
    await syncNow(v.as.spw, noSleep);
    const bob = await (await otherHost(v.b, 'bob', (await testKey('bob')).priv)).context();
    const r1 = await executeWrite(bob, {
      kind: 'op',
      op: { op: 'issue.create', title: 'Vom Remote', state: 'todo', props: PROPS },
    });
    await syncNow(bob, noSleep);
    const remote = (r1.recorded[0] as { id: string }).id;
    const local = await v.create('spw', { title: 'Lokal', state: 'todo', props: PROPS });

    const r = await migrateBacklog(v.as.spw, { dryRun: false }, noSleep);

    expect(r.migrated.sort()).toEqual([local, remote].sort());
    expect(r.pushed).toBe(await head());
    const tip = await git(['rev-parse', 'main'], { cwd: v.b.remote as string });
    expect(tip.stdout.trim()).toBe(r.commit);
    expect((await verifyRange(v.b.root)).invalid).toEqual([]);
  });

  test('after an open invalid commit the write checks the migration against the frozen state', async () => {
    const id = await v.create('spw', { title: 'Export?', state: 'todo', props: PROPS });
    await v.answer('bob', id, { choice: 'b' });
    const unsigned = await rawCommit(v.b.root, {
      files: { 'notes.txt': 'x' },
      actor: 'spw',
      op: 'manual',
    });

    const r = await migrateBacklog(v.as.spw, { dryRun: false });

    expect(r.migrated).toEqual([id]);
    expect((await issue(id)).answer?.by).toBe('bob');
    expect((await verifyRange(v.b.root)).invalid.map((f) => f.sha)).toEqual([unsigned]);
  });
});

describe('verify of the migration commit', () => {
  /** Die ehrliche Umstellung: Operation und Dateien; danach steht HEAD wieder davor. */
  async function honest() {
    const ids = await v1Variants(v);
    const r = await migrateBacklog(v.as.spw, { dryRun: false });
    const op = (await lastCommitOps(v.b.root)).ops[0] as OpOf<'backlog.migrate'>;
    const { stdout } = await git(['diff', '--name-only', 'HEAD~1', 'HEAD'], { cwd: v.b.root });
    const files: Record<string, string> = {};
    for (const path of stdout.trim().split('\n')) {
      files[path] = (await git(['show', `HEAD:${path}`], { cwd: v.b.root })).stdout;
    }
    await git(['reset', '-q', '--hard', 'HEAD~1'], { cwd: v.b.root });
    return { ids, op, files, sha: r.commit as string };
  }

  /** Ein Umstellungs-Commit von `spw` an backe vorbei, mit `op` im Trailer. */
  const forge = (files: Record<string, string>, op: OpOf<'backlog.migrate'>) =>
    rawCommit(v.b.root, { files, key: v.b.key, actor: 'spw', op: encodeOp(op) });

  const reasonsOf = async (sha: string) =>
    (await verifyRange(v.b.root)).invalid.find((f) => f.sha === sha)?.reasons ?? [];

  test('the same commit built by hand is valid', async () => {
    const { op, files } = await honest();
    expect(await reasonsOf(await forge(files, op))).toEqual([]);
  });

  test.each([
    ['a forged by', 'by: bob', 'by: spw', 'answer.by'],
    ['a wrong at', /\bat: [\dTZ:-]+/, 'at: 2020-01-01T00:00:00Z', 'answer.at'],
    ['a wrong chosen', 'chosen: b', 'chosen: a', 'answer.chosen'],
  ] as [string, string | RegExp, string, string][])('%s is invalid', async (_, from, to, field) => {
    const { ids, op, files } = await honest();
    const path = issueFile(ids.doneKey);
    const forged = { ...files, [path]: (files[path] as string).replace(from, to) };

    const reasons = await reasonsOf(await forge(forged, op));

    expect(reasons).toEqual(expect.arrayContaining([expect.stringContaining(field)]));
  });

  test('a from_commit outside the history is invalid', async () => {
    const { ids, op, files } = await honest();
    const anchor = (await git(['rev-list', '--max-parents=0', 'HEAD'], { cwd: v.b.root })).stdout;
    const issues = op.issues.map((e) =>
      e.id === ids.doneKey && e.answer !== undefined
        ? { ...e, answer: { ...e.answer, from_commit: anchor.trim() } }
        : e,
    );

    const reasons = await reasonsOf(await forge(files, { ...op, issues }));

    expect(reasons).toEqual([expect.stringContaining(`from_commit ${anchor.slice(0, 7)}`)]);
  });

  test('a type on an issue without props.kind before is invalid', async () => {
    const { ids, op, files } = await honest();
    const path = issueFile(ids.task);
    const text = (await git(['show', `HEAD:${path}`], { cwd: v.b.root })).stdout;
    const typed = text.replace(
      /\ncreated: (\S+)\n/,
      '\ncreated: $1\ntype: decision\ndecision:\n  options:\n    - {key: a, title: A, consequence: ""}\n    - {key: b, title: B, consequence: ""}\n',
    );

    const reasons = await reasonsOf(await forge({ ...files, [path]: typed }, op));

    expect(reasons).toEqual(expect.arrayContaining([expect.stringContaining(path)]));
    expect(reasons).toEqual(expect.arrayContaining([expect.stringContaining('type')]));
  });

  test('on version 2 a migration commit by a non-admin is invalid, though it changes no config', async () => {
    const id = await v.create('spw', { title: 'Nachzügler', state: 'todo', props: PROPS });
    const config = await readFile(join(v.b.root, BACKLOG_CONFIG), 'utf8');
    await executeWrite(v.as.spw, {
      kind: 'manual',
      subject: 'format 2',
      changes: [{ path: BACKLOG_CONFIG, content: config.replace('"version": 1', '"version": 2') }],
    });
    await migrateBacklog(v.as.spw, { dryRun: false });
    const op = (await lastCommitOps(v.b.root)).ops[0] as OpOf<'backlog.migrate'>;
    const file = (await git(['show', `HEAD:${issueFile(id)}`], { cwd: v.b.root })).stdout;
    await git(['reset', '-q', '--hard', 'HEAD~1'], { cwd: v.b.root });

    const sha = await rawCommit(v.b.root, {
      files: { [issueFile(id)]: file },
      key: await testKey('bob'),
      actor: 'bob',
      op: encodeOp(op),
    });

    expect(await reasonsOf(sha)).toEqual([expect.stringContaining('Admin')]);
  });
});
