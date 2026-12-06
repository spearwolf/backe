import { readFile, writeFile } from 'node:fs/promises';
import { type MergeFixture, mergeFixture } from '../../test/helpers/loop.ts';
import { BackeError } from '../core/errors.ts';
import { listIssueComments } from '../services/comments.ts';
import { editIssue, linkIssue, moveIssue, reopenIssue, unlinkIssue } from '../services/issues.ts';
import { LoopConfigSchema } from './config.ts';
import { listFailures, listMergeJobs, type MergeJobRow, updateMergeJob } from './db/tables.ts';
import { planOnce } from './engine.ts';
import { type JobPoint, runMergeJob } from './merge/runner.ts';
import { requestRevert } from './revert.ts';
import { readPaused } from './snapshot.ts';

const noSpawn = { sleep: async () => {}, spawn: () => {} };

/** Spitze von `main` auf dem Remote. */
const tipOf = (f: MergeFixture) => f.git(f.remote as string, 'rev-parse', 'refs/heads/main');

const run = (f: MergeFixture, job: MergeJobRow, over: Record<string, unknown> = {}) =>
  runMergeJob(job, f.jobDeps(over) as Parameters<typeof runMergeJob>[1]);

const jobRow = (f: MergeFixture, id: number) =>
  listMergeJobs(f.db).find((j) => j.id === id) as MergeJobRow;

/** Alle Kommentare des Issues der Fixture in einem Text (die Reihenfolge ist nicht fest). */
const commentsOf = async (f: MergeFixture) =>
  (await listIssueComments(await f.as('backstube'), f.id)).map((c) => c.body).join('\n');

const revertJobs = (f: MergeFixture) => listMergeJobs(f.db).filter((j) => j.kind === 'revert');

const request = (f: MergeFixture, issue: string, cascade = false) =>
  requestRevert({
    homes: f.b.homes,
    env: f.b.env,
    backlog: 'acme',
    issue,
    cascade,
    as: f.as,
  });

/** Testhaken, der an `point` genau einmal wirft. */
const crashAt = (point: JobPoint) =>
  hookAt(point, () => {
    throw new Error('crash');
  });

/** Testhaken, der an `point` genau einmal `fn` ausführt. */
function hookAt(point: JobPoint, fn: () => unknown) {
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
}

/** Commits auf `main` des Remotes in `from..main` mit dem Trailer `Backe-Revert: <id>`. */
const revertCommits = async (f: MergeFixture, from: string, id: string) =>
  (
    await f.git(
      f.remote as string,
      'log',
      '--format=%(trailers:key=Backe-Revert,valueonly)',
      `${from}..main`,
    )
  )
    .split('\n')
    .filter((v) => v.trim() === id).length;

/** `main` des Clones bekommt einen Merge-Commit (`--no-ff`) mit `file`, gepusht; liefert ihn. */
async function mergeCommit(f: MergeFixture, file: string): Promise<string> {
  await f.git(f.clone, 'checkout', '-q', '-b', `side-${file}`);
  await f.humanCommit(file);
  await f.git(f.clone, 'checkout', '-q', 'main');
  await f.git(f.clone, 'merge', '-q', '--no-ff', '-m', `merge ${file}`, `side-${file}`);
  await f.git(f.clone, 'push', '-q', 'origin', 'main');
  return f.git(f.clone, 'rev-parse', 'HEAD');
}

/**
 * Merged das Issue der Fixture über die Queue; liefert den Squash-Commit. Der Mensch holt `main`
 * danach in seinen Clone, damit seine Commits auf den Merge folgen.
 */
async function merged(f: MergeFixture): Promise<string> {
  const out = await run(f, f.job());
  expect(out.status).toBe('merged');
  if (f.remote !== undefined) await f.git(f.clone, 'pull', '-q', '--ff-only', 'origin', 'main');
  return out.newSha as string;
}

/** Ein erledigtes Issue `B`, das von `A` abhängt, mit eigenem Commit auf `main` (Trailer). */
async function doneDependent(f: MergeFixture, on: string): Promise<{ id: string; sha: string }> {
  const id = await f.issue({ title: 'Dependent', state: 'backlog', repos: ['webapp'], deps: [on] });
  const sha = await f.humanCommit(`dependent-${on}.txt`);
  const owner = await f.b.context();
  await linkIssue(owner, id, `webapp@${sha}`);
  await moveIssue(owner, id, { to: 'done' });
  return { id, sha };
}

