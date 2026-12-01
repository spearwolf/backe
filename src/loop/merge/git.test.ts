import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { bareRemoteRepo, revParse } from '../../../test/helpers/git.ts';
import { BackeError } from '../../core/errors.ts';
import { git } from '../../git/exec.ts';
import {
  applyIssue,
  applyRevert,
  BacklogLineError,
  backlogLineOf,
  changedPaths,
  findTrailer,
  type GitAuthor,
  issuesSince,
  mergeTargetInto,
  publish,
  pushDenial,
  targetCheckedOut,
} from './git.ts';

const BS: GitAuthor = { name: 'backstube', email: 'backstube@backe.invalid' };
const TITLE = 'Add feature';
const MSG = `${TITLE}\n\nBacke-Issue: bk-1\n`;

type Repo = Awaited<ReturnType<typeof bareRemoteRepo>> & { merge: string; g: G };
type G = (cwd: string, ...args: string[]) => Promise<string>;

/** Klon mit Remote, Merge-Worktree `_merge` (detached auf `main`) und dem Mensch auf `main`. */
async function setup(): Promise<Repo> {
  const r = await bareRemoteRepo();
  const g: G = async (cwd, ...args) => (await git(args, { cwd, env: r.env })).stdout;
  const merge = join(dirname(r.clone), '_merge');
  await g(r.clone, 'worktree', 'add', '-q', '--detach', merge, 'main');
  return { ...r, merge, g };
}

async function commitFile(
  g: G,
  cwd: string,
  file: string,
  content = `${file}\n`,
  msg = file,
): Promise<string> {
  await mkdir(dirname(join(cwd, file)), { recursive: true });
  await writeFile(join(cwd, file), content);
  await g(cwd, 'add', file);
  await g(cwd, 'commit', '-q', '-m', msg);
  return (await g(cwd, 'rev-parse', 'HEAD')).trim();
}

/** Issue-Branch mit den Dateien aus `files`, je ein Commit; zurück auf `main`. */
async function issueBranch(r: Repo, name: string, files: [string, string?][]): Promise<void> {
  await r.g(r.clone, 'checkout', '-q', '-b', name, 'main');
  for (const [file, content] of files) await commitFile(r.g, r.clone, file, content);
  await r.g(r.clone, 'checkout', '-q', 'main');
}

const status = async (r: Repo) => (await r.g(r.merge, 'status', '--porcelain')).trim();

test('squash: genau ein Commit, Subject = Titel, Trailer, Autor backstube', async () => {
  const r = await setup();
  await issueBranch(r, 'backstube/bk-1', [['b'], ['c']]);
  const before = await revParse(r.merge, 'HEAD');
  const branchTip = await revParse(r.clone, 'backstube/bk-1');
  const out = await applyIssue({
    worktree: r.merge,
    branch: 'backstube/bk-1',
    issue: 'bk-1',
    strategy: 'squash',
    message: MSG,
    author: BS,
  });
  expect(out.ok).toBe(true);
  const sha = (out as { sha: string }).sha;
  expect(await revParse(r.merge, 'HEAD')).toBe(sha);
  expect((await r.g(r.merge, 'rev-list', '--count', `${before}..${sha}`)).trim()).toBe('1');
  expect(
    (
      await r.g(
        r.merge,
        'log',
        '-1',
        '--format=%s|%an|%ae|%cn|%(trailers:key=Backe-Issue,valueonly)',
        sha,
      )
    ).trim(),
  ).toBe(`${TITLE}|backstube|backstube@backe.invalid|backstube|bk-1`);
  expect(await revParse(r.clone, 'backstube/bk-1')).toBe(branchTip);
  expect(await status(r)).toBe('');
});

test('rebase: die Commits liegen einzeln auf der Spitze, der Issue-Branch bleibt stehen', async () => {
  const r = await setup();
  await issueBranch(r, 'backstube/bk-1', [['b'], ['c']]);
  const branchTip = await revParse(r.clone, 'backstube/bk-1');
  await commitFile(r.g, r.clone, 'x'); // main läuft weiter
  await r.g(r.merge, 'checkout', '-q', '--detach', 'main');
  const before = await revParse(r.merge, 'HEAD');
  const out = await applyIssue({
    worktree: r.merge,
    branch: 'backstube/bk-1',
    issue: 'bk-1',
    strategy: 'rebase',
    message: MSG,
    author: BS,
  });
  expect(out.ok).toBe(true);
  expect((await r.g(r.merge, 'log', '--format=%s', `${before}..HEAD`)).trim().split('\n')).toEqual([
    'c',
    'b',
  ]);
  expect(await revParse(r.merge, 'HEAD')).toBe((out as { sha: string }).sha);
  expect(await revParse(r.clone, 'backstube/bk-1')).toBe(branchTip);
  expect(await status(r)).toBe('');
});

