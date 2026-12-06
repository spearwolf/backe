import { writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, relative } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { writeOp } from '../../test/helpers/context.ts';
import {
  rawCommit,
  revParse,
  setPullInterval,
  type TestBacklog,
  testBacklog,
  testKey,
} from '../../test/helpers/git.ts';
import { applyPatch, collect, comparable, fakeTimers, settle } from '../../test/helpers/live.ts';
import { type FakeWatcher, fakeWatcher, PROFILES } from '../../test/helpers/watch.ts';
import { physicalPath } from '../context/paths.ts';
import { setIdentity } from '../context/registry.ts';
import { bindRepo, unbindRepo } from '../context/repo-bindings.ts';
import type { ResolvedContext } from '../context/resolve.ts';
import { BackeError } from '../core/errors.ts';
import { git } from '../git/exec.ts';
import { gitDirs } from '../git/query.ts';
import { openStateDb } from '../loop/db/open.ts';
import { kvSet } from '../loop/db/tables.ts';
import { loopPaths } from '../loop/paths.ts';
import { bodyHash } from '../ops/operation.ts';
import { addAttachment } from '../services/attachments.ts';
import * as backgroundModule from '../services/background.ts';
import { commitEdits } from '../services/commit.ts';
import { writeSyncState } from '../services/sync-state.ts';
import type { WatchFn } from '../services/watch.ts';
import { executeWrite } from '../services/write.ts';
import { atomicTempPath, writeFileAtomic } from '../store/files.ts';
import { BACKLOG_CONFIG, commentsDir, issueFile } from '../store/layout.ts';
import * as snapshotModule from '../store/snapshot.ts';
import * as actorsModule from './actors.ts';
import type { LoopJson, PatchJson } from './api.ts';
import { LIVE_TIMING, LiveBacklog, LiveHub, type LiveStartOptions, parseEventId } from './live.ts';
import * as stateModule from './state.ts';
import { stateJson, uiBindings } from './state.ts';

const BOOT = '0123abcd';

let b: TestBacklog;
let ctx: ResolvedContext;
/** Quelle aller Datei-Ereignisse; Tests unter einem Profil ersetzen ihn in ihrem `beforeEach`. */
let fw: FakeWatcher;
const running: LiveBacklog[] = [];
/** Was die Watcher eines Tests an stderr gemeldet hätten. */
let errors: string[] = [];
const stderr = (text: string) => {
  errors.push(text);
};
/** Hintergrund-Syncs, die ein Test in-process gestartet hat; das Aufräumen wartet sie ab. */
const syncs: Promise<unknown>[] = [];