describe('requestRevert', () => {
  test('without dependents: one revert job of the squash commit; it reverts, reopens on_hold and nothing restarts', async () => {
    const f = await mergeFixture({ assignee: 'bs-w1' });
    const squash = await merged(f);
    // Ein liegengebliebener Branch des Issues überlebt den Revert nicht.
    await f.git(f.clone, 'branch', `backstube/${f.id}`, squash);

    const out = await request(f, f.id);

    expect(out).toEqual({ jobs: [{ id: expect.any(Number), issue: f.id }] });
    const [job] = revertJobs(f);
    expect(job).toMatchObject({
      issue_id: f.id,
      kind: 'revert',
      repo: 'webapp',
      target: 'default',
      branch: squash,
      status: 'pending',
    });

    const result = await run(f, job as MergeJobRow);

    const tip = await tipOf(f);
    expect(result).toEqual({ status: 'merged', newSha: tip });
    expect(await f.git(f.remote as string, 'rev-parse', `${tip}^`)).toBe(squash);
    expect(await f.git(f.remote as string, 'log', '-1', '--format=%B', tip)).toBe(
      `Revert "Add feature"\n\nThis reverts commit ${squash}.\n\nBacke-Revert: ${f.id}`,
    );
    expect(await f.git(f.remote as string, 'log', '-1', '--format=%an', tip)).toBe('backstube');
    expect(await f.git(f.remote as string, 'ls-tree', '--name-only', tip)).not.toContain(
      'feature.txt',
    );
    const issue = await f.read(f.id);
    expect(issue.state).toBe('on_hold');
    expect(issue.paused_from).toBe('backlog');
    expect(issue.props?.['backstube.phase']).toBeUndefined();
    expect(issue.props?.['backstube.status']).toBeUndefined();
    expect(issue.props?.['backstube.round']).toBe(0);
    expect(issue.props?.['backstube.attempts']).toBe(0);
    const comments = await commentsOf(f);
    expect(comments).toContain(`Reverted on main as ${tip}`);
    // Der Grund des Holds ist der Transition-Kommentar, wie ihn die Schnellansicht liest.
    const hold = (await listIssueComments(await f.as('backstube'), f.id)).find(
      (c) => c.to === 'on_hold',
    );
    expect(hold?.body).toContain(`Reverted on main as ${tip}`);
    expect((await f.git(f.clone, 'branch', '--list', `backstube/${f.id}`)) === '').toBe(true);
    expect(jobRow(f, (job as MergeJobRow).id)).toMatchObject({ status: 'merged', new_sha: tip });

    const { actions } = await planOnce({
      homes: f.b.homes,
      env: f.b.env,
      backlog: 'acme',
      sync: noSpawn,
    });
    expect(actions.filter((a) => 'issue' in a && a.issue === f.id)).toEqual([]);
  });

  test('a done dependent: named, nothing enqueued; with cascade two jobs, the dependent first', async () => {
    const f = await mergeFixture();
    const squash = await merged(f);
    const b = await doneDependent(f, f.id);

    expect(await request(f, f.id)).toEqual({ dependents: [b.id] });
    expect(revertJobs(f)).toEqual([]);

    const out = await request(f, f.id, true);

    expect(out).toEqual({
      jobs: [
        { id: expect.any(Number), issue: b.id },
        { id: expect.any(Number), issue: f.id },
      ],
    });
    expect(revertJobs(f).map((j) => [j.issue_id, j.branch])).toEqual([
      [b.id, b.sha],
      [f.id, squash],
    ]);
    // Noch einmal: dieselben Jobs, keine neuen.
    expect(await request(f, f.id, true)).toEqual(out);
    expect(revertJobs(f)).toHaveLength(2);
  });

  test('without a repos link the squash commit is found by its Backe-Issue trailer', async () => {
    const f = await mergeFixture();
    const squash = await merged(f);
    const owner = await f.b.context();
    await unlinkIssue(owner, f.id, 'webapp');
    await linkIssue(owner, f.id, 'webapp');

    await request(f, f.id);

    expect(revertJobs(f).map((j) => j.branch)).toEqual([squash]);
  });

  test('an issue that is not done, or done without a commit in the target: validation', async () => {
    const f = await mergeFixture();
    await expect(request(f, f.id)).rejects.toMatchObject({ code: 'validation' });
    const other = await f.issue({ title: 'Never merged', state: 'backlog', repos: ['webapp'] });
    await moveIssue(await f.b.context(), other, { to: 'done' });
    const err = await request(f, other).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BackeError);
    expect(err).toMatchObject({ code: 'validation' });
    expect(revertJobs(f)).toEqual([]);
  });
});

