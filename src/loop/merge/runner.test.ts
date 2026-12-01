import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type MergeFixture, mergeFixture } from '../../../test/helpers/loop.ts';
import type { Issue } from '../../core/schemas.ts';
import { addAttachment, getAttachment } from '../../services/attachments.ts';
import { claimIssue } from '../../services/claim.ts';
import { listIssueComments } from '../../services/comments.ts';
import { editIssue, moveIssue, reopenIssue, resumeIssue } from '../../services/issues.ts';
import { openSnapshot } from '../../services/read.ts';
import { executeWrite } from '../../services/write.ts';
import { BACKLOG_CONFIG } from '../../store/layout.ts';
import {
  closeComment,
  closePartStoppedText,
  docsOpenPartsText,
  docsWithoutPartsText,
  mergedComment,
  mergeHeldText,
  splitComment,
} from '../backlog-texts.ts';
import { LoopConfigSchema } from '../config.ts';
import {
  insertMergeJob,
  insertRun,
  kvGet,
  kvSet,
  listFailures,
  listMergeJobs,
  type MergeJobRow,
  selectStepEvents,
  updateMergeJob,
} from '../db/tables.ts';
import { executeAction } from '../execute.ts';
import { planTick } from '../plan.ts';
import { buildSnapshot } from '../snapshot.ts';
import { parseManifest } from '../split.ts';
import { BUILTIN_WORKFLOWS } from '../workflows.ts';
import { conflictFingerprint, verifyFingerprint } from './fingerprint.ts';
import { askMergeApproval, type JobPoint, runMergeJob } from './runner.ts';
import type { Timers } from './verify.ts';
import { mergeWorktreePath } from './worktree.ts';

/** Spitze von `main` auf dem Remote (ohne Remote: im Clone). */
const tipOf = (f: MergeFixture) =>
  f.remote === undefined
    ? f.git(f.clone, 'rev-parse', 'refs/heads/main')
    : f.git(f.remote, 'rev-parse', 'refs/heads/main');

const mergeDir = async (f: MergeFixture) =>
  mergeWorktreePath(f.cfg, f.paths, (await f.as('backstube')).homes, 'webapp');

const run = (f: MergeFixture, over: Parameters<MergeFixture['jobDeps']>[0] = {}) =>
  runMergeJob(f.job(), f.jobDeps(over) as Parameters<typeof runMergeJob>[1]);

/** Testhaken, der an `point` genau einmal `fn` ausführt. */
const at = (point: JobPoint, fn: () => unknown) => {
  let done = false;
  return {
    hooks: {
      jobPoint: async (_job: number, p: JobPoint) => {
        if (p !== point || done) return;
        done = true;
        await fn();
      },
    },
  };
};

/**
 * Der Mensch setzt das Issue fort, der Planer schaut es an (Sync, Snapshot, Regeln) und stellt
 * einen Merge-Job ein, der dann läuft. Liefert die Aktionen des Planers für das Issue, die der
 * Queue im Tick danach (`queue`, Regel 3.3) und das Ergebnis des neuen Jobs.
 */
async function resumeAndMerge(f: MergeFixture) {
  await resumeIssue(await f.b.context(), f.id);
  await f.refresh();
  f.order('issue', f.id);
  const d = f.deps();
  const planFor = async () =>
    planTick(await buildSnapshot(d, d.tick), {
      now: d.now(),
      cfg: d.cfg,
      workflows: d.workflows,
    }).filter((a) => 'issue' in a && a.issue === f.id);
  const actions = await planFor();
  const enqueue = actions.find((a) => a.kind === 'enqueue_merge');
  if (enqueue !== undefined) await executeAction(enqueue, d);
  const job = listMergeJobs(f.db, { issues: [f.id] })
    .sort((x, y) => x.id - y.id)
    .at(-1) as MergeJobRow;
  const queue = (await planFor()).filter((a) => a.rule === '3.3').map((a) => a.kind);
  const out =
    enqueue === undefined
      ? undefined
      : await runMergeJob(job, f.jobDeps() as Parameters<typeof runMergeJob>[1]);
  return { kinds: actions.map((a) => a.kind), queue, job, out };
}

/**
 * Die Frage »Mergen?« für den Job der Fixture, vom Menschen mit `merge` beantwortet; das Issue ist
 * danach fortgesetzt und der Job wieder `pending` (`backstube.md §2.6.5`, Freigabe je Job).
 */
async function approved(f: MergeFixture): Promise<string> {
  const decision = await askMergeApproval(f.deps(), f.job(), { issue: f.id }, []);
  await f.refresh();
  const owner = await f.b.context();
  await editIssue(owner, decision, { props: ['decision.chosen=merge'] });
  await moveIssue(owner, decision, { to: 'done' });
  await resumeIssue(owner, f.id);
  await f.refresh();
  updateMergeJob(f.db, f.jobId, { status: 'pending' });
  return decision;
}

const hasBranch = async (f: MergeFixture, branch: string) =>
  (await f.git(f.clone, 'branch', '--list', branch)) !== '';

const journalActions = (f: MergeFixture) =>
  selectStepEvents(f.db, { issue: f.id, limit: 200 })
    .filter((e) => e.status === 'started')
    .map((e) => `${e.rule} ${e.action}`)
    .reverse();

const bodies = async (f: MergeFixture) =>
  (await listIssueComments(await f.as('backstube'), f.id)).map((c) => c.body.trim());

/** Ein Abbruch zwischen dem Abschluss-Batch und dem Ende des Jobs: der Job wieder `pending`. */
const crashedAfterBatch = (f: MergeFixture) =>
  updateMergeJob(f.db, f.jobId, { status: 'pending', step: null });

/**
 * Der Mensch setzt das Issue nach dem Abschluss seines Jobs auf `phase` und setzt es fort; mit
 * `claim` holt ein Slot es und legt einen frischen Worktree an (`backstube.md §2.5.5`, Schritt 3,
 * und §2.6.3). Liefert den Pfad des Worktrees.
 */
async function movedOn(f: MergeFixture, phase: string, claim: boolean): Promise<string> {
  const owner = await f.b.context();
  await f.refresh();
  await editIssue(owner, f.id, { props: [`backstube.phase=${phase}`] });
  if ((await f.read(f.id)).state === 'on_hold') await resumeIssue(owner, f.id);
  await f.refresh();
  if (!claim) return f.worktree;
  const sync = { sleep: async () => {}, spawn: () => {} };
  await claimIssue(await f.as('bs-w1'), f.id, sync, { sync: 'always' });
  await f.refresh();
  const prepared = await f
    .deps()
    .workdirs.prepare({ issue: await f.read(f.id), workflow: BUILTIN_WORKFLOWS.direct });
  if (!('cwd' in prepared)) throw new Error(`worktree not prepared: ${JSON.stringify(prepared)}`);
  return prepared.cwd;
}

