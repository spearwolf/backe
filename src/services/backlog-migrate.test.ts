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
import { legacyDecisionView } from '../core/decision.ts';
import type { Issue } from '../core/schemas.ts';
import { git } from '../git/exec.ts';
import { applyOperation } from '../ops/apply.ts';
import { type DoneInfo, planMigration } from '../ops/migrate-op.ts';
import { bodyHash, encodeBatchBody, encodeOp, type OpOf } from '../ops/operation.ts';
import { BACKLOG_CONFIG, issueFile, QUARANTINE } from '../store/layout.ts';
import { loadSnapshot } from '../store/snapshot.ts';
import { migrateBacklog } from './backlog-migrate.ts';
import { doneInfos, findDoneCommit } from './decision-history.ts';
import { decideIssue } from './issues.ts';
import { quarantineCommit } from './quarantine.ts';
import { syncNow } from './sync.ts';
import { verifyRange } from './verify.ts';
import { executeWrite } from './write.ts';

let v: V1Backlog;

beforeEach(async () => {
  v = await v1Backlog();
});

const PROPS = { kind: 'decision', 'decision.options': OPTIONS };
const noSleep = { sleep: async () => {} };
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
        ids.rejected,
      ].sort(),
    );
    expect(r.skipped).toEqual(
      expect.arrayContaining([
        { id: ids.noChosen, reason: 'done_without_answer' },
        { id: ids.parent, reason: 'has_children' },
        { id: ids.noOptions, reason: 'no_options' },
        { id: ids.edited, reason: 'answer_changed_after_done' },
      ]),
    );
    expect(r.skipped).toHaveLength(4);
    expect(r.dropped_chosen).toEqual([ids.rejected]);
    expect(r.warnings).toEqual([]);
  });

  test('--dry-run of a non-admin says that the real run needs an admin', async () => {
    await v.create('spw', { title: 'Export?', state: 'todo', props: PROPS });

    const r = await migrateBacklog(v.as.bob, { dryRun: true });

    expect(r.migrated).toHaveLength(1);
    expect(r.warnings).toEqual([expect.stringContaining('Admin')]);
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
    expect((await issue(ids.edited)).props?.['decision.chosen']).toBe('b');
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

  test('a migration that no longer fits the history after a replay goes to the conflict store', async () => {
    v = await v1Backlog({ remote: true });
    const id = await v.create('spw', { title: 'Export?', state: 'todo', props: PROPS });
    await v.answer('bob', id, { choice: 'b' });
    await syncNow(v.as.spw, noSleep);
    const bob = await (await otherHost(v.b, 'bob', (await testKey('bob')).priv)).context();
    await syncNow(bob, noSleep);
    let fired = false;
    // Vor dem Push der Umstellung beantwortet bob dieselbe Frage neu: gleiche Wahl, neuer Commit.
    const beforePush = async (_round: number, sha: string) => {
      const subject = await git(['log', '-1', '--format=%s', sha], { cwd: v.b.root });
      if (fired || !subject.stdout.startsWith('backlog migrate')) return;
      fired = true;
      await executeWrite(bob, { kind: 'op', op: { op: 'issue.reopen', id, from: 'done' } });
      await decideIssue(bob, id, { choice: ['b'] });
      await syncNow(bob, noSleep);
    };

    const err = await catchErrAsync(() =>
      migrateBacklog(v.as.spw, { dryRun: false }, { ...noSleep, hooks: { beforePush } }),
    );

    expect(fired).toBe(true);
    expect([err.code, err.message, err.hint]).toEqual([
      'conflict',
      expect.stringMatching(/passt nicht mehr zum Plan.*from_commit/),
      expect.stringContaining('backe backlog migrate'),
    ]);
    expect(err.details).toMatchObject({ commit: undefined, migrated: [] });
    expect(await version()).toBe(1);
    expect((await issue(id)).props?.kind).toBe('decision');
    expect((await verifyRange(v.b.root)).invalid).toEqual([]);
  });

  test('when another admin migrated first, ours is set aside and the report says so', async () => {
    v = await v1Backlog({ remote: true });
    await v.create('spw', { title: 'Export?', state: 'todo', props: PROPS });
    await syncNow(v.as.spw, noSleep);
    const other = await (await otherHost(v.b, 'spw', v.b.key.priv)).context();
    await syncNow(other, noSleep);
    let fired = false;
    // Vor unserem Push stellt dasselbe Backlog auf einem anderen Host um, mit einem Issue mehr.
    const beforePush = async (_round: number, sha: string) => {
      const subject = await git(['log', '-1', '--format=%s', sha], { cwd: v.b.root });
      if (fired || !subject.stdout.startsWith('backlog migrate')) return;
      fired = true;
      await executeWrite(other, {
        kind: 'op',
        op: { op: 'issue.create', title: 'Noch eine', state: 'todo', props: PROPS },
      });
      await migrateBacklog(other, { dryRun: false }, noSleep);
    };

    const err = await catchErrAsync(() =>
      migrateBacklog(v.as.spw, { dryRun: false }, { ...noSleep, hooks: { beforePush } }),
    );

    expect(fired).toBe(true);
    expect([err.code, err.message]).toEqual([
      'conflict',
      expect.stringContaining('schon umgestellt'),
    ]);
    expect(err.details).toMatchObject({ commit: undefined, migrated: [] });
    expect(await version()).toBe(2);
  });

  test('after a rebuild in the push round the report names the new HEAD', async () => {
    v = await v1Backlog({ remote: true });
    const id = await v.create('spw', { title: 'Export?', state: 'todo', props: PROPS });
    await syncNow(v.as.spw, noSleep);
    const bob = await (await otherHost(v.b, 'bob', (await testKey('bob')).priv)).context();
    await syncNow(bob, noSleep);
    let local: string | undefined;
    // Vor dem Push legt bob eine fremde Aufgabe an: Die Umstellung wird neu gebaut.
    const beforePush = async (_round: number, sha: string) => {
      const subject = await git(['log', '-1', '--format=%s', sha], { cwd: v.b.root });
      if (local !== undefined || !subject.stdout.startsWith('backlog migrate')) return;
      local = sha;
      await executeWrite(bob, { kind: 'op', op: { op: 'issue.create', title: 'Anderes' } });
      await syncNow(bob, noSleep);
    };

    const r = await migrateBacklog(
      v.as.spw,
      { dryRun: false },
      { ...noSleep, hooks: { beforePush } },
    );

    expect(r.migrated).toEqual([id]);
    expect(r.commit).toBe(await head());
    expect(r.commit).not.toBe(local);
    expect(r.pushed).toBe(r.commit);
    expect(await version()).toBe(2);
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
    ['a forged reason', 'Der Report braucht beides.', 'Erfunden.', 'answer.reason'],
  ] as [string, string | RegExp, string, string][])('%s is invalid', async (_, from, to, field) => {
    const { ids, op, files } = await honest();
    const path = issueFile(ids.doneKey);
    const forged = { ...files, [path]: (files[path] as string).replace(from, to) };

    const reasons = await reasonsOf(await forge(forged, op));

    expect(reasons).toEqual(expect.arrayContaining([expect.stringContaining(field)]));
  });

  test('an unrelated file in the commit is invalid', async () => {
    const { op, files } = await honest();
    const reasons = await reasonsOf(await forge({ ...files, 'notes.txt': 'x\n' }, op));
    expect(reasons).toEqual([expect.stringContaining('notes.txt')]);
  });

  test('an operation forged consistently with the file is still invalid', async () => {
    const { ids, op, files } = await honest();
    const path = issueFile(ids.doneKey);
    const issues = op.issues.map((e) =>
      e.id === ids.doneKey && e.answer !== undefined
        ? { ...e, answer: { ...e.answer, chosen: 'a' } }
        : e,
    );
    const forged = { ...files, [path]: (files[path] as string).replace('chosen: b', 'chosen: a') };

    const reasons = await reasonsOf(await forge(forged, { ...op, issues }));

    expect(reasons).toEqual(
      expect.arrayContaining([
        expect.stringContaining('answer.chosen'),
        expect.stringContaining('aufgezeichnete Operation'),
      ]),
    );
  });

  test('an issue left out of the commit is invalid', async () => {
    const { ids, op, files } = await honest();
    const { [issueFile(ids.options)]: _, ...rest } = files;
    const issues = op.issues.filter((e) => e.id !== ids.options);

    const reasons = await reasonsOf(await forge(rest, { ...op, issues }));

    expect(reasons).toEqual(
      expect.arrayContaining([expect.stringContaining(`${ids.options} ist nicht umgestellt`)]),
    );
  });

  test('a config change beyond the version is invalid', async () => {
    const { op, files } = await honest();
    const config = (files[BACKLOG_CONFIG] as string).replace('"spw"', '"spw", "bob"');

    const reasons = await reasonsOf(await forge({ ...files, [BACKLOG_CONFIG]: config }, op));

    expect(reasons).toEqual([expect.stringContaining('darf sich nur in version ändern')]);
  });

  test('backlog.migrate in a batch trailer gets no exception', async () => {
    const { op, files } = await honest();
    const sha = await rawCommit(v.b.root, {
      files,
      key: v.b.key,
      actor: 'spw',
      op: 'batch',
      body: encodeBatchBody([op]),
    });

    expect(await reasonsOf(sha)).toEqual(
      expect.arrayContaining([expect.stringContaining('type von')]),
    );
  });

  test('a conversion of an answer changed after done is invalid even if forced', async () => {
    const ids = await v1Variants(v);
    const s = await loadSnapshot(v.b.root);
    const done = await doneInfos(v.b.root, await head(), s);
    const info = (await findDoneCommit(v.b.root, await head(), issueFile(ids.edited))) as DoneInfo;
    done.set(ids.edited, { ...info, chosen: 'b' });
    const forced = planMigration(s, done).op;
    expect(forced.issues.map((e) => e.id)).toContain(ids.edited);
    const r = applyOperation(s, forced, { actor: 'spw', now: '2026-12-09T00:00:00Z' });
    const files = Object.fromEntries(
      r.changes.map((c) => [c.path, Buffer.from(c.content ?? '').toString('utf8')]),
    );

    const reasons = await reasonsOf(await forge(files, forced));

    expect(reasons).toEqual(
      expect.arrayContaining([expect.stringContaining(issueFile(ids.edited))]),
    );
  });

  test('body options changed after done: skipped, and a forced conversion is invalid', async () => {
    const body = 'Was tun?\n\n1. **Flach** — Export bleibt flach.\n2. **Tief** — verschachtelt.\n';
    const id = await v.create('spw', {
      title: 'Body',
      state: 'todo',
      body,
      props: { kind: 'decision' },
    });
    await v.answer('bob', id, { choice: '1' });
    const before = (await loadSnapshot(v.b.root)).issues.get(id)?.body as string;
    await v.write('spw', {
      op: 'issue.edit',
      id,
      body: { from_hash: bodyHash(before), to: before.replace('Flach', 'Alles neu') },
    });

    const dry = await migrateBacklog(v.as.spw, { dryRun: true });
    expect(dry.skipped).toEqual([{ id, reason: 'answer_changed_after_done' }]);

    const s = await loadSnapshot(v.b.root);
    const entity = s.issues.get(id) as { data: Issue; body: string };
    const info = (await findDoneCommit(v.b.root, await head(), issueFile(id))) as DoneInfo;
    const options = legacyDecisionView(entity.data.props, entity.body).options;
    const forced = planMigration(s, new Map([[id, { ...info, options }]])).op;
    expect(forced.issues.map((e) => e.id)).toEqual([id]);
    const r = applyOperation(s, forced, { actor: 'spw', now: '2026-12-09T00:00:00Z' });
    const files = Object.fromEntries(
      r.changes.map((c) => [c.path, Buffer.from(c.content ?? '').toString('utf8')]),
    );

    const reasons = await reasonsOf(await forge(files, forced));

    expect(reasons).toEqual(expect.arrayContaining([expect.stringContaining(issueFile(id))]));
  });

  /** Inhalte der Dateien von `sha` in dessen Parent; fehlend → `null` (gelöscht). */
  async function parentFiles(sha: string): Promise<Record<string, string | null>> {
    const { stdout } = await git(['diff', '--name-only', `${sha}^`, sha], { cwd: v.b.root });
    const out: Record<string, string | null> = {};
    for (const path of stdout.trim().split('\n')) {
      const shown = await git(['show', `${sha}^:${path}`], {
        cwd: v.b.root,
        okExitCodes: [0, 128],
      });
      out[path] = shown.exitCode === 0 ? shown.stdout : null;
    }
    return out;
  }

  /** Ein Quarantäne-Commit von `spw` an backe vorbei: `reverted` für `sha`, dazu `files`. */
  const revertByHand = (sha: string, files: Record<string, string | null>) =>
    rawCommit(v.b.root, {
      files: {
        ...files,
        [QUARANTINE]: `${JSON.stringify({ entries: [{ sha, decision: 'reverted', reason: 'r' }] }, null, 2)}\n`,
      },
      key: v.b.key,
      actor: 'spw',
      op: 'manual',
      subject: 'verify revert',
    });

  test('a partial revert of a migration gets no exception', async () => {
    const { ids, op, files } = await honest();
    const path = issueFile(ids.doneKey);
    const forged = await forge(
      { ...files, [path]: (files[path] as string).replace('by: bob', 'by: spw') },
      op,
    );
    const back = await parentFiles(forged);

    const revert = await revertByHand(forged, { [path]: back[path] as string });

    expect(await reasonsOf(revert)).toEqual(
      expect.arrayContaining([expect.stringContaining(`type von ${ids.doneKey}`)]),
    );
  });

  test('a revert naming a migration outside the history gets no exception', async () => {
    const { op, files } = await honest();
    const main = await forge(files, op);
    const side = await rawCommit(v.b.root, {
      files,
      key: v.b.key,
      actor: 'spw',
      op: encodeOp(op),
      subject: 'side',
      parents: [`${(await git(['rev-parse', `${main}^`], { cwd: v.b.root })).stdout.trim()}`],
    });
    await git(['reset', '-q', '--hard', main], { cwd: v.b.root });

    const revert = await revertByHand(side, await parentFiles(main));

    expect(await reasonsOf(revert)).toEqual(
      expect.arrayContaining([expect.stringContaining('type von')]),
    );
  });

  test('a revert that changes a plain file differently gets no exception', async () => {
    const { op, files } = await honest();
    const forged = await forge({ ...files, 'notes.txt': 'x\n' }, op);

    const revert = await revertByHand(forged, {
      ...(await parentFiles(forged)),
      'notes.txt': 'y\n',
    });

    expect(await reasonsOf(revert)).toEqual(
      expect.arrayContaining([expect.stringContaining('type von')]),
    );
  });

  test('a forged migration can be reverted by quarantine, and the chain verifies', async () => {
    const { ids, op, files } = await honest();
    const path = issueFile(ids.doneKey);
    const forged = await forge(
      { ...files, [path]: (files[path] as string).replace('by: bob', 'by: spw') },
      op,
    );

    await quarantineCommit(v.as.spw, { sha: forged, decision: 'reverted', reason: 'gefälscht' });

    const report = await verifyRange(v.b.root);
    expect(report.invalid).toEqual([]);
    expect(report.quarantined.map((q) => q.sha)).toEqual([forged]);
    expect(await version()).toBe(1);
    const back = await issue(ids.doneKey);
    expect([back.type, back.answer, back.props?.kind]).toEqual([undefined, undefined, 'decision']);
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
