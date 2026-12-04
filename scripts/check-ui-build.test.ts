import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { checkUiBuild } from './check-ui-build.ts';

const THEME = '<script src="/theme.js"></script>';
const ZOD = '<script src="/zod-config.js"></script>';
const STYLE = '<link rel="stylesheet" crossorigin href="/assets/index.css">';
const ENTRY = '<script type="module" crossorigin src="/assets/index.js"></script>';
const PRELOAD = '<link rel="modulepreload" crossorigin href="/assets/vendor.js">';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'backe-ui-build-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** Schreibt einen Build wie den von Vite: `head` sind die Tags im `<head>`, in dieser Reihenfolge. */
async function writeBuild(
  head: string[],
  assets: Record<string, string | Buffer> = {},
): Promise<void> {
  await mkdir(join(dir, 'assets'));
  const html = [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="UTF-8">',
    ...head,
    '</head>',
    '<body><div id="root"></div></body>',
    '</html>',
  ].join('\n');
  await writeFile(join(dir, 'index.html'), html);
  await writeFile(join(dir, 'theme.js'), '(() => {})();\n');
  await writeFile(join(dir, 'zod-config.js'), 'globalThis.__zod_globalConfig = {};\n');
  await writeFile(join(dir, 'favicon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  const files = { 'index.js': 'console.log(1);', 'index.css': 'body{}', ...assets };
  for (const [name, content] of Object.entries(files)) {
    await writeFile(join(dir, 'assets', name), content);
  }
}

test('a proper build passes', async () => {
  await writeBuild([THEME, ZOD, ENTRY, PRELOAD, STYLE], { 'vendor.js': 'export {};' });
  expect((await checkUiBuild(dir)).problems).toEqual([]);
});

test('check-ui-build rejects a missing index.html or theme.js', async () => {
  expect((await checkUiBuild(dir)).problems).toHaveLength(1);
  await writeBuild([THEME, ZOD, ENTRY, STYLE]);
  await rm(join(dir, 'theme.js'));
  expect((await checkUiBuild(dir)).problems).toHaveLength(1);
});

test('a missing favicon is a problem', async () => {
  await writeBuild([THEME, ZOD, ENTRY, STYLE]);
  await rm(join(dir, 'favicon.svg'));
  expect((await checkUiBuild(dir)).problems).toEqual(['favicon.svg is missing']);
});

test('check-ui-build rejects an inline script', async () => {
  await writeBuild([THEME, ZOD, '<script>document.title = "x";</script>', ENTRY, STYLE]);
  expect((await checkUiBuild(dir)).problems).toHaveLength(1);
});

test('check-ui-build rejects a stylesheet before theme.js', async () => {
  await writeBuild([STYLE, THEME, ZOD, ENTRY]);
  expect((await checkUiBuild(dir)).problems).toHaveLength(1);
});

test('check-ui-build rejects a module script before theme.js', async () => {
  await writeBuild([ENTRY, THEME, STYLE]);
  expect((await checkUiBuild(dir)).problems).not.toEqual([]);
});

test('check-ui-build rejects a theme.js that does not block', async () => {
  for (const attr of ['type="module"', 'async', 'defer']) {
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir);
    await writeBuild([`<script ${attr} src="/theme.js"></script>`, ENTRY, STYLE]);
    expect((await checkUiBuild(dir)).problems, attr).not.toEqual([]);
  }
});

test('check-ui-build rejects an initial chunk over budget', async () => {
  await writeBuild([THEME, ZOD, ENTRY, STYLE], { 'index.js': randomBytes(307_201) });
  expect((await checkUiBuild(dir)).problems).toHaveLength(1);
});

test('check-ui-build counts modulepreload chunks into the budget', async () => {
  await writeBuild([THEME, ZOD, ENTRY, PRELOAD, STYLE], {
    'index.js': randomBytes(160_000),
    'vendor.js': randomBytes(160_000),
  });
  expect((await checkUiBuild(dir)).problems).toHaveLength(1);
});

test('reports the gzip size of the initial chunk', async () => {
  const entry = 'console.log("entry");'.repeat(200);
  const vendor = 'export const v = "vendor";'.repeat(300);
  await writeBuild([THEME, ZOD, ENTRY, PRELOAD, STYLE], { 'index.js': entry, 'vendor.js': vendor });
  const want = gzipSync(entry, { level: 9 }).length + gzipSync(vendor, { level: 9 }).length;
  expect((await checkUiBuild(dir)).initialGzip).toBe(want);
});

test('check-ui-build rejects a zod-config.js that is missing, does not block or runs after the first module', async () => {
  const cases: [string, string[], boolean][] = [
    ['no tag', [THEME, ENTRY, STYLE], false],
    ['no file', [THEME, ZOD, ENTRY, STYLE], true],
    [
      'module',
      [THEME, '<script type="module" src="/zod-config.js"></script>', ENTRY, STYLE],
      false,
    ],
    ['defer', [THEME, '<script defer src="/zod-config.js"></script>', ENTRY, STYLE], false],
    ['after the entry', [THEME, ENTRY, ZOD, STYLE], false],
  ];
  for (const [name, head, dropFile] of cases) {
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir);
    await writeBuild(head);
    if (dropFile) await rm(join(dir, 'zod-config.js'));
    expect((await checkUiBuild(dir)).problems, name).toHaveLength(1);
  }
});
