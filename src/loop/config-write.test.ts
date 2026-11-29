import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tempDir } from '../../test/helpers/backlog.ts';
import { catchErrAsync } from '../../test/helpers/catch.ts';
import type { BackeError } from '../core/errors.ts';
import { m } from './config.messages.ts';
import { readLoopConfig } from './config.ts';
import { updateLoopConfig } from './config-write.ts';

const COMMENTED = `// Host-Config der Backstube
{
  // wer die Rückfragen bekommt
  "human": "spw", // der Mensch
  /* Slots */
  "slots": ["bs-w1"]
}
`;

test('without a file one is created that readLoopConfig reads, creating the directory', async () => {
  const file = join(await tempDir(), 'loop', 'demo', 'config.jsonc');
  const config = await updateLoopConfig(file, [{ path: ['human'], value: 'spw' }]);
  expect(config.human).toBe('spw');
  expect(await readLoopConfig(file)).toEqual(config);
});

test('adding a repo keeps every other byte and comment', async () => {
  const file = join(await tempDir(), 'config.jsonc');
  await writeFile(file, COMMENTED);
  await updateLoopConfig(file, [{ path: ['repos', 'webapp'], value: { verify: ['pnpm test'] } }]);
  const after = await readFile(file, 'utf8');
  // Alles bis zum Ende der letzten Property bleibt byte-gleich, danach folgt nur der neue Block.
  const keep = COMMENTED.slice(0, COMMENTED.indexOf('["bs-w1"]') + '["bs-w1"]'.length);
  expect(after.startsWith(keep)).toBe(true);
  expect(after.slice(keep.length)).toBe(
    ',\n  "repos": {\n    "webapp": {\n      "verify": [\n        "pnpm test"\n      ]\n    }\n  }\n}\n',
  );
  for (const comment of [
    '// Host-Config der Backstube',
    '// wer die Rückfragen bekommt',
    '// der Mensch',
    '/* Slots */',
  ])
    expect(after).toContain(comment);
  expect((await readLoopConfig(file))?.repos.webapp?.verify).toEqual(['pnpm test']);
});

test('a set that violates the schema throws validation and leaves the file untouched', async () => {
  const file = join(await tempDir(), 'config.jsonc');
  await writeFile(file, COMMENTED);
  const error = await updateLoopConfig(file, [{ path: ['slots'], value: [] }]).then(
    () => undefined,
    (e: unknown) => e as BackeError,
  );
  expect(error?.code).toBe('validation');
  expect(await readFile(file, 'utf8')).toBe(COMMENTED);
});

test('a violating set on a missing file creates nothing', async () => {
  const dir = await tempDir();
  const file = join(dir, 'config.jsonc');
  await expect(updateLoopConfig(file, [{ path: ['slots'], value: [] }])).rejects.toMatchObject({
    code: 'validation',
  });
  expect(await readdir(dir)).toEqual([]);
});

test('two parallel calls both survive', async () => {
  const file = join(await tempDir(), 'config.jsonc');
  await writeFile(file, COMMENTED);
  await Promise.all([
    updateLoopConfig(file, [{ path: ['repos', 'a'], value: {} }]),
    updateLoopConfig(file, [{ path: ['repos', 'b'], value: {} }]),
  ]);
  expect(Object.keys((await readLoopConfig(file))?.repos ?? {}).sort()).toEqual(['a', 'b']);
});

test('several sets land in one write and leave no temp file behind', async () => {
  const dir = await tempDir();
  const file = join(dir, 'config.jsonc');
  await updateLoopConfig(file, [
    { path: ['human'], value: 'spw' },
    { path: ['repos', 'api'], value: {} },
  ]);
  expect((await readLoopConfig(file))?.repos).toHaveProperty('api');
  expect(await readdir(dir)).toEqual(['config.jsonc']);
});

test('a violating set in a missing directory creates no directory', async () => {
  const base = await tempDir();
  const file = join(base, 'loop', 'demo', 'config.jsonc');
  await expect(updateLoopConfig(file, [{ path: ['slots'], value: [] }])).rejects.toMatchObject({
    code: 'validation',
  });
  expect(await readdir(base)).toEqual([]);
});

test('a failing and a valid call on a missing directory: the valid one writes', async () => {
  const base = await tempDir();
  const file = join(base, 'loop', 'config.jsonc');
  const [failed, written] = await Promise.allSettled([
    updateLoopConfig(file, [{ path: ['slots'], value: [] }]),
    updateLoopConfig(file, [{ path: ['human'], value: 'spw' }]),
  ]);
  expect(failed).toMatchObject({ status: 'rejected', reason: { code: 'validation' } });
  expect(written).toMatchObject({ status: 'fulfilled', value: { human: 'spw' } });
  expect(await readdir(join(base, 'loop'))).toEqual(['config.jsonc']);
});

test('a directory that existed before stays after a failed call', async () => {
  const base = await tempDir();
  await mkdir(join(base, 'loop'));
  const file = join(base, 'loop', 'demo', 'config.jsonc');
  await expect(updateLoopConfig(file, [{ path: ['slots'], value: [] }])).rejects.toMatchObject({
    code: 'validation',
  });
  expect(await readdir(base)).toEqual(['loop']);
  expect(await readdir(join(base, 'loop'))).toEqual([]);
});

test('an existing file with a syntax error is validation with its line and stays', async () => {
  const file = join(await tempDir(), 'config.jsonc');
  const broken = '{\n  "human": "spw",\n  "slots": [\n}\n';
  await writeFile(file, broken);
  const error = await catchErrAsync(() =>
    updateLoopConfig(file, [{ path: ['repos', 'a'], value: {} }]),
  );
  expect([error.code, error.message]).toEqual(['validation', m.syntax(file, 4, 'ValueExpected')]);
  expect(await readFile(file, 'utf8')).toBe(broken);
});

test('an edit that cannot be applied is unexpected and leaves the file', async () => {
  const file = join(await tempDir(), 'config.jsonc');
  const before = '{\n  "human": "spw"\n  , "slots": ["bs-w1"]\n}\n';
  await writeFile(file, before);
  const error = await catchErrAsync(() =>
    updateLoopConfig(file, [{ path: ['human'], value: undefined }]),
  );
  expect([error.code, error.message]).toEqual(['unexpected', m.editNotApplied(file)]);
  expect(await readFile(file, 'utf8')).toBe(before);
});
