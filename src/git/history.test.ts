import { realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tempDir } from '../../test/helpers/backlog.ts';
import { catchErrAsync } from '../../test/helpers/catch.ts';
import { rawCommit, testKey } from '../../test/helpers/git.ts';
import { sshFingerprint } from '../core/fingerprint.ts';
import { git } from './exec.ts';
import {
  clearGitCache,
  countCommits,
  isAncestor,
  knownCommit,
  listCommits,
  listTree,
  objectInfo,
  parseCatFile,
  prefetchTreeChanges,
  readBlobs,
  removedHandles,
  resolveCommit,
  rootCommits,
  signatures,
  treeChanges,
} from './history.ts';

/** Mit `reftable` ein Repo ohne Profil: alles läuft über die CLI (backe.md §2.26). */
async function repo(refFormat: 'files' | 'reftable' = 'files'): Promise<string> {
  const wc = await realpath(await tempDir());
  await git(['init', '-q', '-b', 'main', `--ref-format=${refFormat}`], { cwd: wc });
  return wc;
}

test('removedHandles lists handles whose user file was deleted before rev', async () => {
  const wc = await repo();
  await rawCommit(wc, {
    files: { 'users/ann.md': 'a\n', 'users/bob.md': 'b\n', 'projects/web.md': 'w\n' },
  });
  const beforeRemoval = await rawCommit(wc, {
    files: { 'users/ann.md': null, 'projects/web.md': null },
  });
  await rawCommit(wc, { files: { 'users/bob.md': null, 'users/ann.md': 'a\n' } });

  expect(await removedHandles(wc, 'HEAD')).toEqual(new Set(['ann', 'bob']));
  expect(await removedHandles(wc, beforeRemoval)).toEqual(new Set(['ann']));
  expect(await removedHandles(wc, `${beforeRemoval}~1`)).toEqual(new Set());
});

test('listCommits lists oldest first with parents and message, from exclusive', async () => {
  const wc = await repo();
  const a = await rawCommit(wc, { files: { x: '1' }, subject: 'eins' });
  const b = await rawCommit(wc, { files: { x: '2' }, subject: 'zwei', actor: 'spw' });
  // Ein Commit-Datum vor dem Parent ändert die Reihenfolge nicht.
  const c = await rawCommit(wc, {
    files: { x: '3' },
    subject: 'drei',
    date: '2001-01-01T00:00:00Z',
  });

  const all = await listCommits(wc, { from: undefined, to: 'HEAD' });
  expect(all.map((x) => x.sha)).toEqual([a, b, c]);
  expect(all[0]?.parents).toEqual([]);
  expect(all[1]).toEqual({ sha: b, parents: [a], message: 'zwei\n\nBacke-Actor: spw\n' });
  expect((await listCommits(wc, { from: a, to: c })).map((x) => x.sha)).toEqual([b, c]);
  expect(await listCommits(wc, { from: c, to: c })).toEqual([]);
});

test('listCommits reports the whole signature header', async () => {
  const wc = await repo();
  const signed = await rawCommit(wc, { files: { x: '1' }, key: await testKey('spw') });
  const unsigned = await rawCommit(wc, { files: { x: '2' } });

  const [first, second] = await listCommits(wc, { from: undefined, to: 'HEAD' });
  expect(first?.sha).toBe(signed);
  expect(first?.gpgsig).toMatch(
    /^-----BEGIN SSH SIGNATURE-----\n[^ ][\s\S]*\n-----END SSH SIGNATURE-----$/,
  );
  expect(second?.sha).toBe(unsigned);
  expect(second?.gpgsig).toBeUndefined();
});

