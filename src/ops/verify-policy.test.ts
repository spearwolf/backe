import { cfg, I, testKey } from '../../test/helpers/snapshot.ts';
import { sshFingerprint } from '../core/fingerprint.ts';
import type { User } from '../core/schemas.ts';
import { serializeEntityFile } from '../store/frontmatter.ts';
import { commentFileName, commentsDir, issueFile, userFile } from '../store/layout.ts';
import { checkCommitPolicy, type PolicyState, type TreeChange } from './verify-policy.ts';

const ID = I(1);
const OTHER = '2026-01-01T00:00:00Z';
const CREATED = '2026-11-18T10:00:00Z';

const human = (name: string, keys = [testKey(name)]): User => ({ name, kind: 'human', keys });
const state = (admins: string[], users: User[] = []): PolicyState => ({
  config: cfg({ admins }),
  users: new Map([
    ['root', human('root')],
    ['spw', human('spw')],
    ['alice', human('alice')],
    ...users.map((u): [string, User] => [u.name, u]),
  ]),
});

const issueText = (over: Record<string, unknown> = {}) =>
  serializeEntityFile(
    'issue',
    { id: ID, title: 'T', state: 'todo', creator: 'spw', created: CREATED, ...over },
    '',
  );
const addIssue = (id = ID, over: Record<string, unknown> = {}): TreeChange => ({
  path: issueFile(id),
  status: 'A',
  oldMode: '000000',
  newMode: '100644',
  before: null,
  after: issueText({ id, ...over }),
});
const editIssue = (id = ID, over: Record<string, unknown> = {}): TreeChange => ({
  path: issueFile(id),
  status: 'M',
  oldMode: '100644',
  newMode: '100644',
  before: issueText({ id }),
  after: issueText({ id, ...over }),
});
const editConfig = (): TreeChange => ({
  path: '.backe/backlog.jsonc',
  status: 'M',
  oldMode: '100644',
  newMode: '100644',
  before: '{}',
  after: '{ }',
});
const commentText = (author: string, body = 'x') =>
  serializeEntityFile('comment', { author, created: CREATED }, body);
const COMMENT = commentFileName(CREATED, 'bob', 'abc');
const commentPath = `${commentsDir(ID)}/${COMMENT}`;
const comment = (status: 'A' | 'M' | 'D', author: string): TreeChange => ({
  path: commentPath,
  status,
  oldMode: status === 'A' ? '000000' : '100644',
  newMode: status === 'D' ? '000000' : '100644',
  before: status === 'A' ? null : commentText(author),
  after: status === 'D' ? null : commentText(author, 'y'),
});
const deleteIssue = (): TreeChange => ({
  path: issueFile(ID),
  status: 'D',
  oldMode: '100644',
  newMode: '000000',
  before: issueText(),
  after: null,
});
const userChange = (
  handle: string,
  status: 'A' | 'M' | 'D',
  before: User | null,
  after: User | null,
  raw?: string,
): TreeChange => ({
  path: userFile(handle),
  status,
  oldMode: status === 'A' ? '000000' : '100644',
  newMode: status === 'D' ? '000000' : '100644',
  before: before && serializeEntityFile('user', before, ''),
  after: raw ?? (after && serializeEntityFile('user', after, '')),
});

function check(o: {
  actor?: string;
  admins?: string[];
  changes: TreeChange[];
  after?: PolicyState;
  removed?: string[];
  migration?: ReadonlySet<string>;
  typeRestore?: ReadonlySet<string>;
}) {
  const parent = state(o.admins ?? ['spw']);
  return checkCommitPolicy({
    actor: o.actor ?? 'spw',
    parent,
    after: o.after ?? parent,
    changes: o.changes,
    removedHandles: new Set(o.removed ?? []),
    ...(o.migration && { migration: o.migration }),
    ...(o.typeRestore && { typeRestore: o.typeRestore }),
  });
}