test('merge: Merge-Commit mit der Message', async () => {
  const r = await setup();
  await issueBranch(r, 'backstube/bk-1', [['b']]);
  await commitFile(r.g, r.clone, 'x');
  await r.g(r.merge, 'checkout', '-q', '--detach', 'main');
  const out = await applyIssue({
    worktree: r.merge,
    branch: 'backstube/bk-1',
    issue: 'bk-1',
    strategy: 'merge',
    message: MSG,
    author: BS,
  });
  expect(out.ok).toBe(true);
  const parents = (await r.g(r.merge, 'log', '-1', '--format=%p', 'HEAD')).trim().split(' ');
  expect(parents).toHaveLength(2);
  expect((await r.g(r.merge, 'log', '-1', '--format=%s|%an', 'HEAD')).trim()).toBe(
    `${TITLE}|backstube`,
  );
});

test.each(['squash', 'rebase', 'merge'] as const)(
  '%s: Konflikt liefert die Dateien sortiert und lässt den Worktree sauber',
  async (strategy) => {
    const r = await setup();
    await issueBranch(r, 'backstube/bk-1', [
      ['z', 'issue\n'],
      ['a', 'issue\n'],
    ]);
    // dieselben Dateien auf main, anders gefüllt
    await commitFile(r.g, r.clone, 'z', 'main\n');
    await commitFile(r.g, r.clone, 'a', 'main\n');
    await r.g(r.merge, 'checkout', '-q', '--detach', 'main');
    const before = await revParse(r.merge, 'HEAD');
    const out = await applyIssue({
      worktree: r.merge,
      branch: 'backstube/bk-1',
      issue: 'bk-1',
      strategy,
      message: MSG,
      author: BS,
    });
    // rebase hält beim ersten Konfliktcommit an und kennt nur dessen Dateien
    expect(out).toEqual({ ok: false, conflicts: strategy === 'rebase' ? ['z'] : ['a', 'z'] });
    expect(await status(r)).toBe('');
    expect(await revParse(r.merge, 'HEAD')).toBe(before);
  },
);

test.each(
  (['squash', 'rebase', 'merge'] as const).flatMap((strategy) =>
    (['ancestor', 'cherry-pick'] as const).map((kind) => [strategy, kind] as const),
  ),
)('%s: Änderungen schon im Ziel (%s) ergeben empty, keinen Commit', async (strategy, kind) => {
  const r = await setup();
  await issueBranch(r, 'backstube/bk-1', [['b']]);
  if (kind === 'ancestor') await r.g(r.clone, 'merge', '-q', '--ff-only', 'backstube/bk-1');
  else await r.g(r.clone, 'cherry-pick', 'backstube/bk-1');
  await commitFile(r.g, r.clone, 'later');
  await r.g(r.merge, 'checkout', '-q', '--detach', 'main');
  const before = await revParse(r.merge, 'HEAD');
  const out = await applyIssue({
    worktree: r.merge,
    branch: 'backstube/bk-1',
    issue: 'bk-1',
    strategy,
    message: MSG,
    author: BS,
  });
  expect(out).toEqual({ ok: false, empty: true });
  expect(await revParse(r.merge, 'HEAD')).toBe(before);
  expect(await status(r)).toBe('');
  expect(await r.g(r.merge, 'log', '-1', '--format=%(trailers:key=Backe-Issue,valueonly)')).toBe(
    '\n',
  );
});

test('publish mit Remote: gelingt auf der Spitze, scheitert nach einem parallelen Push', async () => {
  const r = await setup();
  const base = { ref: 'refs/remotes/origin/main', remote: 'origin' };
  const baseSha = await revParse(r.clone, 'main');
  await issueBranch(r, 'backstube/bk-1', [['b']]);
  const first = await applyIssue({
    worktree: r.merge,
    branch: 'backstube/bk-1',
    issue: 'bk-1',
    strategy: 'squash',
    message: MSG,
    author: BS,
  });
  const newSha = (first as { sha: string }).sha;
  expect(await publish({ clone: r.clone, base, target: 'main', baseSha, newSha })).toBe(
    'published',
  );
  expect((await r.g(r.remote, 'rev-parse', 'refs/heads/main')).trim()).toBe(newSha);
});