test('signatures reports status, fingerprint and principal per commit', async () => {
  const wc = await repo();
  const spw = await testKey('spw');
  const mallory = await testKey('mallory');
  const good = await rawCommit(wc, { files: { x: '1' }, key: spw });
  const unknown = await rawCommit(wc, { files: { x: '2' }, key: mallory });
  const unsigned = await rawCommit(wc, { files: { x: '3' } });
  const signers = join(await realpath(await tempDir()), 'allowed_signers');
  await writeFile(signers, `spw namespaces="git" ${spw.line}\n`);

  const sigs = await signatures(wc, [unsigned, good, unknown], signers);
  expect(sigs).toEqual(
    new Map([
      [unsigned, { status: 'N', fingerprint: '', principal: '' }],
      [good, { status: 'G', fingerprint: sshFingerprint(spw.line), principal: 'spw' }],
      [unknown, { status: 'U', fingerprint: sshFingerprint(mallory.line), principal: '' }],
    ]),
  );
  expect(await signatures(wc, [], signers)).toEqual(new Map());
});

describe('a hostile git config or repo', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test('log.showSignature in the user config disturbs neither signatures nor removedHandles', async () => {
    const wc = await repo();
    const spw = await testKey('spw');
    await rawCommit(wc, { files: { 'users/ann.md': 'a\n' }, key: spw });
    const removal = await rawCommit(wc, { files: { 'users/ann.md': null }, key: spw });
    const signers = join(await realpath(await tempDir()), 'allowed_signers');
    await writeFile(signers, `spw namespaces="git" ${spw.line}\n`);
    const config = join(await realpath(await tempDir()), 'gitconfig');
    await writeFile(config, '[log]\n\tshowSignature = true\n');
    vi.stubEnv('GIT_CONFIG_GLOBAL', config);

    expect((await signatures(wc, [removal], signers)).get(removal)).toEqual({
      status: 'G',
      fingerprint: sshFingerprint(spw.line),
      principal: 'spw',
    });
    expect(await removedHandles(wc, 'HEAD')).toEqual(new Set(['ann']));
  });

  test('replace refs do not swap the commits verify reads', async () => {
    const wc = await repo();
    const base = await rawCommit(wc, { files: { x: '1' } });
    const decoy = await rawCommit(wc, { files: { x: '2' }, subject: 'decoy' });
    const real = await rawCommit(wc, { files: { x: '3' }, subject: 'real', parents: [base] });
    await git(['replace', real, decoy], { cwd: wc });

    const [, last] = await listCommits(wc, { from: undefined, to: real });
    expect(last?.message).toMatch(/^real\n/);
    expect((await readBlobs(wc, [`${real}:x`])).get(`${real}:x`)?.toString()).toBe('3');
  });
});

test('parseCatFile rejects truncated output', () => {
  const header = Buffer.from(`${'a'.repeat(40)} blob 5\0`);
  const full = Buffer.concat([header, Buffer.from('hallo\0')]);
  expect(parseCatFile(full, ['x'], true).get('x')?.content?.toString()).toBe('hallo');
  for (const cut of [Buffer.from(`${'a'.repeat(40)} blob 5`), full.subarray(0, -3)]) {
    expect(() => parseCatFile(cut, ['x'], true)).toThrow(
      expect.objectContaining({ code: 'unexpected' }),
    );
  }
});

test('treeChanges lists raw changes with modes, without rename detection', async () => {
  const wc = await repo();
  const root = await rawCommit(wc, { files: { 'a.md': 'gleich\n', 'b.md': 'b\n' } });
  const next = await rawCommit(wc, {
    files: { 'a.md': null, 'c.md': 'gleich\n', 'b.md': { symlink: '/etc/passwd' } },
  });

  expect(await treeChanges(wc, undefined, root)).toEqual([
    { path: 'a.md', status: 'A', oldMode: '000000', newMode: '100644' },
    { path: 'b.md', status: 'A', oldMode: '000000', newMode: '100644' },
  ]);
  expect(await treeChanges(wc, root, next)).toEqual([
    { path: 'a.md', status: 'D', oldMode: '100644', newMode: '000000' },
    { path: 'b.md', status: 'T', oldMode: '100644', newMode: '120000' },
    { path: 'c.md', status: 'A', oldMode: '000000', newMode: '100644' },
  ]);
});

