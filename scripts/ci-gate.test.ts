import { type GateIo, needsTests } from './ci-gate.ts';

const PKG = { name: '@spearwolf/backe', version: '0.7.0', dependencies: { zod: '^4.6.7' } };

/** Ein Commit `head` mit Parent `base`; `files` sind die geänderten Pfade, `before`/`after` die package.json davor/danach. */
function io(opts: {
  parents?: string[];
  files?: string[];
  before?: object;
  after?: object;
  green?: boolean;
}): GateIo {
  const {
    parents = ['base'],
    files = ['CHANGELOG.md'],
    before = PKG,
    after = PKG,
    green = true,
  } = opts;
  return {
    parents: async () => parents,
    changed: async () => files,
    file: async (rev) => JSON.stringify(rev === 'base' ? before : after, null, 2),
    ciGreen: async (sha) => green && sha === 'base',
  };
}

test('a release commit on a green parent needs no tests', async () => {
  const result = await needsTests(
    'head',
    io({
      files: ['.release-please-manifest.json', 'CHANGELOG.md', 'package.json'],
      after: { ...PKG, version: '0.8.0' },
    }),
  );
  expect(result.test).toBe(false);
  expect(result.reason).toContain('base');
});

test('a release commit on a parent without green CI needs tests', async () => {
  expect((await needsTests('head', io({ green: false }))).test).toBe(true);
});

test('any other changed file needs tests', async () => {
  expect((await needsTests('head', io({ files: ['CHANGELOG.md', 'src/cli.ts'] }))).test).toBe(true);
});

test('a package.json change beyond version needs tests', async () => {
  const after = { ...PKG, version: '0.8.0', dependencies: { zod: '^4.7.0' } };
  expect((await needsTests('head', io({ files: ['package.json'], after }))).test).toBe(true);
});

test('a merge commit or a root commit needs tests', async () => {
  expect((await needsTests('head', io({ parents: ['base', 'other'] }))).test).toBe(true);
  expect((await needsTests('head', io({ parents: [] }))).test).toBe(true);
});

test('an unreadable package.json needs tests', async () => {
  const broken: GateIo = {
    ...io({ files: ['package.json'] }),
    file: async () => {
      throw new Error('missing');
    },
  };
  expect((await needsTests('head', broken)).test).toBe(true);
});
