import { mkdir, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { vi } from 'vitest';
import { catchErrAsync } from '../../test/helpers/catch.ts';
import { contextTree, gitInit } from '../../test/helpers/context.ts';
import * as exec from '../git/exec.ts';
import { git } from '../git/exec.ts';
import * as query from '../git/query.ts';
import * as snapshotModule from '../store/snapshot.ts';
import { type Env, resolveHomes } from './paths.ts';
import {
  type ContextFlags,
  classifyBacklogRef,
  inManagedClone,
  managedClones,
  type ResolvedContext,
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
  expect(ctx.repo).toEqual({
    value: 'webapp',
    source: { kind: 'remote', detail: 'upstream' },
    root: s.at('code/webapp'),
  });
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
  const known = await withBacklog({ 'code/webapp/.backlog.jsonc': '{ "repo": "webapp" }' });
  await gitInit(known.at('code/webapp'));
  // Ein bekannter Nick aus der Projekt-Config braucht keine Wurzel: gebunden wird er nicht.
  expect((await known.run({}, {}, known.at('code/webapp'))).repo).toEqual({
    value: 'webapp',
    source: { kind: 'project', detail: known.at('code/webapp/.backlog.jsonc') },
  });
});
test('a known repo name in the project config resolves with its source', async () => {
  const s = await withBacklog({ 'work/.backlog.local.jsonc': '{ "repo": "webapp" }' });
  expect((await s.run()).repo).toEqual({
    value: 'webapp',
    source: { kind: 'project-local', detail: s.at('work/.backlog.local.jsonc') },
  });
});
test('an unknown repo name in the project config is a candidate only inside a clone', async () => {
  const s = await withBacklog({ 'work/.backlog.jsonc': '{ "repo": "nope" }' });
  const err = await catchErrAsync(() => s.run());
  expect([err.code, err.hint]).toEqual(['not_found', 'backe repo list']);
  const inClone = await withBacklog({ 'code/tp/.backlog.local.jsonc': '{ "repo": "mine" }' });
  await gitInit(inClone.at('code/tp'));
  expect((await inClone.run({}, {}, inClone.at('code/tp'))).repo).toEqual({
    value: 'mine',
    source: { kind: 'new', detail: inClone.at('code/tp/.backlog.local.jsonc') },
    root: inClone.at('code/tp'),
    isNew: true,
  });
});
test('no git repo means no repo context', async () => {
  const s = await withBacklog();
  expect((await s.run()).repo).toEqual({ value: undefined, source: { kind: 'none' } });
});
test('an unregistered remote makes the clone a candidate', async () => {
  const s = await withBacklog({ 'code/other/.keep': '' });
  await gitInit(s.at('code/other'), { origin: 'gh:acme/other' });
  expect((await s.run({}, {}, s.at('code/other'))).repo).toEqual({
    value: 'other',
    source: { kind: 'new' },
    root: s.at('code/other'),
    isNew: true,
  });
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
  expect((await s.run({}, {}, s.at(WC))).repo).toEqual({ value: undefined, source: NONE });
});
test('without a backlog root the clone has no repo value, only its root', async () => {
  const s = await setup({ 'code/webapp/.keep': '' });
  await gitInit(s.at('code/webapp'), { origin: 'gh:acme/webapp' });
  expect((await s.run({}, {}, s.at('code/webapp'))).repo).toEqual({
    value: undefined,
    source: NONE,
    root: s.at('code/webapp'),
  });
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

const NONE = { kind: 'none' } as const;
const COMMITTER = {
  GIT_AUTHOR_NAME: 'T',
  GIT_AUTHOR_EMAIL: 't@example.invalid',
  GIT_COMMITTER_NAME: 'T',
  GIT_COMMITTER_EMAIL: 't@example.invalid',
};

describe('Project-Repo from the working directory (repos.md §2.5)', () => {
  const TP = 'home/code/tp';
  const BETA_WC = 'home/.backe/backlogs/beta/spw';
  /** User-Config mit Bindungen je Backlog; Pfade mit `~` gegen `<root>/home`. */
  const config = (acme: Record<string, string> = {}, beta: Record<string, string> = {}) =>
    JSON.stringify({
      current: 'acme',
      user: 'spw',
      backlogs: {
        acme: { remote: 'gh:acme/backlog', repos: acme },
        beta: { remote: 'gh:acme/beta', repos: beta },
      },
    });
  const repoSetup = (
    files: Record<string, string> = {},
    acme: Record<string, string> = {},
    beta: Record<string, string> = {},
  ) => withBacklog({ 'home/.backe/config.jsonc': config(acme, beta), ...files });
  const commit = (cwd: string) =>
    git(['commit', '-q', '--allow-empty', '-m', 'init'], { cwd, env: COMMITTER });
  type S = Awaited<ReturnType<typeof repoSetup>>;
  /** `known`: der Nick steht schon als ungebundener Eintrag ohne `url` im Backlog, also nicht neu. */
  const candidate = (
    s: S,
    value: string | undefined,
    root = TP,
    known = false,
  ): ResolvedContext['repo'] => ({
    value,
    source: { kind: 'new' },
    root: s.at(root),
    ...(known ? {} : { isNew: true }),
    ...(value === undefined ? { unnamed: true } : {}),
  });

  test.each<[string, (s: S) => Promise<string>, string, string?]>([
    [
      'a clone',
      async (s) => {
        await gitInit(s.at(TP));
        return s.at(TP);
      },
      TP,
    ],
    [
      'a subdirectory',
      async (s) => {
        await gitInit(s.at(TP));
        await mkdir(s.at(`${TP}/src/deep`), { recursive: true });
        return s.at(`${TP}/src/deep`);
      },
      TP,
    ],
    [
      'a symlink',
      async (s) => {
        await gitInit(s.at(TP));
        await symlink(s.at(TP), s.at('link'));
        return s.at('link');
      },
      TP,
    ],
    [
      'a linked worktree (the main clone)',
      async (s) => {
        await gitInit(s.at(TP));
        await commit(s.at(TP));
        await git(['worktree', 'add', '-q', s.at('wt/side'), '-b', 'side'], { cwd: s.at(TP) });
        return s.at('wt/side');
      },
      TP,
    ],
    [
      'a worktree of a bare repo (the bare directory)',
      async (s) => {
        await gitInit(s.at('seed'));
        await commit(s.at('seed'));
        await git(['clone', '-q', '--bare', s.at('seed'), s.at('home/code/tp.git')], {
          cwd: s.at('seed'),
        });
        await git(['worktree', 'add', '-q', s.at('wt/b')], { cwd: s.at('home/code/tp.git') });
        return s.at('wt/b');
      },
      'home/code/tp.git',
    ],
    [
      'a submodule at a path ending in .git (its work tree)',
      async (s) => {
        await gitInit(s.at('seed'));
        await commit(s.at('seed'));
        await gitInit(s.at('home/code/super'));
        await git(
          ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', s.at('seed'), 'tp.git'],
          { cwd: s.at('home/code/super'), env: COMMITTER },
        );
        return s.at('home/code/super/tp.git');
      },
      'home/code/super/tp.git',
      'tp.git',
    ],
    [
      'a bare repo twopoint5d.git with a worktree (nick without .git)',
      async (s) => {
        await gitInit(s.at('seed'));
        await commit(s.at('seed'));
        const bare = s.at('home/code/twopoint5d.git');
        await git(['clone', '-q', '--bare', s.at('seed'), bare], { cwd: s.at('seed') });
        await git(['worktree', 'add', '-q', s.at('wt/t')], { cwd: bare });
        return s.at('wt/t');
      },
      'home/code/twopoint5d.git',
      'twopoint5d',
    ],
    [
      'a linked worktree of a --separate-git-dir clone (its own toplevel)',
      async (s) => {
        await mkdir(s.at('gitdirs'), { recursive: true });
        await git(['init', '-q', `--separate-git-dir=${s.at('gitdirs/x.git')}`, s.at(TP)], {
          cwd: s.at('gitdirs'),
        });
        await commit(s.at(TP));
        await git(['worktree', 'add', '-q', s.at('wt/sep'), '-b', 'side'], { cwd: s.at(TP) });
        return s.at('wt/sep');
      },
      'wt/sep',
      'sep',
    ],
    [
      'a clone with a separate git dir ending in .git (its work tree)',
      async (s) => {
        await mkdir(s.at('gitdirs'), { recursive: true });
        await git(['init', '-q', `--separate-git-dir=${s.at('gitdirs/x.git')}`, s.at(TP)], {
          cwd: s.at('gitdirs'),
        });
        return s.at(TP);
      },
      TP,
    ],
  ])('the root of %s', async (_n, prepare, root, nick = 'tp') => {
    const s = await repoSetup();
    const cwd = await prepare(s);
    expect((await s.run({}, {}, cwd)).repo).toEqual(candidate(s, nick, root));
  });

  test('stage 2: a binding of the active backlog beats a registered remote', async () => {
    const s = await repoSetup({ 'home/code/tp/.keep': '' }, { tp: '~/code/tp' });
    await gitInit(s.at(TP), { origin: 'gh:acme/webapp' });
    // Ein gebundener Nick ohne Entität ist ein Kandidat unter diesem Nick.
    expect((await s.run({}, {}, s.at(TP))).repo).toEqual({
      value: 'tp',
      source: { kind: 'binding' },
      root: s.at(TP),
      isNew: true,
    });
    const known = await repoSetup({ [`${WC}/repos/tp.md`]: REPO }, { tp: '~/code/tp' });
    await gitInit(known.at(TP));
    expect((await known.run({}, {}, known.at(TP))).repo).toEqual({
      value: 'tp',
      source: { kind: 'binding' },
      root: known.at(TP),
    });
  });

  test('stage 3: a registered remote, then stage 4: the candidate', async () => {
    const s = await repoSetup();
    await gitInit(s.at(TP), { origin: 'gh:acme/webapp' });
    expect((await s.run({}, {}, s.at(TP))).repo).toEqual({
      value: 'webapp',
      source: { kind: 'remote', detail: 'origin' },
      root: s.at(TP),
    });
    await git(['remote', 'set-url', 'origin', 'gh:acme/tp'], { cwd: s.at(TP) });
    expect((await s.run({}, {}, s.at(TP))).repo).toEqual(candidate(s, 'tp'));
  });

  test.each<[string, Record<string, string>, (s: S) => Promise<string>]>([
    [
      'the managed clone of another backlog',
      { [`${CLONE('beta')}/.backe/backlog.jsonc`]: BACKLOG('beta') },
      async (s) => {
        await gitInit(s.at(CLONE('beta')));
        return s.at(CLONE('beta'));
      },
    ],
    [
      'a per-handle clone of an older version',
      { [`${BETA_WC}/.backe/backlog.jsonc`]: BACKLOG('beta') },
      async (s) => {
        await gitInit(s.at(BETA_WC));
        return s.at(BETA_WC);
      },
    ],
    [
      'a git repo under BACKE_HOME/backlogs without backlog config',
      { 'home/.backe/backlogs/x/plain/.keep': '' },
      async (s) => {
        await gitInit(s.at('home/.backe/backlogs/x/plain'));
        return s.at('home/.backe/backlogs/x/plain');
      },
    ],
    [
      'a backlog repo outside BACKE_HOME',
      { 'ext/.backe/backlog.jsonc': BACKLOG('ext') },
      async (s) => {
        await gitInit(s.at('ext'));
        return s.at('ext');
      },
    ],
  ])('%s is never a Project-Repo', async (_n, files, prepare) => {
    const s = await repoSetup(files);
    const cwd = await prepare(s);
    expect((await s.run({ backlog: 'acme' }, {}, cwd)).repo).toEqual({
      value: undefined,
      source: NONE,
    });
  });

  test('a binding to a missing path counts as unbound', async () => {
    const s = await repoSetup(
      { [`${WC}/repos/tp.md`]: '---\ndefault_ref: main\n---\n' },
      { tp: '~/code/gone' },
    );
    await gitInit(s.at(TP));
    expect((await s.run({}, {}, s.at(TP))).repo).toEqual(candidate(s, 'tp', TP, true));
  });

  test.each<[string, Record<string, string>, Record<string, string>, string | undefined]>([
    [
      'a bound entry',
      { [`${WC}/repos/tp.md`]: '---\ndefault_ref: main\n---\n', 'home/other/.keep': '' },
      { tp: '~/other' },
      'code-tp',
    ],
    [
      'a binding to another existing path without an entry (repos.md §2.4: a path has one nick)',
      { 'home/other/.keep': '' },
      { tp: '~/other' },
      'code-tp',
    ],
    [
      'an unbound entry without url',
      { [`${WC}/repos/tp.md`]: '---\ndefault_ref: main\n---\n' },
      {},
      'tp',
    ],
    ['an entry with url', { [`${WC}/repos/tp.md`]: '---\nurl: gh:acme/tp\n---\n' }, {}, 'code-tp'],
    [
      'an entry with url, the parent-prefixed nick unbound without url',
      {
        [`${WC}/repos/tp.md`]: '---\nurl: gh:acme/tp\n---\n',
        [`${WC}/repos/code-tp.md`]: '---\ndefault_ref: main\n---\n',
      },
      {},
      'code-tp',
    ],
    [
      'both nicks taken',
      {
        [`${WC}/repos/tp.md`]: '---\nurl: gh:acme/tp\n---\n',
        [`${WC}/repos/code-tp.md`]: '---\nurl: gh:acme/code-tp\n---\n',
      },
      {},
      undefined,
    ],
  ])('the derived nick collides with %s', async (_n, files, acme, nick) => {
    const s = await repoSetup(files, acme);
    await gitInit(s.at(TP));
    const known = `${WC}/repos/${nick}.md` in files;
    expect((await s.run({}, {}, s.at(TP))).repo).toEqual(candidate(s, nick, TP, known));
  });

  test('stage 5: the backlog in which the clone is bound', async () => {
    const files = {
      [`${BETA_WC}/.backe/backlog.jsonc`]: BACKLOG('beta'),
      'home/code/tp/.keep': '',
    };
    const s = await repoSetup(files, {}, { tp: '~/code/tp' });
    await gitInit(s.at(TP));
    const ctx = await s.run({}, {}, s.at(TP));
    expect(ctx.backlog).toMatchObject({ value: 'beta', source: { kind: 'binding', detail: 'tp' } });
    expect(ctx.repo).toMatchObject({ value: 'tp', source: { kind: 'binding' } });

    const twice = await repoSetup(files, { t: '~/code/tp' }, { tp: '~/code/tp' });
    await gitInit(twice.at(TP));
    expect((await twice.run({}, {}, twice.at(TP))).backlog.source).toEqual({
      kind: 'user-current',
    });

    const configured = await repoSetup(
      { ...files, 'home/code/tp/.backlog.jsonc': '{ "backlog": "acme" }' },
      {},
      { tp: '~/code/tp' },
    );
    await gitInit(configured.at(TP));
    expect((await configured.run({}, {}, configured.at(TP))).backlog.source.kind).toBe('project');
  });

  type SpawnCase = {
    files?: Record<string, string>;
    acme?: Record<string, string>;
    flags?: ContextFlags;
    origin?: string;
    value: string;
    kind: SourceKind;
    spawns: number;
  };
  const known = { 'home/code/tp/.backlog.jsonc': '{ "repo": "webapp" }' };
  test.each<[string, SpawnCase]>([
    ['config', { files: known, value: 'webapp', kind: 'project', spawns: 1 }],
    [
      'config with the backlog from a flag',
      { files: known, flags: { backlog: 'acme' }, value: 'webapp', kind: 'project', spawns: 0 },
    ],
    ['binding', { acme: { tp: '~/code/tp' }, value: 'tp', kind: 'binding', spawns: 1 }],
    ['remote', { value: 'webapp', kind: 'remote', spawns: 2 }],
    ['candidate', { origin: 'gh:acme/tp', value: 'tp', kind: 'new', spawns: 2 }],
  ])(
    'the %s stage: one rev-parse at most, the remotes only after config and binding',
    async (_n, c) => {
      const s = await repoSetup({ 'home/code/tp/.keep': '', ...c.files }, c.acme);
      await gitInit(s.at(TP), { origin: c.origin ?? 'gh:acme/webapp' });
      const spy = vi.spyOn(exec, 'git');
      const top = vi.spyOn(query, 'gitToplevel');
      try {
        const ctx = await s.run(c.flags, {}, s.at(TP));
        expect([ctx.repo.value, ctx.repo.source.kind]).toEqual([c.value, c.kind]);
        expect(spy).toHaveBeenCalledTimes(c.spawns);
        expect(top).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
        top.mockRestore();
      }
    },
  );

  test('noRepo resolves no project repo: no git and no error for an unknown nick', async () => {
    const s = await repoSetup({ 'home/code/tp/.keep': '' });
    await gitInit(s.at(TP), { origin: 'gh:acme/webapp' });
    const spy = vi.spyOn(exec, 'git');
    try {
      const input = {
        cwd: s.at(TP),
        env: s.env,
        flags: { backlog: 'acme' },
        noRepo: true as const,
      };
      expect((await resolveContext(input)).repo).toEqual({
        value: undefined,
        source: { kind: 'none' },
      });
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
    const unknown = await repoSetup({ 'home/x/.backlog.jsonc': '{ "repo": "gibtsnicht" }' });
    const ctx = await resolveContext({
      cwd: unknown.at('home/x'),
      env: unknown.env,
      flags: {},
      noRepo: true,
    });
    expect(ctx.repo).toEqual({ value: undefined, source: { kind: 'none' } });
  });
});
