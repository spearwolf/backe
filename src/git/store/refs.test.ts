import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import fc from 'fast-check';
import { tempDir } from '../../../test/helpers/backlog.ts';
import { catchErr } from '../../../test/helpers/catch.ts';
import { git } from '../exec.ts';
import { openRepo, type RepoProfile } from './profile.ts';
import { listRefs, readHead, resolveRef } from './refs.ts';

const IDENT = ['-c', 'user.name=t', '-c', 'user.email=t@example.test'];

async function run(wc: string, ...args: string[]): Promise<string> {
  return (await git([...IDENT, ...args], { cwd: wc })).stdout.trim();
}

async function init(...args: string[]): Promise<string> {
  const wc = await tempDir();
  await git(['init', '-q', '-b', 'main', ...args, wc], { cwd: wc });
  return wc;
}

function profileOf(wc: string): RepoProfile {
  const profile = openRepo(wc);
  if (profile === undefined) throw new Error(`kein Profil für ${wc}`);
  return profile;
}

async function cliResolve(wc: string, name: string): Promise<string | undefined> {
  const { stdout, exitCode } = await git(['rev-parse', '-q', '--verify', name], {
    cwd: wc,
    okExitCodes: [0, 1],
  });
  return exitCode === 0 ? stdout.trim() : undefined;
}

async function cliHead(wc: string): Promise<{ symref?: string; oid?: string }> {
  const { stdout, exitCode } = await git(['symbolic-ref', '-q', 'HEAD'], {
    cwd: wc,
    okExitCodes: [0, 1],
  });
  const oid = await cliResolve(wc, 'HEAD');
  return {
    ...(exitCode === 0 ? { symref: stdout.trim() } : {}),
    ...(oid === undefined ? {} : { oid }),
  };
}

async function cliList(wc: string, prefix = 'refs/'): Promise<Map<string, string>> {
  const out = await run(wc, 'for-each-ref', '--format=%(refname) %(objectname)', prefix);
  return new Map(
    out
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => line.split(' ') as [string, string]),
  );
}

/** Vergleicht HEAD, jede Ref aus `git for-each-ref` und `extra` mit der CLI. */
async function expectSameAsCli(wc: string, extra: readonly string[] = []): Promise<void> {
  const profile = profileOf(wc);
  expect(readHead(profile)).toEqual(await cliHead(wc));
  const listed = await cliList(wc);
  expect(listRefs(profile)).toEqual(listed);
  for (const name of ['HEAD', ...listed.keys(), ...extra]) {
    expect(resolveRef(profile, name), name).toBe(await cliResolve(wc, name));
  }
}

async function commit(wc: string, message = 'c'): Promise<string> {
  await run(wc, 'commit', '-q', '--allow-empty', '-m', message);
  return run(wc, 'rev-parse', 'HEAD');
}

