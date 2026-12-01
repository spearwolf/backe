import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { mergeFixture } from '../../../test/helpers/loop.ts';
import { failure } from '../../../test/helpers/loop-arbitraries.ts';
import { locateRepo } from '../../services/repo-local.ts';
import { insertFailure, kvGet, kvSet, updateMergeJob } from '../db/tables.ts';
import type { FeedbackObject } from './feedback.ts';
import { BacklogLineError } from './git.ts';
import { feedbackName, integrateHeadKey, syncIntegrate } from './integrate.ts';

const A = 'bck-0000a';

describe('feedbackName (backstube.md §2.7.1)', () => {
  test.each([
    ['no earlier round', [], 1, 'integrate-1.json'],
    ['earlier rounds with other names', ['integrate-1.json'], 2, 'integrate-2.json'],
    // Nach einem Fortsetzen mit `backstube.round: 0` beginnen die Runden von vorn.
    [
      'the name of an earlier cycle is taken',
      ['integrate-1.json', 'integrate-2.json'],
      1,
      'integrate-1-9.json',
    ],
  ] as const)('%s', (_name, taken, round, expected) => {
    const rows = taken.map((feedback, n) => failure(n + 1, A, n + 1, { feedback }));
    const pending = failure(9, A, 9);
    expect(feedbackName([...rows, pending], pending, round)).toBe(expected);
  });
});