beforeEach(async () => {
  b = await testBacklog();
  ctx = await b.context();
  fw = fakeWatcher();
  errors = [];
  fakeTimers();
});
afterEach(async () => {
  for (const l of running.splice(0)) await l.stop();
  await Promise.all(syncs.splice(0));
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Ein Watch, der nie etwas meldet: Es läuft nur das Sicherheitsnetz. */
const deaf: WatchFn = () => ({ close() {} });

async function start(
  opts: {
    watch?: WatchFn;
    rev?: number;
    onStop?: (rev: number) => void;
    bindings?: LiveStartOptions['bindings'];
  } = {},
) {
  const live = await LiveBacklog.start(ctx, {
    boot: BOOT,
    rev: opts.rev ?? 0,
    deps: { watch: opts.watch ?? fw.watch },
    stderr,
    ...(opts.bindings === undefined ? {} : { bindings: opts.bindings }),
    ...(opts.onStop === undefined ? {} : { onStop: opts.onStop }),
  });
  running.push(live);
  return live;
}

/** Meldet, was sich auf der Platte geändert hat, und lässt den Live-Kern zur Ruhe kommen. */
async function tick(live: LiveBacklog): Promise<void> {
  fw.flush();
  await settle(live);
}

/** Lässt das Sicherheitsnetz einmal laufen und wartet seine Runde ab. */
async function safetyNet(live: LiveBacklog): Promise<void> {
  await vi.advanceTimersByTimeAsync(LIVE_TIMING.safetyMs);
  await live.idle();
}

const create = (title: string) => writeOp(ctx, { op: 'issue.create', title, state: 'todo' });

/** Ersetzt im Issue-File von `id` den Titel `from` durch `to`, per Hand und ohne Commit. */
async function retitle(id: string, from: string, to: string): Promise<void> {
  const file = join(b.root, issueFile(id));
  await writeFile(file, (await readFile(file, 'utf8')).replace(`title: ${from}`, `title: ${to}`));
}

test('parseEventId takes boot:rev only', () => {
  expect(parseEventId('0123abcd:5')).toEqual({ boot: '0123abcd', rev: 5 });
  for (const bad of [
    undefined,
    '',
    '0123abcd',
    '0123abcd:-1',
    '0123abcd:05',
    'xyz:1',
    '0123ABCD:1',
  ]) {
    expect(parseEventId(bad)).toBeUndefined();
  }
  expect(parseEventId('0123abcd:99999999999999999999')).toBeUndefined();
});

test('a subscriber gets hello first, then sync', async () => {
  const live = await start();
  const c = collect(live);
  expect(c.names()).toEqual(['hello', 'sync']);
  expect(c.events[0]).toEqual({
    event: 'hello',
    data: { rev: 0, head: (await stateJson(ctx)).head },
    id: `${BOOT}:0`,
  });
});

describe('loop', () => {
  const TICK = '2026-11-28T10:00:00.000Z';
  let db: DatabaseSync | undefined;

  /** Loop-Config wie `test/helpers/loop.ts`, dazu eine `state.db`, in die der Test schreibt. */
  beforeEach(async () => {
    const paths = loopPaths(b.homes, ctx.backlog.value);
    await mkdir(paths.dir, { recursive: true });
    const harnesses = { fake: { runtime: 'acp', command: ['fake'] } };
    await writeFile(paths.config, JSON.stringify({ human: b.handle, harness: 'fake', harnesses }));
    db = openStateDb(paths.stateDb).db;
  });
  afterEach(() => {
    if (db?.isOpen) db.close();
  });

  async function commitTick(live: LiveBacklog, value: string): Promise<void> {
    kvSet(db as DatabaseSync, 'last_tick', value);
    fw.flush();
    await live.idle();
    await vi.advanceTimersByTimeAsync(LIVE_TIMING.loopMs);
    await live.idle();
  }

  test('a subscriber gets hello, missed patches, sync, then loop', async () => {
    const live = await start();
    await create('Live');
    await tick(live);
    const c = collect(live, `${BOOT}:0`);
    expect(c.names()).toEqual(['hello', 'patch', 'sync', 'loop']);
    expect(collect(live, 'ffffffff:0').names()).toEqual(['hello', 'reset', 'sync', 'loop']);
  });

  test('loop events carry the current rev and are neither counted nor replayed', async () => {
    const live = await start();
    const c = collect(live);
    await commitTick(live, TICK);
    const loop = c.events.filter((e) => e.event === 'loop');
    expect(loop.map((e) => [e.id, (e.data as LoopJson).instance.last_tick])).toEqual([
      [`${BOOT}:0`, null],
      [`${BOOT}:0`, TICK],
    ]);
    expect(live.rev).toBe(0);
    expect(collect(live, `${BOOT}:0`).names()).toEqual(['hello', 'sync', 'loop']);
  });
});

/**
 * Was ein System meldet, unterscheidet sich (Namen, Zusammenfassung, Reihenfolge); der Live-Kern
 * kommt unter jedem Profil zum selben Ergebnis.
 */
describe.each(PROFILES)('events reported like %s', (profile) => {
  beforeEach(() => {
    fw = fakeWatcher(profile);
  });

  test('a cli write is exactly one patch', async () => {
    const live = await start();
    const c = collect(live);
    const id = await create('Live');
    await tick(live);
    const [patch] = c.patches();
    expect(c.patches()).toHaveLength(1);
    expect(patch?.rev).toBe(1);
    expect(patch?.head).toBe((await stateJson(ctx)).head);
    expect(patch?.upsert.issues?.map((i) => i.id)).toEqual([id]);
    expect(patch?.remove).toEqual({});
    expect(c.events.at(-1)?.id).toBe(`${BOOT}:1`);
  });

  test('a hand edit is a patch, backe commit after it none', async () => {
    const id = await create('Vorher');
    const live = await start();
    const c = collect(live);
    await retitle(id, 'Vorher', 'Nachher');
    await tick(live);
    expect(c.patches()).toHaveLength(1);
    expect(c.patches()[0]?.upsert.issues?.[0]?.title).toBe('Nachher');
    expect(c.patches()[0]).not.toHaveProperty('actors');
    await commitEdits(ctx, {});
    await tick(live);
    expect(c.patches()).toHaveLength(1);
    expect(live.head).toBe((await stateJson(ctx)).head);
  });

  test('a body edit is a touch', async () => {
    const id = await create('Mit Body');
    const live = await start();
    const c = collect(live);
    await writeOp(ctx, {
      op: 'issue.edit',
      id,
      body: { from_hash: bodyHash(''), to: 'Neue Beschreibung\n' },
    });
    await tick(live);
    expect(c.patches()).toEqual([
      { rev: 1, head: live.head, upsert: {}, remove: {}, touched: [id], actors: { [id]: ['spw'] } },
    ]);
  });

  test('a patch names the actors of its issues', async () => {
    const live = await start();
    const c = collect(live);
    const id = await create('Von spw');
    await tick(live);
    expect(c.patches()[0]?.actors).toEqual({ [id]: ['spw'] });
  });

  test('a deleted issue is a remove', async () => {
    const id = await create('Weg damit');
    const live = await start();
    const c = collect(live);
    await writeOp(ctx, { op: 'issue.delete', id });
    await tick(live);
    expect(c.patches()).toHaveLength(1);
    expect(c.patches()[0]?.remove).toEqual({ issues: [id] });
  });

  test('comments and attachments mark the issue touched', async () => {
    const id = await create('Mit Kommentar');
    const live = await start();
    const c = collect(live);
    await writeOp(ctx, { op: 'comment.add', id, body: 'Hallo\n' });
    await tick(live);
    // Ref-Runde und Arbeitsbaum-Runde sehen denselben Kommentar; gemeldet wird er einmal.
    expect(c.patches().map((p) => p.touched)).toEqual([[id]]);
    await writeOp(ctx, { op: 'comment.add', id, body: 'Noch einer\n' });
    await tick(live);
    await addAttachment(ctx, id, {
      name: 'a.txt',
      source: { kind: 'file', fileName: 'a.txt', content: Buffer.from('x') },
    });
    await tick(live);
    expect(c.patches().map((p) => p.touched)).toEqual([[id], [id], [id]]);
  });

  test('a hand written comment is touched once, backe commit after it adds nothing', async () => {
    const id = await create('Kommentar per Hand');
    const live = await start();
    const c = collect(live);
    const dir = join(b.root, commentsDir(id));
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, '20261126T100000Z-spw-a1b.md'),
      '---\nauthor: spw\ncreated: 2026-11-26T10:00:00Z\n---\nPer Hand\n',
    );
    await tick(live);
    expect(c.patches().map((p) => p.touched)).toEqual([[id]]);
    // Ein zweiter in dasselbe, nun schon bestehende Verzeichnis.
    await writeFile(
      join(dir, '20261126T110000Z-spw-c2d.md'),
      '---\nauthor: spw\ncreated: 2026-11-26T11:00:00Z\n---\nNoch einer\n',
    );
    await tick(live);
    expect(c.patches().map((p) => p.touched)).toEqual([[id], [id]]);
    await commitEdits(ctx, {});
    await tick(live);
    expect(c.patches()).toHaveLength(2);
  });

  test('a broken hand edit becomes a problem, the fix a patch', async () => {
    const id = await create('Heil');
    const live = await start();
    const c = collect(live);
    const file = join(b.root, issueFile(id));
    const good = await readFile(file, 'utf8');
    await writeFile(file, '---\ntitle: [kaputt\n---\n');
    await tick(live);
    expect(c.patches()).toHaveLength(1);
    expect(c.patches()[0]?.remove).toEqual({ issues: [id] });
    expect(c.patches()[0]?.problems?.map((p) => p.path)).toEqual([issueFile(id)]);
    await writeFile(file, good.replace('title: Heil', 'title: Wieder heil'));
    await tick(live);
    expect(c.patches()).toHaveLength(2);
    expect(c.patches()[1]?.upsert.issues?.[0]?.title).toBe('Wieder heil');
    expect(c.patches()[1]?.problems).toEqual([]);
  });

  test('a broken config keeps the last state until it is fixed', async () => {
    const id = await create('Bleibt');
    const live = await start();
    const c = collect(live);
    const config = join(b.root, BACKLOG_CONFIG);
    const good = await readFile(config, 'utf8');
    await writeFile(config, '{ kaputt');
    await retitle(id, 'Bleibt', 'Neu');
    await tick(live);
    expect(c.patches()).toEqual([]);
    await writeFile(config, good);
    await tick(live);
    expect(c.patches()).toHaveLength(1);
    expect(c.patches()[0]?.upsert.issues?.[0]?.title).toBe('Neu');
  });

  test('sync state changes become sync events', async () => {
    const live = await start();
    const c = collect(live);
    const syncEvents = () => c.events.filter((e) => e.event === 'sync');
    const error = { code: 'sync', message: 'Netz weg', at: '2026-11-26T10:00:00Z' } as const;
    await writeSyncState(b.root, { last_error: error });
    await tick(live);
    expect(syncEvents()).toHaveLength(2);
    expect(c.events.at(-1)?.data).toMatchObject({ last_error: { message: 'Netz weg' } });
    const count = c.events.length;
    await writeSyncState(b.root, { last_error: error });
    await tick(live);
    expect(c.events).toHaveLength(count);
  });

  test('patches converge to a fresh state after a burst', async () => {
    // Mehrere Ref-Bewegungen zwischen zwei Blicken, gepackte Refs, zuletzt ein Wechsel des Branches
    // per Hand: Der Client-Zustand aus `hello` und allen Patches ist danach ein frischer `/state`.
    await create('Vorlauf');
    const live = await start();
    const initial = await stateJson(ctx, live.rev);
    const c = collect(live);
    const ids: string[] = [];
    for (let i = 0; i < 8; i++) {
      if (i % 3 === 2) {
        const id = ids.at(-1) as string;
        await writeOp(ctx, { op: 'issue.move', id, from: 'todo', to: 'in_progress' });
      } else {
        ids.push(await create(`Burst ${i}`));
      }
      if (i === 3) await git(['pack-refs', '--all'], { cwd: b.root });
      if (i % 3 === 2) await tick(live);
    }
    await tick(live);
    expect(c.patches().length).toBeGreaterThan(1);
    expect(c.patches().length).toBeLessThan(8);
    const folded = () => comparable(c.patches().reduce(applyPatch, initial));
    expect(folded()).toEqual(comparable(await stateJson(ctx)));
    await git(['checkout', '-q', '-b', 'seitlich', 'HEAD~3'], { cwd: b.root });
    await tick(live);
    const fresh = await stateJson(ctx);
    expect(live.head).toBe(fresh.head);
    expect(folded()).toEqual(comparable(fresh));
  });

  test('reconnect with a last event id replays missed patches', async () => {
    const live = await start();
    const first = collect(live);
    await create('Eins');
    await tick(live);
    expect(first.patches()).toHaveLength(1);
    first.off();
    await create('Zwei');
    await tick(live);
    await create('Drei');
    await tick(live);
    expect(live.rev).toBe(3);
    const again = collect(live, `${BOOT}:1`);
    expect(again.names()).toEqual(['hello', 'patch', 'patch', 'sync']);
    expect(again.patches().map((p) => p.rev)).toEqual([2, 3]);
    expect(collect(live, `${BOOT}:3`).names()).toEqual(['hello', 'sync']);
  });
});