test('publish mit Remote: nach einem parallelen Push von Hand ist die Spitze weg: rejected', async () => {
  const r = await setup();
  const base = { ref: 'refs/remotes/origin/main', remote: 'origin' };
  const baseSha = await revParse(r.clone, 'main');
  await issueBranch(r, 'backstube/bk-1', [['b']]);
  const out = await applyIssue({
    worktree: r.merge,
    branch: 'backstube/bk-1',
    issue: 'bk-1',
    strategy: 'squash',
    message: MSG,
    author: BS,
  });
  await commitFile(r.g, r.clone, 'x');
  await r.g(r.clone, 'push', '-q', 'origin', 'main');
  const late = await publish({
    clone: r.clone,
    base,
    target: 'main',
    baseSha,
    newSha: (out as { sha: string }).sha,
  });
  expect(late).toBe('rejected');
});

test('publish mit Remote: ein anderer Fehler wirft unexpected', async () => {
  const r = await setup();
  const sha = await revParse(r.clone, 'main');
  const err = await publish({
    clone: r.clone,
    base: { ref: 'refs/remotes/nope/main', remote: 'nope' },
    target: 'main',
    baseSha: sha,
    newSha: sha,
  }).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(BacklogLineError);
  expect((err as BackeError).code).toBe('unexpected');
  // Die Meldung folgt dem Locale (`BACKE_LANG=de` im Test), die Zeile fürs Backlog nicht.
  expect((err as BacklogLineError).message).toContain('fehlgeschlagen');
  expect((err as BacklogLineError).backlogLine).toMatch(/^Publishing to nope\/main failed: \S/);
});

test('publish ohne Remote: update-ref gelingt nur auf baseSha', async () => {
  const r = await setup();
  const base = { ref: 'refs/heads/main' };
  const baseSha = await revParse(r.clone, 'main');
  await r.g(r.clone, 'checkout', '-q', '--detach');
  await issueBranch(r, 'backstube/bk-1', [['b']]);
  const out = await applyIssue({
    worktree: r.merge,
    branch: 'backstube/bk-1',
    issue: 'bk-1',
    strategy: 'squash',
    message: MSG,
    author: BS,
  });
  const newSha = (out as { sha: string }).sha;
  expect(
    await publish({ clone: r.clone, base, target: 'main', baseSha: 'f'.repeat(40), newSha }),
  ).toBe('rejected');
  expect(await revParse(r.clone, 'main')).toBe(baseSha);
  expect(await publish({ clone: r.clone, base, target: 'main', baseSha, newSha })).toBe(
    'published',
  );
  expect(await revParse(r.clone, 'main')).toBe(newSha);
});

test('targetCheckedOut findet den Clone des Menschen auf main, sonst nichts', async () => {
  const r = await setup();
  expect(await targetCheckedOut(r.clone, 'main')).toBe(r.clone);
  expect(await targetCheckedOut(r.clone, 'other')).toBeUndefined();
});

test('findTrailer findet den veröffentlichten Commit und keinen vor since', async () => {
  const r = await setup();
  const start = await revParse(r.clone, 'main');
  const withTrailer = await commitFile(r.g, r.clone, 'b', 'b\n', 'one\n\nBacke-Issue: bk-1');
  const later = await commitFile(r.g, r.clone, 'c');
  expect(await findTrailer(r.clone, 'main', 'Backe-Issue', 'bk-1', start)).toBe(withTrailer);
  expect(await findTrailer(r.clone, 'main', 'Backe-Issue', 'bk-1', later)).toBeUndefined();
  expect(await findTrailer(r.clone, 'main', 'Backe-Issue', 'bk-2')).toBeUndefined();
  expect(await findTrailer(r.clone, 'main', 'Backe-Revert', 'bk-1')).toBeUndefined();
});

test('issuesSince liest die Trailer in Reihenfolge, älteste zuerst', async () => {
  const r = await setup();
  const start = await revParse(r.clone, 'main');
  await commitFile(r.g, r.clone, 'b', 'b\n', 'one\n\nBacke-Issue: bk-1');
  await commitFile(r.g, r.clone, 'c');
  await commitFile(r.g, r.clone, 'd', 'd\n', 'two\n\nBacke-Issue: bk-2');
  expect(await issuesSince(r.clone, start, 'main')).toEqual(['bk-1', 'bk-2']);
});