describe('syncIntegrate', () => {
  test('a second attempt on a merge left in progress keeps integrate_head and attaches once', async () => {
    const f = await mergeFixture({ assignee: 'bs-w1' });
    await f.humanCommit('feature.txt', 'human\n');
    updateMergeJob(f.db, f.jobId, { status: 'conflict' });
    const row = insertFailure(f.db, {
      issue_id: f.id,
      round: 1,
      kind: 'conflict',
      fingerprint: 'sha256:aaa',
      merge_job_id: f.jobId,
    });
    await f.refresh();
    const repo = await locateRepo(await f.as('backstube'), 'webapp');
    const before = await f.git(f.worktree, 'rev-parse', 'HEAD');
    const input = async () => ({
      deps: f.deps(),
      issue: await f.read(f.id),
      cwd: f.worktree,
      repo,
      failure: row,
      round: 1,
      name: 'integrate-1.json',
    });

    const first = await syncIntegrate(await input());
    kvSet(f.db, integrateHeadKey(f.id), 'overwritten-only-by-a-fresh-merge');
    const second = await syncIntegrate(await input());

    expect(second).toEqual(first);
    expect((first as FeedbackObject).files).toEqual(['feature.txt']);
    expect(kvGet(f.db, integrateHeadKey(f.id))).toBe('overwritten-only-by-a-fresh-merge');
    expect(await f.git(f.worktree, 'rev-parse', 'HEAD')).toBe(before);
    expect(await readFile(join(f.worktree, 'feature.txt'), 'utf8')).toContain('>>>>>>>');
    const names = ((await f.read(f.id)).attachments ?? []).map((a) => a.name);
    expect(names).toEqual(['integrate-1.json']);
  });

  test('files the merge would overwrite: nothing merged, they are named, no feedback, integrate_head as before', async () => {
    const f = await mergeFixture({ assignee: 'bs-w1' });
    await f.humanCommit('new.txt', 'target\n');
    // Eine unversionierte Datei, die der Merge überschriebe: `git merge` bricht ohne Konflikt ab.
    await writeFile(join(f.worktree, 'new.txt'), 'local\n');
    const before = await f.git(f.worktree, 'rev-parse', 'HEAD');
    const row = insertFailure(f.db, {
      issue_id: f.id,
      round: 1,
      kind: 'conflict',
      fingerprint: 'sha256:aaa',
      merge_job_id: f.jobId,
    });
    await f.refresh();

    const out = await syncIntegrate({
      deps: f.deps(),
      issue: await f.read(f.id),
      cwd: f.worktree,
      repo: await locateRepo(await f.as('backstube'), 'webapp'),
      failure: row,
      round: 1,
      name: 'integrate-1.json',
    });

    expect(out).toEqual({ overwritten: ['new.txt'], target: 'refs/remotes/origin/main' });
    expect(await f.git(f.worktree, 'rev-parse', 'HEAD')).toBe(before);
    expect(kvGet(f.db, integrateHeadKey(f.id))).toBeUndefined();
    expect((await f.read(f.id)).attachments ?? []).toEqual([]);
  });

  test('a row without job (fresh base) names the tip of the target branch as base', async () => {
    const f = await mergeFixture({ assignee: 'bs-w1' });
    await f.humanCommit('feature.txt', 'human\n');
    const row = insertFailure(f.db, {
      issue_id: f.id,
      round: 1,
      kind: 'conflict',
      fingerprint: 'sha256:aaa',
    });
    await f.refresh();

    const feedback = await syncIntegrate({
      deps: f.deps(),
      issue: await f.read(f.id),
      cwd: f.worktree,
      repo: await locateRepo(await f.as('backstube'), 'webapp'),
      failure: row,
      round: 1,
      name: 'integrate-1.json',
    });

    const tip = await f.git(f.clone, 'rev-parse', 'refs/remotes/origin/main');
    expect(feedback).toMatchObject({ base: tip.slice(0, 7), files: ['feature.txt'] });
  });

  test('an unexpected merge failure carries a fixed English line for the backlog', async () => {
    const f = await mergeFixture({ assignee: 'bs-w1' });
    updateMergeJob(f.db, f.jobId, { status: 'verify_failed' });
    const row = insertFailure(f.db, {
      issue_id: f.id,
      round: 1,
      kind: 'verify_failed',
      fingerprint: 'sha256:aaa',
      merge_job_id: f.jobId,
    });
    await f.humanCommit('other.txt');
    // Ein Hook, der den Merge-Commit verweigert: `git merge` endet mit 1, ohne Konfliktdateien.
    const hooks = join(f.clone, '.git', 'hooks');
    await mkdir(hooks, { recursive: true });
    await writeFile(
      join(hooks, 'pre-merge-commit'),
      '#!/bin/sh\necho "hook says no" >&2\nexit 1\n',
      {
        mode: 0o755,
      },
    );
    await f.refresh();

    const out = syncIntegrate({
      deps: f.deps(),
      issue: await f.read(f.id),
      cwd: f.worktree,
      repo: await locateRepo(await f.as('backstube'), 'webapp'),
      failure: row,
      round: 1,
      name: 'integrate-1.json',
    });

    // Die Meldung folgt dem Locale (`BACKE_LANG=de` im Test), die Zeile fürs Backlog nicht.
    const error = await out.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(BacklogLineError);
    expect((error as BacklogLineError).message).toContain('ließ sich nicht');
    expect((error as BacklogLineError).backlogLine).toMatch(
      new RegExp(
        `^Merging \\S+ into backstube/${f.id} failed: git merge failed without conflicted files$`,
      ),
    );
  });

  test('verify_failed without its log attachment has an empty summary', async () => {
    const f = await mergeFixture({ assignee: 'bs-w1' });
    updateMergeJob(f.db, f.jobId, { status: 'verify_failed', log_ref: 'verify-gone.log' });
    const row = insertFailure(f.db, {
      issue_id: f.id,
      round: 1,
      kind: 'verify_failed',
      fingerprint: 'sha256:aaa',
      merge_job_id: f.jobId,
    });
    await f.refresh();

    const feedback = await syncIntegrate({
      deps: f.deps(),
      issue: await f.read(f.id),
      cwd: f.worktree,
      repo: await locateRepo(await f.as('backstube'), 'webapp'),
      failure: row,
      round: 1,
      name: 'integrate-1.json',
    });

    expect(feedback).toMatchObject({ summary: '', files: [], log: 'verify-gone.log', since: [] });
  });
});