describe('checkCommitPolicy', () => {
  test('a valid issue create by its creator passes', () =>
    expect(check({ actor: 'spw', changes: [addIssue(ID, { creator: 'spw' })] })).toEqual([]));

  test.each<[string, TreeChange[], string[]]>([
    ['symlink', [{ ...addIssue(ID), newMode: '120000' }], [`Symlink: ${issueFile(ID)}`]],
    [
      'submodule',
      [
        {
          path: 'vendor',
          status: 'A',
          oldMode: '000000',
          newMode: '160000',
          before: null,
          after: null,
        },
      ],
      ['Submodule: vendor'],
    ],
    [
      'foreign creator',
      [addIssue(ID, { creator: 'bob' })],
      [`creator von ${ID} ist bob, Akteur ist spw`],
    ],
    ['created changed', [editIssue(ID, { created: OTHER })], [`created von ${ID} geändert`]],
    ['config by non-admin', [editConfig()], ['nur Admins ändern .backe/backlog.jsonc']],
  ])('%s', (_, changes, reasons) =>
    expect(check({ actor: 'spw', admins: ['root'], changes })).toEqual(reasons),
  );

  test('a config change by an admin passes', () =>
    expect(check({ actor: 'root', admins: ['root'], changes: [editConfig()] })).toEqual([]));

  test('the quarantine file is protected like the config', () =>
    expect(
      check({
        actor: 'alice',
        changes: [{ ...editConfig(), path: '.backe/quarantine.jsonc' }],
      }),
    ).toEqual(['nur Admins ändern .backe/quarantine.jsonc']));

  test.each([
    ['Users/eve.md', 'A'],
    ['.BACKE/backlog.jsonc', 'M'],
    [`issues/t0/${ID}/Comments/x.md`, 'A'],
    [`Issues/t0/${ID}/issue.md`, 'D'],
    [`issues/T0/${ID}/issue.md`, 'M'],
    ['uſers/eve.md', 'A'],
    ['users/SPW.md', 'M'],
    ['users/ſpw.md', 'A'],
    ['users/spw.MD', 'A'],
    ['Users/SPW.md', 'A'],
    ['.backe/BACKLOG.jsonc', 'A'],
    [`issues/t0/${ID}/ISSUE.md`, 'A'],
    [`issues/t0/${ID}/iſſue.md`, 'A'],
  ] as const)('a case variant of a layout path is reported once: %s', (path, status) =>
    expect(
      check({
        changes: [
          {
            path,
            status,
            oldMode: status === 'A' ? '000000' : '100644',
            newMode: status === 'D' ? '000000' : '100644',
            before: null,
            after: null,
          },
        ],
      }),
    ).toEqual([`Pfad weicht nur in Groß-/Kleinschreibung vom Layout ab: ${path}`]),
  );

  test('upper case outside layout directories or in file names is no case variant', () =>
    expect(
      check({
        changes: ['projects/Web.md', 'docs/Users/x.md', `issues/t0/${ID}/attachments/Bild.PNG`].map(
          (path): TreeChange => ({
            path,
            status: 'A',
            oldMode: '000000',
            newMode: '100644',
            before: null,
            after: null,
          }),
        ),
      }),
    ).toEqual([]));

  test('a new issue with an id different from its path is reported', () =>
    expect(check({ changes: [{ ...addIssue(ID), after: issueText({ id: I(2) }) }] })).toEqual([
      `id von ${issueFile(ID)} ist ${I(2)}`,
    ]));

  test('a changed id or creator is reported by field', () =>
    expect(check({ changes: [editIssue(ID, { creator: 'alice', id: I(2) })] })).toEqual([
      `creator von ${ID} geändert`,
      `id von ${ID} geändert`,
    ]));

  test('an unparseable issue is not checkable', () => {
    const reasons = check({ changes: [{ ...addIssue(ID), after: 'kaputt' }] });
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toMatch(new RegExp(`^nicht prüfbar: ${issueFile(ID)}: `));
  });

  test('a comment of another author may not be edited or deleted alone, but goes with its issue', () => {
    const msg = `Kommentar ${COMMENT} von bob, Akteur ist spw`;
    expect(check({ changes: [comment('M', 'bob')] })).toEqual([msg]);
    expect(check({ changes: [comment('D', 'bob')] })).toEqual([msg]);
    expect(check({ changes: [comment('D', 'bob'), deleteIssue()] })).toEqual([]);
    expect(check({ actor: 'bob', changes: [comment('M', 'bob')] })).toEqual([]);
  });

  test('a new comment must be authored by the actor', () => {
    expect(check({ changes: [comment('A', 'bob')] })).toEqual([
      `Kommentar ${COMMENT} von bob, Akteur ist spw`,
    ]);
    expect(check({ actor: 'bob', changes: [comment('A', 'bob')] })).toEqual([]);
  });

  describe('comment forgery', () => {
    const at = (name: string, status: 'A' | 'M' | 'D', author: string): TreeChange => ({
      ...comment(status, author),
      path: `${commentsDir(ID)}/${name}`,
    });

    test('a comment file with a non-layout name is rejected', () => {
      const path = `${commentsDir(ID)}/evil.md`;
      expect(check({ actor: 'bob', changes: [at('evil.md', 'A', 'bob')] })).toEqual([
        `Kommentar-Datei mit ungültigem Namen: ${path}`,
      ]);
      const upper = `20261118T100000Z-bob-ABC.md`;
      expect(check({ actor: 'bob', changes: [at(upper, 'A', 'bob')] })).toEqual([
        `Kommentar-Datei mit ungültigem Namen: ${commentsDir(ID)}/${upper}`,
      ]);
    });

    test('a frontmatter author different from the file name author is rejected', () => {
      expect(check({ actor: 'spw', changes: [at(COMMENT, 'A', 'spw')] })).toEqual([
        `Kommentar ${COMMENT}: author spw passt nicht zum Dateinamen`,
      ]);
    });

    test('the author of a comment cannot be rewritten', () => {
      const change: TreeChange = { ...comment('M', 'spw'), after: commentText('bob') };
      const file = commentFileName(CREATED, 'spw', 'abc');
      expect(
        check({
          actor: 'spw',
          changes: [{ ...change, path: `${commentsDir(ID)}/${file}` }],
        }),
      ).toEqual([
        `Kommentar ${file}: author bob passt nicht zum Dateinamen`,
        `author von Kommentar ${file} geändert`,
      ]);
    });

    test('a foreign comment edit is not excused by deleting the issue', () => {
      expect(check({ changes: [comment('M', 'bob'), deleteIssue()] })).toEqual([
        `Kommentar ${COMMENT} von bob, Akteur ist spw`,
      ]);
    });
  });

  test('an unparseable user file is not checkable', () => {
    const reasons = check({
      changes: [userChange('bob', 'A', null, null, 'kein frontmatter')],
    });
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toMatch(new RegExp(`^nicht prüfbar: ${userFile('bob')}: `));
  });

  test('user changes follow checkUserChange on the state after the commit', () => {
    const bob = human('bob');
    const after = state(['spw'], [bob]);
    expect(check({ actor: 'alice', after, changes: [userChange('bob', 'A', null, bob)] })).toEqual([
      'alice darf den User bob nicht anlegen',
    ]);
    expect(check({ actor: 'spw', after, changes: [userChange('bob', 'A', null, bob)] })).toEqual(
      [],
    );
  });

  test('admin rights for user changes come from the parent state, not from the commit', () => {
    const spw = human('spw');
    const renamed = { ...spw, name: 'S. P. W.' };
    const changes = [userChange('spw', 'M', spw, renamed)];
    const after = state(['spw', 'alice']);
    expect(check({ actor: 'alice', after, changes })).toEqual([
      'alice darf den User spw nicht ändern',
    ]);
    expect(check({ actor: 'alice', admins: ['spw', 'alice'], changes })).toEqual([]);
  });

  test('revoking a key of another user is reported', () => {
    const alice = human('alice');
    const revoking: User = {
      ...alice,
      revoked_keys: [{ key: testKey('spw'), revoked: '2026-11-02T00:00:00Z' }],
    };
    const after = state(['spw'], [revoking]);
    expect(
      check({ actor: 'alice', after, changes: [userChange('alice', 'M', alice, revoking)] }),
    ).toEqual([`Widerrufen werden nur eigene Keys: ${sshFingerprint(testKey('spw'))}`]);
  });

  test('a removed handle re-created by a non-admin is reported', () => {
    const agent: User = {
      name: 'a-1',
      kind: 'agent',
      operator: 'alice',
      keys: [testKey('a-1')],
    };
    const after = state(['spw'], [agent]);
    const changes = [userChange('a-1', 'A', null, agent)];
    expect(check({ actor: 'alice', after, changes })).toEqual([]);
    expect(check({ actor: 'alice', after, changes, removed: ['a-1'] })).toHaveLength(1);
  });

  test('attachments, projects and other files have no rule', () =>
    expect(
      check({
        changes: [
          {
            path: 'projects/x.md',
            status: 'M',
            oldMode: '100644',
            newMode: '100644',
            before: null,
            after: null,
          },
          {
            path: 'README.md',
            status: 'D',
            oldMode: '100644',
            newMode: '000000',
            before: null,
            after: null,
          },
        ],
      }),
    ).toEqual([]));
});

