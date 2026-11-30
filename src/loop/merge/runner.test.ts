import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type MergeFixture, mergeFixture } from '../../../test/helpers/loop.ts';
import { getAttachment } from '../../services/attachments.ts';
import { listIssueComments } from '../../services/comments.ts';
import { editIssue, moveIssue, resumeIssue } from '../../services/issues.ts';
import { openSnapshot } from '../../services/read.ts';
import { mergeHeldText } from '../backlog-texts.ts';
import { LoopConfigSchema } from '../config.ts';
import {
  insertMergeJob,
  kvGet,
  kvSet,
  listFailures,
  selectStepEvents,
  updateMergeJob,
} from '../db/tables.ts';
import { BUILTIN_WORKFLOWS } from '../workflows.ts';
import { conflictFingerprint, verifyFingerprint } from './fingerprint.ts';
import { type JobPoint, runMergeJob } from './runner.ts';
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

const hasBranch = async (f: MergeFixture, branch: string) =>
  (await f.git(f.clone, 'branch', '--list', branch)) !== '';

const journalActions = (f: MergeFixture) =>
  selectStepEvents(f.db, { issue: f.id, limit: 200 })
    .filter((e) => e.status === 'started')
    .map((e) => `${e.rule} ${e.action}`)
    .reverse();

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
});