test('readBlobs returns raw bytes per spec and null for missing or non-blob objects', async () => {
  const wc = await repo();
  const bytes = Buffer.from([0, 255, 10, 0, 1]);
  await rawCommit(wc, { files: { 'dir/text.md': 'ä\n' } });
  await writeFile(join(wc, 'bin'), bytes);
  const blob = (await git(['hash-object', '-w', 'bin'], { cwd: wc })).stdout.trim();

  const blobs = await readBlobs(wc, ['HEAD:dir/text.md', 'HEAD:fehlt', 'HEAD:dir', blob]);
  expect(blobs.get('HEAD:dir/text.md')).toEqual(Buffer.from('ä\n'));
  expect(blobs.get('HEAD:fehlt')).toBeNull();
  expect(blobs.get('HEAD:dir')).toBeNull();
  expect(blobs.get(blob)).toEqual(bytes);
  expect(await readBlobs(wc, [])).toEqual(new Map());
});

test('prefetchTreeChanges caches for many pairs what treeChanges reads, empty diffs included', async () => {
  // Mit Store gibt es nichts vorab zu holen; der Prefetch gilt der CLI.
  const a = await repo('reftable');
  const one = await rawCommit(a, { files: { x: '1', 'a b': 'y', 'users/ann.md': 'a\n' } });
  const two = await rawCommit(a, { files: { x: '2', 'a b': null, ':odd': 'z' } });
  const same = await rawCommit(a, { files: {} });
  const three = await rawCommit(a, { files: { 'users/ann.md': { executable: 'a\n' } } });
  const pairs = [
    { parent: one, sha: two },
    { parent: two, sha: same },
    { parent: same, sha: three },
  ];
  const expected = [];
  for (const { parent, sha } of pairs) expected.push(await treeChanges(a, parent, sha));
  expect(expected[1]).toEqual([]);
  clearGitCache();

  await prefetchTreeChanges(a, [...pairs, { parent: 'HEAD', sha: three }]);
  // Ein leeres Repo kennt keinen der Commits: Was jetzt kommt, kommt aus dem Cache.
  const empty = await repo();
  const cachedChanges = [];
  for (const { parent, sha } of pairs) cachedChanges.push(await treeChanges(empty, parent, sha));
  expect(cachedChanges).toEqual(expected);
  await prefetchTreeChanges(empty, pairs);
});

test('a known commit answers resolveCommit, isAncestor with itself and an empty range without git', async () => {
  const wc = await repo();
  const head = await rawCommit(wc, { files: { x: '1' } });
  const other = await repo();
  knownCommit(other, head);
  knownCommit(other, 'HEAD');
  await rm(join(other, '.git'), { recursive: true });

  expect(await resolveCommit(other, head)).toBe(head);
  expect(await isAncestor(other, head, head)).toBe(true);
  expect(await listCommits(other, { from: head, to: head })).toEqual([]);
  // Ohne Wissen fragt es git, und das scheitert hier.
  expect(await resolveCommit(other, 'HEAD').catch(() => 'git')).toBe('git');
  expect(await resolveCommit(wc, 'HEAD')).toBe(head);
  await rm(join(wc, '.git'), { recursive: true });
  expect(await resolveCommit(wc, head)).toBe(head);
});

test('objects under an id come from the process-wide cache, HEAD and misses never do', async () => {
  const a = await repo();
  const commit = await rawCommit(a, { files: { x: 'eins' } });
  const spec = `${commit}:x`;
  expect((await readBlobs(a, [spec])).get(spec)?.toString()).toBe('eins');

  // HEAD bewegt sich, ein fehlendes Objekt kann ein Fetch noch bringen.
  await rawCommit(a, { files: { x: 'zwei' } });
  expect((await readBlobs(a, ['HEAD:x'])).get('HEAD:x')?.toString()).toBe('zwei');
  await writeFile(join(a, 'later'), 'später\n');
  const later = (await git(['hash-object', 'later'], { cwd: a })).stdout.trim();
  expect((await readBlobs(a, [later])).get(later)).toBeNull();
  await git(['hash-object', '-w', 'later'], { cwd: a });
  expect((await readBlobs(a, [later])).get(later)?.toString()).toBe('später\n');
});