test('events that arrive late add nothing', async () => {
  // Kommt das Ref-Ereignis eines Writes erst nach dem Arbeitsbaum (oder umgekehrt), entsteht der
  // Patch aus dem ersten; das zweite zeigt nichts Neues mehr.
  const live = await start();
  const c = collect(live);
  const { gitDir } = await gitDirs(b.root);
  const inGit = (path: string) => path === gitDir || path.startsWith(`${gitDir}/`);
  await create('Ref zuerst');
  fw.flush(inGit);
  await settle(live);
  expect(c.patches()).toHaveLength(1);
  expect(c.patches()[0]?.head).toBe(await revParse(b.root, 'HEAD'));
  await tick(live);
  expect(c.patches()).toHaveLength(1);

  const id = await create('Baum zuerst');
  fw.flush((path) => !inGit(path));
  await settle(live);
  expect(c.patches()).toHaveLength(2);
  expect(c.patches()[1]?.upsert.issues?.map((i) => i.id)).toEqual([id]);
  await tick(live);
  expect(c.patches()).toHaveLength(2);
  expect(live.head).toBe(await revParse(b.root, 'HEAD'));
});

test('a new comments dir reported after the ref round adds no touch', async () => {
  // inotify meldet das neue Verzeichnis `comments/` mit; kommt es erst nach der Ref-Runde an,
  // zählt es nicht noch einmal.
  const id = await create('Mit Kommentar');
  const live = await start();
  const c = collect(live);
  await writeOp(ctx, { op: 'comment.add', id, body: 'Hallo\n' });
  const { gitDir } = await gitDirs(b.root);
  fw.flush((path) => path.startsWith(gitDir));
  await settle(live);
  await tick(live);
  expect(c.patches().map((p) => p.touched)).toEqual([[id]]);
});

