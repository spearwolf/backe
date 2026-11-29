import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tempDir } from '../../test/helpers/backlog.ts';
import { git } from '../git/exec.ts';
import { detectRepo } from './repo-detect.ts';

async function repo(files: Record<string, string>, tracked: string[] = []): Promise<string> {
  const dir = await tempDir();
  await git(['init', '-q'], { cwd: dir });
  for (const [name, content] of Object.entries(files)) {
    await mkdir(dirname(join(dir, name)), { recursive: true });
    await writeFile(join(dir, name), content);
  }
  if (tracked.length > 0) {
    await git(['add', '--', ...tracked], { cwd: dir });
    await git(
      ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'init'],
      { cwd: dir },
    );
  }
  return dir;
}

const pkg = (scripts: Record<string, string>) => JSON.stringify({ name: 'x', scripts });

describe('prepare je Lockfile', () => {
  it.each([
    [['pnpm-lock.yaml'], 'pnpm', 'pnpm install --frozen-lockfile', 'pnpm-lock.yaml'],
    [['package-lock.json'], 'npm', 'npm ci', 'package-lock.json'],
    [['yarn.lock', '.yarnrc.yml'], 'yarn', 'yarn install --immutable', 'yarn.lock'],
    [['yarn.lock'], 'yarn', 'yarn install --frozen-lockfile', 'yarn.lock'],
    [['bun.lock'], 'bun', 'bun install --frozen-lockfile', 'bun.lock'],
  ])('%j -> %s', async (lockfiles, pm, run, whenChanged) => {
    const files: Record<string, string> = { 'package.json': pkg({ lint: 'x' }) };
    for (const f of lockfiles) files[f] = '';
    const found = await detectRepo(await repo(files));
    expect(found.prepare).toEqual({ run: [run], when_changed: [whenChanged] });
    expect(found.verify).toEqual([`${pm} run lint`]);
  });
});

test('verify: vorhandene Skripte in der Reihenfolge lint, typecheck, test', async () => {
  const dir = await repo({
    'package.json': pkg({ test: 't', build: 'b', lint: 'l', typecheck: 'c' }),
    'pnpm-lock.yaml': '',
  });
  expect((await detectRepo(dir)).verify).toEqual([
    'pnpm run lint',
    'pnpm run typecheck',
    'pnpm run test',
  ]);
});

test('ohne package.json: verify leer, ohne Lockfile kein prepare', async () => {
  expect(await detectRepo(await repo({ 'README.md': '' }))).toEqual({
    verify: [],
    local_files: [],
  });
});

test('package.json ohne passende Skripte oder ohne scripts oder kaputt: verify leer', async () => {
  for (const content of [pkg({ build: 'b' }), JSON.stringify({ name: 'x' }), '{ kaputt']) {
    const found = await detectRepo(await repo({ 'package.json': content }));
    expect(found.verify).toEqual([]);
    expect(found.prepare).toBeUndefined();
  }
});

test('local_files: nur vorhandene, nicht eingecheckte; .env nie', async () => {
  const dir = await repo(
    {
      'CLAUDE.local.md': '',
      '.claude/settings.local.json': '{}',
      '.mcp.json': '{}',
      '.env': 'SECRET=1',
      'README.md': '',
    },
    ['.mcp.json', 'README.md'],
  );
  expect((await detectRepo(dir)).local_files).toEqual([
    'CLAUDE.local.md',
    '.claude/settings.local.json',
  ]);
});

test('local_files: eingechecktes .mcp.json fehlt, fehlende Dateien fehlen', async () => {
  const dir = await repo({ '.mcp.json': '{}' }, ['.mcp.json']);
  expect((await detectRepo(dir)).local_files).toEqual([]);
});