describe('decision issues', () => {
  const decision = {
    options: [
      { key: 'a', title: 'A', consequence: '' },
      { key: 'b', title: 'B', consequence: '' },
    ],
  };
  const open = { type: 'decision', decision };
  const answer = (by: string, over: Record<string, unknown> = {}) => ({
    chosen: 'a',
    by,
    at: CREATED,
    ...over,
  });
  const done = (by: string, over: Record<string, unknown> = {}) => ({
    ...open,
    state: 'done',
    answer: answer(by, over),
  });
  const edit = (before: Record<string, unknown>, after: Record<string, unknown>): TreeChange => ({
    ...editIssue(),
    before: issueText(before),
    after: issueText(after),
  });
  const mismatch = (by: string, actor: string) =>
    `answer.by von ${ID} ist ${by}, Akteur ist ${actor}`;
  const typeChanged = `type von ${ID} geändert`;

  test('a new issue may carry a type', () =>
    expect(check({ changes: [addIssue(ID, open)] })).toEqual([]));

  test('a new issue with a foreign answer.by is reported', () =>
    expect(check({ changes: [addIssue(ID, done('alice'))] })).toEqual([mismatch('alice', 'spw')]));

  test('adding a type to an existing issue is reported', () =>
    expect(check({ changes: [edit({}, open)] })).toEqual([typeChanged]));

  test('removing the type is reported', () =>
    expect(check({ changes: [edit(open, { type: undefined, decision: undefined })] })).toEqual([
      typeChanged,
    ]));

  test('a newly set answer needs by equal to the actor', () => {
    expect(check({ changes: [edit(open, done('spw'))] })).toEqual([]);
    expect(check({ changes: [edit(open, done('alice'))] })).toEqual([mismatch('alice', 'spw')]);
  });

  test('a changed answer needs by equal to the actor', () => {
    const before = done('alice');
    expect(check({ changes: [edit(before, done('alice', { chosen: 'b' }))] })).toEqual([
      mismatch('alice', 'spw'),
    ]);
    expect(check({ changes: [edit(before, done('spw', { chosen: 'b' }))] })).toEqual([]);
  });

  test('changing only reason or at under a foreign by is reported', () => {
    const before = done('alice');
    expect(check({ changes: [edit(before, done('alice', { reason: 'neu' }))] })).toEqual([
      mismatch('alice', 'spw'),
    ]);
    expect(check({ changes: [edit(before, done('alice', { at: OTHER }))] })).toEqual([
      mismatch('alice', 'spw'),
    ]);
  });

  test('re-setting an identical answer passes', () =>
    expect(check({ changes: [edit(done('alice'), done('alice'))] })).toEqual([]));

  test('an unchanged answer passes when only props change', () =>
    expect(
      check({ changes: [edit(done('alice'), { ...done('alice'), props: { x: 1 } })] }),
    ).toEqual([]));

  test('removing the answer on reopen passes', () =>
    expect(check({ changes: [edit(done('alice'), { ...open, state: 'todo' })] })).toEqual([]));

  test('a migrated issue skips the by and type checks', () => {
    const migration = new Set([ID]);
    expect(check({ changes: [edit({}, done('alice'))], migration })).toEqual([]);
    expect(check({ changes: [edit({}, done('alice'))], migration: new Set([I(2)]) })).toEqual([
      typeChanged,
      mismatch('alice', 'spw'),
    ]);
  });

  test('a restored type skips only the type check, never the by check', () => {
    const typeRestore = new Set([ID]);
    expect(check({ changes: [edit(open, {})], typeRestore })).toEqual([]);
    expect(check({ changes: [edit({}, done('alice'))], typeRestore })).toEqual([
      mismatch('alice', 'spw'),
    ]);
  });

  test('an open decision without answer gets its type in a migration commit', () => {
    const change = edit({}, open);
    expect(check({ changes: [change], migration: new Set([ID]) })).toEqual([]);
    expect(check({ changes: [change] })).toEqual([typeChanged]);
  });
});
