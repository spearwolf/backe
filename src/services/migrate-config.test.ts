import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type TestBacklog, testBacklog } from '../../test/helpers/git.ts';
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

  expect(await migrateRepoPaths(b.homes)).toEqual(['github.com/acme/gone']);
  const text = await readFile(file, 'utf8');
  expect(text).toContain('// alte Pfade');
  expect(text).not.toMatch(/^ {2}"repos"/m);
  const cfg = await readUserConfig(b.homes.backeHome);
  expect(cfg.backlogs?.default?.repos).toEqual({ webapp: clone });
  expect(cfg.backlogs?.work?.repos).toEqual({ web: clone });

  expect(await migrateRepoPaths(b.homes)).toEqual([]);
  expect(await readFile(file, 'utf8')).toBe(text);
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
  expect(await migrateRepoPaths(b.homes)).toEqual([]);
  const cfg = await readUserConfig(b.homes.backeHome);
  expect(cfg.backlogs?.default?.repos).toEqual({ webapp: '~/mine' });
});

test('an entry whose path cannot be resolved is dropped, not fatal', async () => {
  await withOldRepos({ 'github.com/acme/webapp': '~bob/webapp' });
  expect(await migrateRepoPaths(b.homes)).toEqual(['github.com/acme/webapp']);
  const cfg = await readUserConfig(b.homes.backeHome);
  expect(cfg.backlogs?.default?.repos).toBeUndefined();
  expect(await readFile(file, 'utf8')).not.toContain('~bob');
});

test('without top-level repos nothing is read beyond the file or written', async () => {
  const before = await readFile(file, 'utf8');
  expect(await migrateRepoPaths(b.homes)).toEqual([]);
  expect(await readFile(file, 'utf8')).toBe(before);
  await rm(file);
  expect(await migrateRepoPaths(b.homes)).toEqual([]);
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
    expect(await migrateRepoPaths(b.homes)).toEqual([]);
    expect(await readFile(file, 'utf8')).toBe(text);
  }
});