describe('requestRevert refusals', () => {
  test('without loop config: not_found; an unknown issue: not_found', async () => {
    const f = await mergeFixture();
    const other = requestRevert({
      homes: f.b.homes,
      env: f.b.env,
      backlog: 'other',
      issue: f.id,
      cascade: false,
      as: f.as,
    });
    await expect(other).rejects.toMatchObject({ code: 'not_found' });
    await expect(request(f, 'bk-nope')).rejects.toMatchObject({ code: 'not_found' });
  });

  test('a done issue without repo, or in a repo without verify: validation', async () => {
    const f = await mergeFixture();
    const bare = await f.issue({ title: 'No repo', state: 'done' });
    await expect(request(f, bare)).rejects.toMatchObject({ code: 'validation' });

    await merged(f);
    const raw = JSON.parse(await readFile(f.paths.config, 'utf8'));
    await writeFile(f.paths.config, JSON.stringify({ ...raw, repos: { webapp: { verify: [] } } }));
    await expect(request(f, f.id)).rejects.toMatchObject({ code: 'validation' });
    expect(revertJobs(f)).toEqual([]);
  });

  test('a chain of done dependents: all reverted, newest merge first', async () => {
    const f = await mergeFixture();
    await merged(f);
    const b = await doneDependent(f, f.id);
    const c = await doneDependent(f, b.id);

    expect(await request(f, f.id)).toEqual({ dependents: [b.id, c.id].sort() });
    const out = await request(f, f.id, true);

    expect('jobs' in out && out.jobs.map((j) => j.issue)).toEqual([c.id, b.id, f.id]);
  });
});

describe('requestRevert: only single squash commits', () => {
  test('a merge strategy other than squash: validation, nothing enqueued', async () => {
    const f = await mergeFixture();
    await merged(f);
    const raw = JSON.parse(await readFile(f.paths.config, 'utf8'));
    await writeFile(f.paths.config, JSON.stringify({ ...raw, merge: { strategy: 'merge' } }));

    const err = await request(f, f.id).catch((e: unknown) => e);

    expect(err).toMatchObject({ code: 'validation' });
    expect((err as BackeError).message).toContain('squash');
    expect(revertJobs(f)).toEqual([]);
  });

  test('a linked merge commit (two parents): validation naming the commit', async () => {
    const f = await mergeFixture();
    await merged(f);
    const merge = await mergeCommit(f, 'side.txt');
    const owner = await f.b.context();
    await unlinkIssue(owner, f.id, 'webapp');
    await linkIssue(owner, f.id, `webapp@${merge}`);

    const err = await request(f, f.id).catch((e: unknown) => e);

    expect(err).toMatchObject({ code: 'validation' });
    expect((err as BackeError).message).toContain(merge);
    expect((err as BackeError).message).toContain('2 parents');
    expect(revertJobs(f)).toEqual([]);
  });

  test('a done dependent without a commit in the target: validation naming it, with a hint', async () => {
    const f = await mergeFixture();
    await merged(f);
    const dep = await f.issue({ title: 'Dep', state: 'backlog', repos: ['webapp'], deps: [f.id] });
    await moveIssue(await f.b.context(), dep, { to: 'done' });

    const err = await request(f, f.id, true).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(BackeError);
    expect(err).toMatchObject({ code: 'validation', details: { dependent: dep } });
    expect((err as BackeError).message).toContain(dep);
    expect((err as BackeError).hint).toContain(`backe issue update ${dep} --rm-dep`);
    expect(revertJobs(f)).toEqual([]);
  });
});