test('changedPaths nennt die Pfade zwischen zwei Ständen', async () => {
  const r = await setup();
  const start = await revParse(r.clone, 'main');
  await commitFile(r.g, r.clone, 'dir/b');
  await commitFile(r.g, r.clone, 'a', 'changed\n');
  expect(await changedPaths(r.clone, start, 'main')).toEqual(['a', 'dir/b']);
});

test('mergeTargetInto: sauberer Merge, bei Konflikt bleiben die Marker stehen', async () => {
  const r = await setup();
  await issueBranch(r, 'backstube/bk-1', [['a', 'issue\n']]);
  await commitFile(r.g, r.clone, 'x'); // main ohne Konflikt weiter
  const wt = join(dirname(r.clone), 'bk-1');
  await r.g(r.clone, 'worktree', 'add', '-q', wt, 'backstube/bk-1');
  expect(await mergeTargetInto({ worktree: wt, ref: 'main', author: BS })).toEqual({ ok: true });

  await issueBranch(r, 'backstube/bk-2', [['a', 'issue2\n']]);
  await commitFile(r.g, r.clone, 'a', 'main\n');
  const wt2 = join(dirname(r.clone), 'bk-2');
  await r.g(r.clone, 'worktree', 'add', '-q', wt2, 'backstube/bk-2');
  expect(await mergeTargetInto({ worktree: wt2, ref: 'main', author: BS })).toEqual({
    ok: false,
    conflicts: ['a'],
  });
  expect(await readFile(join(wt2, 'a'), 'utf8')).toContain('<<<<<<<');
});

test('applyRevert macht den Squash-Commit rückgängig', async () => {
  const r = await setup();
  await issueBranch(r, 'backstube/bk-1', [['b']]);
  const applied = await applyIssue({
    worktree: r.merge,
    branch: 'backstube/bk-1',
    issue: 'bk-1',
    strategy: 'squash',
    message: MSG,
    author: BS,
  });
  const squash = (applied as { sha: string }).sha;
  const message = `Revert "${TITLE}"\n\nThis reverts commit ${squash}.\n\nBacke-Revert: bk-1\n`;
  const out = await applyRevert({ worktree: r.merge, sha: squash, message, author: BS });
  expect(out.ok).toBe(true);
  expect(
    (
      await r.g(
        r.merge,
        'log',
        '-1',
        '--format=%s|%an|%(trailers:key=Backe-Revert,valueonly)',
        'HEAD',
      )
    ).trim(),
  ).toBe(`Revert "${TITLE}"|backstube|bk-1`);
  await expect(readFile(join(r.merge, 'b'), 'utf8')).rejects.toThrow();
  expect(await status(r)).toBe('');
});

test('applyRevert: Konflikt hinterlässt den Worktree sauber', async () => {
  const r = await setup();
  await issueBranch(r, 'backstube/bk-1', [['a', 'issue\n']]);
  const applied = await applyIssue({
    worktree: r.merge,
    branch: 'backstube/bk-1',
    issue: 'bk-1',
    strategy: 'squash',
    message: MSG,
    author: BS,
  });
  const squash = (applied as { sha: string }).sha;
  await commitFile(r.g, r.merge, 'a', 'later\n');
  const head = await revParse(r.merge, 'HEAD');
  const out = await applyRevert({ worktree: r.merge, sha: squash, message: 'x', author: BS });
  expect(out).toEqual({ ok: false, conflicts: ['a'] });
  expect(await status(r)).toBe('');
  expect(await revParse(r.merge, 'HEAD')).toBe(head);
});

test('applyRevert: schon rückgängig gemacht ist empty, ohne Commit, Worktree sauber', async () => {
  const r = await setup();
  await issueBranch(r, 'backstube/bk-1', [['b']]);
  const applied = await applyIssue({
    worktree: r.merge,
    branch: 'backstube/bk-1',
    issue: 'bk-1',
    strategy: 'squash',
    message: MSG,
    author: BS,
  });
  const squash = (applied as { sha: string }).sha;
  await r.g(r.merge, 'rm', '-q', 'b');
  await r.g(r.merge, '-c', 'user.name=Human', '-c', 'user.email=h@x', 'commit', '-q', '-m', 'rm b');
  const head = await revParse(r.merge, 'HEAD');
  const out = await applyRevert({ worktree: r.merge, sha: squash, message: 'x', author: BS });
  expect(out).toEqual({ ok: false, empty: true });
  expect(await status(r)).toBe('');
  expect(await revParse(r.merge, 'HEAD')).toBe(head);
});

