import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkLoopChunk } from './check-loop-chunk.ts';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'backe-loop-chunk-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const SQLITE = 'import { DatabaseSync } from "node:sqlite";\n';

async function writeDist(files: Record<string, string>): Promise<void> {
  for (const [name, content] of Object.entries(files)) await writeFile(join(dir, name), content);
}

test('a build with node:sqlite in exactly one chunk besides cli.js passes', async () => {
  await writeDist({
    'cli.js': 'await import("./loop-abc.js");\n',
    'loop-abc.js': SQLITE,
    'other-def.js': 'export {};\n',
  });
  expect(await checkLoopChunk(dir)).toEqual([]);
});

test('node:sqlite in cli.js is named as the offending file', async () => {
  await writeDist({ 'cli.js': SQLITE, 'loop-abc.js': SQLITE });
  expect(await checkLoopChunk(dir)).toEqual([expect.stringContaining('cli.js')]);
});

test('no chunk with node:sqlite is a problem', async () => {
  await writeDist({ 'cli.js': 'export {};\n', 'other-def.js': 'export {};\n' });
  expect(await checkLoopChunk(dir)).toHaveLength(1);
});

test('node:sqlite in two chunks besides cli.js names both', async () => {
  await writeDist({ 'cli.js': 'export {};\n', 'a-1.js': SQLITE, 'b-2.js': SQLITE });
  const problems = await checkLoopChunk(dir);
  expect(problems).toHaveLength(1);
  expect(problems[0]).toContain('a-1.js');
  expect(problems[0]).toContain('b-2.js');
});

test('a missing cli.js is a problem', async () => {
  expect(await checkLoopChunk(dir)).toEqual([expect.stringContaining('cli.js')]);
});

test('ACP runtime code in cli.js is a problem even with node:sqlite in its own chunk', async () => {
  await writeDist({
    'cli.js': 'peer.onRequest("session/request_permission", f);\n',
    'loop-abc.js': SQLITE,
  });
  expect(await checkLoopChunk(dir)).toEqual([expect.stringContaining('ACP')]);
});

test('ACP runtime code in the loop chunk passes', async () => {
  await writeDist({
    'cli.js': 'export {};\n',
    'loop-abc.js': `${SQLITE}peer.onRequest("session/request_permission", f);\n`,
  });
  expect(await checkLoopChunk(dir)).toEqual([]);
});