describe('revert job', () => {
  test('a merge commit in branch (not revertable): conflict with a comment, nothing thrown, issue done', async () => {
    const f = await mergeFixture();
    await merged(f);
    await request(f, f.id);
    const merge = await mergeCommit(f, 'side.txt');
    const job = revertJobs(f)[0] as MergeJobRow;
    updateMergeJob(f.db, job.id, { branch: merge });
    const before = await tipOf(f);

    expect(await run(f, jobRow(f, job.id))).toEqual({ status: 'conflict' });

    expect(await tipOf(f)).toBe(before);
    expect(await commentsOf(f)).toContain('cannot be reverted as a single change (2 parents)');
    expect((await f.read(f.id)).state).toBe('done');
  });

  test('reopened by the human before the revert ran: conflict with a comment, nothing applied', async () => {
    const f = await mergeFixture();
    await merged(f);
    await request(f, f.id);
    await reopenIssue(await f.b.context(), f.id);
    const before = await tipOf(f);

    expect(await run(f, revertJobs(f)[0] as MergeJobRow)).toEqual({ status: 'conflict' });

    expect(await tipOf(f)).toBe(before);
    expect(await commentsOf(f)).toContain('no longer done (now backlog)');
    expect((await f.read(f.id)).state).toBe('backlog');
  });

  test('reopened by the human after publishing: the batch writes nothing and the new branch stays', async () => {
    const f = await mergeFixture();
    const squash = await merged(f);
    await request(f, f.id);
    const job = revertJobs(f)[0] as MergeJobRow;
    await expect(run(f, job, crashAt('published'))).rejects.toThrow('crash');
    updateMergeJob(f.db, job.id, { status: 'pending', step: null });
    await reopenIssue(await f.b.context(), f.id, { to: 'in_progress' });
    // Ein Slot baut schon neu: sein Branch darf nicht verschwinden.
    await f.git(f.clone, 'branch', `backstube/${f.id}`, squash);

    const out = await run(f, jobRow(f, job.id));

    expect(out.status).toBe('merged');
    expect((await f.read(f.id)).state).toBe('in_progress');
    expect(await f.git(f.clone, 'branch', '--list', `backstube/${f.id}`)).not.toBe('');
  });

  test('own reopen batch written, crash before cleanup: the next run cleans up the leftover branch', async () => {
    const f = await mergeFixture();
    const squash = await merged(f);
    await request(f, f.id);
    const job = revertJobs(f)[0] as MergeJobRow;
    await expect(run(f, job, crashAt('published'))).rejects.toThrow('crash');
    updateMergeJob(f.db, job.id, { status: 'pending', step: null });
    // Der Stand nach dem eigenen Reopen-Batch: on_hold, ohne backstube.phase.
    const owner = await f.b.context();
    await reopenIssue(owner, f.id);
    await moveIssue(owner, f.id, { to: 'on_hold' });
    await editIssue(owner, f.id, { unsetProps: ['backstube.phase'] });
    await f.git(f.clone, 'branch', `backstube/${f.id}`, squash);

    expect((await run(f, jobRow(f, job.id))).status).toBe('merged');

    expect(await f.git(f.clone, 'branch', '--list', `backstube/${f.id}`)).toBe('');
  });
  test('conflict: the issue stays done with a comment, status conflict, no failures, no integrate', async () => {
    const f = await mergeFixture({ assignee: 'bs-w1' });
    const squash = await merged(f);
    await f.humanCommit('feature.txt', 'changed by a human\n');
    const before = await tipOf(f);
    await request(f, f.id);

    const out = await run(f, revertJobs(f)[0] as MergeJobRow);

    expect(out).toEqual({ status: 'conflict' });
    expect(await tipOf(f)).toBe(before);
    expect((await f.read(f.id)).state).toBe('done');
    const comments = await commentsOf(f);
    expect(comments).toContain(`Reverting ${squash}`);
    expect(comments).toContain('feature.txt');
    expect(listFailures(f.db, f.id)).toEqual([]);
    const { actions } = await planOnce({
      homes: f.b.homes,
      env: f.b.env,
      backlog: 'acme',
      sync: noSpawn,
    });
    expect(actions.filter((a) => 'issue' in a && a.issue === f.id)).toEqual([]);
  });

  test('red verify: verify_failed, the issue stays done with the log named, no failures', async () => {
    const f = await mergeFixture();
    await merged(f);
    await request(f, f.id);
    // Rot nur mit dem Revert: Auf der Basis liegt `feature.txt` noch (`backstube.md §2.6.3`).
    const cfg = LoopConfigSchema.parse({
      ...f.cfg,
      repos: { webapp: { verify: ['test -e feature.txt'] } },
    });
    const job = revertJobs(f)[0] as MergeJobRow;

    expect(await run(f, job, { cfg })).toEqual({ status: 'verify_failed' });

    expect((await f.read(f.id)).state).toBe('done');
    const comments = await commentsOf(f);
    expect(comments).toContain(`verify-${job.id}.log`);
    expect(jobRow(f, job.id)).toMatchObject({ log_ref: `verify-${job.id}.log` });
    expect(listFailures(f.db, f.id)).toEqual([]);
  });

  test('verify red on the target itself: the revert waits, the repo is paused, the issue hears nothing', async () => {
    const f = await mergeFixture();
    await merged(f);
    await request(f, f.id);
    const before = await commentsOf(f);
    const cfg = LoopConfigSchema.parse({ ...f.cfg, repos: { webapp: { verify: ['false'] } } });
    const job = revertJobs(f)[0] as MergeJobRow;

    expect(await run(f, job, { cfg })).toEqual({ status: 'pending' });

    expect(jobRow(f, job.id)).toMatchObject({ status: 'pending', log_ref: null });
    expect(readPaused(f.db).repos).toEqual(['webapp']);
    expect((await f.read(f.id)).state).toBe('done');
    expect(await commentsOf(f)).toEqual(before);
  });

  test('obstacles end the job with a comment, the issue stays done: no verify, nothing left to revert, push rejected', async () => {
    const f = await mergeFixture({ limits: { push_retries: 1 } });
    const squash = await merged(f);
    await request(f, f.id);
    const job = revertJobs(f)[0] as MergeJobRow;
    const noVerify = LoopConfigSchema.parse({ ...f.cfg, repos: { webapp: { verify: [] } } });

    expect(await run(f, job, { cfg: noVerify })).toEqual({ status: 'conflict' });
    expect(await commentsOf(f)).toContain('has no verify commands');

    await request(f, f.id);
    const pushed = revertJobs(f).at(-1) as MergeJobRow;
    const out = await run(
      f,
      pushed,
      hookAt('verified', () => f.humanCommit('other.txt')),
    );
    expect(out).toEqual({ status: 'push_rejected' });
    expect(await commentsOf(f)).toContain('rejected 1 times in a row');

    await f.git(f.clone, 'rm', '-q', 'feature.txt');
    await f.git(f.clone, 'commit', '-q', '-m', 'human removes the feature');
    await f.git(f.clone, 'push', '-q', 'origin', 'main');
    await request(f, f.id);
    const empty = revertJobs(f).at(-1) as MergeJobRow;
    expect(await run(f, empty)).toEqual({ status: 'conflict' });
    expect(await commentsOf(f)).toContain(
      `Reverting ${squash} on main failed: the target no longer contains its changes`,
    );

    expect((await f.read(f.id)).state).toBe('done');
    expect(revertJobs(f).map((j) => j.status)).toEqual(['conflict', 'push_rejected', 'conflict']);
    expect(listFailures(f.db, f.id)).toEqual([]);
  });

  test('refused push and repeated unexpected errors end the job with a comment, the issue stays done', async () => {
    const f = await mergeFixture({ limits: { attempts: 1 } });
    const squash = await merged(f);
    await request(f, f.id);
    const hook = `${f.remote as string}/hooks/pre-receive`;
    await writeFile(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });

    expect(await run(f, revertJobs(f)[0] as MergeJobRow)).toEqual({ status: 'push_rejected' });
    expect(await commentsOf(f)).toContain(
      `Reverting ${squash} on main failed: the remote refused the push`,
    );

    await writeFile(hook, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await request(f, f.id);
    const broken = revertJobs(f).at(-1) as MergeJobRow;
    const out = await run(f, broken, crashAt('applied'));

    expect(out).toEqual({ status: 'conflict' });
    expect(await commentsOf(f)).toContain(
      'failed 1 times in a row (limits.attempts) with an unexpected error: crash',
    );
    expect(jobRow(f, broken.id)).toMatchObject({ status: 'conflict', step: null });
    expect((await f.read(f.id)).state).toBe('done');
    expect(listFailures(f.db, f.id)).toEqual([]);
  });

  test('without a remote, main checked out in the clone: conflict with a comment, nothing published', async () => {
    const f = await mergeFixture({ remote: false });
    await f.git(f.clone, 'checkout', '-q', '--detach');
    await merged(f);
    await f.git(f.clone, 'checkout', '-q', 'main');
    const before = await f.git(f.clone, 'rev-parse', 'refs/heads/main');
    await request(f, f.id);

    expect(await run(f, revertJobs(f)[0] as MergeJobRow)).toEqual({ status: 'conflict' });

    expect(await f.git(f.clone, 'rev-parse', 'refs/heads/main')).toBe(before);
    expect(await commentsOf(f)).toContain(`checked out in ${f.clone}`);
  });

  test('crash after publishing: the next run finds the revert by Backe-Revert, exactly one revert commit', async () => {
    const f = await mergeFixture();
    const squash = await merged(f);
    await request(f, f.id);
    const job = revertJobs(f)[0] as MergeJobRow;

    await expect(run(f, job, crashAt('published'))).rejects.toThrow('crash');
    const published = await tipOf(f);
    expect(jobRow(f, job.id)).toMatchObject({ status: 'running', step: 'publish' });
    updateMergeJob(f.db, job.id, { status: 'pending', step: null });

    const out = await run(f, jobRow(f, job.id));

    expect(out).toEqual({ status: 'merged', newSha: published });
    expect(await tipOf(f)).toBe(published);
    expect(await revertCommits(f, squash, f.id)).toBe(1);
    expect((await f.read(f.id)).state).toBe('on_hold');
  });
});