test('rebase: die Spitze trägt den Trailer, Autor bleibt, findTrailer und issuesSince finden sie', async () => {
  const r = await setup();
  await issueBranch(r, 'backstube/bk-1', [['b'], ['c']]);
  const start = await revParse(r.clone, 'main');
  const out = await applyIssue({
    worktree: r.merge,
    branch: 'backstube/bk-1',
    issue: 'bk-1',
    strategy: 'rebase',
    message: MSG,
    author: BS,
  });
  const tip = (out as { sha: string }).sha;
  expect((await r.g(r.merge, 'log', '-1', '--format=%an|%cn|%s', tip)).trim()).toBe(
    'Human|backstube|c',
  );
  await r.g(r.clone, 'update-ref', 'refs/heads/main', tip, start);
  expect(await findTrailer(r.clone, 'main', 'Backe-Issue', 'bk-1', start)).toBe(tip);
  expect(await issuesSince(r.clone, start, 'main')).toEqual(['bk-1']);
});

test('publish ohne Remote: ein anderer Fehler als der CAS-Fehlschlag wirft unexpected', async () => {
  const r = await setup();
  const baseSha = await revParse(r.clone, 'main');
  const err = await publish({
    clone: r.clone,
    base: { ref: 'refs/heads/main' },
    target: 'main',
    baseSha,
    newSha: 'e'.repeat(40),
  }).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(BacklogLineError);
  expect((err as BackeError).code).toBe('unexpected');
  expect((err as BacklogLineError).message).toContain('fehlgeschlagen');
  expect((err as BacklogLineError).backlogLine).toMatch(/^Updating main failed: \S/);
  expect(await revParse(r.clone, 'main')).toBe(baseSha);
});

test('publish mit Remote: ein Hook des Remotes lehnt ab: denied mit der Zeile von Git, ohne Wiederholung', async () => {
  const r = await setup();
  const base = { ref: 'refs/remotes/origin/main', remote: 'origin' };
  const baseSha = await revParse(r.clone, 'main');
  await issueBranch(r, 'backstube/bk-1', [['b']]);
  const out = await applyIssue({
    worktree: r.merge,
    branch: 'backstube/bk-1',
    issue: 'bk-1',
    strategy: 'squash',
    message: MSG,
    author: BS,
  });
  // Wie eine Branch-Protection: Der Remote nimmt nichts an.
  const hook = join(r.remote, 'hooks', 'pre-receive');
  await writeFile(hook, '#!/bin/sh\necho "protected branch" >&2\nexit 1\n', { mode: 0o755 });

  const cas = await publish({
    clone: r.clone,
    base,
    target: 'main',
    baseSha,
    newSha: (out as { sha: string }).sha,
  });

  expect(cas).toEqual({ denied: expect.stringContaining('[remote rejected]') });
  expect((await r.g(r.remote, 'rev-parse', 'refs/heads/main')).trim()).toBe(baseSha);
});

test.each([
  [
    'fehlende Rechte (https)',
    'remote: Permission to o/r.git denied to bot.\nfatal: unable to access',
  ],
  ['fehlende Rechte (ssh)', 'git@host: Permission denied (publickey).\nfatal: Could not read'],
  ['HTTP 403', "fatal: unable to access 'https://h/r.git/': The requested URL returned error: 403"],
])('pushDenial erkennt %s', (_name, stderr) => {
  expect(pushDenial(stderr)).toBe(stderr.split('\n')[0]);
});

test('pushDenial: ein Wettlauf auf dem Remote ist keine Verweigerung', () => {
  expect(
    pushDenial(
      " ! [remote rejected] main -> main (cannot lock ref 'refs/heads/main': is at 1 but expected 2)",
    ),
  ).toBeUndefined();
  expect(pushDenial(' ! [rejected]        main -> main (fetch first)')).toBeUndefined();
});