describe.each(['files', 'reftable'] as const)('two repos in one process (%s)', (refFormat) => {
  test('an object of repo A is missing in repo B, but present through an alternate', async () => {
    const a = await repo();
    const first = await rawCommit(a, { files: { x: 'eins' } });
    const commit = await rawCommit(a, { files: { x: 'zwei' } });
    const spec = `${commit}:x`;
    const blob = (await objectInfo(a, [spec])).get(spec)?.oid as string;
    expect(await resolveCommit(a, commit)).toBe(commit);
    expect((await readBlobs(a, [spec, blob])).get(blob)?.toString()).toBe('zwei');
    expect(await isAncestor(a, first, commit)).toBe(true);
    expect(await countCommits(a, commit, undefined)).toEqual([2, 0]);

    const b = await repo(refFormat);
    const head = await rawCommit(b, { files: { y: '1' } });
    expect((await catchErrAsync(() => resolveCommit(b, commit))).code).toBe('not_found');
    expect(await readBlobs(b, [spec, blob])).toEqual(
      new Map([
        [spec, null],
        [blob, null],
      ]),
    );
    expect((await objectInfo(b, [spec, blob])).get(blob)).toBeUndefined();
    await expect(isAncestor(b, first, head)).rejects.toThrow();
    await expect(countCommits(b, commit, undefined)).rejects.toThrow();
    await expect(listCommits(b, { from: undefined, to: commit })).rejects.toThrow();

    const c = await repo(refFormat);
    await writeFile(join(c, '.git', 'objects', 'info', 'alternates'), `${a}/.git/objects\n`);
    expect(await resolveCommit(c, commit)).toBe(commit);
    expect((await readBlobs(c, [spec])).get(spec)?.toString()).toBe('zwei');
    expect(await isAncestor(c, first, commit)).toBe(true);
  });
});

test('objectInfo and listTree describe trees without reading blobs', async () => {
  const wc = await repo();
  await rawCommit(wc, { files: { 'users/a b.md': 'a\n', 'users/l': { symlink: 'x' } } });

  const info = await objectInfo(wc, ['HEAD:users', 'HEAD:users/a b.md', 'HEAD:fehlt']);
  expect(info.get('HEAD:users')).toMatchObject({ type: 'tree' });
  expect(info.get('HEAD:users/a b.md')).toMatchObject({ type: 'blob' });
  expect(info.get('HEAD:fehlt')).toBeUndefined();

  const tree = info.get('HEAD:users')?.oid as string;
  expect(await listTree(wc, tree)).toEqual([
    { mode: '100644', type: 'blob', oid: info.get('HEAD:users/a b.md')?.oid, name: 'a b.md' },
    { mode: '120000', type: 'blob', oid: expect.any(String), name: 'l' },
  ]);
});

test('isAncestor, rootCommits and resolveCommit answer about the history', async () => {
  const wc = await repo();
  const a = await rawCommit(wc, { files: { x: '1' } });
  const b = await rawCommit(wc, { files: { x: '2' } });
  const other = await rawCommit(wc, { files: { y: '1' }, parents: [] });
  const merged = await rawCommit(wc, { files: {}, parents: [b, other] });

  expect(await isAncestor(wc, a, b)).toBe(true);
  expect(await isAncestor(wc, a, a)).toBe(true);
  expect(await isAncestor(wc, b, a)).toBe(false);
  expect(await rootCommits(wc, b)).toEqual([a]);
  expect((await rootCommits(wc, merged)).sort()).toEqual([a, other].sort());
  expect(await resolveCommit(wc, 'HEAD^1')).toBe(b);
  const err = await catchErrAsync(() => resolveCommit(wc, 'gibtsnicht'));
  expect(err.code).toBe('not_found');
  expect(err.message).toBe('Revision gibtsnicht nicht gefunden');
  expect((await catchErrAsync(() => resolveCommit(wc, `${b}:x`))).code).toBe('not_found');
});
