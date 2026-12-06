import { chmod, copyFile, mkdir, readdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tempDir } from '../../test/helpers/backlog.ts';
import { catchErrAsync } from '../../test/helpers/catch.ts';
import {
  bareRemote,
  logTrailers,
  revParse,
  sigOf,
  testBacklog,
  testKey,
} from '../../test/helpers/git.ts';
import { resolveHomes } from '../context/paths.ts';
import { managedClonePath } from '../context/registry.ts';
import { readUserConfig } from '../context/user-config.ts';
import { git, sshKeygen } from '../git/exec.ts';
import { readLocalState } from '../git/local-state.ts';
import { loadSnapshot } from '../store/snapshot.ts';
import { authorOf, isoNow } from './env.ts';
import { initBacklog } from './init.ts';

async function inputFor() {
  const tmp = await tempDir();
  const env = { HOME: join(tmp, 'home'), BACKE_HOME: join(tmp, 'backe') };
  const key = await testKey('spw');
  return {
    tmp,
    input: {
      homes: resolveHomes(env, tmp),
      env,
      name: 'acme',
      prefix: 'bk',
      handle: 'spw',
      key: key.priv,
    },
  };
}

test('init writes config and admin user in one signed anchor commit', async () => {
  const b = await testBacklog({ handle: 'spw', name: 'acme' });
  expect(await logTrailers(b.root)).toEqual([{ subject: 'init acme', actor: 'spw', op: 'init' }]);
  expect(await sigOf(b.root, 'HEAD', { spw: b.key })).toEqual(['G', 'spw']);
  expect(await readFile(join(b.root, '.backe/backlog.jsonc'), 'utf8')).toBe(
    '{\n  "version": 1,\n  "name": "acme",\n  "id_prefix": "bk",\n  "admins": [\n    "spw"\n  ]\n}\n',
  );
  const s = await loadSnapshot(b.root);
  expect(s.users.get('spw')?.data).toEqual({ name: 'spw', kind: 'human', keys: [b.key.line] });
  expect(s.problems).toEqual([]);
});

test('init commits a .gitignore for editor and system junk files', async () => {
  const b = await testBacklog({ handle: 'spw', name: 'acme' });
  const ignore = '.*.swp\n.*.swo\n*~\n\\#*#\n.DS_Store\n';
  expect(await readFile(join(b.root, '.gitignore'), 'utf8')).toBe(ignore);
  expect((await git(['show', 'HEAD:.gitignore'], { cwd: b.root })).stdout).toBe(ignore);
  for (const junk of ['.issue.md.swp', 'issue.md~', '#issue.md#', '.DS_Store']) {
    await writeFile(join(b.root, junk), 'x');
  }
  expect((await git(['status', '--porcelain'], { cwd: b.root })).stdout).toBe('');
});

test('anchor, verified and clean are recorded', async () => {
  const b = await testBacklog();
  const head = await revParse(b.root, 'HEAD');
  expect(await readLocalState(b.root, 'anchor')).toBe(head);
  expect(await readLocalState(b.root, 'verified')).toBe(head);
  expect(await readLocalState(b.root, 'clean')).toBe(head);
  expect(await readLocalState(b.root, 'upstream')).toBeUndefined();
});

test('the backlog is registered with identity; a managed init needs no path entry', async () => {
  const b = await testBacklog({ handle: 'spw', name: 'acme' });
  const cfg = await readUserConfig(b.homes.backeHome);
  expect(cfg.current).toBe('acme');
  expect(cfg.backlogs?.acme).toEqual({});
  expect(cfg.identities?.acme?.spw?.key).toBe(b.key.priv);
  expect(b.root).toBe(join(b.homes.backeHome, 'backlogs', 'acme', 'clone'));
});

test('init without name and prefix creates default/bk under BACKE_HOME', async () => {
  const { input } = await inputFor();
  const { name: _name, prefix: _prefix, ...bare } = input;
  const { root } = await initBacklog(bare);
  expect(root).toBe(managedClonePath(input.homes, 'default'));
  const config = JSON.parse(await readFile(join(root, '.backe/backlog.jsonc'), 'utf8'));
  expect(config).toMatchObject({ name: 'default', id_prefix: 'bk' });
  expect((await readUserConfig(input.homes.backeHome)).current).toBe('default');
});