test('actors travel along when a round fails after head moved', async () => {
  const id = await create('Vorher');
  const live = await start({ watch: deaf });
  const c = collect(live);
  const file = join(b.root, issueFile(id));
  const config = join(b.root, BACKLOG_CONFIG);
  const issue = await readFile(file, 'utf8');
  const good = await readFile(config, 'utf8');
  // Ein Commit mit kaputter Config: HEAD bewegt sich, aber das Neuladen scheitert.
  await rawCommit(b.root, {
    files: {
      [issueFile(id)]: issue.replace('title: Vorher', 'title: Nachher'),
      [BACKLOG_CONFIG]: '{ kaputt',
    },
    actor: 'claude-1',
    op: 'issue.edit',
  });
  await safetyNet(live);
  // Die Runde hat den neuen HEAD gesehen, das Neuladen scheiterte an der kaputten Config.
  expect(live.head).toBe(await revParse(b.root, 'HEAD'));
  expect(c.patches()).toEqual([]);
  // Der Fix-Commit fasst kein Issue an; die Actors des gescheiterten Commits kommen mit.
  await rawCommit(b.root, { files: { [BACKLOG_CONFIG]: good }, actor: 'spw', op: 'config.edit' });
  await safetyNet(live);
  expect(c.patches()).toHaveLength(1);
  expect(c.patches()[0]?.upsert.issues?.[0]?.title).toBe('Nachher');
  expect(c.patches()[0]?.actors).toEqual({ [id]: ['claude-1'] });
});