test('mergeTargetInto: unversionierte Dateien, die der Merge überschriebe, sind overwritten statt eines Fehlers', async () => {
  const r = await setup();
  await issueBranch(r, 'backstube/bk-1', [['own']]);
  await commitFile(r.g, r.clone, 'new.txt', 'main\n');
  const wt = join(dirname(r.clone), 'bk-1');
  await r.g(r.clone, 'worktree', 'add', '-q', wt, 'backstube/bk-1');
  await writeFile(join(wt, 'new.txt'), 'session leftover\n');
  const head = await revParse(wt, 'HEAD');

  expect(await mergeTargetInto({ worktree: wt, ref: 'main', author: BS })).toEqual({
    ok: false,
    overwritten: ['new.txt'],
  });
  expect(await readFile(join(wt, 'new.txt'), 'utf8')).toBe('session leftover\n');
  expect(await revParse(wt, 'HEAD')).toBe(head);

  // Ohne eigene Commits wäre es ein Fast-Forward; Git meldet dann Exit 1 statt 2.
  await r.g(r.clone, 'branch', 'backstube/bk-2', `main~1`);
  const wt2 = join(dirname(r.clone), 'bk-2');
  await r.g(r.clone, 'worktree', 'add', '-q', wt2, 'backstube/bk-2');
  await writeFile(join(wt2, 'new.txt'), 'leftover\n');
  expect(await mergeTargetInto({ worktree: wt2, ref: 'main', author: BS })).toEqual({
    ok: false,
    overwritten: ['new.txt'],
  });
});

test('applyRevert: Git verweigert den Revert (Exit 128): unrevertable mit der Zeile von Git, Worktree unverändert', async () => {
  const r = await setup();
  await issueBranch(r, 'backstube/bk-1', [['b']]);
  // Der Squash entfernt `a`; sein Revert legte es wieder an, über eine unversionierte Datei.
  await r.g(r.clone, 'checkout', '-q', 'backstube/bk-1');
  await r.g(r.clone, 'rm', '-q', 'a');
  await r.g(r.clone, 'commit', '-q', '-m', 'rm a');
  await r.g(r.clone, 'checkout', '-q', 'main');
  const applied = await applyIssue({
    worktree: r.merge,
    branch: 'backstube/bk-1',
    issue: 'bk-1',
    strategy: 'squash',
    message: MSG,
    author: BS,
  });
  const squash = (applied as { sha: string }).sha;
  await writeFile(join(r.merge, 'a'), 'kept cache\n');

  const out = await applyRevert({ worktree: r.merge, sha: squash, message: 'x', author: BS });

  expect(out).toEqual({ ok: false, unrevertable: expect.stringContaining('would be overwritten') });
  expect(await revParse(r.merge, 'HEAD')).toBe(squash);
  expect(await readFile(join(r.merge, 'a'), 'utf8')).toBe('kept cache\n');
  expect(await status(r)).toBe('?? a');
});

test('backlogLineOf: ein gescheiterter Git-Aufruf gibt eine englische Zeile, unabhängig vom Locale', async () => {
  const r = await setup();
  const err = await git(['rev-parse', '--verify', 'refs/heads/nope'], { cwd: r.clone }).catch(
    (e: unknown) => e,
  );
  expect((err as BackeError).message).toContain('fehlgeschlagen');
  expect(backlogLineOf(err)).toMatch(/^git rev-parse failed \(exit 128\): \S/);
});

test('backlogLineOf: Zeitüberschreitung, Signal, BacklogLineError und fremde Fehler', () => {
  const exec = (details: unknown) => new BackeError('unexpected', 'egal', { details });
  expect(backlogLineOf(exec({ args: ['-c', 'x=y', 'push', 'origin'], timeoutMs: 5 }))).toBe(
    'git push: timed out after 5 ms',
  );
  expect(backlogLineOf(exec({ args: ['merge', 'x'], signal: 'SIGKILL', stderr: '' }))).toBe(
    'git merge terminated by signal (SIGKILL)',
  );
  expect(backlogLineOf(exec({ args: ['merge'], exitCode: 1, stderr: '\n\nfatal: boom\n' }))).toBe(
    'git merge failed (exit 1): fatal: boom',
  );
  expect(backlogLineOf(exec({ args: ['merge'], exitCode: 1, stderr: '' }))).toBe(
    'git merge failed (exit 1)',
  );
  expect(backlogLineOf(exec({ args: ['worktree', 'add'], cwd: '/gone' }))).toBe(
    'git worktree: working directory not found: /gone',
  );
  expect(backlogLineOf(exec({ args: ['fetch'], cause: 'spawn EMFILE\nmore' }))).toBe(
    'git fetch could not be started: spawn EMFILE',
  );
  expect(backlogLineOf(new BacklogLineError('Meldung', 'fixed line'))).toBe('fixed line');
  expect(backlogLineOf(new Error('\nerste Zeile\nzweite'))).toBe('erste Zeile');
  expect(backlogLineOf('roh')).toBe('roh');
});
