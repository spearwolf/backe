import { chmod, mkdir, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tempDir } from '../../test/helpers/backlog.ts';
import { catchErrAsync } from '../../test/helpers/catch.ts';
import type { Homes } from './paths.ts';
import { registerBacklog } from './registry.ts';
import { bindingOf, bindRepo, boundNick, repoBindings, unbindRepo } from './repo-bindings.ts';
import { readUserConfig, updateUserConfig } from './user-config.ts';

let homes: Homes;
let root: string;

beforeEach(async () => {
  root = await tempDir();
  homes = { home: join(root, 'home'), backeHome: join(root, 'backe') };
  await registerBacklog(homes, { name: 'default' });
});

const dir = async (...parts: string[]) => {
  const path = join(root, ...parts);
  await mkdir(path, { recursive: true });
  return path;
};
const stored = async () => (await readUserConfig(homes.backeHome)).backlogs?.default?.repos;

test('repoBindings expands ~ against the home and relative paths against BACKE_HOME', () => {
  const cfg = { backlogs: { default: { repos: { a: '~/code/a', b: 'clones/b', c: '/abs/c' } } } };
  expect(repoBindings(cfg, homes, 'default')).toEqual(
    new Map([
      ['a', join(homes.home, 'code/a')],
      ['b', join(homes.backeHome, 'clones/b')],
      ['c', '/abs/c'],
    ]),
  );
  expect(repoBindings(cfg, homes, 'other')).toEqual(new Map());
});

test('bindRepo writes the physical path; a second call is unchanged', async () => {
  const real = await dir('real', 'webapp');
  const link = join(root, 'link');
  await symlink(join(root, 'real'), link);
  expect(await bindRepo(homes, 'default', 'webapp', join(link, 'webapp'))).toBe('bound');
  expect(await stored()).toEqual({ webapp: real });
  expect(await bindRepo(homes, 'default', 'webapp', real)).toBe('unchanged');
  const cfg = await readUserConfig(homes.backeHome);
  expect(boundNick(cfg, homes, 'default', join(link, 'webapp'))).toBe('webapp');
  expect(await bindingOf(cfg, homes, 'default', 'webapp')).toBe(real);
});

test('bindRepo refuses another existing path unless forced', async () => {
  const a = await dir('a');
  const b = await dir('b');
  await bindRepo(homes, 'default', 'webapp', a);
  const err = await catchErrAsync(() => bindRepo(homes, 'default', 'webapp', b));
  expect(err.code).toBe('conflict');
  expect(await stored()).toEqual({ webapp: a });
  expect(await bindRepo(homes, 'default', 'webapp', b, { force: true })).toBe('rebound');
  expect(await stored()).toEqual({ webapp: b });
});

test('a binding on a missing path counts as unbound: binding the nick again is bound, without force', async () => {
  const gone = await dir('gone');
  const here = await dir('here');
  await bindRepo(homes, 'default', 'webapp', gone);
  await rm(gone, { recursive: true });
  const cfg = await readUserConfig(homes.backeHome);
  expect(await bindingOf(cfg, homes, 'default', 'webapp')).toBeUndefined();
  expect(boundNick(cfg, homes, 'default', gone)).toBeUndefined();
  expect(await bindRepo(homes, 'default', 'webapp', here)).toBe('bound');
  expect(await stored()).toEqual({ webapp: here });
});

// Als root greift der Modus 000 nicht; dann gibt es nichts zu prüfen.
test.skipIf(process.getuid?.() === 0)(
  'only a missing path is unbound: a path that cannot be searched stays bound',
  async () => {
    const locked = await dir('locked');
    const webapp = await dir('locked', 'webapp');
    await bindRepo(homes, 'default', 'webapp', webapp);
    const cfg = await readUserConfig(homes.backeHome);
    await chmod(locked, 0o000);
    try {
      expect(await bindingOf(cfg, homes, 'default', 'webapp')).toBe(webapp);
    } finally {
      await chmod(locked, 0o755);
    }
  },
);

test.skipIf(process.getuid?.() === 0)(
  'a nick bound to a path that cannot be searched is not rebound without force',
  async () => {
    const locked = await dir('locked');
    const old = await dir('locked', 'webapp');
    const here = await dir('here');
    await bindRepo(homes, 'default', 'webapp', old);
    await chmod(locked, 0o000);
    try {
      const err = await catchErrAsync(() => bindRepo(homes, 'default', 'webapp', here));
      expect(err.code).toBe('conflict');
      expect(await stored()).toEqual({ webapp: old });
      expect(await bindRepo(homes, 'default', 'webapp', here, { force: true })).toBe('rebound');
      expect(await stored()).toEqual({ webapp: here });
    } finally {
      await chmod(locked, 0o755);
    }
  },
);

test('a second nick on the same root is a conflict, even with force', async () => {
  const clone = await dir('clone');
  await bindRepo(homes, 'default', 'webapp', clone);
  for (const force of [false, true]) {
    const err = await catchErrAsync(() => bindRepo(homes, 'default', 'other', clone, { force }));
    expect(err.code).toBe('conflict');
  }
  expect(await stored()).toEqual({ webapp: clone });
});

test('a hand-written binding with ~ matches its root', async () => {
  const clone = await dir('home', 'code', 'three.js');
  await updateUserConfig(homes.backeHome, () => [
    { path: ['backlogs', 'default', 'repos', 'three.js'], value: '~/code/three.js' },
  ]);
  const cfg = await readUserConfig(homes.backeHome);
  expect(boundNick(cfg, homes, 'default', clone)).toBe('three.js');
  expect(await bindRepo(homes, 'default', 'three.js', clone)).toBe('unchanged');
  expect(await stored()).toEqual({ 'three.js': '~/code/three.js' });
});

test('bindRepo needs a registered backlog; unbindRepo removes only the one nick', async () => {
  const clone = await dir('clone');
  expect((await catchErrAsync(() => bindRepo(homes, 'nope', 'webapp', clone))).code).toBe(
    'not_found',
  );
  await bindRepo(homes, 'default', 'webapp', clone);
  await bindRepo(homes, 'default', 'api', await dir('api'));
  await unbindRepo(homes, 'default', 'webapp');
  expect(Object.keys((await stored()) ?? {})).toEqual(['api']);
  await unbindRepo(homes, 'default', 'webapp');
  expect(Object.keys((await stored()) ?? {})).toEqual(['api']);
});