test('actors are cleared after a comparison without a patch', async () => {
  const id = await create('Vorher');
  const live = await start({ watch: deaf });
  const c = collect(live);
  const file = join(b.root, issueFile(id));
  const issue = await readFile(file, 'utf8');
  // Änderung und Rücknahme in einer Runde: HEAD bewegt sich, der sichtbare Stand bleibt gleich.
  await rawCommit(b.root, {
    files: { [issueFile(id)]: issue.replace('title: Vorher', 'title: Zwischen') },
    actor: 'claude-1',
    op: 'issue.edit',
  });
  await rawCommit(b.root, {
    files: { [issueFile(id)]: issue },
    actor: 'claude-1',
    op: 'issue.edit',
  });
  await safetyNet(live);
  // Die Runde hat den neuen HEAD gesehen (und seine Actors gesammelt), aber keinen Patch ergeben.
  expect(live.head).toBe((await stateJson(ctx)).head);
  expect(c.patches()).toEqual([]);
  await writeFile(file, issue.replace('title: Vorher', 'title: Handgemacht'));
  await safetyNet(live);
  expect(c.patches()).toHaveLength(1);
  expect(c.patches()[0]?.upsert.issues?.[0]?.title).toBe('Handgemacht');
  expect(c.patches()[0]).not.toHaveProperty('actors');
});

test('an atomic write reloads by delta, a temp file is no event', async () => {
  const id = await create('Atomar');
  const live = await start();
  const c = collect(live);
  const full = vi.spyOn(snapshotModule, 'loadSnapshot');
  try {
    const file = join(b.root, issueFile(id));
    const issues = join(b.root, 'issues');
    // inotify meldet auch die Temp-Datei, über die `writeFileAtomic` schreibt; sie zählt nicht.
    fw.emit(issues, relative(issues, atomicTempPath(file)));
    await settle(live);
    expect(c.patches()).toEqual([]);
    await writeFileAtomic(
      file,
      (await readFile(file, 'utf8')).replace('title: Atomar', 'title: Neu'),
    );
    await tick(live);
    expect(c.patches()).toHaveLength(1);
    expect(full).not.toHaveBeenCalled();
  } finally {
    full.mockRestore();
  }
});

test('a change before the watchers stand is not lost', async () => {
  const id = await create('Vorher');
  const file = join(b.root, issueFile(id));
  const original = await readFile(file, 'utf8');
  // Der Hand-Edit fällt in das Fenster, in dem der Watcher noch aufgebaut wird.
  const live = await start({
    watch: (path, opts, listener) => {
      if (path === b.root) writeFileSync(file, original.replace('title: Vorher', 'title: Fenster'));
      return fw.watch(path, opts, listener);
    },
  });
  await tick(live);
  const c = collect(live);
  await writeFile(file, original);
  await tick(live);
  expect(c.patches()).toHaveLength(1);
  expect(c.patches()[0]?.upsert.issues?.[0]?.title).toBe('Vorher');
});

test('the initial sync state is read after HEAD', async () => {
  b = await testBacklog({ remote: true });
  ctx = await b.context();
  const real = stateModule.syncJson;
  // Ein Commit direkt nach dem ersten Blick auf den Sync-Zustand: Läse der Start `HEAD` erst
  // danach, stünde in `hello` ein Commit, den `unpushed` nicht zählt, und keine Runde holte das nach.
  const spy = vi.spyOn(stateModule, 'syncJson').mockImplementationOnce(async (c) => {
    const json = await real(c);
    await create('Dazwischen');
    return json;
  });
  try {
    const live = await start();
    const head = live.head;
    const c = collect(live);
    expect(c.events[0]).toMatchObject({ event: 'hello', data: { head } });
    const sync = c.events.find((e) => e.event === 'sync')?.data as { unpushed: number };
    const { stdout } = await git(['rev-list', '--count', `refs/remotes/origin/main..${head}`], {
      cwd: b.root,
    });
    expect(spy).toHaveBeenCalled();
    expect(sync.unpushed).toBe(Number(stdout.trim()));
  } finally {
    spy.mockRestore();
  }
});

