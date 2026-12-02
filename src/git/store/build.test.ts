/**
 * Differential-Tests für Bäume und Commits aus dem Store (backe.md §2.26, Stufe 4): Was der Store
 * baut, vergleichen sie mit dem, was die CLI im selben Repo baut (`viaCli`). Ed25519 signiert
 * deterministisch, darum ist ein Commit aus dem Store mit gleichem Zeitstempel Byte für Byte der
 * von `commit-tree -S`, Signatur eingeschlossen.
 */
import { chmod, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import fc from 'fast-check';
import { tempDir } from '../../../test/helpers/backlog.ts';
import { revParse, sigOf, testKey, viaCli } from '../../../test/helpers/git.ts';
import type { FileChange } from '../../store/files.ts';
import { commitPaths, signedCommit } from '../commit.ts';
import { commitChanges } from '../commit-changes.ts';
import { git } from '../exec.ts';
import type { ObjectFormat } from './objects.ts';

// Jeder Fall baut seine Historien über die git-CLI und vergleicht gegen sie; auf macOS kostet
// ein git-Prozess ein Vielfaches, dort reichen die 5 s des Vitest-Standards nicht.
vi.setConfig({ testTimeout: 60_000 });

const AUTHOR = { name: 'Claude (Agent 1)', email: 'claude-1@backe.invalid' };
const MESSAGE = 'issue move bk-7f3k2 review\n\nBacke-Actor: claude-1\nBacke-Op: {"op":"ä"}\n';

async function repo(format: ObjectFormat = 'sha1'): Promise<string> {
  const wc = await tempDir();
  await git(['init', '-q', '-b', 'main', `--object-format=${format}`], { cwd: wc });
  return wc;
}

async function put(wc: string, path: string, content: string): Promise<void> {
  await mkdir(dirname(join(wc, path)), { recursive: true });
  await writeFile(join(wc, path), content);
}

/** Baum (`ls-tree -r` samt Modi und IDs) eines Commits. */
async function tree(wc: string, sha: string): Promise<string> {
  return (await git(['ls-tree', '-r', '-t', sha], { cwd: wc })).stdout;
}

/** Die Prozesse, die `fn` startet (`BACKE_TRACE_SPAWN`), je als `<bin> <unterbefehl>`. */
async function spawns(fn: () => Promise<unknown>): Promise<string[]> {
  const file = join(await tempDir(), 'spawns.tsv');
  process.env.BACKE_TRACE_SPAWN = file;
  try {
    await fn();
  } finally {
    delete process.env.BACKE_TRACE_SPAWN;
  }
  const lines = (await readFile(file, 'utf8').catch(() => '')).split('\n').filter(Boolean);
  return lines.map((l) => l.split('\t').slice(0, 2).join(' '));
}

describe('signedCommit', () => {
  const zone = process.env.TZ;
  afterEach(() => {
    vi.useRealTimers();
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  });

  test.each([
    ['sha1', 'UTC'],
    ['sha1', 'America/New_York'],
    ['sha256', 'Asia/Kolkata'],
  ] as const)('equals commit-tree -S byte for byte (%s, %s)', async (format, tz) => {
    process.env.TZ = tz;
    const wc = await repo(format);
    await put(wc, 'a', 'a\n');
    await git(['add', 'a'], { cwd: wc });
    const base = (await git(['write-tree'], { cwd: wc })).stdout.trim();
    const key = await testKey('spw');
    const input = { message: MESSAGE, key: key.priv, author: AUTHOR, env: {} };
    const at = new Date('2026-07-01T10:00:00Z');
    // Einmal ohne Zählung: Das erste Mal fragt `git var` nach den Dateien des Systems.
    await signedCommit(wc, { ...input, tree: base, parent: undefined });
    vi.useFakeTimers({ toFake: ['Date'], now: at });
    let root = '';
    expect(
      await spawns(async () => {
        root = await signedCommit(wc, { ...input, tree: base, parent: undefined });
      }),
    ).toEqual(['ssh-keygen -Y']);
    const child = await signedCommit(wc, { ...input, tree: base, parent: root });
    vi.useRealTimers();

    const offset = -at.getTimezoneOffset();
    const abs = Math.abs(offset);
    const zoned = `${offset < 0 ? '-' : '+'}${`${Math.floor(abs / 60)}`.padStart(2, '0')}${`${abs % 60}`.padStart(2, '0')}`;
    const date = `${at.getTime() / 1000} ${zoned}`;
    process.env.GIT_AUTHOR_DATE = date;
    process.env.GIT_COMMITTER_DATE = date;
    try {
      const cli = await viaCli(wc, async () => [
        await signedCommit(wc, { ...input, tree: base, parent: undefined }),
        await signedCommit(wc, { ...input, tree: base, parent: root }),
      ]);
      expect(cli).toEqual([root, child]);
    } finally {
      delete process.env.GIT_AUTHOR_DATE;
      delete process.env.GIT_COMMITTER_DATE;
    }
    expect(await sigOf(wc, child, { spw: key })).toEqual(['G', 'spw']);
    const raw = (await git(['cat-file', 'commit', child], { cwd: wc })).stdout;
    expect(raw).toContain(`author ${AUTHOR.name} <${AUTHOR.email}> ${date}\n`);
    expect(raw).toContain(format === 'sha1' ? '\ngpgsig -----BEGIN' : '\ngpgsig-sha256 -----BEGIN');
    await git(['fsck', '--strict', '--no-dangling'], { cwd: wc });
  });

  test('loose objects get the mode git gives them', async () => {
    const wc = await repo();
    await put(wc, 'a', 'a\n');
    const key = await testKey('spw');
    const sha = await commitPaths(wc, {
      paths: ['a'],
      message: MESSAGE,
      key: key.priv,
      author: AUTHOR,
      env: {},
      parent: undefined,
      updateRef: false,
    });
    const umask = process.umask();
    const { mode } = await stat(join(wc, '.git', 'objects', sha.slice(0, 2), sha.slice(2)));
    expect(mode & 0o777).toBe(0o444 & ~umask);
  });

  test('git builds the commit where its config or env would change it', async () => {
    const wc = await repo();
    await put(wc, 'a', 'a\n');
    await git(['add', 'a'], { cwd: wc });
    const base = (await git(['write-tree'], { cwd: wc })).stdout.trim();
    const key = await testKey('spw');
    const input = { tree: base, parent: undefined, message: MESSAGE, key: key.priv, env: {} };
    const marker = join(wc, 'signed-by-wrapper');
    const wrapper = join(wc, 'sign.sh');
    await writeFile(wrapper, `#!/bin/sh\ntouch '${marker}'\nexec ssh-keygen "$@"\n`);
    await chmod(wrapper, 0o755);
    const global = join(wc, 'global');
    const included = join(wc, 'included');
    await writeFile(global, `[include]\n\tpath = ${included}\n`);
    await writeFile(included, `[gpg "ssh"]\n\tprogram = ${wrapper}\n`);

    // Ein Signierprogramm, auch hinter einem Include der globalen Config.
    process.env.GIT_CONFIG_GLOBAL = global;
    try {
      const sha = await signedCommit(wc, { ...input, author: AUTHOR });
      expect(await stat(marker)).toBeDefined();
      expect(await sigOf(wc, sha, { spw: key })).toEqual(['G', 'spw']);
    } finally {
      process.env.GIT_CONFIG_GLOBAL = '/dev/null';
    }
    await rm(marker);

    // Ein Encoding-Header.
    await git(['config', 'i18n.commitEncoding', 'ISO-8859-1'], { cwd: wc });
    const latin = await signedCommit(wc, { ...input, author: AUTHOR });
    expect((await git(['cat-file', 'commit', latin], { cwd: wc })).stdout).toContain(
      '\nencoding ISO-8859-1\n',
    );
    await git(['config', '--unset', 'i18n.commitEncoding'], { cwd: wc });

    // Ein Name, den git bereinigt, und ein Datum aus dem Env.
    const trimmed = await signedCommit(wc, { ...input, author: { ...AUTHOR, name: "'Dr. X.'" } });
    expect((await git(['log', '-1', '--format=%an', trimmed], { cwd: wc })).stdout).toBe(
      'Dr. X.\n',
    );
    process.env.GIT_COMMITTER_DATE = '1700000000 +0000';
    try {
      const dated = await signedCommit(wc, { ...input, author: AUTHOR });
      expect((await git(['log', '-1', '--format=%ct', dated], { cwd: wc })).stdout).toBe(
        '1700000000\n',
      );
    } finally {
      delete process.env.GIT_COMMITTER_DATE;
    }
  });
});

/** Pfade, unter denen Datei und Verzeichnis wechseln und deren Sortierung an `/` hängt. */
const PATHS = ['a', 'a.b', 'a-b', 'a/x', 'a/y/z', 'b', 'b/c', 'b/c.d', 'ä'];

type Op =
  | { kind: 'write'; path: string; content: string; executable: boolean }
  | { kind: 'remove'; path: string };

const op: fc.Arbitrary<Op> = fc.oneof(
  fc.record({
    kind: fc.constant('write' as const),
    path: fc.constantFrom(...PATHS),
    content: fc.constantFrom('1\n', '2\n'),
    executable: fc.boolean(),
  }),
  fc.record({ kind: fc.constant('remove' as const), path: fc.constantFrom(...PATHS) }),
);

/** Wendet `ops` auf den Arbeitsbaum an; was im Weg liegt (Datei statt Verzeichnis), fällt weg. */
async function apply(wc: string, ops: readonly Op[]): Promise<void> {
  for (const o of ops) {
    const abs = join(wc, o.path);
    if (o.kind === 'remove') {
      // Liegt eine Datei, wo ein Verzeichnis stehen müsste, gibt es nichts zu löschen.
      await rm(abs, { recursive: true, force: true }).catch(() => undefined);
      continue;
    }
    for (let dir = dirname(o.path); dir !== '.'; dir = dirname(dir)) {
      if ((await stat(join(wc, dir)).catch(() => undefined))?.isFile()) await rm(join(wc, dir));
    }
    await rm(abs, { recursive: true, force: true });
    await put(wc, o.path, o.content);
    await chmod(abs, o.executable ? 0o755 : 0o644);
  }
}

test('commitPaths builds the tree the CLI builds from the working tree', async () => {
  const key = await testKey('spw');
  await fc.assert(
    fc.asyncProperty(
      fc.array(op, { minLength: 1, maxLength: 6 }),
      fc.array(op, { minLength: 1, maxLength: 6 }),
      fc.subarray(PATHS, { minLength: 1 }),
      async (initial, later, paths) => {
        const wc = await repo();
        await apply(
          wc,
          initial.filter((o) => o.kind === 'write'),
        );
        await git(['add', '-A'], { cwd: wc });
        await git(
          [
            '-c',
            'user.name=t',
            '-c',
            'user.email=t@t',
            'commit',
            '-q',
            '--allow-empty',
            '-m',
            'base',
          ],
          {
            cwd: wc,
          },
        );
        const parent = await revParse(wc, 'HEAD');
        await apply(wc, later);
        const input = {
          paths,
          message: MESSAGE,
          key: key.priv,
          author: AUTHOR,
          env: {},
          parent,
          updateRef: false as const,
        };
        let viaStore = '';
        const started = await spawns(async () => {
          viaStore = await commitPaths(wc, input).catch((e: Error) => e.message);
        });
        // Nur ein Pfad, den git ablehnt, geht an die CLI; sonst baut der Store.
        if (viaStore.length === 40) expect(started).not.toContain('git read-tree');
        const viaGit = await viaCli(wc, () => commitPaths(wc, input)).catch(
          (e: Error) => e.message,
        );
        if (viaStore.length !== 40 || viaGit.length !== 40) {
          expect(viaStore).toBe(viaGit);
          return;
        }
        expect(await tree(wc, viaStore)).toBe(await tree(wc, viaGit));
      },
    ),
    { numRuns: 25 },
  );
});

test('commitPaths leaves clean filters and line endings to git', async () => {
  const wc = await repo();
  await git(['config', 'filter.upper.clean', 'tr a-z A-Z'], { cwd: wc });
  await git(['config', 'core.autocrlf', 'input'], { cwd: wc });
  await put(wc, 'n/.gitattributes', '*.md filter=upper\n');
  await put(wc, 'n/a.md', 'abc\n');
  await put(wc, 'crlf', 'x\r\n');
  const key = await testKey('spw');
  const input = { message: MESSAGE, key: key.priv, author: AUTHOR, env: {}, parent: undefined };
  const filtered = await commitPaths(wc, { ...input, paths: ['n'] });
  expect((await git(['show', `${filtered}:n/a.md`], { cwd: wc })).stdout).toBe('ABC\n');
  const crlf = await commitPaths(wc, { ...input, paths: ['crlf'], parent: filtered });
  expect((await git(['show', `${crlf}:crlf`], { cwd: wc })).stdout).toBe('x\n');
});

const ISSUE = 'issues/7f/bk-7f3k2';
const CHANGE_PATHS = [`${ISSUE}/issue.md`, `${ISSUE}/c/x.md`, 'n/a', 'n', 'n/a/b', ISSUE];

const change: fc.Arbitrary<FileChange> = fc.oneof(
  fc.record({
    path: fc.constantFrom(...CHANGE_PATHS),
    content: fc.constantFrom('1\n', 'x\r\n'),
    executable: fc.boolean(),
  }),
  fc.record({ path: fc.constantFrom(...CHANGE_PATHS), content: fc.constant(null) }),
  fc.record({
    path: fc.constant(ISSUE),
    content: fc.constant(null),
    recursive: fc.constant(true as const),
  }),
);

test('commitChanges builds the tree the CLI builds from the same changes', async () => {
  const key = await testKey('spw');
  await fc.assert(
    fc.asyncProperty(
      fc.array(change, { minLength: 1, maxLength: 5 }),
      fc.array(change, { minLength: 1, maxLength: 5 }),
      async (first, second) => {
        const wc = await repo();
        const input = { message: MESSAGE, key: key.priv, author: AUTHOR, env: {} };
        const run = async () => {
          const one = await commitChanges(wc, { ...input, parent: undefined, changes: first });
          return commitChanges(wc, { ...input, parent: one, changes: second }).catch(
            (e: Error) => e.message,
          );
        };
        let viaStore = '';
        const started = await spawns(async () => {
          viaStore = await run().catch((e: Error) => e.message);
        });
        expect(started.filter((s) => !s.startsWith('ssh-keygen') && s !== 'git var')).toEqual([]);
        const viaGit = await viaCli(wc, run).catch((e: Error) => e.message);
        if (viaStore.length !== 40 || viaGit.length !== 40) {
          expect(viaStore).toBe(viaGit);
          return;
        }
        expect(await tree(wc, viaStore)).toBe(await tree(wc, viaGit));
      },
    ),
    { numRuns: 25 },
  );
});

test('a shared repository or core.filemode=false leaves objects and trees to git', async () => {
  const wc = await repo();
  await put(wc, 'a', 'a\n');
  const key = await testKey('spw');
  const input = { message: MESSAGE, key: key.priv, author: AUTHOR, env: {}, parent: undefined };
  const viaGit = (started: string[]) => started.includes('git read-tree');
  await git(['config', 'core.fileMode', 'false'], { cwd: wc });
  expect(viaGit(await spawns(() => commitPaths(wc, { ...input, paths: ['a'] })))).toBe(true);
  await git(['config', 'core.fileMode', 'true'], { cwd: wc });
  await git(['config', 'core.sharedRepository', 'group'], { cwd: wc });
  const changes = [{ path: 'b', content: 'b\n' }];
  expect(viaGit(await spawns(() => commitChanges(wc, { ...input, changes })))).toBe(true);
  await git(['config', 'core.sharedRepository', 'umask'], { cwd: wc });
  expect(viaGit(await spawns(() => commitChanges(wc, { ...input, changes })))).toBe(false);
});