describe('runMergeJob', () => {
  test('green verify: one commit on the remote, issue done with repos webapp@sha, branch and worktree gone', async () => {
    const f = await mergeFixture({
      repo: {
        verify: ['env > .verify-env', 'true'],
        prepare: { run: ['touch .prepared'], when_changed: ['README'] },
      },
    });
    const before = await tipOf(f);

    const out = await run(f);

    const tip = await tipOf(f);
    expect(out).toEqual({ status: 'merged', newSha: tip });
    expect(await f.git(f.remote as string, 'rev-list', '--count', `${before}..${tip}`)).toBe('1');
    expect(await f.git(f.remote as string, 'log', '-1', '--format=%s|%an|%ae', tip)).toBe(
      'Add feature|backstube|backstube@backe.invalid',
    );
    expect(
      await f.git(
        f.remote as string,
        'log',
        '-1',
        '--format=%(trailers:key=Backe-Issue,valueonly)',
        tip,
      ),
    ).toBe(f.id);
    const issue = await f.read(f.id);
    expect(issue.state).toBe('done');
    expect(issue.repos).toEqual([`webapp@${tip}`]);
    expect(issue.props?.['backstube.status']).toBeUndefined();
    const comments = await listIssueComments(await f.as('backstube'), f.id);
    expect(comments.at(-1)?.body.trim()).toBe(
      `Merged into main as ${tip}; verify passed (2 commands).`,
    );
    expect(await hasBranch(f, `backstube/${f.id}`)).toBe(false);
    expect(existsSync(f.worktree)).toBe(false);
    expect(f.job()).toMatchObject({
      status: 'merged',
      step: null,
      new_sha: tip,
      base_sha: before,
      push_attempts: 0,
    });
    expect(kvGet(f.db, 'prepare_hash:webapp')).toBeDefined();
    expect(journalActions(f)).toEqual([
      '3.3 git.fetch',
      '3.3 git.merge',
      '3.3 gate',
      '3.3 verify',
      '3.3 publish',
      '3.3 backe.batch',
      '3.3 cleanup',
    ]);
    const cleanup = selectStepEvents(f.db, { issue: f.id, limit: 1 })[0];
    expect(JSON.parse(cleanup?.payload_json ?? '{}')).toMatchObject({
      branches: [{ repo: 'webapp', branch: `backstube/${f.id}` }],
    });
    // Env des Merge-Jobs nach backstube.md §2.12, mit absolutem BACKE_HOME der Engine.
    const env = await readFile(join(await mergeDir(f), '.verify-env'), 'utf8');
    expect(env).toContain('BACKE_LOOP_PHASE=merge\n');
    expect(env).toContain(`BACKE_LOOP_ISSUE=${f.id}\n`);
    expect(env).toContain(`BACKE_HOME=${f.b.homes.backeHome}\n`);
    expect(env).not.toContain('BACKE_USER=');
    expect(existsSync(join(await mergeDir(f), '.prepared'))).toBe(true);

    // Ein Issue-Worktree, der danach entsteht, zweigt vom Remote-Stand ab, nicht vom alten `main`.
    expect(await f.git(f.clone, 'rev-parse', 'refs/heads/main')).toBe(before);
    const next = await f.issue({ title: 'Next', state: 'in_progress', repos: ['webapp'] });
    await f.refresh();
    const prepared = await f
      .jobDeps()
      .workdirs.prepare({ issue: await f.read(next), workflow: BUILTIN_WORKFLOWS.direct });
    expect(prepared).toHaveProperty('cwd');
    expect(await f.git(f.clone, 'rev-parse', `refs/heads/backstube/${next}`)).toBe(tip);
  });

  test('conflict: status conflict, failures row with round 1 and the conflicting file, nothing published', async () => {
    const f = await mergeFixture();
    const human = await f.humanCommit('feature.txt', 'human\n');
    kvSet(f.db, `merge_gate:${f.jobId}`, 'bk-old');

    const out = await run(f);

    expect(out).toEqual({ status: 'conflict' });
    expect(kvGet(f.db, `merge_gate:${f.jobId}`)).toBeUndefined();
    expect(f.job()).toMatchObject({ status: 'conflict', step: null });
    expect(listFailures(f.db, f.id)).toMatchObject([
      {
        round: 1,
        kind: 'conflict',
        fingerprint: conflictFingerprint(['feature.txt']),
        merge_job_id: f.jobId,
        feedback: null,
      },
    ]);
    expect(await tipOf(f)).toBe(human);
    expect((await f.read(f.id)).state).toBe('review');
  });

  test('red verify: verify_failed, log attached as verify-<job>.log, log_ref and failures row', async () => {
    const f = await mergeFixture({ repo: { verify: ['true', 'echo boom >&2; exit 1'] } });
    const before = await tipOf(f);

    const out = await run(f);

    expect(out).toEqual({ status: 'verify_failed' });
    const name = `verify-${f.jobId}.log`;
    expect(f.job()).toMatchObject({ status: 'verify_failed', log_ref: name, step: null });
    const attachment = await getAttachment(await f.as('backstube'), f.id, name);
    expect(await readFile((attachment as { path: string }).path, 'utf8')).toBe(
      '$ true\n$ echo boom >&2; exit 1\nboom\n',
    );
    expect(listFailures(f.db, f.id)).toMatchObject([
      {
        round: 1,
        kind: 'verify_failed',
        fingerprint: verifyFingerprint([{ index: 1, output: 'boom\n' }], await mergeDir(f)),
        merge_job_id: f.jobId,
      },
    ]);
    expect(await tipOf(f)).toBe(before);
  });

  test('verify timeout: verify_failed with the timeout line in the log', async () => {
    const f = await mergeFixture({
      repo: { verify: ['sleep 3600'] },
      limits: { verify_timeout_min: 7 },
    });
    // Nur das Timeout des Laufs feuert, sofort; die Nachfrist bleibt aus, SIGTERM genügt `sleep`.
    const timers = {
      setTimeout: (fn: () => void, ms: number) => {
        if (ms === 7 * 60_000) setImmediate(fn);
        return 0;
      },
      clearTimeout: () => {},
    } as unknown as Timers;

    const out = await run(f, { timers });

    expect(out).toEqual({ status: 'verify_failed' });
    const attachment = await getAttachment(await f.as('backstube'), f.id, `verify-${f.jobId}.log`);
    expect(await readFile((attachment as { path: string }).path, 'utf8')).toContain(
      'verify timed out after 7 min\n',
    );
    expect(listFailures(f.db, f.id)).toMatchObject([{ kind: 'verify_failed', round: 1 }]);
  });

  test('failing prepare counts as verify_failed with its output', async () => {
    const f = await mergeFixture({
      repo: { prepare: { run: ['echo no deps >&2; exit 3'], when_changed: [] } },
    });

    const out = await run(f);

    expect(out).toEqual({ status: 'verify_failed' });
    const attachment = await getAttachment(await f.as('backstube'), f.id, `verify-${f.jobId}.log`);
    expect(await readFile((attachment as { path: string }).path, 'utf8')).toContain('no deps\n');
    expect(kvGet(f.db, 'prepare_hash:webapp')).toBeUndefined();
  });

  test('a parallel push before publishing: the second attempt on the new base succeeds', async () => {
    const f = await mergeFixture();
    let human = '';

    const out = await run(
      f,
      at('verified', async () => (human = await f.humanCommit('other.txt'))),
    );

    const tip = await tipOf(f);
    expect(out).toEqual({ status: 'merged', newSha: tip });
    expect(await f.git(f.remote as string, 'rev-parse', `${tip}^`)).toBe(human);
    expect(f.job()).toMatchObject({ status: 'merged', push_attempts: 1, base_sha: human });
  });

  test('push rejected push_retries times: push_rejected, issue on_hold, nothing published', async () => {
    const f = await mergeFixture({ limits: { push_retries: 1 } });
    let human = '';

    const out = await run(
      f,
      at('verified', async () => (human = await f.humanCommit('other.txt'))),
    );

    expect(out).toEqual({ status: 'held' });
    expect(f.job()).toMatchObject({ status: 'push_rejected', push_attempts: 1 });
    expect(await tipOf(f)).toBe(human);
    expect((await f.read(f.id)).state).toBe('on_hold');
    const comments = await listIssueComments(await f.as('backstube'), f.id);
    expect(comments.at(-1)?.body).toContain('rejected 1 times');
    expect(listFailures(f.db, f.id)).toEqual([]);
  });

  test('the remote refuses the push (hook, branch protection): on_hold at once, no retry, the line of git and the hint in the comment', async () => {
    const f = await mergeFixture({ limits: { push_retries: 3 } });
    const before = await tipOf(f);
    await writeFile(
      join(f.remote as string, 'hooks', 'pre-receive'),
      '#!/bin/sh\necho "protected branch" >&2\nexit 1\n',
      { mode: 0o755 },
    );

    const out = await run(f);

    expect(out).toEqual({ status: 'held' });
    expect(await tipOf(f)).toBe(before);
    expect(f.job()).toMatchObject({ status: 'pending', step: null, push_attempts: 0 });
    expect((await f.read(f.id)).state).toBe('on_hold');
    const comments = await listIssueComments(await f.as('backstube'), f.id);
    expect(comments.at(-1)?.body).toContain('[remote rejected]');
    expect(comments.at(-1)?.body).toContain('merge.via: github-pr');
    expect(journalActions(f).filter((a) => a === '3.3 publish')).toHaveLength(1);
  });

  test('unexpected errors in a row: rethrown below limits.attempts, then on_hold with the first line; a regular end resets the count', async () => {
    const f = await mergeFixture({ limits: { attempts: 2 } });
    const crash = (line: string) => ({
      hooks: {
        jobPoint: (_job: number, p: JobPoint) => {
          if (p === 'applied') throw new Error(`${line}\nsecond line`);
        },
      },
    });

    await expect(run(f, crash('boom 1'))).rejects.toThrow('boom 1');
    expect(kvGet(f.db, `job_errors:${f.jobId}`)).toBe('1');
    expect((await f.read(f.id)).state).toBe('review');

    updateMergeJob(f.db, f.jobId, { status: 'pending', step: null });
    expect(await run(f, crash('boom 2'))).toEqual({ status: 'held' });

    expect(kvGet(f.db, `job_errors:${f.jobId}`)).toBeUndefined();
    expect(f.job()).toMatchObject({ status: 'pending', step: null });
    expect((await f.read(f.id)).state).toBe('on_hold');
    const comments = await listIssueComments(await f.as('backstube'), f.id);
    expect(comments.at(-1)?.body).toContain('failed 2 times in a row');
    expect(comments.at(-1)?.body).toContain('boom 2');
    expect(comments.at(-1)?.body).not.toContain('second line');

    // Fortgesetzt beginnt die Zählung neu, und ein regulärer Lauf hinterlässt keinen Zähler.
    await f.refresh();
    await resumeIssue(await f.b.context(), f.id);
    await f.refresh();
    await expect(run(f, crash('boom 3'))).rejects.toThrow('boom 3');
    expect(kvGet(f.db, `job_errors:${f.jobId}`)).toBe('1');
    updateMergeJob(f.db, f.jobId, { status: 'pending', step: null });
    expect(await run(f)).toMatchObject({ status: 'merged' });
    expect(kvGet(f.db, `job_errors:${f.jobId}`)).toBeUndefined();
  });

  test('an aborted job that throws does not count toward the limit', async () => {
    const f = await mergeFixture({ limits: { attempts: 1 } });
    const ac = new AbortController();
    const hooks = {
      hooks: {
        jobPoint: () => {
          ac.abort();
          throw new Error('torn down');
        },
      },
    };

    await expect(run(f, { signal: ac.signal, ...hooks })).rejects.toThrow('torn down');

    expect(kvGet(f.db, `job_errors:${f.jobId}`)).toBeUndefined();
    expect((await f.read(f.id)).state).toBe('review');
  });

  test('path gate: gated with a decision, issue blocked; once approved the next run merges without asking again', async () => {
    const f = await mergeFixture({
      config: { gates: { paths: ['db/**'] } },
      files: { 'db/schema.sql': 'create table t;\n' },
    });
    const before = await tipOf(f);

    expect(await run(f)).toEqual({ status: 'gated' });

    expect(f.job()).toMatchObject({ status: 'gated', step: null });
    const decision = kvGet(f.db, `merge_gate:${f.jobId}`) as string;
    expect(decision).toBeDefined();
    const asked = await f.read(decision);
    expect(asked).toMatchObject({
      title: `Merge ${f.id}?`,
      assignee: f.b.handle,
      props: { kind: 'decision', 'backstube.asked_by': f.id },
    });
    const { snapshot: asking } = await openSnapshot(await f.as('backstube'));
    expect(asking.issues.get(decision)?.body).toContain('- db/schema.sql');
    const work = await f.read(f.id);
    expect(work.state).toBe('blocked');
    expect(work.blocked_by).toEqual([decision]);
    expect(work.props?.['backstube.merge']).toBe('manual');
    expect(await tipOf(f)).toBe(before);

    await f.refresh();
    const owner = await f.b.context();
    await editIssue(owner, decision, { props: ['decision.chosen=merge'] });
    await moveIssue(owner, decision, { to: 'done' });
    await resumeIssue(owner, f.id);
    await f.refresh();
    updateMergeJob(f.db, f.jobId, { status: 'pending' });

    const out = await run(f);

    expect(out).toMatchObject({ status: 'merged' });
    expect((await f.read(f.id)).state).toBe('done');
    const { snapshot } = await openSnapshot(await f.as('backstube'));
    const decisions = [...snapshot.issues.values()].filter(
      (i) => i.data.props?.['backstube.asked_by'] === f.id,
    );
    expect(decisions).toHaveLength(1);
  });

  test('paused at verified: pending, no commit, no failure', async () => {
    const f = await mergeFixture();
    const before = await tipOf(f);

    const out = await run(
      f,
      at('verified', () =>
        kvSet(f.db, 'paused', JSON.stringify({ all: false, repos: ['webapp'] })),
      ),
    );

    expect(out).toEqual({ status: 'pending' });
    expect(f.job()).toMatchObject({ status: 'pending', step: null });
    expect(await tipOf(f)).toBe(before);
    expect(listFailures(f.db, f.id)).toEqual([]);
    expect((await f.read(f.id)).state).toBe('review');
  });

  test('aborted: pending, nothing published', async () => {
    const f = await mergeFixture();
    const before = await tipOf(f);
    const ac = new AbortController();

    const out = await run(f, { signal: ac.signal, ...at('applied', () => ac.abort()) });

    expect(out).toEqual({ status: 'pending' });
    expect(f.job()).toMatchObject({ status: 'pending', step: null });
    expect(await tipOf(f)).toBe(before);
    expect(listFailures(f.db, f.id)).toEqual([]);
  });

  test('crash after publishing: the next run finds the commit by its trailer and only writes the batch', async () => {
    const f = await mergeFixture();
    const before = await tipOf(f);

    await expect(
      run(
        f,
        at('published', () => {
          throw new Error('crash');
        }),
      ),
    ).rejects.toThrow('crash');
    const published = await tipOf(f);
    expect(f.job()).toMatchObject({ status: 'running', step: 'publish' });
    updateMergeJob(f.db, f.jobId, { status: 'pending', step: null });

    const out = await run(f);

    expect(out).toEqual({ status: 'merged', newSha: published });
    expect(await tipOf(f)).toBe(published);
    expect(await f.git(f.remote as string, 'rev-list', '--count', `${before}..${published}`)).toBe(
      '1',
    );
    const issue = await f.read(f.id);
    expect(issue.state).toBe('done');
    expect(issue.repos).toEqual([`webapp@${published}`]);
    const comments = await listIssueComments(await f.as('backstube'), f.id);
    expect(comments.at(-1)?.body).toContain('found after a restart');
  });

  test('a crash after the done batch: once the human has reopened the issue and a slot claimed it for another phase, the requeued job writes nothing and keeps the fresh worktree', async () => {
    const f = await mergeFixture();
    expect(await run(f)).toMatchObject({ status: 'merged' });
    const published = await tipOf(f);
    const count = (await bodies(f)).length;
    crashedAfterBatch(f);

    await f.refresh();
    await reopenIssue(await f.b.context(), f.id, { to: 'todo' });
    const cwd = await movedOn(f, 'build', true);
    await writeFile(join(cwd, 'next.txt'), 'next\n');
    await f.git(cwd, 'add', '-A');
    await f.git(cwd, 'commit', '-q', '-m', 'next');

    // Der Commit im Ziel trägt die neue Arbeit nicht: kein Treffer, der Job endet wie in Schritt 1
    // ohne Commit (`left`).
    expect(await run(f)).toEqual({ status: 'merged' });
    expect(await tipOf(f)).toBe(published);
    const issue = await f.read(f.id);
    expect(issue).toMatchObject({ state: 'in_progress', assignee: 'bs-w1' });
    expect(issue.props).toMatchObject({ 'backstube.phase': 'build' });
    expect(await bodies(f)).toHaveLength(count);
    expect(existsSync(cwd)).toBe(true);
    expect(await hasBranch(f, `backstube/${f.id}`)).toBe(true);
    const events = selectStepEvents(f.db, { issue: f.id, limit: 200 }).reverse();
    expect(
      events.filter((e) => e.action === 'backe.batch' && e.status === 'succeeded'),
    ).toHaveLength(1);
    expect(events.filter((e) => e.action === 'finish').map((e) => e.status)).toEqual([
      'started',
      'skipped',
    ]);
    expect(f.job()).toMatchObject({ status: 'merged', new_sha: null });
  });

  test('an issue job whose issue leaves its merge phase after publishing writes nothing', async () => {
    const f = await mergeFixture();

    const out = await run(
      f,
      at('published', async () => {
        await editIssue(await f.b.context(), f.id, { props: ['backstube.phase=build'] });
        await f.refresh();
      }),
    );

    const tip = await tipOf(f);
    expect(out).toEqual({ status: 'merged', newSha: tip });
    const issue = await f.read(f.id);
    expect(issue.state).toBe('review');
    expect(issue.props).toMatchObject({ 'backstube.phase': 'build' });
    expect(issue.repos).toEqual([`webapp@backstube/${f.id}`]);
    expect(await bodies(f)).toEqual([]);
    expect(existsSync(f.worktree)).toBe(true);
  });

  test('the merge phase is the one with role backstube, whatever its name', async () => {
    const f = await mergeFixture({
      phase: 'ship',
      props: ['backstube.workflow=shipit'],
      config: {
        workflows: {
          shipit: {
            repo: 'required',
            cwd: 'repo',
            phases: [{ name: 'build' }, { name: 'ship', role: 'backstube' }],
          },
        },
      },
    });

    const out = await run(f);

    const tip = await tipOf(f);
    expect(out).toEqual({ status: 'merged', newSha: tip });
    const issue = await f.read(f.id);
    expect(issue.state).toBe('done');
    expect(issue.repos).toEqual([`webapp@${tip}`]);
  });

  test('without a remote: refused while main is checked out in the clone, update-ref once it is not', async () => {
    const f = await mergeFixture({ remote: false });
    const before = await tipOf(f);

    expect(await run(f)).toEqual({ status: 'held' });
    expect((await f.read(f.id)).state).toBe('on_hold');
    expect(f.job()).toMatchObject({ status: 'pending', step: null });
    const comments = await listIssueComments(await f.as('backstube'), f.id);
    expect(comments.at(-1)?.body).toContain(`checked out in ${f.clone}`);
    expect(await tipOf(f)).toBe(before);

    await f.git(f.clone, 'checkout', '-q', '--detach');
    await f.refresh();
    await resumeIssue(await f.b.context(), f.id);
    await f.refresh();

    const out = await run(f);

    const tip = await tipOf(f);
    expect(out).toEqual({ status: 'merged', newSha: tip });
    expect(await f.git(f.clone, 'rev-parse', `${tip}^`)).toBe(before);
    expect((await f.read(f.id)).state).toBe('done');
  });

  test('rebase without a remote, the change already on main: held, the tip of main unchanged', async () => {
    const f = await mergeFixture({ remote: false, config: { merge: { strategy: 'rebase' } } });
    // Erst ein anderer Commit: Der Cherry-Pick bekommt so einen eigenen Commit statt der Spitze des Branches.
    await f.humanCommit('earlier.txt');
    await f.git(f.clone, 'cherry-pick', `backstube/${f.id}`);
    await f.git(f.clone, 'checkout', '-q', '--detach');
    const before = await tipOf(f);

    expect(await run(f)).toEqual({ status: 'held' });

    expect(await tipOf(f)).toBe(before);
    expect(
      await f.git(f.clone, 'log', '-1', '--format=%(trailers:key=Backe-Issue,valueonly)', before),
    ).toBe('');
    expect((await f.read(f.id)).state).toBe('on_hold');
    const comments = await listIssueComments(await f.as('backstube'), f.id);
    expect(comments.at(-1)?.body).toContain('has no changes against the target');
  });

  test('merge strategy, the change already on main: held, no second commit', async () => {
    const f = await mergeFixture({ config: { merge: { strategy: 'merge' } } });
    await f.humanCommit('earlier.txt');
    await f.git(f.clone, 'cherry-pick', `backstube/${f.id}`);
    await f.git(f.clone, 'push', '-q', 'origin', 'main');
    const before = await tipOf(f);

    expect(await run(f)).toEqual({ status: 'held' });

    expect(await tipOf(f)).toBe(before);
    expect((await f.read(f.id)).state).toBe('on_hold');
    expect(f.job()).toMatchObject({ status: 'pending', step: null });
  });

  test('a job without base_sha whose commit is already on the target (database lost): finish, exactly one commit', async () => {
    const f = await mergeFixture();
    const before = await tipOf(f);
    await expect(
      run(
        f,
        at('published', () => {
          throw new Error('crash');
        }),
      ),
    ).rejects.toThrow('crash');
    const published = await tipOf(f);
    const fresh = insertMergeJob(f.db, {
      issue_id: f.id,
      repo: 'webapp',
      target: 'default',
      branch: `backstube/${f.id}`,
    });
    expect(fresh.base_sha).toBeNull();

    const out = await runMergeJob(fresh, f.jobDeps() as Parameters<typeof runMergeJob>[1]);

    expect(out).toEqual({ status: 'merged', newSha: published });
    expect(await f.git(f.remote as string, 'rev-list', '--count', `${before}..main`)).toBe('1');
    expect((await f.read(f.id)).state).toBe('done');
  });

  test('without a remote, main checked out during verify: held before publishing', async () => {
    const f = await mergeFixture({ remote: false });
    await f.git(f.clone, 'checkout', '-q', '--detach');
    const before = await tipOf(f);

    const out = await run(
      f,
      at('verified', () => f.git(f.clone, 'checkout', '-q', 'main')),
    );

    expect(out).toEqual({ status: 'held' });
    expect(await tipOf(f)).toBe(before);
    expect(await f.git(f.clone, 'status', '--porcelain')).toBe('');
    expect(f.job()).toMatchObject({ status: 'pending', step: null });
    expect((await f.read(f.id)).state).toBe('on_hold');
  });

  test('path gate: an open decision is not asked again; a declined one holds the issue', async () => {
    const f = await mergeFixture({
      config: { gates: { paths: ['db/**'] } },
      files: { 'db/schema.sql': 'create table t;\n' },
    });
    expect(await run(f)).toEqual({ status: 'gated' });
    const decision = kvGet(f.db, `merge_gate:${f.jobId}`) as string;
    updateMergeJob(f.db, f.jobId, { status: 'pending' });

    expect(await run(f)).toEqual({ status: 'gated' });
    expect(f.job()).toMatchObject({ status: 'gated', step: null });
    expect(kvGet(f.db, `merge_gate:${f.jobId}`)).toBe(decision);
    const { snapshot } = await openSnapshot(await f.as('backstube'));
    expect(
      [...snapshot.issues.values()].filter((i) => i.data.props?.['backstube.asked_by'] === f.id),
    ).toHaveLength(1);

    await f.refresh();
    const owner = await f.b.context();
    await editIssue(owner, decision, { props: ['decision.chosen=hold'] });
    await moveIssue(owner, decision, { to: 'done' });
    await f.refresh();
    updateMergeJob(f.db, f.jobId, { status: 'pending' });
    const before = await tipOf(f);

    expect(await run(f)).toEqual({ status: 'held' });

    expect(await tipOf(f)).toBe(before);
    expect(kvGet(f.db, `merge_gate:${f.jobId}`)).toBeUndefined();
    expect(f.job()).toMatchObject({ status: 'pending', step: null });
    expect((await f.read(f.id)).state).toBe('on_hold');
    const comments = await listIssueComments(await f.as('backstube'), f.id);
    expect(comments.at(-1)?.body.trim()).toBe(mergeHeldText(f.id, decision));
  });

  test('a branch without changes against the target: on_hold, no commit', async () => {
    const f = await mergeFixture({ files: {}, config: { merge: { strategy: 'rebase' } } });
    const before = await tipOf(f);

    expect(await run(f)).toEqual({ status: 'held' });

    expect(await tipOf(f)).toBe(before);
    expect((await f.read(f.id)).state).toBe('on_hold');
    const comments = await listIssueComments(await f.as('backstube'), f.id);
    expect(comments.at(-1)?.body).toContain('has no changes against the target');
    expect(f.job()).toMatchObject({ status: 'pending', step: null });
  });

  /** Ein Commit des Slots im Worktree des Issues. */
  async function slotCommit(f: MergeFixture, cwd: string, file: string): Promise<void> {
    await writeFile(join(cwd, file), `${file}\n`);
    await f.git(cwd, 'add', '-A');
    await f.git(cwd, 'commit', '-q', '-m', file);
  }

  test('a held job whose issue the human resumes on another phase publishes nothing and ends', async () => {
    const f = await mergeFixture({ files: {} });
    const before = await tipOf(f);
    expect(await run(f)).toEqual({ status: 'held' });
    expect(f.job()).toMatchObject({ status: 'pending', step: null });
    const count = (await bodies(f)).length;

    await movedOn(f, 'build', false);
    // Der Slot hat im Branch schon unfertige Arbeit committet.
    await slotCommit(f, f.worktree, 'half-done.txt');

    expect(await run(f)).toEqual({ status: 'merged' });
    expect(await tipOf(f)).toBe(before);
    const issue = await f.read(f.id);
    expect(issue.state).toBe('review');
    expect(issue.props).toMatchObject({ 'backstube.phase': 'build' });
    expect(await bodies(f)).toHaveLength(count);
    expect(existsSync(f.worktree)).toBe(true);
    expect(await hasBranch(f, `backstube/${f.id}`)).toBe(true);
    expect(f.job()).toMatchObject({ status: 'merged', step: null, new_sha: null });
    const events = selectStepEvents(f.db, { issue: f.id, limit: 200 }).reverse();
    expect(events.filter((e) => e.action === 'finish').map((e) => e.status)).toEqual([
      'started',
      'skipped',
    ]);
  });

  test('a held job whose issue the human resumes on phase merge runs as usual', async () => {
    const f = await mergeFixture({ files: {} });
    expect(await run(f)).toEqual({ status: 'held' });

    await slotCommit(f, f.worktree, 'fix.txt');
    await movedOn(f, 'merge', false);

    const out = await run(f);
    const tip = await tipOf(f);
    expect(out).toEqual({ status: 'merged', newSha: tip });
    const issue = await f.read(f.id);
    expect(issue.state).toBe('done');
    expect(issue.repos).toEqual([`webapp@${tip}`]);
  });

  test('new work on a branch whose earlier commit is published is merged, not closed with the old commit and deleted', async () => {
    const f = await mergeFixture({ assignee: 'bs-w1' });
    // Abschluss vom Menschen angehalten: Link und Kommentar, Phase `merge`, Branch bleibt.
    await run(
      f,
      at('published', async () => {
        await moveIssue(await f.b.context(), f.id, { to: 'on_hold' });
        await f.refresh();
      }),
    );
    const first = await tipOf(f);
    expect(await hasBranch(f, `backstube/${f.id}`)).toBe(true);
    // Zurück nach `build`, neue Arbeit auf demselben Branch, dann wieder `merge`.
    await movedOn(f, 'build', false);
    await slotCommit(f, f.worktree, 'more.txt');
    await movedOn(f, 'merge', false);
    const again = insertMergeJob(f.db, {
      issue_id: f.id,
      repo: 'webapp',
      target: 'default',
      branch: `backstube/${f.id}`,
    });

    const out = await runMergeJob(again, f.jobDeps() as Parameters<typeof runMergeJob>[1]);

    const tip = await tipOf(f);
    expect(tip).not.toBe(first);
    expect(out).toEqual({ status: 'merged', newSha: tip });
    expect(await f.git(f.remote as string, 'show', `${tip}:more.txt`)).toBe('more.txt');
    expect(await f.git(f.remote as string, 'rev-parse', `${tip}^`)).toBe(first);
    const issue = await f.read(f.id);
    expect(issue.state).toBe('done');
    expect(issue.repos).toEqual([`webapp@${tip}`]);
  });

  test('a published commit whose branch is unchanged closes via the trailer without applying again', async () => {
    const f = await mergeFixture({ assignee: 'bs-w1' });
    await run(
      f,
      at('published', async () => {
        await moveIssue(await f.b.context(), f.id, { to: 'on_hold' });
        await f.refresh();
      }),
    );
    const first = await tipOf(f);
    await movedOn(f, 'merge', false);
    const again = insertMergeJob(f.db, {
      issue_id: f.id,
      repo: 'webapp',
      target: 'default',
      branch: `backstube/${f.id}`,
    });

    const out = await runMergeJob(again, f.jobDeps() as Parameters<typeof runMergeJob>[1]);

    expect(out).toEqual({ status: 'merged', newSha: first });
    expect(await tipOf(f)).toBe(first);
    expect(listMergeJobs(f.db).find((j) => j.id === again.id)?.base_sha).toBeNull();
    expect((await f.read(f.id)).state).toBe('done');
  });

  test('backstube.merge manual, held after publishing: after resume the queue does not ask again, the new job finds the commit and closes', async () => {
    const f = await mergeFixture({ assignee: 'bs-w1', props: ['backstube.merge=manual'] });
    const first = await approved(f);

    const out = await run(
      f,
      at('published', async () => {
        await moveIssue(await f.b.context(), f.id, { to: 'on_hold' });
        await f.refresh();
      }),
    );

    const tip = await tipOf(f);
    expect(out).toEqual({ status: 'merged', newSha: tip });
    expect(await f.read(f.id)).toMatchObject({ state: 'on_hold' });

    const again = await resumeAndMerge(f);

    expect(again.kinds).toEqual(['enqueue_merge']);
    expect(again.queue).toEqual(['start_job']);
    expect(again.out).toEqual({ status: 'merged', newSha: tip });
    await f.refresh();
    expect(await f.read(f.id)).toMatchObject({ state: 'done' });
    expect(await tipOf(f)).toBe(tip);
    const { snapshot } = await openSnapshot(await f.as('backstube'));
    const asked = [...snapshot.issues.values()].filter(
      (i) => i.data.props?.['backstube.asked_by'] === f.id,
    );
    expect(asked.map((i) => i.data.id)).toEqual([first]);
  });

  test('backstube.merge manual without an approval for this job: step 3 asks, nothing is published; once approved the next run merges', async () => {
    const f = await mergeFixture({ props: ['backstube.merge=manual'] });
    const before = await tipOf(f);

    expect(await run(f)).toEqual({ status: 'gated' });

    expect(f.job()).toMatchObject({ status: 'gated', step: null });
    const decision = kvGet(f.db, `merge_gate:${f.jobId}`) as string;
    expect(await f.read(decision)).toMatchObject({
      title: `Merge ${f.id}?`,
      props: { kind: 'decision', 'backstube.asked_by': f.id },
    });
    expect(await f.read(f.id)).toMatchObject({ state: 'blocked', blocked_by: [decision] });
    expect(await tipOf(f)).toBe(before);

    await f.refresh();
    const owner = await f.b.context();
    await editIssue(owner, decision, { props: ['decision.chosen=merge'] });
    await moveIssue(owner, decision, { to: 'done' });
    await resumeIssue(owner, f.id);
    await f.refresh();
    updateMergeJob(f.db, f.jobId, { status: 'pending' });

    expect(await run(f)).toMatchObject({ status: 'merged' });
    expect((await f.read(f.id)).state).toBe('done');
  });

  test('backstube.merge manual after a hand reopen of a done issue: the queue starts the new job, step 1 finds no commit of its branch, step 3 asks', async () => {
    const f = await mergeFixture({ assignee: 'bs-w1' });
    expect(await run(f)).toMatchObject({ status: 'merged' });
    const first = await tipOf(f);
    await f.refresh();
    await reopenIssue(await f.b.context(), f.id, { to: 'todo' });
    const cwd = await movedOn(f, 'build', true);
    await editIssue(await f.b.context(), f.id, { props: ['backstube.merge=manual'] });
    await slotCommit(f, cwd, 'again.txt');
    await movedOn(f, 'merge', false);
    f.order('issue', f.id);
    const again = insertMergeJob(f.db, {
      issue_id: f.id,
      repo: 'webapp',
      target: 'default',
      branch: `backstube/${f.id}`,
    });
    const d = f.deps();
    const queue = planTick(await buildSnapshot(d, d.tick), {
      now: d.now(),
      cfg: d.cfg,
      workflows: d.workflows,
    }).filter((a) => a.rule === '3.3');
    // Der vorige Job hat mit `new_sha` gemergt: Die Queue fragt nicht vorab.
    expect(queue).toMatchObject([{ rule: '3.3', kind: 'start_job', job: again.id, issue: f.id }]);

    const out = await runMergeJob(again, f.jobDeps() as Parameters<typeof runMergeJob>[1]);

    expect(out).toEqual({ status: 'gated' });
    expect(await tipOf(f)).toBe(first);
    const decision = kvGet(f.db, `merge_gate:${again.id}`) as string;
    expect(await f.read(decision)).toMatchObject({
      title: `Merge ${f.id}?`,
      props: { kind: 'decision', 'backstube.asked_by': f.id },
    });
    expect(await f.read(f.id)).toMatchObject({ state: 'blocked', blocked_by: [decision] });
    expect(listMergeJobs(f.db).find((j) => j.id === again.id)).toMatchObject({ status: 'gated' });
  });

  test('a repository without verify commands is held before anything runs', async () => {
    const f = await mergeFixture();
    const before = await tipOf(f);
    const cfg = LoopConfigSchema.parse({ ...f.cfg, repos: { webapp: { verify: [] } } });

    expect(await run(f, { cfg })).toEqual({ status: 'held' });

    expect(await tipOf(f)).toBe(before);
    expect((await f.read(f.id)).state).toBe('on_hold');
    const comments = await listIssueComments(await f.as('backstube'), f.id);
    expect(comments.at(-1)?.body).toContain('has no verify commands');
  });

  test('a job held before its first step whose issue the human resumes on another phase ends without holding it again', async () => {
    const f = await mergeFixture();
    const cfg = LoopConfigSchema.parse({ ...f.cfg, repos: { webapp: { verify: [] } } });
    expect(await run(f, { cfg })).toEqual({ status: 'held' });
    const count = (await bodies(f)).length;

    await movedOn(f, 'build', false);

    expect(await run(f, { cfg })).toEqual({ status: 'merged' });
    const issue = await f.read(f.id);
    expect(issue.state).toBe('review');
    expect(issue.props).toMatchObject({ 'backstube.phase': 'build' });
    expect(await bodies(f)).toHaveLength(count);
    expect(existsSync(f.worktree)).toBe(true);
    expect(f.job()).toMatchObject({ status: 'merged', step: null, new_sha: null });
  });

  test('the error that reaches limits.attempts does not hold an issue that left its merge phase', async () => {
    const f = await mergeFixture({ limits: { attempts: 1 } });
    const before = await tipOf(f);

    const out = await run(
      f,
      at('applied', async () => {
        await editIssue(await f.b.context(), f.id, { props: ['backstube.phase=build'] });
        await f.refresh();
        throw new Error('boom');
      }),
    );

    expect(out).toEqual({ status: 'merged' });
    expect(await tipOf(f)).toBe(before);
    expect(kvGet(f.db, `job_errors:${f.jobId}`)).toBeUndefined();
    const issue = await f.read(f.id);
    expect(issue.state).toBe('review');
    expect(await bodies(f)).toEqual([]);
    expect(f.job()).toMatchObject({ status: 'merged', step: null, new_sha: null });
  });
});