test('init with an existing name is a conflict', async () => {
  const { input } = await inputFor();
  await initBacklog(input);
  const err = await catchErrAsync(() => initBacklog(input));
  expect(err.code).toBe('conflict');
});

test('an invalid name, prefix or handle is a validation error', async () => {
  const { input } = await inputFor();
  for (const over of [{ name: 'Bad Name' }, { prefix: 'B' }, { handle: 'me' }]) {
    const err = await catchErrAsync(() => initBacklog({ ...input, ...over }));
    expect(err.code).toBe('validation');
  }
});

test('init with remote pushes the anchor to the bare remote', async () => {
  const b = await testBacklog({ remote: true });
  const remote = b.remote as string;
  expect(await revParse(remote, 'main')).toBe(await revParse(b.root, 'HEAD'));
  const cfg = await readUserConfig(b.homes.backeHome);
  expect(cfg.backlogs?.acme?.remote).toBe(remote);
  expect(await readLocalState(b.root, 'upstream')).toBe(await revParse(b.root, 'HEAD'));
});

test('a failed push keeps the local backlog and reports a sync error with hint', async () => {
  const { tmp, input } = await inputFor();
  const remote = join(tmp, 'missing.git');
  const err = await catchErrAsync(() => initBacklog({ ...input, remote }));
  const root = join(input.homes.backeHome, 'backlogs', 'acme', 'clone');
  expect(err.code).toBe('sync');
  expect(err.message).toContain(`Push nach ${remote} fehlgeschlagen`);
  expect(err.hint).toBe(`git -C ${root} push -u origin main`);
  expect((await git(['rev-parse', 'HEAD'], { cwd: root })).stdout.trim()).toMatch(/^[0-9a-f]{40}$/);
  const cfg = await readUserConfig(input.homes.backeHome);
  expect(cfg.backlogs?.acme?.remote).toBe(remote);
  expect(cfg.identities?.acme?.spw?.key).toBe(input.key);
  expect(await readLocalState(root, 'upstream')).toBeUndefined();
});

test('an rsa key is refused before anything is written', async () => {
  const { tmp, input } = await inputFor();
  const rsa = join(tmp, 'rsa');
  await sshKeygen(['-q', '-t', 'rsa', '-b', '2048', '-N', '', '-f', rsa], { cwd: tmp });
  const err = await catchErrAsync(() => initBacklog({ ...input, key: rsa }));
  expect(err.code).toBe('validation');
  await expect(
    readFile(join(managedClonePath(input.homes, 'acme'), '.backe/backlog.jsonc')),
  ).rejects.toThrow();
  expect((await readUserConfig(input.homes.backeHome)).backlogs).toBeUndefined();
});

test('authorOf and isoNow format as specified', () => {
  expect(authorOf('spw', 'Wolfger')).toEqual({ name: 'Wolfger', email: 'spw@backe.invalid' });
  expect(isoNow(new Date('2026-11-19T10:20:30.456Z'))).toBe('2026-11-19T10:20:30Z');
});

test('bareRemote creates an empty bare repository', async () => {
  const remote = await bareRemote();
  const out = await git(['rev-parse', '--is-bare-repository'], { cwd: remote });
  expect(out.stdout.trim()).toBe('true');
});

/** Öffentlicher Key lesbar (über die .pub), privater Key zum Signieren unbrauchbar. */
async function unsignableKey(tmp: string): Promise<string> {
  const good = await testKey('spw');
  const bad = join(tmp, 'bad');
  await writeFile(bad, 'not a private key\n');
  await copyFile(good.pub, `${bad}.pub`);
  return bad;
}

test('a failure while creating the anchor cleans up and a retry succeeds', async () => {
  const { tmp, input } = await inputFor();
  const bad = await unsignableKey(tmp);
  const target = managedClonePath(input.homes, 'acme');
  const err = await catchErrAsync(() => initBacklog({ ...input, key: bad }));
  expect(err.code).toBe('usage');
  await expect(readdir(target)).rejects.toThrow();
  expect((await readUserConfig(input.homes.backeHome)).backlogs).toBeUndefined();
  await initBacklog(input);
});

