import { join } from 'node:path';
import { tempDir } from '../../test/helpers/backlog.ts';
import { catchErrAsync } from '../../test/helpers/catch.ts';
import {
  findBacklogByRemote,
  listBacklogs,
  registerBacklog,
  registerBacklogTracked,
  setIdentity,
  unregisterBacklog,
  useBacklog,
  workingCopyPath,
} from './registry.ts';

const homes = async () => {
  const r = await tempDir();
  return { home: join(r, 'h'), backeHome: join(r, 'b') };
};

test('first registration becomes current, list is sorted', async () => {
  const h = await homes();
  await registerBacklog(h, { name: 'zeta', remote: 'gh:acme/zeta' });
  const cfg = await registerBacklog(h, { name: 'alpha' });
  expect(listBacklogs(cfg).map((b) => [b.name, b.current])).toEqual([
    ['alpha', false],
    ['zeta', true],
  ]);
});

test('list exposes remote and the bound path', async () => {
  const h = await homes();
  const cfg = await registerBacklog(h, { name: 'acme', remote: 'gh:acme/backlog', path: '/x' });
  expect(listBacklogs(cfg)).toEqual([
    { name: 'acme', remote: 'gh:acme/backlog', current: true, path: '/x' },
  ]);
  expect(listBacklogs({})).toEqual([]);
});

test('remote lookup is canonical', async () => {
  const cfg = await registerBacklog(await homes(), {
    name: 'acme',
    remote: 'git@github.com:acme/backlog.git',
  });
  expect(findBacklogByRemote(cfg, 'https://github.com/acme/backlog')).toBe('acme');
  expect(findBacklogByRemote(cfg, 'gh:acme/other')).toBeUndefined();
  expect(findBacklogByRemote({}, 'gh:acme/other')).toBeUndefined();
});

test('remote lookup rejects an unparsable url', async () => {
  const cfg = await registerBacklog(await homes(), { name: 'acme', remote: 'gh:acme/backlog' });
  expect(() => findBacklogByRemote(cfg, 'not a url')).toThrow(
    expect.objectContaining({ code: 'validation' }),
  );
});

test.each([
  [{ name: 'acme', remote: 'gh:acme/other' }, 'conflict'],
  [{ name: 'beta', remote: 'https://github.com/acme/backlog' }, 'conflict'],
])('register %o fails with %s', async (entry, code) => {
  const h = await homes();
  await registerBacklog(h, { name: 'acme', remote: 'gh:acme/backlog' });
  expect((await catchErrAsync(() => registerBacklog(h, entry))).code).toBe(code);
});

test('register adds to an existing entry and keeps current', async () => {
  const h = await homes();
  await registerBacklog(h, { name: 'acme' });
  await registerBacklog(h, { name: 'beta' });
  const cfg = await registerBacklog(h, { name: 'beta', remote: 'gh:acme/beta', path: '~/b' });
  expect(cfg.current).toBe('acme');
  expect(cfg.backlogs?.beta).toEqual({ remote: 'gh:acme/beta', path: '~/b' });
  const same = await registerBacklog(h, { name: 'beta', remote: 'https://github.com/acme/beta' });
  expect(same.backlogs?.beta?.remote).toBe('gh:acme/beta');
});

test('working copy: the bound path, otherwise the managed clone of the host', async () => {
  const h = await homes();
  const cfg = await registerBacklog(h, { name: 'acme', path: '~/code/acme' });
  expect(workingCopyPath(cfg, h, 'acme')).toBe(join(h.home, 'code/acme'));
  expect(workingCopyPath(cfg, h, 'beta')).toBe(join(h.backeHome, 'backlogs/beta/clone'));
});

test('relative bound path resolves against backeHome', async () => {
  const h = await homes();
  const cfg = await registerBacklog(h, { name: 'acme', path: 'wc/acme' });
  expect(workingCopyPath(cfg, h, 'acme')).toBe(join(h.backeHome, 'wc/acme'));
});

test('a second, different path for the same backlog is a conflict; the same one is accepted', async () => {
  const h = await homes();
  await registerBacklog(h, { name: 'acme', path: '/x' });
  expect((await registerBacklog(h, { name: 'acme', path: '/x' })).backlogs?.acme?.path).toBe('/x');
  const err = await catchErrAsync(() => registerBacklog(h, { name: 'acme', path: '/y' }));
  expect(err.code).toBe('conflict');
});

test('the older form paths counts while all entries name the same path', async () => {
  const h = await homes();
  const one = { backlogs: { acme: { paths: { spw: '/x', 'claude-1': '/x' } } } };
  expect(workingCopyPath(one, h, 'acme')).toBe('/x');
  expect(listBacklogs(one)[0]?.path).toBe('/x');
  const two = { backlogs: { acme: { paths: { spw: '/x', 'claude-1': '/y' } } } };
  expect(() => workingCopyPath(two, h, 'acme')).toThrow(
    expect.objectContaining({ code: 'conflict' }),
  );
});

test('use switches current', async () => {
  const h = await homes();
  await registerBacklog(h, { name: 'acme' });
  await registerBacklog(h, { name: 'beta' });
  expect((await useBacklog(h, 'beta')).current).toBe('beta');
});

test('unregister clears current but keeps identities', async () => {
  const h = await homes();
  await registerBacklog(h, { name: 'acme' });
  await setIdentity(h, 'acme', 'spw', '~/.ssh/id_ed25519.pub');
  const { config, managedDir } = await unregisterBacklog(h, 'acme');
  expect([config.current, config.backlogs?.acme, config.identities?.acme?.spw?.key]).toEqual([
    undefined,
    undefined,
    '~/.ssh/id_ed25519.pub',
  ]);
  expect(managedDir).toBe(join(h.backeHome, 'backlogs/acme'));
});

test('unregister keeps current when another backlog was removed', async () => {
  const h = await homes();
  await registerBacklog(h, { name: 'acme' });
  await registerBacklog(h, { name: 'beta' });
  const { config } = await unregisterBacklog(h, 'beta');
  expect(config.current).toBe('acme');
});

test('use and unregister of an unknown backlog', async () => {
  const h = await homes();
  const err = await catchErrAsync(() => useBacklog(h, 'nope'));
  expect(err.code).toBe('not_found');
  expect(err.hint).toBe('backe backlog list');
  expect((await catchErrAsync(() => unregisterBacklog(h, 'nope'))).code).toBe('not_found');
});

test('registerBacklogTracked reports the state it found under the lock', async () => {
  const h = await homes();
  const first = await registerBacklogTracked(h, { name: 'acme' });
  expect(first.before).toEqual({});
  const second = await registerBacklogTracked(h, { name: 'acme', remote: 'gh:acme/backlog' });
  expect(second.before.backlogs?.acme).toEqual({});
  expect(second.before.current).toBe('acme');
  expect(second.config.backlogs?.acme?.remote).toBe('gh:acme/backlog');
});