test('a failed start leaves no watcher or timer', async () => {
  await writeFile(join(b.root, BACKLOG_CONFIG), '{ kaputt');
  await expect(
    LiveBacklog.start(ctx, { boot: BOOT, rev: 0, deps: { watch: fw.watch }, stderr }),
  ).rejects.toThrow();
  expect(fw.watches.length).toBeGreaterThan(0);
  expect(fw.watches.every((w) => w.closed)).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

test.each([
  ['its own name', 'packed-refs'],
  ['the name of the git dir', 'git dir'],
  ['no name', null],
])('packed refs still move the head when the git dir reports %s', async (_what, reported) => {
  // Nur das Git-Dir meldet sich, wenn `pack-refs` den Ref aus `refs/heads/` nimmt.
  const live = await start();
  fw.mute(() => true);
  const c = collect(live);
  await create('Gepackt');
  await tick(live);
  expect(c.patches()).toEqual([]);
  await git(['pack-refs', '--all'], { cwd: b.root });
  const { commonDir } = await gitDirs(b.root);
  fw.emit(commonDir, reported === 'git dir' ? basename(commonDir) : reported);
  await settle(live);
  expect(c.patches()).toHaveLength(1);
  expect(live.head).toBe(await revParse(b.root, 'HEAD'));
});

test('the safety net catches a lost event', async () => {
  const live = await start({ watch: deaf });
  const c = collect(live);
  await create('Verloren');
  await settle(live);
  expect(c.patches()).toEqual([]);
  await safetyNet(live);
  expect(c.patches()).toHaveLength(1);
});

test('the safety net catches a lost hand edit and its revert', async () => {
  const id = await create('Original');
  const live = await start({ watch: deaf });
  const c = collect(live);
  const file = join(b.root, issueFile(id));
  const original = await readFile(file, 'utf8');
  await writeFile(file, original.replace('title: Original', 'title: Verloren'));
  await settle(live);
  expect(c.patches()).toEqual([]);
  await safetyNet(live);
  expect(c.patches()).toHaveLength(1);
  expect(c.patches()[0]?.upsert.issues?.[0]?.title).toBe('Verloren');
  await writeFile(file, original);
  await safetyNet(live);
  expect(c.patches()).toHaveLength(2);
  expect(c.patches()[1]?.upsert.issues?.[0]?.title).toBe('Original');
  // Ohne Änderung findet das Netz nichts.
  await safetyNet(live);
  expect(c.patches()).toHaveLength(2);
});

test('a foreign, future or broken event id gets reset', async () => {
  const live = await start();
  for (const id of ['ffffffff:0', `${BOOT}:7`, 'kaputt']) {
    expect(collect(live, id).names()).toEqual(['hello', 'reset', 'sync']);
  }
});

test('an event id outside the buffer gets reset', async () => {
  const id = await create('Oft');
  const live = await start({ rev: 5 });
  expect(collect(live, `${BOOT}:4`).names()).toEqual(['hello', 'reset', 'sync']);
  const c = collect(live);
  const issues = join(b.root, 'issues');
  const file = join(b.root, issueFile(id));
  const text = await readFile(file, 'utf8');
  for (let i = 0; i <= LIVE_TIMING.buffer; i++) {
    await writeFile(file, text.replace('title: Oft', `title: Oft ${i}`));
    fw.emit(issues, relative(issues, file));
    await settle(live);
  }
  expect(c.patches()).toHaveLength(LIVE_TIMING.buffer + 1);
  expect(live.rev).toBe(5 + LIVE_TIMING.buffer + 1);
  expect(collect(live, `${BOOT}:5`).names()).toEqual(['hello', 'reset', 'sync']);
  expect(collect(live, `${BOOT}:6`).patches()).toHaveLength(LIVE_TIMING.buffer);
});

test('the watcher ends 30 s after the last subscriber', async () => {
  const onStop = vi.fn();
  const live = await start({ rev: 3, onStop });
  const c = collect(live);
  c.off();
  c.off();
  await vi.advanceTimersByTimeAsync(LIVE_TIMING.lingerMs - 1);
  const again = collect(live);
  await vi.advanceTimersByTimeAsync(LIVE_TIMING.lingerMs);
  expect(onStop).not.toHaveBeenCalled();
  again.off();
  await vi.advanceTimersByTimeAsync(LIVE_TIMING.lingerMs);
  expect(onStop).toHaveBeenCalledWith(3);
  expect(live.stopped).toBe(true);
  expect(fw.watches.every((w) => w.closed)).toBe(true);
  await create('Niemand schaut');
  await tick(live);
  expect(live.rev).toBe(3);
});

test('a throwing subscriber loses only itself', async () => {
  const live = await start();
  live.subscribe((e) => {
    if (e.event === 'patch') throw new Error('weg');
  });
  const c = collect(live);
  await create('Eins');
  await tick(live);
  expect(c.patches()).toHaveLength(1);
  expect(live.subscribers()).toBe(1);
});

test('periodic sync runs at pull_interval while watched', async () => {
  b = await testBacklog({ remote: true });
  await setPullInterval(b, 60);
  ctx = await b.context();
  const scheduled = vi.spyOn(backgroundModule, 'scheduleSync');
  try {
    const spawn = vi.fn();
    const live = await LiveBacklog.start(ctx, {
      boot: BOOT,
      rev: 0,
      deps: { watch: fw.watch, sync: { spawn } },
      stderr,
    });
    running.push(live);
    collect(live);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(scheduled).toHaveBeenCalledTimes(1);
    expect(await scheduled.mock.results[0]?.value).toBe(true);
    expect(spawn).toHaveBeenCalledTimes(1);
    await live.stop();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(spawn).toHaveBeenCalledTimes(1);
  } finally {
    scheduled.mockRestore();
  }
});

describe('other identities', () => {
  test('a write of another identity in the same working copy arrives as a patch', async () => {
    const claude = await testKey('claude-1');
    await executeWrite(ctx, {
      kind: 'op',
      op: {
        op: 'user.add',
        handle: 'claude-1',
        name: 'Claude',
        kind: 'agent',
        operator: 'spw',
        keys: [claude.line],
      },
    });
    await setIdentity(b.homes, 'acme', 'claude-1', claude.priv);
    ctx = await b.context();
    const agent = await b.context({ as: 'claude-1' });
    const live = await start();
    const c = collect(live);

    const id = await writeOp(agent, { op: 'issue.create', title: 'Vom Agent', state: 'todo' });
    await tick(live);

    const [patch] = c.patches();
    expect(c.patches()).toHaveLength(1);
    expect(patch?.upsert.issues?.map((i) => [i.id, i.title])).toEqual([[id, 'Vom Agent']]);
    expect(patch?.actors).toEqual({ [id]: ['claude-1'] });
    expect(live.head).toBe(await revParse(b.root, 'HEAD'));
  });
});

describe('LiveHub', () => {
  const hubOf = () => new LiveHub({ boot: BOOT, deps: { watch: fw.watch }, stderr });

  test('acquire shares one watcher, a restart continues after the last rev', async () => {
    const hub = hubOf();
    expect(hub.boot).toBe(BOOT);
    expect(new LiveHub({ stderr }).boot).toMatch(/^[0-9a-f]{8}$/);
    const ctxFn = () => b.context();
    const [l1, l2] = await Promise.all([hub.acquire('acme', ctxFn), hub.acquire('acme', ctxFn)]);
    expect(l1).toBe(l2);
    const c = collect(l1);
    await create('Eins');
    await tick(l1);
    expect(hub.revOf('acme')).toBe(1);
    c.off();
    // Eine Runde läuft, wenn die Frist abläuft: Der Watcher verlässt den Hub trotzdem sofort.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const real = actorsModule.issueActors;
    let entered!: () => void;
    const inRound = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const held = vi.spyOn(actorsModule, 'issueActors').mockImplementationOnce(async (...args) => {
      entered();
      await gate;
      return real(...args);
    });
    try {
      await create('Während des Endes');
      fw.flush();
      await inRound;
      await vi.advanceTimersByTimeAsync(LIVE_TIMING.lingerMs);
      expect(l1.stopped).toBe(true);
      const l3 = await hub.acquire('acme', ctxFn);
      expect(l3).not.toBe(l1);
      expect(l3.rev).toBe(2);
      expect(hub.revOf('acme')).toBe(2);
      expect(collect(l3, `${BOOT}:1`).names()).toEqual(['hello', 'reset', 'sync']);
    } finally {
      release();
      held.mockRestore();
    }
    await l1.idle();
    expect(l1.rev).toBe(1);
    await hub.close();
  });

  test('a round reads only the user config, not the whole context (repos.md §2.10)', async () => {
    await writeOp(ctx, { op: 'repo.add', name: 'web' });
    const hub = hubOf();
    const ctxFn = vi.fn(() => b.context());
    const live = await hub.acquire('acme', ctxFn);
    const c = collect(live);
    const clone = await mkdtemp(join(tmpdir(), 'backe-clone-'));
    await bindRepo(b.homes, b.name, 'web', clone);
    await tick(live);
    expect(repoPaths(c.patches().at(-1) as never)).toEqual([['web', await physicalPath(clone)]]);
    expect(ctxFn).toHaveBeenCalledTimes(1);
    await hub.close();
  });

  test('revOf is 0 for an unknown backlog, a failed start is not kept', async () => {
    const hub = hubOf();
    expect(hub.revOf('acme')).toBe(0);
    await expect(
      hub.acquire('acme', () => Promise.reject(new Error('kein Kontext'))),
    ).rejects.toThrow('kein Kontext');
    const live = await hub.acquire('acme', () => b.context());
    expect(live.rev).toBe(0);
    await hub.close();
  });

  test('a watcher started after close stops at once', async () => {
    const hub = hubOf();
    await hub.close();
    const live = await hub.acquire('acme', () => b.context());
    collect(live);
    await create('Zu spät');
    await tick(live);
    expect(live.rev).toBe(0);
    expect(live.subscribers()).toBe(1);
  });
});

/** Bindungen aus einem frisch aufgelösten Kontext; ein Test kann sie so zeitweise scheitern lassen. */
const freshBindings = async () => uiBindings(await b.context());

const repoPaths = (patch: { upsert: { repos?: { name: string; path?: string }[] } }) =>
  patch.upsert.repos?.map((r) => [r.name, r.path]);

test('a binding added or removed after start reaches the viewer through a round', async () => {
  await writeOp(ctx, { op: 'repo.add', name: 'web' });
  // Ohne `bindings`: Jede Runde liest die User-Config frisch, wie im `LiveHub`.
  const live = await start();
  const c = collect(live);
  const clone = await mkdtemp(join(tmpdir(), 'backe-clone-'));
  await bindRepo(b.homes, b.name, 'web', clone);
  await tick(live);
  expect(repoPaths(c.patches().at(-1) as never)).toEqual([['web', await physicalPath(clone)]]);
  await unbindRepo(b.homes, b.name, 'web');
  await tick(live);
  expect(c.patches()).toHaveLength(2);
  expect(repoPaths(c.patches().at(-1) as never)).toEqual([['web', undefined]]);
});

test('the safety net finds a binding change whose event was lost', async () => {
  await writeOp(ctx, { op: 'repo.add', name: 'web' });
  const live = await start({ watch: deaf });
  const c = collect(live);
  await bindRepo(b.homes, b.name, 'web', await mkdtemp(join(tmpdir(), 'backe-clone-')));
  await safetyNet(live);
  expect(c.patches()).toHaveLength(1);
});

test('a live view without write access never carries a path', async () => {
  await writeOp(ctx, { op: 'repo.add', name: 'web' });
  await bindRepo(b.homes, b.name, 'web', await mkdtemp(join(tmpdir(), 'backe-clone-')));
  const readOnly = async () => {
    const c = await b.context();
    return uiBindings({ ...c, user: { ...c.user, key: undefined } });
  };
  const live = await start({ bindings: readOnly });
  const c = collect(live);
  await writeOp(ctx, { op: 'repo.add', name: 'api' });
  await tick(live);
  const repos = c.patches().flatMap((p) => p.upsert.repos ?? []);
  expect(repos.map((r) => r.name)).toEqual(['api']);
  expect(repos.some((r) => 'path' in r)).toBe(false);
});

describe('an unreadable user config', () => {
  const broken = () => {
    throw new BackeError('validation', 'config.jsonc is broken');
  };

  test('start survives it and shows no path', async () => {
    await writeOp(ctx, { op: 'repo.add', name: 'web' });
    const live = await start({ bindings: async () => broken() });
    expect(live.snapshot.repos.has('web')).toBe(true);
    expect(errors).toEqual([expect.stringContaining('config.jsonc is broken')]);
  });

  test('a round keeps the old paths, resets its flags and does not spin', async () => {
    await writeOp(ctx, { op: 'repo.add', name: 'web' });
    await bindRepo(b.homes, b.name, 'web', await mkdtemp(join(tmpdir(), 'backe-clone-')));
    let down = false;
    const calls = vi.fn(async () => (down ? broken() : freshBindings()));
    const live = await start({ bindings: calls });
    const c = collect(live);
    down = true;
    calls.mockClear();
    await create('Während der Config kaputt ist');
    await tick(live);
    // Die Ereignisse des Writes ergeben wenige Runden; ohne Wiederholen, solange die Config kaputt bleibt.
    const afterWrite = calls.mock.calls.length;
    expect(afterWrite).toBeLessThanOrEqual(3);
    const patch = c.patches().at(-1) as PatchJson;
    expect(patch.upsert.issues).toHaveLength(1);
    expect(patch.upsert.repos).toBeUndefined();
    await safetyNet(live);
    expect(calls.mock.calls.length - afterWrite).toBeLessThanOrEqual(1);
    // Nur einmal gemeldet, nicht je Runde.
    expect(errors).toHaveLength(1);
  });

  test('anything but a backe or system error still fails the round', async () => {
    const live = await start({ bindings: freshBindings });
    expect(live).toBeDefined();
    await expect(
      start({
        bindings: async () => {
          throw new TypeError('bug');
        },
      }),
    ).rejects.toThrow('bug');
  });
});
