import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { vi } from 'vitest';
import { tempDir } from '../../test/helpers/backlog.ts';
import { catchErrAsync } from '../../test/helpers/catch.ts';
import { statusShort, type TestBacklog, testBacklog } from '../../test/helpers/git.ts';
import { type Env, type Homes, resolveHomes } from '../context/paths.ts';
import { managedClonePath } from '../context/registry.ts';
import { readUserConfig, userConfigPath } from '../context/user-config.ts';
import { git } from '../git/exec.ts';
import { stateDir } from '../git/local-state.ts';
import { exists } from '../store/files.ts';
import { BACKLOG_CONFIG } from '../store/layout.ts';
import { type CopyDir, importBacklog } from './backlog-import.ts';

let b: TestBacklog;
let host: { homes: Homes; env: Env };

beforeEach(async () => {
  b = await testBacklog({ remote: true });
  const tmp = await tempDir();
  const env: Env = { HOME: join(tmp, 'home'), BACKE_HOME: join(tmp, 'backe') };
  host = { homes: resolveHomes(env, tmp), env };
});

const run = (path: string, deps?: Parameters<typeof importBacklog>[1]) =>
  importBacklog({ ...host, path }, deps);

/** Ein Quell-Repo außerhalb von BACKE_HOME: der Clone von `b` wird dorthin verschoben. */
async function sourceRepo(): Promise<string> {
  const dir = join(await tempDir(), 'old-acme');
  await rename(b.root, dir);
  return dir;
}

const exdev = () => Promise.reject(Object.assign(new Error('cross-device'), { code: 'EXDEV' }));

test('moves a backlog repo with .git/backe and registers it', async () => {
  const source = await sourceRepo();
  await stateDir(source);
  const r = await run(source);
  const target = managedClonePath(host.homes, 'acme');
  expect(r).toEqual({ name: 'acme', root: target, moved: true });
  expect(await exists(join(target, '.git', 'backe'))).toBe(true);
  expect(await exists(source)).toBe(false);
  expect((await readUserConfig(host.homes.backeHome)).backlogs?.acme?.remote).toBe(b.remote);
});

describe('across file systems', () => {
  test('copies, compares and deletes the source', async () => {
    const source = await sourceRepo();
    // Der Default-Kopierer (`cp`) läuft nach dem EXDEV-Signal des Hooks.
    const r = await run(source, { rename: exdev });
    expect(r.moved).toBe(true);
    expect(await exists(source)).toBe(false);
    expect(await statusShort(r.root)).toEqual([]);
  });

  test('uses the injected copy and removes the source after the comparison', async () => {
    const source = await sourceRepo();
    const copyDir = vi.fn<CopyDir>(async (from, to) => {
      const { cp } = await import('node:fs/promises');
      await cp(from, to, { recursive: true, verbatimSymlinks: true });
    });
    const r = await run(source, { rename: exdev, copyDir });
    expect(copyDir).toHaveBeenCalledWith(source, managedClonePath(host.homes, 'acme'));
    expect(await exists(source)).toBe(false);
    expect(await exists(join(r.root, BACKLOG_CONFIG))).toBe(true);
  });

  test('a diverging copy is a conflict, the source stays and the target is removed', async () => {
    const source = await sourceRepo();
    await writeFile(join(source, 'notes.md'), 'x\n');
    const copyDir: CopyDir = async (from, to) => {
      const { cp } = await import('node:fs/promises');
      await cp(from, to, { recursive: true, filter: (p) => !p.endsWith('notes.md') });
    };
    const err = await catchErrAsync(() => run(source, { rename: exdev, copyDir }));
    expect(err.code).toBe('conflict');
    expect(await exists(join(source, 'notes.md'))).toBe(true);
    expect(await exists(managedClonePath(host.homes, 'acme'))).toBe(false);
  });
});

describe('refuses', () => {
  test('conflict when the target exists', async () => {
    const source = await sourceRepo();
    await mkdir(managedClonePath(host.homes, 'acme'), { recursive: true });
    expect((await catchErrAsync(() => run(source))).code).toBe('conflict');
    expect(await exists(source)).toBe(true);
  });

  test('conflict while the write lock is held', async () => {
    const source = await sourceRepo();
    await writeFile(
      join(await stateDir(source), 'write.lock'),
      `${process.pid}\n${new Date().toISOString()}\n`,
    );
    expect((await catchErrAsync(() => run(source))).code).toBe('conflict');
    expect(await exists(source)).toBe(true);
  });

  test('conflict while a rebase runs', async () => {
    const source = await sourceRepo();
    await mkdir(join(source, '.git', 'rebase-merge'));
    expect((await catchErrAsync(() => run(source))).code).toBe('conflict');
  });

  test('validation without .backe/backlog.jsonc', async () => {
    const dir = await tempDir();
    await git(['init', '-q'], { cwd: dir });
    expect((await catchErrAsync(() => run(dir))).code).toBe('validation');
  });

  test('validation for a linked worktree', async () => {
    const linked = join(await tempDir(), 'linked');
    await git(['worktree', 'add', '-q', '-b', 'other', linked], { cwd: b.root });
    expect((await catchErrAsync(() => run(linked))).code).toBe('validation');
  });
});

test('only registers a backlog that already sits at the target', async () => {
  const r = await importBacklog({ homes: b.homes, env: b.env, path: b.root });
  expect(r.moved).toBe(false);
});

test('removes backlogs.<n>.path from an invalid config and keeps comments', async () => {
  const source = await sourceRepo();
  await mkdir(host.homes.backeHome, { recursive: true });
  const file = userConfigPath(host.homes.backeHome);
  await writeFile(
    file,
    `{\n  // keep me\n  "backlogs": {\n    "acme": { "path": "${source}" }\n  }\n}\n`,
  );
  await run(source);
  const text = await readFile(file, 'utf8');
  expect(text).toContain('// keep me');
  expect(text).not.toContain('"path"');
  expect((await readUserConfig(host.homes.backeHome)).backlogs?.acme).toBeDefined();
});
