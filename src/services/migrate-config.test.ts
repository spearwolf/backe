import { mkdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tempDir } from '../../test/helpers/backlog.ts';
import { type TestBacklog, testBacklog } from '../../test/helpers/git.ts';
import { bindRepo, unbindRepo } from '../context/repo-bindings.ts';
import { readUserConfig, userConfigPath } from '../context/user-config.ts';
import { initBacklog } from './init.ts';
import { migrateRepoPaths } from './migrate-config.ts';
import { addRepo } from './repos.ts';

let b: TestBacklog;
let file: string;

beforeEach(async () => {
  b = await testBacklog({ name: 'default' });
  file = userConfigPath(b.homes.backeHome);
  await addRepo(await b.context(), { url: 'https://github.com/acme/webapp' });
});

/** Fügt der Config einen top-level-Key `repos` hinzu, wie ältere Versionen ihn schrieben. */
const withOldRepos = async (repos: Record<string, string>) => {
  const text = await readFile(file, 'utf8');
  const entries = JSON.stringify(repos);
  await writeFile(file, text.replace(/^\{/, `{\n  // alte Pfade\n  "repos": ${entries},`));
};

test('old repos become bindings of every backlog with a matching entity', async () => {
  await initBacklog({
    homes: b.homes,
    env: b.env,
    name: 'work',
    handle: b.handle,
    key: b.key.priv,
  });
  await addRepo(await b.context({ backlog: 'work' }), {
    url: 'git@github.com:acme/webapp.git',
    name: 'web',
  });
  const clone = join(b.homes.home, 'code', 'webapp');
  await mkdir(clone, { recursive: true });
  await withOldRepos({
    'github.com/acme/webapp': '~/code/webapp',
    'github.com/acme/gone': '/nowhere',
  });

  expect(await migrateRepoPaths(b.homes)).toEqual({
    unmatched: ['github.com/acme/gone'],
    unresolvable: [],
  });
  const text = await readFile(file, 'utf8');
  expect(text).toContain('// alte Pfade');
  expect(text).not.toMatch(/^ {2}"repos"/m);
  const cfg = await readUserConfig(b.homes.backeHome);
  expect(cfg.backlogs?.default?.repos).toEqual({ webapp: clone });
  expect(cfg.backlogs?.work?.repos).toEqual({ web: clone });

  expect(await migrateRepoPaths(b.homes)).toEqual({ unmatched: [], unresolvable: [] });
  expect(await readFile(file, 'utf8')).toBe(text);
});

test('a backlog with only a per-handle clone of an older version keeps its entries', async () => {
  // Bis zum ersten Write oder Sync gibt es nur den Clone je Handle (repos.md §2.11, »Zeitpunkt«).
  await rename(b.root, join(dirname(b.root), b.handle));
  const clone = join(b.homes.home, 'code', 'webapp');
  await mkdir(clone, { recursive: true });
  await withOldRepos({ 'github.com/acme/webapp': '~/code/webapp' });

  expect(await migrateRepoPaths(b.homes)).toEqual({ unmatched: [], unresolvable: [] });
  const cfg = await readUserConfig(b.homes.backeHome);
  expect(cfg.backlogs?.default?.repos).toEqual({ webapp: clone });
});

test('a working copy that leaves BACKE_HOME through a symlink is never read', async () => {
  // Die Arbeitskopie liegt außerhalb, `clone` zeigt nur dorthin (repos.md §2.2).
  const outside = join(await tempDir(), 'clone');
  await rename(b.root, outside);
  await symlink(outside, b.root);
  const clone = join(b.homes.home, 'code', 'webapp');
  await mkdir(clone, { recursive: true });
  await withOldRepos({ 'github.com/acme/webapp': '~/code/webapp' });

  expect(await migrateRepoPaths(b.homes)).toEqual({
    unmatched: ['github.com/acme/webapp'],
    unresolvable: [],
  });
  expect((await readUserConfig(b.homes.backeHome)).backlogs?.default?.repos).toBeUndefined();
});

test('an existing binding of the nick stays', async () => {
  const mine = join(b.homes.home, 'mine');
  await mkdir(mine, { recursive: true });
  const text = await readFile(file, 'utf8');
  await writeFile(
    file,
    text.replace(/"default": \{/, `"default": {\n      "repos": { "webapp": "~/mine" },`),
  );
  await withOldRepos({ 'github.com/acme/webapp': '/elsewhere' });
  expect(await migrateRepoPaths(b.homes)).toEqual({ unmatched: [], unresolvable: [] });
  const cfg = await readUserConfig(b.homes.backeHome);
  expect(cfg.backlogs?.default?.repos).toEqual({ webapp: '~/mine' });
});

test('an entry whose path cannot be resolved is dropped as unresolvable, not fatal', async () => {
  await withOldRepos({ 'github.com/acme/webapp': '~bob/webapp' });
  expect(await migrateRepoPaths(b.homes)).toEqual({
    unmatched: [],
    unresolvable: ['github.com/acme/webapp'],
  });
  const cfg = await readUserConfig(b.homes.backeHome);
  expect(cfg.backlogs?.default?.repos).toBeUndefined();
  expect(await readFile(file, 'utf8')).not.toContain('~bob');
});

test('without top-level repos the file stays byte-equal and none is created', async () => {
  const before = await readFile(file, 'utf8');
  expect(await migrateRepoPaths(b.homes)).toEqual({ unmatched: [], unresolvable: [] });
  expect(await readFile(file, 'utf8')).toBe(before);
  await rm(file);
  expect(await migrateRepoPaths(b.homes)).toEqual({ unmatched: [], unresolvable: [] });
  await expect(readFile(file, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
});

test('a config that is broken or still names backlog paths waits for its repair', async () => {
  await withOldRepos({ 'github.com/acme/webapp': '~/code/webapp' });
  const valid = await readFile(file, 'utf8');
  for (const text of [
    valid.replace(/"default": \{/, '"default": {\n      "path": "/old/backlog",'),
    `${valid}{`,
  ]) {
    await writeFile(file, text);
    expect(await migrateRepoPaths(b.homes)).toEqual({ unmatched: [], unresolvable: [] });
    expect(await readFile(file, 'utf8')).toBe(text);
  }
});

describe('a binding written between the read and the lock', () => {
  let clone: string;
  beforeEach(async () => {
    clone = join(b.homes.home, 'code', 'webapp');
    await mkdir(clone, { recursive: true });
    await withOldRepos({ 'github.com/acme/webapp': '~/code/webapp' });
  });

  test('of the same nick survives', async () => {
    const other = join(b.homes.home, 'other');
    await mkdir(other);
    const result = await migrateRepoPaths(b.homes, {
      beforeLock: async () => {
        await bindRepo(b.homes, 'default', 'webapp', other);
      },
    });
    expect(result).toEqual({ unmatched: [], unresolvable: [] });
    const cfg = await readUserConfig(b.homes.backeHome);
    expect(cfg.backlogs?.default?.repos).toEqual({ webapp: other });
    expect(await readFile(file, 'utf8')).not.toMatch(/^ {2}"repos"/m);
  });

  test('of another nick on the same path keeps the path for that nick', async () => {
    await addRepo(await b.context(), { name: 'mine' });
    await migrateRepoPaths(b.homes, {
      beforeLock: async () => {
        await bindRepo(b.homes, 'default', 'mine', clone);
      },
    });
    const cfg = await readUserConfig(b.homes.backeHome);
    expect(cfg.backlogs?.default?.repos).toEqual({ mine: clone });
  });

  test('by a migration of another process leaves nothing to do and nothing to report', async () => {
    const other = join(b.homes.home, 'other');
    await mkdir(other);
    let text = '';
    const result = await migrateRepoPaths(b.homes, {
      beforeLock: async () => {
        await migrateRepoPaths(b.homes);
        await unbindRepo(b.homes, 'default', 'webapp');
        await bindRepo(b.homes, 'default', 'webapp', other);
        text = await readFile(file, 'utf8');
      },
    });
    expect(result).toEqual({ unmatched: [], unresolvable: [] });
    expect(await readFile(file, 'utf8')).toBe(text);
  });
});