describe('runMergeJob: docs jobs (backstube.md §2.5.5, §2.6.3)', () => {
  const PLAN_FILES = {
    'docs/spec.md': 'spec\n',
    'docs/plans/p1.md': '# Part one\n',
    'docs/plans/p2.md': '# Part two\n',
  };
  const twoPlans = {
    source: 'plans',
    parts: [
      { key: 'p1', title: 'Part one', plan: 'docs/plans/p1.md' },
      { key: 'p2', title: 'Part two', plan: 'docs/plans/p2.md' },
    ],
  };
  const SHA = 'abc1234def';

  /** Ein Issue mit Doku-Job: der Merge-Job der Fixture als `kind: docs`, `manifest` als `split.json`. */
  async function docsFixture(
    opts: Parameters<typeof mergeFixture>[0] & { manifest?: unknown } = {},
  ): Promise<MergeFixture> {
    const { manifest, ...rest } = opts;
    const f = await mergeFixture({ assignee: 'bs-w1', files: PLAN_FILES, ...rest });
    updateMergeJob(f.db, f.jobId, { kind: 'docs' });
    if (manifest !== undefined) {
      await addAttachment(await f.b.context(), f.id, {
        name: 'split.json',
        source: { kind: 'json', text: JSON.stringify(manifest) },
      });
      await f.refresh();
    }
    return f;
  }

  /** Zwei erledigte Teile des Issues; der erste trägt seinen Merge-Commit. */
  async function doneParts(f: MergeFixture): Promise<string[]> {
    const owner = await f.b.context();
    const one = await f.issue({ title: 'Part one', parent: f.id, repos: [`webapp@${SHA}`] });
    const two = await f.issue({ title: 'Part two', parent: f.id });
    for (const part of [one, two]) await moveIssue(owner, part, { to: 'done', force: true });
    await f.refresh();
    return [one, two];
  }

  async function strict(f: MergeFixture): Promise<void> {
    const config = await readFile(join(f.b.root, BACKLOG_CONFIG), 'utf8');
    await executeWrite(await f.b.context(), {
      kind: 'manual',
      subject: 'strict',
      changes: [
        {
          path: BACKLOG_CONFIG,
          content: config.replace(/\n}\n$/, ',\n  "workflow": { "strict": true }\n}\n'),
        },
      ],
    });
    await f.refresh();
  }

  const childrenOf = async (f: MergeFixture): Promise<Issue[]> => {
    const { snapshot } = await openSnapshot(await f.as('backstube'));
    return [...snapshot.issues.values()]
      .map((s) => s.data)
      .filter((i) => i.parent === f.id)
      .sort((x, y) => (x.rank ?? 0) - (y.rank ?? 0));
  };
  const hasManifest = (i: Issue) => (i.attachments ?? []).some((a) => a.name === 'split.json');
  const subject = (f: MergeFixture, sha: string) =>
    f.git(f.remote as string, 'log', '-1', '--format=%s', sha);
  const trailer = (f: MergeFixture, sha: string) =>
    f.git(f.remote as string, 'log', '-1', '--format=%(trailers:key=Backe-Issue,valueonly)', sha);

  test('a docs job squashes spec and plans with the docs title and splits in the same batch', async () => {
    const f = await docsFixture({ manifest: twoPlans });
    const before = await tipOf(f);

    const out = await run(f);

    const tip = await tipOf(f);
    expect(out).toEqual({ status: 'merged', newSha: tip });
    expect(await f.git(f.remote as string, 'rev-list', '--count', `${before}..${tip}`)).toBe('1');
    expect(await subject(f, tip)).toBe('Spec und Pläne: Add feature');
    expect(await trailer(f, tip)).toBe(f.id);
    expect(await f.git(f.remote as string, 'show', `${tip}:docs/plans/p2.md`)).toBe('# Part two');

    const issue = await f.read(f.id);
    expect(issue.state).toBe('todo');
    expect(issue.assignee).toBeUndefined();
    expect(issue.repos).toEqual([`webapp@${tip}`]);
    expect(issue.props).toMatchObject({ 'backstube.phase': 'close', 'backstube.status': 'done' });
    expect(hasManifest(issue)).toBe(false);
    const parts = await childrenOf(f);
    expect(parts.map((p) => p.title)).toEqual(['Part one', 'Part two']);
    expect(parts.map((p) => p.rank)).toEqual([1, 2]);
    expect(parts[1]?.depends_on).toEqual([parts[0]?.id]);
    expect(parts.map((p) => p.props?.['backstube.plan'])).toEqual([
      'docs/plans/p1.md',
      'docs/plans/p2.md',
    ]);
    expect(parts.map((p) => p.props?.['backstube.phase'])).toEqual(['build', 'build']);
    const manifest = parseManifest(twoPlans, f.cfg.limits);
    if ('invalid' in manifest) throw new Error(manifest.invalid);
    // Beide Kommentare aus demselben Batch; ihre Reihenfolge legt der Commit nicht fest.
    expect((await bodies(f)).slice(-2).sort()).toEqual(
      [mergedComment({ sha: tip, target: 'main', verify: 1 }), splitComment(manifest.parts)].sort(),
    );
    // Ein Batch: Merge-Commit, Teile und Parent zusammen, kein Zwischenstand.
    expect(journalActions(f)).toEqual([
      '3.3 git.fetch',
      '3.3 git.merge',
      '3.3 gate',
      '3.3 verify',
      '3.3 publish',
      '3.3 backe.batch',
      '3.3 cleanup',
    ]);
    expect(await hasBranch(f, `backstube/${f.id}`)).toBe(false);
    expect(existsSync(f.worktree)).toBe(false);
    expect(f.job()).toMatchObject({ status: 'merged', step: null, new_sha: tip });
  });

  test('in strict mode a docs job from review splits and moves the parent to todo via in_progress', async () => {
    const f = await docsFixture({ manifest: twoPlans });
    expect((await f.read(f.id)).state).toBe('review');
    await strict(f);

    expect(await run(f)).toMatchObject({ status: 'merged' });

    const issue = await f.read(f.id);
    expect(issue.state).toBe('todo');
    expect(issue.assignee).toBeUndefined();
    expect(issue.props).toMatchObject({ 'backstube.phase': 'close', 'backstube.status': 'done' });
    expect(await childrenOf(f)).toHaveLength(2);
  });

  test('in strict mode a parent with an open part waits on todo after its docs job from review', async () => {
    const f = await docsFixture({ files: { 'docs/spec.md': 'built\n' } });
    await f.issue({ title: 'Hand-made part', parent: f.id });
    await strict(f);

    expect(await run(f)).toMatchObject({ status: 'merged' });

    expect(await f.read(f.id)).toMatchObject({ state: 'todo' });
  });

  test('the split batch of a docs job forgets split_gate, so a later manifest asks again', async () => {
    const f = await docsFixture({ manifest: twoPlans });
    // Ein Abbruch zwischen dem Write der Freigabe und `kvDelete` ließ den Schlüssel stehen.
    kvSet(f.db, `split_gate:${f.id}`, 'bck-approved');

    expect(await run(f)).toMatchObject({ status: 'merged' });

    expect(await childrenOf(f)).toHaveLength(2);
    expect(kvGet(f.db, `split_gate:${f.id}`)).toBeUndefined();
  });

  test('a docs job after close moves the parent to done with the close comment', async () => {
    const f = await docsFixture({ state: 'in_progress', files: { 'docs/spec.md': 'built\n' } });
    const parts = await doneParts(f);
    await strict(f);

    const out = await run(f);

    const tip = await tipOf(f);
    expect(out).toEqual({ status: 'merged', newSha: tip });
    expect(await subject(f, tip)).toBe('Doku: Add feature');
    expect(await trailer(f, tip)).toBe(f.id);
    const issue = await f.read(f.id);
    expect(issue.state).toBe('done');
    expect(issue.repos).toEqual([`webapp@${tip}`]);
    expect(issue.props?.['backstube.phase']).toBeUndefined();
    expect(issue.props?.['backstube.status']).toBeUndefined();
    const close = closeComment(
      [
        { id: parts[0] as string, title: 'Part one', repo: 'webapp', sha: SHA },
        { id: parts[1] as string, title: 'Part two' },
      ].sort((x, y) => x.id.localeCompare(y.id)),
    );
    expect((await bodies(f)).slice(-2).sort()).toEqual(
      [mergedComment({ sha: tip, target: 'main', verify: 1 }), close].sort(),
    );
    expect(await childrenOf(f)).toHaveLength(2);
    expect(existsSync(f.worktree)).toBe(false);
  });

  test('an empty docs job finishes without a commit', async () => {
    const f = await docsFixture({ files: {} });
    await doneParts(f);
    const before = await tipOf(f);

    const out = await run(f);

    expect(out).toEqual({ status: 'merged' });
    expect(await tipOf(f)).toBe(before);
    const issue = await f.read(f.id);
    expect(issue.state).toBe('done');
    // Ohne Commit kein Link: der Eintrag bleibt beim Branch des Issues.
    expect(issue.repos).toEqual([`webapp@backstube/${f.id}`]);
    expect((await bodies(f)).at(-1)).toContain('All parts are done; closing the issue.');
    expect(journalActions(f)).toEqual([
      '3.3 git.fetch',
      '3.3 git.merge',
      '3.3 backe.batch',
      '3.3 cleanup',
    ]);
    expect(f.job()).toMatchObject({ status: 'merged', step: null, new_sha: null });
    expect(existsSync(f.worktree)).toBe(false);
  });

  test('gates.paths gates a docs job, backstube.merge manual does not', async () => {
    // Nur `backstube.merge: manual` vom Menschen: kein Pfad-Gate, der Runner fragt nicht.
    const manual = await docsFixture({ manifest: twoPlans, props: ['backstube.merge=manual'] });
    expect(await run(manual)).toMatchObject({ status: 'merged' });
    // Die Teile erben das Feld: Die Freigabe gilt ihrem Code.
    expect((await childrenOf(manual)).map((p) => p.props?.['backstube.merge'])).toEqual([
      'manual',
      'manual',
    ]);

    const f = await docsFixture({ manifest: twoPlans, config: { gates: { paths: ['docs/**'] } } });
    const before = await tipOf(f);

    expect(await run(f)).toEqual({ status: 'gated' });

    expect(f.job()).toMatchObject({ status: 'gated', step: null });
    const decision = kvGet(f.db, `merge_gate:${f.jobId}`) as string;
    const { snapshot: asking } = await openSnapshot(await f.as('backstube'));
    expect(asking.issues.get(decision)?.body).toContain('- docs/plans/p1.md');
    expect((await f.read(f.id)).state).toBe('blocked');
    expect(await tipOf(f)).toBe(before);
    expect(await childrenOf(f)).toEqual([]);

    await f.refresh();
    const owner = await f.b.context();
    await editIssue(owner, decision, { props: ['decision.chosen=merge'] });
    await moveIssue(owner, decision, { to: 'done' });
    await resumeIssue(owner, f.id);
    await f.refresh();
    updateMergeJob(f.db, f.jobId, { status: 'pending' });

    expect(await run(f)).toMatchObject({ status: 'merged' });
    const parent = await f.read(f.id);
    expect(parent.state).toBe('todo');
    // Das Pfad-Gate eines Doku-Jobs setzt kein `backstube.merge`; die Teile erben nichts.
    expect(parent.props?.['backstube.merge']).toBeUndefined();
    const parts = await childrenOf(f);
    expect(parts).toHaveLength(2);
    expect(parts.map((p) => p.props?.['backstube.merge'])).toEqual([undefined, undefined]);
  });

  /** Aus dem Wartezustand nach dem Split angehalten: `resume` führt dorthin zurück. */
  function expectHeldWaiting(issue: Issue): void {
    expect(issue).toMatchObject({ state: 'on_hold', paused_from: 'todo' });
    expect(issue.assignee).toBeUndefined();
    expect(issue.props).toMatchObject({ 'backstube.phase': 'close', 'backstube.status': 'done' });
  }

  test('a docs job without split.json and without sub-issues links, comments and holds instead of done', async () => {
    const f = await docsFixture();

    expect(await run(f)).toMatchObject({ status: 'merged' });

    const tip = await tipOf(f);
    const issue = await f.read(f.id);
    expectHeldWaiting(issue);
    expect(issue.repos).toEqual([`webapp@${tip}`]);
    const all = await bodies(f);
    expect(all).toContain(mergedComment({ sha: tip, target: 'main', verify: 1 }));
    expect(all).toContain(docsWithoutPartsText(tip));
    expect(await childrenOf(f)).toEqual([]);

    // Ein Abbruch nach dem Batch: Der nächste Versuch findet den eigenen Hold und schreibt nichts.
    const count = all.length;
    updateMergeJob(f.db, f.jobId, { status: 'pending', step: null });
    expect(await run(f)).toMatchObject({ status: 'merged' });
    expectHeldWaiting(await f.read(f.id));
    expect(await bodies(f)).toHaveLength(count);
  });

  test('in strict mode a docs job without sub-issues holds the parent from todo', async () => {
    const f = await docsFixture({ files: { 'docs/spec.md': 'built\n' } });
    await strict(f);

    expect(await run(f)).toMatchObject({ status: 'merged' });

    expectHeldWaiting(await f.read(f.id));
  });

  /** Der Mensch hält das Issue zwischen dem ersten Lesen des Abschlusses und dem Batch an. */
  describe.each([false, true])(
    'human hold before the docs finish batch (strict %s)',
    (strictMode) => {
      /** Das Gerüst (Teile) entsteht vor dem strikten Modus, der seine Moves sonst verböte. */
      async function setup(
        opts: Parameters<typeof docsFixture>[0],
        prepare: (f: MergeFixture) => Promise<void> = async () => {},
      ): Promise<MergeFixture> {
        const f = await docsFixture(opts);
        await prepare(f);
        if (strictMode) await strict(f);
        return f;
      }
      const runHeld = (f: MergeFixture) =>
        run(
          f,
          at('finishing', async () => {
            await moveIssue(await f.b.context(), f.id, { to: 'on_hold' });
            await f.refresh();
          }),
        );

      test('a split keeps the hold, records parts and link, and resumes into the waiting state', async () => {
        const f = await setup({ manifest: twoPlans });

        expect(await runHeld(f)).toMatchObject({ status: 'merged' });

        const tip = await tipOf(f);
        const issue = await f.read(f.id);
        expectHeldWaiting(issue);
        expect(issue.repos).toEqual([`webapp@${tip}`]);
        expect(hasManifest(issue)).toBe(false);
        expect(await childrenOf(f)).toHaveLength(2);
        await resumeIssue(await f.b.context(), f.id);
        await f.refresh();
        expect(await f.read(f.id)).toMatchObject({ state: 'todo' });
      });

      test('no parts: the hold stays, with link, merge comment and hold reason', async () => {
        const f = await setup({ files: { 'docs/spec.md': 'built\n' } });

        expect(await runHeld(f)).toMatchObject({ status: 'merged' });

        const tip = await tipOf(f);
        const issue = await f.read(f.id);
        expectHeldWaiting(issue);
        expect(issue.repos).toEqual([`webapp@${tip}`]);
        const all = await bodies(f);
        expect(all).toContain(mergedComment({ sha: tip, target: 'main', verify: 1 }));
        expect(all).toContain(docsWithoutPartsText(tip));
      });

      test('an open part: the hold stays and resume lands in the waiting state', async () => {
        const f = await setup({ files: { 'docs/spec.md': 'built\n' } });
        const part = await f.issue({ title: 'Hand-made part', parent: f.id });
        await f.refresh();

        expect(await runHeld(f)).toMatchObject({ status: 'merged' });

        expectHeldWaiting(await f.read(f.id));
        expect(await bodies(f)).toContain(docsOpenPartsText([part]));
        await resumeIssue(await f.b.context(), f.id);
        await f.refresh();
        expect(await f.read(f.id)).toMatchObject({ state: 'todo' });
      });

      test('all parts done: only link and merge comment, resume merges again and closes', async () => {
        const f = await setup(
          { state: 'in_progress', files: { 'docs/spec.md': 'built\n' } },
          async (g) => {
            await doneParts(g);
            // Die `close`-Session war der jüngste Run: Ein erneuter Merge ist ein Doku-Job.
            insertRun(g.db, {
              issue_id: g.id,
              phase: 'close',
              slot: 'bs-w1',
              harness: 'fake',
              cwd: '/x',
              handle: null,
              status: 'done',
              started_at: '2026-01-01T00:00:00.000Z',
              heartbeat_at: '2026-01-01T00:00:00.000Z',
            });
          },
        );

        expect(await runHeld(f)).toMatchObject({ status: 'merged' });

        const tip = await tipOf(f);
        const held = await f.read(f.id);
        expect(held).toMatchObject({ state: 'on_hold', paused_from: 'in_progress' });
        expect(held.props).toMatchObject({ 'backstube.phase': 'merge' });
        expect(held.repos).toEqual([`webapp@${tip}`]);
        expect(await bodies(f)).toEqual([mergedComment({ sha: tip, target: 'main', verify: 1 })]);
        expect(await hasBranch(f, `backstube/${f.id}`)).toBe(true);
        expect(existsSync(f.worktree)).toBe(true);

        const { kinds, job, out } = await resumeAndMerge(f);

        expect(kinds).toEqual(['enqueue_merge']);
        expect(job.kind).toBe('docs');
        expect(out).toMatchObject({ status: 'merged' });
        await f.refresh();
        const closed = await f.read(f.id);
        expect(closed.state).toBe('done');
        expect(closed.props?.['backstube.phase']).toBeUndefined();
        expect((await bodies(f)).some((body) => body.includes('Part one'))).toBe(true);
        expect(await hasBranch(f, `backstube/${f.id}`)).toBe(false);
      });

      test('a human block with all parts done is kept like a hold', async () => {
        const f = await setup(
          { state: 'in_progress', files: { 'docs/spec.md': 'built\n' } },
          async (g) => void (await doneParts(g)),
        );
        const blocker = await f.issue({ title: 'Blocker' });
        await f.refresh();

        const out = await run(
          f,
          at('finishing', async () => {
            await moveIssue(await f.b.context(), f.id, { to: 'blocked', blockedBy: [blocker] });
            await f.refresh();
          }),
        );

        expect(out).toMatchObject({ status: 'merged' });
        expect(await f.read(f.id)).toMatchObject({
          state: 'blocked',
          paused_from: 'in_progress',
          blocked_by: [blocker],
        });
      });

      test('a human block without parts ends on hold with the hint, so a finished blocker cannot strand it', async () => {
        const f = await setup({ files: { 'docs/spec.md': 'built\n' } });
        const blocker = await f.issue({ title: 'Blocker' });
        await f.refresh();

        const out = await run(
          f,
          at('finishing', async () => {
            await moveIssue(await f.b.context(), f.id, { to: 'blocked', blockedBy: [blocker] });
            await f.refresh();
          }),
        );

        expect(out).toMatchObject({ status: 'merged' });
        const issue = await f.read(f.id);
        expectHeldWaiting(issue);
        expect(issue.blocked_by).toBeUndefined();
        expect(await bodies(f)).toContain(docsWithoutPartsText(await tipOf(f)));
      });

      test('a stopped part: the hold stays with the hold reason', async () => {
        const f = await setup(
          { state: 'in_progress', files: { 'docs/spec.md': 'built\n' } },
          async (g) => {
            await doneParts(g);
            const stopped = await g.issue({ title: 'Stopped part', parent: g.id });
            await moveIssue(await g.b.context(), stopped, { to: 'cancelled' });
            await g.refresh();
          },
        );

        expect(await runHeld(f)).toMatchObject({ status: 'merged' });

        expectHeldWaiting(await f.read(f.id));
      });
    },
  );

  test.each([false, true])(
    'an issue job whose issue the human holds after publishing records the merge and keeps the hold (strict %s)',
    async (strictMode) => {
      const f = await mergeFixture({ assignee: 'bs-w1' });
      if (strictMode) await strict(f);

      const out = await run(
        f,
        at('published', async () => {
          await moveIssue(await f.b.context(), f.id, { to: 'on_hold' });
          await f.refresh();
        }),
      );

      const tip = await tipOf(f);
      expect(out).toEqual({ status: 'merged', newSha: tip });
      const issue = await f.read(f.id);
      expect(issue).toMatchObject({ state: 'on_hold', paused_from: 'review' });
      expect(issue.repos).toEqual([`webapp@${tip}`]);
      expect(await bodies(f)).toContain(mergedComment({ sha: tip, target: 'main', verify: 1 }));
      expect(await hasBranch(f, `backstube/${f.id}`)).toBe(true);

      // Fortgesetzt findet ein neuer Merge-Job den Commit im Ziel und schließt ab.
      const again = await resumeAndMerge(f);
      expect(again.kinds).toEqual(['enqueue_merge']);
      expect(again.out).toEqual({ status: 'merged', newSha: tip });
      await f.refresh();
      expect(await f.read(f.id)).toMatchObject({ state: 'done' });
      expect(await tipOf(f)).toBe(tip);
    },
  );

  test('an issue job whose issue the human blocks after publishing records the merge only', async () => {
    const f = await mergeFixture({ assignee: 'bs-w1' });
    const blocker = await f.issue({ title: 'Blocker' });
    await f.refresh();
    await strict(f);

    await run(
      f,
      at('published', async () => {
        await moveIssue(await f.b.context(), f.id, { to: 'blocked', blockedBy: [blocker] });
        await f.refresh();
      }),
    );

    const issue = await f.read(f.id);
    expect(issue).toMatchObject({ state: 'blocked', blocked_by: [blocker] });
    expect(issue.repos).toEqual([`webapp@${await tipOf(f)}`]);
  });

  test('a parent with an open sub-issue added by hand completes its own docs job and waits on it', async () => {
    const f = await docsFixture({ files: { 'docs/spec.md': 'built\n' } });
    const part = await f.issue({ title: 'Hand-made part', parent: f.id });
    await f.refresh();

    expect(await run(f)).toMatchObject({ status: 'merged' });

    // Nicht `done` (offene Teile), sondern wartend wie nach dem Split; Regel 2.6 schließt es ab.
    const tip = await tipOf(f);
    const issue = await f.read(f.id);
    expect(issue.state).toBe('todo');
    expect(issue.assignee).toBeUndefined();
    expect(issue.repos).toEqual([`webapp@${tip}`]);
    expect(issue.props).toMatchObject({ 'backstube.phase': 'close', 'backstube.status': 'done' });
    const all = await bodies(f);
    expect(all).toContain(mergedComment({ sha: tip, target: 'main', verify: 1 }));
    expect(all).toContain(docsOpenPartsText([part]));
  });

  test('a docs job after close with a cancelled part holds the parent instead of closing it silently', async () => {
    const f = await docsFixture({ state: 'in_progress', files: { 'docs/spec.md': 'built\n' } });
    const [, two] = await doneParts(f);
    const stopped = await f.issue({ title: 'Stopped part', parent: f.id });
    await moveIssue(await f.b.context(), stopped, { to: 'cancelled' });
    await f.refresh();

    expect(await run(f)).toMatchObject({ status: 'merged' });

    const tip = await tipOf(f);
    const issue = await f.read(f.id);
    expectHeldWaiting(issue);
    expect(issue.repos).toEqual([`webapp@${tip}`]);
    const all = await bodies(f);
    expect(all).toContain(mergedComment({ sha: tip, target: 'main', verify: 1 }));
    expect(all).toContain(closePartStoppedText(stopped, 'cancelled'));
    expect(two).toBeDefined();
  });

  test('a crash after publish resumes via the trailer and creates the parts once', async () => {
    const f = await docsFixture({ manifest: twoPlans });
    const before = await tipOf(f);

    await expect(
      run(
        f,
        at('published', () => {
          throw new Error('crash');
        }),
      ),
    ).rejects.toThrow('crash');
    const published = await tipOf(f);
    expect(await childrenOf(f)).toEqual([]);
    expect(hasManifest(await f.read(f.id))).toBe(true);
    updateMergeJob(f.db, f.jobId, { status: 'pending', step: null });

    expect(await run(f)).toEqual({ status: 'merged', newSha: published });
    expect(await childrenOf(f)).toHaveLength(2);
    const issue = await f.read(f.id);
    expect(issue).toMatchObject({ state: 'todo', repos: [`webapp@${published}`] });
    expect((await bodies(f)).some((b) => b.includes('found after a restart'))).toBe(true);

    // Noch ein Abbruch nach dem Batch: Die Wiederaufnahme findet den Commit, schreibt aber nichts.
    updateMergeJob(f.db, f.jobId, { status: 'pending', step: null });
    expect(await run(f)).toEqual({ status: 'merged', newSha: published });
    expect(await childrenOf(f)).toHaveLength(2);
    expect(await f.git(f.remote as string, 'rev-list', '--count', `${before}..main`)).toBe('1');
    expect((await f.read(f.id)).state).toBe('todo');
  });

  test('a crash after the split batch: once the human has set another phase, the requeued job writes nothing', async () => {
    const f = await docsFixture({ manifest: twoPlans });
    expect(await run(f)).toMatchObject({ status: 'merged' });
    const published = await tipOf(f);
    const count = (await bodies(f)).length;
    crashedAfterBatch(f);

    await movedOn(f, 'plan', false);

    expect(await run(f)).toEqual({ status: 'merged', newSha: published });
    const issue = await f.read(f.id);
    expect(issue.state).toBe('todo');
    expect(issue.props).toMatchObject({ 'backstube.phase': 'plan' });
    expect(await bodies(f)).toHaveLength(count);
    expect(await childrenOf(f)).toHaveLength(2);
  });

  test('a crash after the hold of an empty docs job: once the issue is claimed for another phase, the requeued job publishes nothing and keeps the fresh worktree', async () => {
    const f = await docsFixture({ files: {} });
    expect(await run(f)).toEqual({ status: 'merged' });
    expectHeldWaiting(await f.read(f.id));
    const before = await tipOf(f);
    const count = (await bodies(f)).length;
    crashedAfterBatch(f);

    // Der Slot hat im frischen Worktree schon etwas committet.
    const cwd = await movedOn(f, 'plan', true);
    await writeFile(join(cwd, 'docs-draft.md'), 'draft\n');
    await f.git(cwd, 'add', '-A');
    await f.git(cwd, 'commit', '-q', '-m', 'draft');

    expect(await run(f)).toEqual({ status: 'merged' });
    expect(await tipOf(f)).toBe(before);
    const issue = await f.read(f.id);
    expect(issue).toMatchObject({ state: 'in_progress', assignee: 'bs-w1' });
    expect(issue.props).toMatchObject({ 'backstube.phase': 'plan' });
    expect(await bodies(f)).toHaveLength(count);
    expect(existsSync(cwd)).toBe(true);
    expect(await hasBranch(f, `backstube/${f.id}`)).toBe(true);
    // Im Journal ein übersprungener Abschluss mit der Phase, kein zweiter Batch.
    const events = selectStepEvents(f.db, { issue: f.id, limit: 200 }).reverse();
    expect(
      events.filter((e) => e.action === 'backe.batch' && e.status === 'succeeded'),
    ).toHaveLength(1);
    expect(events.filter((e) => e.action === 'finish').map((e) => e.status)).toEqual([
      'started',
      'skipped',
    ]);
    expect(f.job()).toMatchObject({ status: 'merged', new_sha: null });
  });

  test('a docs job whose issue leaves phase merge between reading it and the batch writes nothing', async () => {
    const f = await docsFixture();
    const before = await tipOf(f);

    const out = await run(
      f,
      at('finishing', async () => {
        await editIssue(await f.b.context(), f.id, { props: ['backstube.phase=plan'] });
        await f.refresh();
      }),
    );

    // Veröffentlicht ist schon; der Abschluss schreibt aber weder Link noch Kommentar noch Hold.
    const tip = await tipOf(f);
    expect(tip).not.toBe(before);
    expect(out).toEqual({ status: 'merged', newSha: tip });
    const issue = await f.read(f.id);
    expect(issue.state).toBe('review');
    expect(issue.props).toMatchObject({ 'backstube.phase': 'plan' });
    expect(issue.repos).toEqual([`webapp@backstube/${f.id}`]);
    expect(await bodies(f)).toEqual([]);
    expect(existsSync(f.worktree)).toBe(true);
  });

  test('a conflicting docs job records a failure like an issue job', async () => {
    const f = await docsFixture({ manifest: twoPlans });
    const human = await f.humanCommit('docs/spec.md', 'human\n');

    expect(await run(f)).toEqual({ status: 'conflict' });

    expect(f.job()).toMatchObject({ status: 'conflict', step: null });
    expect(listFailures(f.db, f.id)).toMatchObject([
      {
        round: 1,
        kind: 'conflict',
        fingerprint: conflictFingerprint(['docs/spec.md']),
        merge_job_id: f.jobId,
      },
    ]);
    expect(await tipOf(f)).toBe(human);
    const issue = await f.read(f.id);
    expect(issue.state).toBe('review');
    expect(hasManifest(issue)).toBe(true);
    expect(await childrenOf(f)).toEqual([]);
  });

  test('an invalid manifest after publishing holds the issue and creates nothing', async () => {
    const f = await docsFixture({ manifest: { source: 'plans', parts: [] } });

    expect(await run(f)).toEqual({ status: 'held' });

    const tip = await tipOf(f);
    expect(await trailer(f, tip)).toBe(f.id);
    const issue = await f.read(f.id);
    expect(issue.state).toBe('on_hold');
    expect(hasManifest(issue)).toBe(true);
    expect(await childrenOf(f)).toEqual([]);
    expect((await bodies(f)).at(-1)).toContain('split.json is malformed');
    expect((await bodies(f)).at(-1)).toContain('Fix split.json (remove it and attach a valid one)');
    expect(f.job()).toMatchObject({ status: 'pending', step: null });
    expect(existsSync(f.worktree)).toBe(true);
  });
});
