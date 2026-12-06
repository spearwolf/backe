import { symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { vi } from 'vitest';
import { catchErrAsync } from '../../test/helpers/catch.ts';
import { contextTree, gitInit } from '../../test/helpers/context.ts';
import * as query from '../git/query.ts';
import * as snapshotModule from '../store/snapshot.ts';
import { type Env, resolveHomes } from './paths.ts';
import {
  type ContextFlags,
  classifyBacklogRef,
  inManagedClone,
  managedClones,
  readBacklogName,
  requireWriter,
  resolveContext,
  type SourceKind,
} from './resolve.ts';

const CFG = `{ "current": "acme", "user": "spw",
  "identities": { "acme": { "spw": { "key": "~/.ssh/id.pub" } } },
  "backlogs": { "acme": { "remote": "gh:acme/backlog", "user": "spw" }, "beta": { "remote": "gh:acme/beta" } } }`;
const BACKLOG = (name: string) =>
  `{ "version": 1, "name": "${name}", "id_prefix": "bk", "admins": ["spw"] }`;
async function setup(extra: Record<string, string> = {}) {
  const t = await contextTree({ 'home/.backe/config.jsonc': CFG, 'work/.keep': '', ...extra });
  return {
    ...t,
    home: t.at('home'),
    run: (flags: ContextFlags = {}, env: Env = {}, cwd = t.at('work')) =>
      resolveContext({ cwd, env: { ...t.env, ...env }, flags }),
  };
}

test.each<[string, ContextFlags, Env, string, SourceKind]>([
  ['flag beats env', { backlog: 'beta' }, { BACKE_BACKLOG: 'acme' }, 'beta', 'flag'],
  ['env beats current', {}, { BACKE_BACKLOG: 'beta' }, 'beta', 'env'],
  ['current as fallback', {}, {}, 'acme', 'user-current'],
  ['empty env vars count as unset', {}, { BACKE_BACKLOG: '' }, 'acme', 'user-current'],
])('backlog: %s', async (_n, flags, env, name, kind) => {
  const ctx = await (await setup()).run(flags, env);
  expect([ctx.backlog.value, ctx.backlog.source.kind]).toEqual([name, kind]);
});

test('env source names the variable', async () => {
  const ctx = await (await setup()).run({}, { BACKE_BACKLOG: 'beta' });
  expect(ctx.backlog.source).toEqual({ kind: 'env', detail: 'BACKE_BACKLOG' });
});

test('project config level beats current, local beats shared', async () => {
  const s = await setup({
    'work/.backlog.jsonc': '{ "backlog": "acme" }',
    'work/.backlog.local.jsonc': '{ "backlog": "beta" }',
  });
  const ctx = await s.run();
  expect([ctx.backlog.value, ctx.backlog.source]).toEqual([
    'beta',
    { kind: 'project-local', detail: s.at('work/.backlog.local.jsonc') },
  ]);
});

test('shared project config is used without a local file', async () => {
  const s = await setup({ 'work/.backlog.jsonc': '{ "backlog": "beta" }' });
  const ctx = await s.run();
  expect(ctx.backlog.source).toEqual({ kind: 'project', detail: s.at('work/.backlog.jsonc') });
});

test('a project config level without a backlog key falls through to current', async () => {
  const s = await setup({ 'work/.backlog.jsonc': '{ "project": "web" }' });
  expect((await s.run()).backlog.source.kind).toBe('user-current');
});

test('a backlog URL in the project config maps to the registered name', async () => {
  const s = await setup({
    'work/.backlog.jsonc': '{ "backlog": "https://github.com/acme/beta.git" }',
  });
  expect((await s.run()).backlog.value).toBe('beta');
});

test('an unregistered backlog URL hints at backlog clone', async () => {
  const s = await setup({ 'work/.backlog.jsonc': '{ "backlog": "gh:acme/unknown" }' });
  const err = await catchErrAsync(() => s.run());
  expect([err.code, err.hint]).toEqual([
    'not_found',
    expect.stringContaining('backe backlog clone'),
  ]);
});

test('an unusable backlog value names its source', async () => {
  const s = await setup();
  const err = await catchErrAsync(() => s.run({}, { BACKE_BACKLOG: 'not a ref' }));
  expect([err.code, err.message]).toEqual(['validation', expect.stringContaining('BACKE_BACKLOG')]);
});

const CLONE = (name: string) => `home/.backe/backlogs/${name}/clone`;

test('cwd inside the working copy of a registered backlog resolves it', async () => {
  const s = await setup({
    [`${CLONE('beta')}/.backe/backlog.jsonc`]: BACKLOG('beta'),
    [`${CLONE('beta')}/sub/.keep`]: '',
  });
  const ctx = await s.run({}, {}, s.at(`${CLONE('beta')}/sub`));
  expect(ctx.backlog).toMatchObject({
    value: 'beta',
    source: { kind: 'backlog-repo' },
    root: s.at(CLONE('beta')),
    workingCopy: s.at(CLONE('beta')),
  });
});

test('inManagedClone matches the working copy physically and without git', async () => {
  const s = await setup({ [`${CLONE('beta')}/sub/.keep`]: '' });
  // BACKE_HOME über einen Symlink: verglichen wird mit dem physischen Pfad.
  await symlink(s.at('home/.backe'), s.at('linked-home'));
  const homes = resolveHomes({ ...s.env, BACKE_HOME: s.at('linked-home') }, s.at('work'));
  const cfg = { backlogs: { acme: {}, beta: {} } };
  const spy = vi.spyOn(query, 'gitToplevel');
  try {
    expect(await inManagedClone(homes, cfg, s.at(`${CLONE('beta')}/sub`))).toBe('beta');
    expect(await inManagedClone(homes, cfg, s.at(CLONE('beta')))).toBe('beta');
    expect(await inManagedClone(homes, cfg, `${s.at(CLONE('beta'))}2`)).toBeUndefined();
    expect(await inManagedClone(homes, { backlogs: { acme: {} } }, s.at(CLONE('beta')))).toBe(
      undefined,
    );
    expect(spy).not.toHaveBeenCalled();
  } finally {
    spy.mockRestore();
  }
});

test('the working copy of a backlog with a newer format still resolves', async () => {
  const s = await setup({
    [`${CLONE('acme')}/.backe/backlog.jsonc`]: '{ "version": 2, "name": "acme", "future": true }',
  });
  expect((await s.run({}, {}, s.at(CLONE('acme')))).backlog.value).toBe('acme');
});

test('a backlog repo outside BACKE_HOME hints at backlog import', async () => {
  const s = await setup({
    'repo/.backe/backlog.jsonc': BACKLOG('acme'),
    'repo/issues/.backlog.jsonc': '{ "backlog": "beta" }',
  });
  await gitInit(s.at('repo'));
  const err = await catchErrAsync(() => s.run({}, {}, s.at('repo/issues')));
  expect([err.code, err.hint]).toEqual(['validation', `backe backlog import ${s.at('repo')}`]);
  expect(err.message).toContain(s.at('repo'));
});

test('a malformed backlog config outside BACKE_HOME still hints at backlog import', async () => {
  // Die Parse-Meldung liefert erst `backlog import`; hier zählt nur, dass die Datei da ist.
  const s = await setup({ 'repo/.backe/backlog.jsonc': '{ kaputt' });
  await gitInit(s.at('repo'));
  const err = await catchErrAsync(() => s.run({}, {}, s.at('repo')));
  expect([err.code, err.hint]).toEqual(['validation', `backe backlog import ${s.at('repo')}`]);
});

test.each<[string, ContextFlags, Env, string, SourceKind]>([
  ['a flag', { backlog: 'acme' }, {}, 'acme', 'flag'],
  ['the env', {}, { BACKE_BACKLOG: 'beta' }, 'beta', 'env'],
])('%s overrides a backlog repo outside BACKE_HOME', async (_n, flags, env, name, kind) => {
  const s = await setup({ 'repo/.backe/backlog.jsonc': BACKLOG('gamma') });
  await gitInit(s.at('repo'));
  const ctx = await s.run(flags, env, s.at('repo'));
  expect([ctx.backlog.value, ctx.backlog.source.kind, ctx.backlog.root]).toEqual([
    name,
    kind,
    undefined,
  ]);
});

test.each<[string, ContextFlags, Env, string, string, SourceKind]>([
  [
    'flag beats env and working copy',
    { backlog: 'acme' },
    { BACKE_BACKLOG: 'beta' },
    'clone/sub',
    'acme',
    'flag',
  ],
  ['env beats working copy', {}, { BACKE_BACKLOG: 'acme' }, 'clone/sub', 'acme', 'env'],
  ['working copy beats project config and current', {}, {}, 'clone/sub', 'gamma', 'backlog-repo'],
  ['project config beats current', {}, {}, 'work', 'beta', 'project'],
  ['current comes last', {}, {}, 'plain', 'acme', 'user-current'],
])('backlog order (repos.md §2.3): %s', async (_n, flags, env, where, name, kind) => {
  const s = await setup({
    'home/.backe/config.jsonc': CFG.replace('"beta": {', '"gamma": {}, "beta": {'),
    [`${CLONE('gamma')}/.backe/backlog.jsonc`]: BACKLOG('gamma'),
    [`${CLONE('gamma')}/sub/.backlog.jsonc`]: '{ "backlog": "beta" }',
    'work/.backlog.jsonc': '{ "backlog": "beta" }',
    'plain/.keep': '',
  });
  const cwd = where.startsWith('clone') ? s.at(`${CLONE('gamma')}${where.slice(5)}`) : s.at(where);
  const ctx = await s.run(flags, env, cwd);
  expect([ctx.backlog.value, ctx.backlog.source.kind]).toEqual([name, kind]);
});

test('a path in the project config is a schema error', async () => {
  const s = await setup({ 'work/.backlog.jsonc': '{ "backlog": "./x" }' });
  expect((await catchErrAsync(() => s.run())).code).toBe('validation');
});

test('an absolute file remote in the project config maps to the registered name', async () => {
  const s = await setup({
    'home/.backe/config.jsonc': CFG.replace('"gh:acme/beta"', '"/srv/beta.git"'),
    'work/.backlog.jsonc': '{ "backlog": "/srv/beta.git" }',
  });
  expect((await s.run()).backlog).toMatchObject({ value: 'beta', source: { kind: 'project' } });
});

test('a git repo without a backlog falls through', async () => {
  const s = await setup();
  await gitInit(s.at('work'));
  expect((await s.run()).backlog.source.kind).toBe('user-current');
});

const HANDLE_CLONE = 'home/.backe/backlogs/acme/spw';

test.each<[string, ContextFlags, Env]>([
  ['flag', { backlog: `../${HANDLE_CLONE}` }, {}],
  ['env', {}, { BACKE_BACKLOG: `~/.backe/backlogs/acme/spw` }],
])('a %s path to a per-handle clone under BACKE_HOME binds that clone', async (_n, flags, env) => {
  const s = await setup({ [`${HANDLE_CLONE}/.backe/backlog.jsonc`]: BACKLOG('acme') });
  await gitInit(s.at(HANDLE_CLONE));
  const ctx = await s.run(flags, env);
  expect(ctx.backlog).toMatchObject({
    value: 'acme',
    root: s.at(HANDLE_CLONE),
    workingCopy: s.at(HANDLE_CLONE),
  });
  expect(requireWriter(ctx).workingCopy).toBe(s.at(HANDLE_CLONE));
});

test.each<[string, string]>([
  ['a backlog repo', '../other'],
  ['a missing directory', '../missing'],
  ['the current directory', '.'],
])('a path flag to %s outside BACKE_HOME hints at backlog import', async (_n, path) => {
  const s = await setup({ 'other/.backe/backlog.jsonc': BACKLOG('gamma') });
  await gitInit(s.at('other'));
  const err = await catchErrAsync(() => s.run({ backlog: path }));
  expect([err.code, err.hint]).toEqual([
    'validation',
    `backe backlog import ${join(s.at('work'), path)}`,
  ]);
  expect(err.message).toContain('flag');
});

test('a path under BACKE_HOME that leaves it through a symlink is refused', async () => {
  const s = await setup({
    'other/.backe/backlog.jsonc': BACKLOG('acme'),
    'home/.backe/backlogs/acme/.keep': '',
  });
  await gitInit(s.at('other'));
  await symlink(s.at('other'), s.at('home/.backe/backlogs/acme/spw'));
  const err = await catchErrAsync(() => s.run({ backlog: s.at('home/.backe/backlogs/acme/spw') }));
  expect([err.code, err.hint]).toEqual([
    'validation',
    `backe backlog import ${s.at('home/.backe/backlogs/acme/spw')}`,
  ]);
});

test('a missing directory under BACKE_HOME/backlogs is not_found', async () => {
  const s = await setup();
  const err = await catchErrAsync(() =>
    s.run({ backlog: s.at('home/.backe/backlogs/acme/missing') }),
  );
  expect(err.code).toBe('not_found');
});

test.each([
  [{ backlog: 'nope' }, 'not_found'],
  [{ backlog: '' }, 'validation'],
  [{ as: 'Bad' }, 'validation'],
])('flags %o fail with %s', async (flags, code) =>
  expect((await catchErrAsync(async () => (await setup()).run(flags))).code).toBe(code),
);

test('no backlog anywhere is a usage error with hint', async () => {
  const t = await contextTree({ 'work/.keep': '' });
  const err = await catchErrAsync(() =>
    resolveContext({ cwd: t.at('work'), env: t.env, flags: {} }),
  );
  expect([err.code, err.hint]).toEqual(['usage', expect.stringContaining('backe backlog use')]);
});

test.each<[string, ContextFlags, Env, Record<string, string>, string | undefined, SourceKind]>([
  ['flag', { as: 'claude-1' }, { BACKE_USER: 'x-1' }, {}, 'claude-1', 'flag'],
  ['env', {}, { BACKE_USER: 'x-1' }, {}, 'x-1', 'env'],
  [
    'local project config',
    {},
    {},
    { 'work/.backlog.local.jsonc': '{ "user": "loc" }' },
    'loc',
    'project-local',
  ],
  ['backlog entry', {}, {}, {}, 'spw', 'user-backlog'],
  ['backlog entry when BACKE_USER is empty', {}, { BACKE_USER: '' }, {}, 'spw', 'user-backlog'],
  ['global default', { backlog: 'beta' }, {}, {}, 'spw', 'user-default'],
])('user from %s', async (_n, flags, env, files, handle, kind) => {
  const ctx = await (await setup(files)).run(flags, env);
  expect([ctx.user.value, ctx.user.source.kind]).toEqual([handle, kind]);
});

test('no user anywhere resolves to none and cannot write', async () => {
  const s = await setup({
    'home/.backe/config.jsonc': '{ "current": "acme", "backlogs": { "acme": {} } }',
  });
  const ctx = await s.run();
  expect([ctx.user.value, ctx.user.source, ctx.backlog.workingCopy]).toEqual([
    undefined,
    { kind: 'none' },
    join(s.home, '.backe/backlogs/acme/clone'),
  ]);
  const err = await catchErrAsync(async () => requireWriter(ctx));
  expect([err.code, err.hint]).toEqual([
    'usage',
    `--as <handle>, BACKE_USER oder »user« in ${join(s.home, '.backe/config.jsonc')}`,
  ]);
});

test('identity maps to an expanded key, a handle without identity may only read', async () => {
  const s = await setup();
  const ctx = await s.run();
  expect(ctx.user.key).toBe(join(s.home, '.ssh/id.pub'));
  expect(requireWriter(ctx)).toEqual({
    handle: 'spw',
    key: ctx.user.key,
    workingCopy: join(s.home, '.backe/backlogs/acme/clone'),
  });
  const other = await s.run({ as: 'claude-1' });
  expect(other.user.key).toBeUndefined();
  const err = await catchErrAsync(async () => requireWriter(other));
  expect([err.code, err.hint]).toEqual([
    'usage',
    `identities.acme.claude-1 in ${join(s.home, '.backe/config.jsonc')} eintragen oder backe user create-agent`,
  ]);
});

test('read root falls back to a clone of an older installation', async () => {
  const s = await setup({
    'home/.backe/backlogs/acme/claude-1/.backe/backlog.jsonc': BACKLOG('acme'),
  });
  const ctx = await s.run();
  expect([ctx.backlog.workingCopy, ctx.backlog.root]).toEqual([
    join(s.home, '.backe/backlogs/acme/clone'),
    join(s.home, '.backe/backlogs/acme/claude-1'),
  ]);
});

test('read root is undefined without any working copy', async () => {
  const s = await setup();
  const ctx = await s.run();
  expect([ctx.backlog.root, ctx.backlog.workingCopy === undefined]).toEqual([undefined, false]);
});

test('a working copy of another backlog is a validation error', async () => {
  const s = await setup({ 'home/.backe/backlogs/acme/spw/.backe/backlog.jsonc': BACKLOG('beta') });
  expect((await catchErrAsync(() => s.run())).code).toBe('validation');
});

test('project, sprint and repo resolve to none without any source', async () => {
  const ctx = await (await setup()).run();
  const none = { value: undefined, source: { kind: 'none' } };
  expect([ctx.project, ctx.sprint, ctx.repo]).toEqual([none, none, none]);
});

test.each([
  ['acme', { kind: 'name', value: 'acme' }],
  ['./x', { kind: 'path', value: './x' }],
  ['..', { kind: 'path', value: '..' }],
  ['~/x', { kind: 'path', value: '~/x' }],
  ['/abs', { kind: 'path', value: '/abs' }],
  ['gh:acme/beta', { kind: 'url', value: 'github.com/acme/beta' }],
])('classifyBacklogRef(%s)', (value, expected) => {
  expect(classifyBacklogRef(value)).toEqual(expected);
});

test('readBacklogName reads only the name', async () => {
  const t = await contextTree({
    'a/.backe/backlog.jsonc': '{ "version": 9, "name": "zed" }',
    'b/.backe/backlog.jsonc': '{ "name": "Bad Name" }',
    'c/.backe/backlog.jsonc': '[]',
  });
  expect(await readBacklogName(t.at('a'))).toBe('zed');
  expect(await readBacklogName(t.at('missing'))).toBeUndefined();
  expect((await catchErrAsync(() => readBacklogName(t.at('b')))).code).toBe('validation');
  expect((await catchErrAsync(() => readBacklogName(t.at('c')))).code).toBe('validation');
});

const WC = 'home/.backe/backlogs/acme/spw';
const REPO = '---\nurl: git@github.com:acme/webapp.git\n---\n';
const withBacklog = (extra: Record<string, string> = {}) =>
  setup({
    [`${WC}/.backe/backlog.jsonc`]: BACKLOG('acme'),
    [`${WC}/repos/webapp.md`]: REPO,
    ...extra,
  });

test.each<[string, ContextFlags, Env, Record<string, string>, string | undefined, SourceKind]>([
  ['flag', { project: 'web' }, { BACKE_PROJECT: 'api' }, {}, 'web', 'flag'],
  ['env', {}, { BACKE_PROJECT: 'api' }, {}, 'api', 'env'],
  [
    'local beats shared',
    {},
    {},
    {
      'work/.backlog.jsonc': '{ "project": "a" }',
      'work/.backlog.local.jsonc': '{ "project": "b" }',
    },
    'b',
    'project-local',
  ],
  ['shared', {}, {}, { 'work/.backlog.jsonc': '{ "project": "a" }' }, 'a', 'project'],
  ['empty env vars count as unset', {}, { BACKE_PROJECT: '' }, {}, undefined, 'none'],
])('project from %s', async (_n, flags, env, files, value, kind) => {
  const ctx = await (await setup(files)).run(flags, env);
  expect([ctx.project.value, ctx.project.source.kind]).toEqual([value, kind]);
});
test('sprint from the backlog entry, then the global default', async () => {
  const s = await setup({
    'home/.backe/config.jsonc': CFG.replace(
      '"user": "spw" }',
      '"user": "spw", "sprint": "w47" }',
    ).replace('"current"', '"sprint": "w1", "current"'),
  });
  expect((await s.run()).sprint).toEqual({ value: 'w47', source: { kind: 'user-backlog' } });
  expect((await s.run({ backlog: 'beta' })).sprint).toEqual({
    value: 'w1',
    source: { kind: 'user-default' },
  });
});
test('invalid project from env names the source', async () => {
  const err = await catchErrAsync(async () => (await setup()).run({}, { BACKE_PROJECT: 'Web' }));
  expect([err.code, err.message]).toEqual(['validation', expect.stringContaining('BACKE_PROJECT')]);
});
test('invalid sprint from a flag is a validation error', async () => {
  const err = await catchErrAsync(async () => (await setup()).run({ sprint: 'No Sprint' }));
  expect([err.code, err.message]).toEqual(['validation', expect.stringContaining('flag')]);
});

test('repo context from a registered remote', async () => {
  const s = await withBacklog({ 'code/webapp/src/.keep': '' });
  await gitInit(s.at('code/webapp'), { upstream: 'https://github.com/acme/webapp' });
  const ctx = await s.run({}, {}, s.at('code/webapp/src'));
  expect(ctx.repo).toEqual({ value: 'webapp', source: { kind: 'remote', detail: 'upstream' } });
});
test('repo context through a symlinked checkout', async () => {
  const s = await withBacklog({ 'code/webapp/.keep': '' });
  await gitInit(s.at('code/webapp'), { origin: 'gh:acme/webapp' });
  await symlink(s.at('code/webapp'), s.at('wa'));
  expect((await s.run({}, {}, s.at('wa'))).repo.value).toBe('webapp');
});
test('repo from the project config, null switches it off', async () => {
  const s = await withBacklog({ 'code/webapp/.backlog.jsonc': '{ "repo": null }' });
  await gitInit(s.at('code/webapp'), { origin: 'gh:acme/webapp' });
  expect((await s.run({}, {}, s.at('code/webapp'))).repo).toEqual({
    value: null,
    source: { kind: 'project', detail: s.at('code/webapp/.backlog.jsonc') },
  });
});
test('a known repo name in the project config resolves with its source', async () => {
  const s = await withBacklog({ 'work/.backlog.local.jsonc': '{ "repo": "webapp" }' });
  expect((await s.run()).repo).toEqual({
    value: 'webapp',
    source: { kind: 'project-local', detail: s.at('work/.backlog.local.jsonc') },
  });
});
test('an unknown repo name in the project config is not found', async () => {
  const s = await withBacklog({ 'work/.backlog.jsonc': '{ "repo": "nope" }' });
  const err = await catchErrAsync(() => s.run());
  expect([err.code, err.hint]).toEqual(['not_found', 'backe repo list']);
});
test('no git repo means no repo context', async () => {
  const s = await withBacklog();
  expect((await s.run()).repo).toEqual({ value: undefined, source: { kind: 'none' } });
});
test('unregistered remote means no repo context', async () => {
  const s = await withBacklog({ 'code/other/.keep': '' });
  await gitInit(s.at('code/other'), { origin: 'gh:acme/other' });
  expect((await s.run({}, {}, s.at('code/other'))).repo.value).toBeUndefined();
});
test('unparsable remotes are skipped, later ones still match', async () => {
  const s = await withBacklog({ 'code/webapp/.keep': '' });
  await gitInit(s.at('code/webapp'), { origin: 'not a url', upstream: 'gh:acme/webapp' });
  expect((await s.run({}, {}, s.at('code/webapp'))).repo.source).toEqual({
    kind: 'remote',
    detail: 'upstream',
  });
});
test('a checkout of the backlog itself yields no repo context', async () => {
  const s = await withBacklog();
  await gitInit(s.at(WC), { origin: 'gh:acme/webapp' });
  expect((await s.run({}, {}, s.at(WC))).repo.value).toBeUndefined();
});
test('without a backlog root there is no repo context', async () => {
  const s = await setup({ 'code/webapp/.keep': '' });
  await gitInit(s.at('code/webapp'), { origin: 'gh:acme/webapp' });
  expect((await s.run({}, {}, s.at('code/webapp'))).repo.value).toBeUndefined();
});

test('a project config level for another backlog does not apply', async () => {
  const s = await setup({
    'home/.backe/backlogs/beta/spw/.backe/backlog.jsonc': BACKLOG('beta'),
    'code/.backlog.jsonc': '{ "backlog": "acme", "project": "web", "repo": "webapp" }',
    'code/.backlog.local.jsonc': '{ "user": "loc", "sprint": "w47" }',
  });
  const ctx = await s.run({ backlog: 'beta' }, {}, s.at('code'));
  const none = { value: undefined, source: { kind: 'none' } };
  expect([ctx.backlog.value, ctx.project, ctx.sprint, ctx.repo]).toEqual([
    'beta',
    none,
    none,
    none,
  ]);
  expect(ctx.user).toMatchObject({ value: 'spw', source: { kind: 'user-default' } });
});

test('a project config level naming the backlog by its URL applies to it', async () => {
  const s = await setup({
    'code/.backlog.jsonc': '{ "backlog": "gh:acme/beta", "project": "web" }',
    'code/.backlog.local.jsonc': '{ "user": "loc" }',
  });
  const ctx = await s.run({ backlog: 'beta' }, {}, s.at('code'));
  expect([ctx.project.value, ctx.user.value]).toEqual(['web', 'loc']);
  const other = await s.run({ backlog: 'acme' }, {}, s.at('code'));
  expect([other.project.value, other.user.value]).toEqual([undefined, 'spw']);
});

describe('any identity of the host writes into its working copy', () => {
  test('the managed clone of the host', async () => {
    const s = await setup({
      'home/.backe/backlogs/acme/clone/.backe/backlog.jsonc': BACKLOG('acme'),
    });
    await gitInit(s.at('home/.backe/backlogs/acme/clone'));
    for (const as of ['spw', 'claude-1']) {
      const ctx = await s.run({ as }, {}, s.at('home/.backe/backlogs/acme/clone'));
      expect(ctx.backlog.workingCopy).toBe(join(s.at('home'), '.backe/backlogs/acme/clone'));
    }
    expect(requireWriter(await s.run()).workingCopy).toBe(
      join(s.at('home'), '.backe/backlogs/acme/clone'),
    );
  });

  test('the managed clone of a backlog not registered on the host', async () => {
    const s = await setup({ [`${CLONE('gamma')}/.backe/backlog.jsonc`]: BACKLOG('gamma') });
    await gitInit(s.at(CLONE('gamma')));
    const ctx = await s.run({}, { BACKE_BACKLOG: s.at(CLONE('gamma')) });
    expect([ctx.backlog.value, ctx.backlog.workingCopy]).toEqual(['gamma', s.at(CLONE('gamma'))]);
  });
});

test('the resolved context carries its input env', async () => {
  const t = await setup();
  const env = { ...t.env };
  expect((await resolveContext({ cwd: t.at('work'), env, flags: {} })).env).toBe(env);
});

test('resolveContext asks git for the toplevel once', async () => {
  const t = await withBacklog({ 'code/webapp/.keep': '' });
  await gitInit(t.at('code/webapp'), { origin: 'gh:acme/webapp' });
  const spy = vi.spyOn(query, 'gitToplevel');
  try {
    const ctx = await t.run({}, {}, t.at('code/webapp'));
    expect([ctx.backlog.source.kind, ctx.repo.value]).toEqual(['user-current', 'webapp']);
    expect(spy).toHaveBeenCalledOnce();
  } finally {
    spy.mockRestore();
  }
});

test('readBacklogName reports an unreadable config as unexpected with its path', async () => {
  const { at } = await contextTree({ 'r/.backe/backlog.jsonc/x': '' });
  const err = await catchErrAsync(() => readBacklogName(at('r')));
  expect([err.code, err.message]).toEqual([
    'unexpected',
    `${at('r/.backe/backlog.jsonc')}: EISDIR`,
  ]);
});

test('the repo registry is not loaded without a repo to match', async () => {
  const s = await withBacklog();
  const spy = vi.spyOn(snapshotModule, 'loadRepoRegistry');
  try {
    const ctx = await s.run();
    expect(ctx.backlog.value).toBe('acme');
    expect(spy).not.toHaveBeenCalled();
  } finally {
    spy.mockRestore();
  }
});

test('a backlog path without backlog config names the path, not backlog list', async () => {
  const plain = 'home/.backe/backlogs/acme/plain';
  const s = await setup({ [`${plain}/.keep`]: '' });
  await gitInit(s.at(plain));
  const err = await catchErrAsync(() => s.run({ backlog: s.at(plain) }));
  expect([err.code, err.message]).toEqual([
    'not_found',
    expect.stringContaining(`${s.at(plain)} ist keine Arbeitskopie eines Backlogs`),
  ]);
  expect(err.hint).toBeUndefined();
});

test('managedClones skips a per-handle subdirectory that is a symlink leaving BACKE_HOME', async () => {
  const outside = await contextTree({ 'clone/.backe/backlog.jsonc': BACKLOG('acme') });
  const t = await setup({ 'home/.backe/backlogs/acme/real/.backe/backlog.jsonc': BACKLOG('acme') });
  const dir = join(t.at('home/.backe/backlogs/acme'));
  await symlink(outside.at('clone'), join(dir, 'escaped'));
  const homes = resolveHomes(t.env, t.at('work'));
  expect(await managedClones(homes, 'acme')).toEqual([join(dir, 'real')]);
});