describe('refs against the CLI', () => {
  test('unborn HEAD, then branches, tags, symbolic refs and a detached HEAD', async () => {
    for (const format of ['sha1', 'sha256']) {
      const wc = await init(`--object-format=${format}`);
      expect(readHead(profileOf(wc))).toEqual({ symref: 'refs/heads/main' });
      await expectSameAsCli(wc, ['refs/heads/main', 'refs/heads/nope']);

      const first = await commit(wc);
      await commit(wc);
      await run(wc, 'branch', 'feature/x', first);
      await run(wc, 'tag', 'light', first);
      await run(wc, 'tag', '-a', '-m', 'annotated', 'annotated');
      await run(wc, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/heads/main');
      await run(wc, 'symbolic-ref', 'refs/heads/dangling', 'refs/heads/missing');
      await expectSameAsCli(wc, ['refs/heads/dangling', 'refs/heads/feature']);

      await run(wc, 'switch', '-q', '--detach', first);
      await expectSameAsCli(wc);
      expect(readHead(profileOf(wc))).toEqual({ oid: first });
    }
  });

  test('packed, mixed loose and packed, and deleted refs', async () => {
    const wc = await init();
    const first = await commit(wc);
    await run(wc, 'branch', 'a');
    await run(wc, 'branch', 'b');
    await run(wc, 'tag', '-a', '-m', 'm', 'v1');
    await run(wc, 'pack-refs', '--all');
    const packed = await readFile(join(wc, '.git', 'packed-refs'), 'utf8');
    expect(packed).toMatch(/^# pack-refs with: .*peeled/);
    expect(packed).toMatch(/\n\^[0-9a-f]{40}\n/);
    await expectSameAsCli(wc);

    // Lose schlägt gepackt: `a` bekommt einen neuen Stand, `b` wird gelöscht (auch aus packed-refs).
    const second = await commit(wc);
    await run(wc, 'update-ref', 'refs/heads/a', second);
    await run(wc, 'branch', 'c', first);
    await run(wc, 'branch', '-D', 'b');
    await expectSameAsCli(wc, ['refs/heads/b']);
    expect(resolveRef(profileOf(wc), 'refs/heads/a')).toBe(second);
  });

  test('a loose ref missing mid-rename falls back to packed-refs, a lock file is ignored', async () => {
    const wc = await init();
    const oid = await commit(wc);
    await run(wc, 'pack-refs', '--all');
    // Nach dem Packen fehlt die lose Datei wie mitten im Umbenennen; daneben liegt ein Lock.
    await writeFile(join(wc, '.git', 'refs', 'heads', 'main.lock'), 'garbage');
    const profile = profileOf(wc);
    expect(resolveRef(profile, 'refs/heads/main')).toBe(oid);
    expect(listRefs(profile)).toEqual(new Map([['refs/heads/main', oid]]));
  });

  test('a linked worktree has its own HEAD and per-worktree refs, shares the rest', async () => {
    const wc = await init();
    const first = await commit(wc);
    const second = await commit(wc);
    const linked = join(await tempDir(), 'linked');
    await run(wc, 'worktree', 'add', '-q', '-b', 'side', linked, first);
    await run(linked, 'update-ref', 'refs/bisect/bad', first);
    await run(wc, 'update-ref', 'refs/bisect/bad', second);
    await run(wc, 'pack-refs', '--all');
    for (const dir of [wc, linked]) await expectSameAsCli(dir, ['refs/bisect/bad']);
    expect(readHead(profileOf(linked))).toEqual({ symref: 'refs/heads/side', oid: first });
    expect(resolveRef(profileOf(linked), 'refs/bisect/bad')).toBe(first);
    expect([...listRefs(profileOf(linked), 'refs/heads/').keys()]).toEqual([
      'refs/heads/main',
      'refs/heads/side',
    ]);
  });

  test('listRefs filters by prefix like for-each-ref', async () => {
    const wc = await init();
    await commit(wc);
    for (const name of ['fa', 'fb', 'g', 'f/x']) await run(wc, 'branch', name);
    await run(wc, 'tag', 'fa');
    await run(wc, 'pack-refs', '--all');
    await run(wc, 'branch', 'fc');
    const profile = profileOf(wc);
    expect(listRefs(profile, 'refs/heads/')).toEqual(await cliList(wc, 'refs/heads/'));
    expect([...listRefs(profile, 'refs/heads/f').keys()]).toEqual([
      'refs/heads/f/x',
      'refs/heads/fa',
      'refs/heads/fb',
      'refs/heads/fc',
    ]);
    expect(listRefs(profile, 'refs/nothing/')).toEqual(new Map());
  });

  test('a random sequence of ref operations leaves the same refs as the CLI sees', async () => {
    const wc = await init();
    const commits = [await commit(wc, '1'), await commit(wc, '2'), await commit(wc, '3')];
    const branch = fc.constantFrom('a', 'b', 'c/d', 'e');
    const at = fc.constantFrom(...commits);
    const op = fc.oneof(
      fc.tuple(branch, at).map(([b, oid]) => ['update-ref', `refs/heads/${b}`, oid]),
      fc.tuple(branch, at).map(([b, oid]) => ['tag', '-f', b.replace('/', '-'), oid]),
      fc
        .tuple(branch, at)
        .map(([b, oid]) => ['tag', '-f', '-a', '-m', 'm', `t${b.replace('/', '-')}`, oid]),
      branch.map((b) => ['update-ref', '-d', `refs/heads/${b}`]),
      fc
        .tuple(branch, branch)
        .map(([b, target]) => [
          'symbolic-ref',
          `refs/heads/s-${b.replace('/', '-')}`,
          `refs/heads/${target}`,
        ]),
      branch.map((b) => ['symbolic-ref', 'HEAD', `refs/heads/${b}`]),
      at.map((oid) => ['update-ref', '--no-deref', 'HEAD', oid]),
      fc.constant(['pack-refs', '--all']),
      fc.constant(['pack-refs']),
    );
    await fc.assert(
      fc.asyncProperty(fc.array(op, { maxLength: 10 }), async (ops) => {
        for (const args of ops) {
          // `update-ref -d` auf eine Ref, die eine symbolische Ref als Ziel hat, darf scheitern.
          await git([...IDENT, ...args], { cwd: wc, okExitCodes: [0, 1, 128] });
        }
        await expectSameAsCli(wc, ['refs/heads/a', 'refs/heads/c/d']);
      }),
      { numRuns: 8 },
    );
  });
});

describe('refs on hand-written files', () => {
  async function repo(): Promise<{ wc: string; profile: RepoProfile; oid: string }> {
    const wc = await init();
    const oid = await commit(wc);
    return { wc, profile: profileOf(wc), oid };
  }

  test('loose ref variants git accepts', async () => {
    const { wc, profile, oid } = await repo();
    const heads = join(wc, '.git', 'refs', 'heads');
    await writeFile(join(heads, 'upper'), `${oid.toUpperCase()}\n`);
    await writeFile(join(heads, 'extra'), `${oid}\tsomething\n`);
    await writeFile(join(heads, 'bare'), oid);
    await writeFile(join(heads, 'sym'), 'ref:refs/heads/main  \n');
    for (const name of ['upper', 'extra', 'bare', 'sym']) {
      expect(resolveRef(profile, `refs/heads/${name}`), name).toBe(oid);
    }
  });

  test('invalid ref content, names and nesting throw', async () => {
    const { wc, profile, oid } = await repo();
    const heads = join(wc, '.git', 'refs', 'heads');
    await writeFile(join(heads, 'short'), `${oid.slice(0, 39)}\n`);
    await writeFile(join(heads, 'junk'), `${oid}x\n`);
    await writeFile(join(heads, 'badsym'), 'ref: refs/heads/a..b\n');
    expect(catchErr(() => resolveRef(profile, 'refs/heads/short')).code).toBe('unexpected');
    expect(catchErr(() => resolveRef(profile, 'refs/heads/junk')).code).toBe('unexpected');
    expect(catchErr(() => resolveRef(profile, 'refs/heads/badsym')).code).toBe('unexpected');
    expect(catchErr(() => listRefs(profile)).code).toBe('unexpected');

    for (const name of [
      'main',
      'refs/heads/../x',
      'refs/heads/a.lock',
      'refs/heads/.x',
      'refs//x',
      'refs/x/',
      'refs/x.',
      'refs/a@{1}',
      'refs/a b',
      'refs/a\\b',
    ]) {
      expect(catchErr(() => resolveRef(profile, name)).code, name).toBe('validation');
    }
    expect(catchErr(() => listRefs(profile, 'heads/')).code).toBe('validation');

    for (let i = 0; i < 6; i++)
      await writeFile(join(heads, `l${i}`), `ref: refs/heads/l${i + 1}\n`);
    await writeFile(join(heads, 'l6'), `${oid}\n`);
    expect(resolveRef(profile, 'refs/heads/l2')).toBe(oid);
    expect(catchErr(() => resolveRef(profile, 'refs/heads/l0')).code).toBe('unexpected');
  });

  test('broken packed-refs throw', async () => {
    const { wc, profile, oid } = await repo();
    const file = join(wc, '.git', 'packed-refs');
    await rm(join(wc, '.git', 'refs', 'heads', 'main'));
    for (const text of [
      `${oid} refs/heads/main`,
      `^${oid}\n`,
      `${oid} refs/heads/main\n^${oid}\n^${oid}\n`,
      `${oid} refs/heads/main\n# comment\n`,
      `${oid}  refs/heads/main\n`,
      `${oid.slice(1)} refs/heads/main\n`,
    ]) {
      await writeFile(file, text);
      expect(catchErr(() => resolveRef(profile, 'refs/heads/main')).code, text).toBe('unexpected');
    }
    await writeFile(file, '');
    expect(resolveRef(profile, 'refs/heads/main')).toBeUndefined();
    await writeFile(file, `${oid} refs/heads/main\n`);
    expect(resolveRef(profile, 'refs/heads/main')).toBe(oid);
  });

  test('a missing HEAD throws, root refs live in the gitDir', async () => {
    const { wc, profile, oid } = await repo();
    await writeFile(join(wc, '.git', 'ORIG_HEAD'), `${oid}\n`);
    expect(resolveRef(profile, 'ORIG_HEAD')).toBe(oid);
    expect(resolveRef(profile, 'MERGE_HEAD')).toBeUndefined();
    await rm(join(wc, '.git', 'HEAD'));
    expect(catchErr(() => readHead(profile)).code).toBe('unexpected');
  });

  test('a ref path blocked by a file or a directory is a missing ref', async () => {
    const { wc, profile } = await repo();
    await mkdir(join(wc, '.git', 'refs', 'heads', 'dir', 'sub'), { recursive: true });
    expect(resolveRef(profile, 'refs/heads/dir')).toBeUndefined();
    expect(resolveRef(profile, 'refs/heads/main/x')).toBeUndefined();
    expect(listRefs(profile, 'refs/heads/main/')).toEqual(new Map());
  });
});