test('an existing empty target keeps its directory but loses the created contents', async () => {
  const { tmp, input } = await inputFor();
  const target = managedClonePath(input.homes, 'acme');
  await mkdir(target, { recursive: true });
  const bad = await unsignableKey(tmp);
  await catchErrAsync(() => initBacklog({ ...input, key: bad }));
  expect(await readdir(target)).toEqual([]);
});

test('a target that is a file is refused with its fs error and nothing is registered', async () => {
  const { input } = await inputFor();
  const target = managedClonePath(input.homes, 'acme');
  await mkdir(join(target, '..'), { recursive: true });
  await writeFile(target, 'x');
  await expect(initBacklog(input)).rejects.toMatchObject({ code: 'ENOTDIR' });
  expect((await readUserConfig(input.homes.backeHome)).backlogs).toBeUndefined();
});

test.skipIf(process.getuid?.() === 0)(
  'an unreadable parent of the default target is an unexpected error, not a missing directory',
  async () => {
    const { input } = await inputFor();
    const locked = join(input.homes.backeHome, 'backlogs', input.name);
    await mkdir(locked, { recursive: true });
    await chmod(locked, 0o000);
    try {
      const target = managedClonePath(input.homes, input.name);
      const err = await catchErrAsync(() => initBacklog(input));
      expect([err.code, err.message]).toEqual(['unexpected', `${target}: EACCES`]);
    } finally {
      await chmod(locked, 0o700);
    }
  },
);

describe('the working copy must stay inside BACKE_HOME (repos.md §2.2)', () => {
  test('a backlogs/<name> symlink to a directory outside is a validation error', async () => {
    const { tmp, input } = await inputFor();
    const outside = join(tmp, 'outside');
    await mkdir(outside);
    await mkdir(join(input.homes.backeHome, 'backlogs'), { recursive: true });
    await symlink(outside, join(input.homes.backeHome, 'backlogs', input.name));
    const err = await catchErrAsync(() => initBacklog(input));
    expect(err.code).toBe('validation');
    expect(await readdir(outside)).toEqual([]);
    expect((await readUserConfig(input.homes.backeHome)).backlogs).toBeUndefined();
  });

  test('a clone symlink to a directory outside is a validation error', async () => {
    const { tmp, input } = await inputFor();
    const outside = join(tmp, 'outside');
    await mkdir(outside);
    await mkdir(join(input.homes.backeHome, 'backlogs', input.name), { recursive: true });
    await symlink(outside, managedClonePath(input.homes, input.name));
    const err = await catchErrAsync(() => initBacklog(input));
    expect(err.code).toBe('validation');
    expect(await readdir(outside)).toEqual([]);
  });

  test('a dangling clone symlink to a missing directory outside is a validation error', async () => {
    const { tmp, input } = await inputFor();
    const outside = join(tmp, 'not-there');
    await mkdir(join(input.homes.backeHome, 'backlogs', input.name), { recursive: true });
    await symlink(outside, managedClonePath(input.homes, input.name));
    const err = await catchErrAsync(() => initBacklog(input));
    expect(err.code).toBe('validation');
    await expect(readdir(outside)).rejects.toThrow();
  });

  test('a dangling backlogs/<name> symlink is a validation error', async () => {
    const { tmp, input } = await inputFor();
    const outside = join(tmp, 'not-there');
    await mkdir(join(input.homes.backeHome, 'backlogs'), { recursive: true });
    await symlink(outside, join(input.homes.backeHome, 'backlogs', input.name));
    const err = await catchErrAsync(() => initBacklog(input));
    expect(err.code).toBe('validation');
    await expect(readdir(outside)).rejects.toThrow();
  });

  test('a BACKE_HOME that is itself a symlink stays valid', async () => {
    const { tmp, input } = await inputFor();
    const real = join(tmp, 'real-home');
    await mkdir(real);
    const link = join(tmp, 'link-home');
    await symlink(real, link);
    const env = { ...input.env, BACKE_HOME: link };
    const { root } = await initBacklog({ ...input, env, homes: resolveHomes(env, tmp) });
    expect(root).toBe(join(link, 'backlogs', input.name, 'clone'));
    expect(await readdir(join(real, 'backlogs', input.name, 'clone'))).toContain('.backe');
  });
});
