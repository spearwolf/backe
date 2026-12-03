/**
 * Die Sync-Runde (backe.md §2.16.2) mit zwei Arbeitskopien in einem Prozess: `spw` und der Agent
 * `claude-1` teilen ein bares Remote. Reihenfolge und Pausen steuern `SyncHooks` und ein
 * injiziertes `sleep`; gewartet wird nie wirklich.
 */
import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tempDir } from '../../test/helpers/backlog.ts';
import { catchErrAsync } from '../../test/helpers/catch.ts';
import { writeOp } from '../../test/helpers/context.ts';
import {
  logTrailers,
  otherHost,
  rawCommit,
  revParse,
  statusShort,
  testBacklog,
  testKey,
  twoClones,
} from '../../test/helpers/git.ts';
import { lifeline } from '../../test/helpers/process.ts';
import { seqBytes } from '../../test/helpers/snapshot.ts';
import { managedClonePath, setIdentity } from '../context/registry.ts';
import type { ResolvedContext } from '../context/resolve.ts';
import { type BackeError, EXIT_CODES } from '../core/errors.ts';
import { sshFingerprint } from '../core/fingerprint.ts';
import { BacklogConfigSchema } from '../core/schemas.ts';
import { git } from '../git/exec.ts';
import { clearGitCache } from '../git/history.ts';
import { clearLocalState, readLocalState, stateDir } from '../git/local-state.ts';
import type { Operation } from '../ops/operation.ts';
import { exists } from '../store/files.ts';
import { readJsonc } from '../store/jsonc.ts';
import { attachmentsDir, BACKLOG_CONFIG, issueFile } from '../store/layout.ts';
import { quarantineCommit } from './quarantine.ts';
import { effectiveMode, type SyncDeps, syncHeld, syncNow, syncRemote } from './sync.ts';
import { listConflicts, readSyncState, syncFile } from './sync-state.ts';
import { removeUser, revokeKey } from './users.ts';
import { verifyRange } from './verify.ts';
import { executeWrite } from './write.ts';

vi.mock('../git/exec.ts', async (orig) => {
  const actual = await orig<typeof import('../git/exec.ts')>();
  return { ...actual, git: vi.fn(actual.git) };
});

let t: Awaited<ReturnType<typeof twoClones>>;
let sleeps: number[];
const NOW = new Date('2026-11-20T08:00:00Z');

beforeEach(async () => {
  t = await twoClones();
  sleeps = [];
});

const deps = (extra: SyncDeps = {}): SyncDeps => ({
  now: () => NOW,
  sleep: async (ms) => {
    sleeps.push(ms);
  },
  ...extra,
});

const spw = () => t.spw.ctx;
const agent = () => t.agent.ctx;
const agentWc = () => t.agent.wc;

const create = (ctx: ResolvedContext, title: string) => writeOp(ctx, { op: 'issue.create', title });

const setTitle = (id: string, from: string, to: string): Operation => ({
  op: 'issue.edit',
  id,
  set: { title: { from, to } },
});

async function pushSpw(): Promise<void> {
  await git(['push', '-q', 'origin', 'main'], { cwd: t.spw.root });
}

const remoteHead = () => revParse(t.remote, 'refs/heads/main');

/** Ein Issue, das beide Arbeitskopien schon haben. */
async function sharedIssue(title = 'A'): Promise<string> {
  const id = await create(spw(), title);
  await pushSpw();
  await syncNow(agent(), deps());
  return id;
}

async function count(wc: string, range: string): Promise<number> {
  const { stdout } = await git(['rev-list', '--count', range], { cwd: wc });
  return Number(stdout.trim());
}

test('a round fast-forwards when only the remote moved', async () => {
  await create(spw(), 'A');
  await pushSpw();
  const tip = await revParse(t.spw.root, 'HEAD');

  const r = await syncNow(agent(), deps());

  expect(r).toEqual({
    fetched: 1,
    replayed: 0,
    conflicts: [],
    pushed: undefined,
    rounds: 1,
    notices: [],
  });
  expect(await revParse(agentWc(), 'HEAD')).toBe(tip);
  expect(await statusShort(agentWc())).toEqual([]);
  for (const name of ['upstream', 'verified', 'clean'] as const) {
    expect(await readLocalState(agentWc(), name)).toBe(tip);
  }
  expect(await readSyncState(agentWc())).toEqual({
    last_attempt: '2026-11-20T08:00:00Z',
    last_success: '2026-11-20T08:00:00Z',
  });
});

test('a round pushes local commits when the remote did not move', async () => {
  await create(agent(), 'B');
  const head = await revParse(agentWc(), 'HEAD');

  const r = await syncNow(agent(), deps());

  expect(r).toMatchObject({ fetched: 0, replayed: 0, pushed: head, rounds: 1 });
  expect(await remoteHead()).toBe(head);
  expect(await readLocalState(agentWc(), 'upstream')).toBe(head);
  expect(await revParse(agentWc(), 'refs/remotes/origin/main')).toBe(head);
});

test('without a fetch refspec backe moves the remote-tracking ref itself', async () => {
  await git(['config', '--unset-all', 'remote.origin.fetch'], { cwd: agentWc() });
  await create(agent(), 'B');
  const head = await revParse(agentWc(), 'HEAD');

  expect(await syncNow(agent(), deps())).toMatchObject({ pushed: head });
  expect(await revParse(agentWc(), 'refs/remotes/origin/main')).toBe(head);
});

test('a round replays local commits onto a moved remote and pushes', async () => {
  const a = await create(spw(), 'A');
  await pushSpw();
  const tip = await revParse(t.spw.root, 'HEAD');
  const b = await create(agent(), 'B');
  const before = await revParse(agentWc(), 'HEAD');

  const r = await syncNow(agent(), deps());

  const head = await revParse(agentWc(), 'HEAD');
  expect(r).toMatchObject({ fetched: 1, replayed: 1, conflicts: [], pushed: head, rounds: 1 });
  expect(head).not.toBe(before);
  expect(await revParse(agentWc(), 'HEAD^')).toBe(tip);
  expect(await remoteHead()).toBe(head);
  await readFile(join(agentWc(), issueFile(a)));
  await readFile(join(agentWc(), issueFile(b)));
  expect(await statusShort(agentWc())).toEqual([]);
});

test('hand edits on untouched paths survive a round', async () => {
  const x = await sharedIssue('X');
  const y = await sharedIssue('Y');
  const path = join(agentWc(), issueFile(x));
  const edited = `${await readFile(path, 'utf8')}\nvon Hand\n`;
  await writeFile(path, edited);
  // Ein lokaler Commit erzwingt das Replay; der Hand-Edit liegt daneben.
  await create(agent(), 'Z');
  await writeOp(spw(), setTitle(y, 'Y', 'Y2'));
  await pushSpw();

  const r = await syncNow(agent(), deps());

  expect(r).toMatchObject({ replayed: 1, rounds: 1 });
  expect(await readFile(path, 'utf8')).toBe(edited);
  expect(await statusShort(agentWc())).toEqual([` M ${issueFile(x)}`]);
  expect(await remoteHead()).toBe(await revParse(agentWc(), 'HEAD'));
});

test('a hand edit on an incoming path stops the round untouched', async () => {
  const x = await sharedIssue('X');
  const path = issueFile(x);
  const edited = `${await readFile(join(agentWc(), path), 'utf8')}\nvon Hand\n`;
  await writeFile(join(agentWc(), path), edited);
  await writeOp(spw(), setTitle(x, 'X', 'X2'));
  await pushSpw();
  const headBefore = await revParse(agentWc(), 'HEAD');
  const recorded = {
    verified: await readLocalState(agentWc(), 'verified'),
    clean: await readLocalState(agentWc(), 'clean'),
  };

  const err = await catchErrAsync(() => syncNow(agent(), deps()));

  expect(err.code).toBe('conflict');
  expect(err.message).toBe(`Ungesicherte Änderungen an ${path} verhindern den Sync`);
  expect(err.hint).toBe(`backe commit oder git -C ${agentWc()} stash`);
  expect(await revParse(agentWc(), 'HEAD')).toBe(headBefore);
  expect(await readFile(join(agentWc(), path), 'utf8')).toBe(edited);
  const state = await readSyncState(agentWc());
  expect(state.last_error?.paths).toEqual([path]);
  expect(state.last_error).toMatchObject({ code: 'conflict', at: '2026-11-20T08:00:00Z' });
  expect(state.last_success).toBeDefined(); // vom Sync in sharedIssue
  // Aufgezeichnet wird erst, wenn HEAD den geprüften Stand enthält; `backe verify` läuft weiter.
  expect({
    verified: await readLocalState(agentWc(), 'verified'),
    clean: await readLocalState(agentWc(), 'clean'),
  }).toEqual(recorded);
  expect((await verifyRange(agentWc())).invalid).toEqual([]);
});

test('aborted local phase keeps upstream', async () => {
  const x = await sharedIssue('X');
  const upstream = await readLocalState(agentWc(), 'upstream');
  await writeOp(spw(), setTitle(x, 'X', 'X2'));
  await pushSpw();
  const tip = await remoteHead();
  const path = join(agentWc(), issueFile(x));
  const edited = `${await readFile(path, 'utf8')}\nvon Hand\n`;
  // Nach dem Fetch, vor dem lokalen Abschnitt: ein Hand-Edit auf dem eingehenden Pfad.
  const hooks = { afterFetch: () => writeFile(path, edited) };

  const err = await catchErrAsync(() => syncNow(agent(), deps({ hooks })));

  expect(err.code).toBe('conflict');
  expect(await readLocalState(agentWc(), 'upstream')).toBe(upstream);
  expect(upstream).not.toBe(tip);

  await git(['checkout', '-q', '--', issueFile(x)], { cwd: agentWc() });
  await syncNow(agent(), deps());

  expect(await readLocalState(agentWc(), 'upstream')).toBe(tip);
});

test('a hand edit on an incoming path stops a replaying round untouched', async () => {
  const x = await sharedIssue('X');
  const path = issueFile(x);
  const edited = `${await readFile(join(agentWc(), path), 'utf8')}\nvon Hand\n`;
  await writeFile(join(agentWc(), path), edited);
  await create(agent(), 'Z');
  await writeOp(spw(), setTitle(x, 'X', 'X2'));
  await pushSpw();
  const headBefore = await revParse(agentWc(), 'HEAD');

  const err = await catchErrAsync(() => syncNow(agent(), deps()));

  expect(err).toMatchObject({
    code: 'conflict',
    message: `Ungesicherte Änderungen an ${path} verhindern den Sync`,
  });
  expect(await revParse(agentWc(), 'HEAD')).toBe(headBefore);
  expect(await readFile(join(agentWc(), path), 'utf8')).toBe(edited);
  expect(await statusShort(agentWc())).toEqual([` M ${path}`]);
  expect(await listConflicts(agentWc())).toEqual([]);
  expect((await readSyncState(agentWc())).last_error?.paths).toEqual([path]);
});

test('a push rejected by a faster client retries after replay', async () => {
  await create(spw(), 'A');
  await create(agent(), 'B');
  let agentPushed: string | undefined;

  const r = await syncNow(
    spw(),
    deps({
      hooks: {
        beforePush: async (round) => {
          if (round === 1) agentPushed = (await syncNow(agent(), deps())).pushed;
        },
      },
    }),
  );

  expect(r).toMatchObject({ rounds: 2, replayed: 1, fetched: 1 });
  expect(sleeps).toEqual([200]);
  const head = await revParse(t.spw.root, 'HEAD');
  expect(r.pushed).toBe(head);
  expect(await revParse(t.spw.root, 'HEAD^')).toBe(agentPushed);
  expect(await remoteHead()).toBe(head);
});

test('five rejected pushes end with sync', async () => {
  await create(spw(), 'A');
  let n = 0;

  const err = await catchErrAsync(() =>
    syncNow(
      spw(),
      deps({
        hooks: {
          beforePush: async () => {
            await create(agent(), `B${++n}`);
            await syncNow(agent(), deps({ sleep: async () => {} }));
          },
        },
      }),
    ),
  );

  expect(err).toMatchObject({ code: 'sync', message: 'Push nach 5 Runden abgelehnt' });
  expect(sleeps).toEqual([200, 400, 800, 1600]);
  expect(n).toBe(5);
  expect((await readSyncState(t.spw.root)).last_error).toMatchObject({
    code: 'sync',
    message: 'Push nach 5 Runden abgelehnt',
  });
});

test('an unreachable remote fails with sync and keeps local writes', async () => {
  await create(agent(), 'B1');
  const head = await revParse(agentWc(), 'HEAD');
  await git(['remote', 'set-url', 'origin', join(t.remote, 'gone.git')], { cwd: agentWc() });

  const err = await catchErrAsync(() => syncNow(agent(), deps()));

  expect(err.code).toBe('sync');
  expect(err.message).toMatch(/^Fetch von origin fehlgeschlagen: /);
  expect(await revParse(agentWc(), 'HEAD')).toBe(head);
  expect((await readSyncState(agentWc())).last_error).toMatchObject({
    code: 'sync',
    at: '2026-11-20T08:00:00Z',
  });

  await create(agent(), 'B2');
  await git(['remote', 'set-url', 'origin', t.remote], { cwd: agentWc() });
  const r = await syncNow(agent(), deps());

  expect(r.pushed).toBe(await revParse(agentWc(), 'HEAD'));
  expect(await count(t.remote, 'main')).toBe(await count(agentWc(), 'HEAD'));
  const state = await readSyncState(agentWc());
  expect(state.last_error).toBeUndefined();
  expect(state.last_success).toBe('2026-11-20T08:00:00Z');
});

describe('a hanging push', () => {
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  let stray: number | undefined;
  afterEach(() => {
    vi.useRealTimers();
    if (stray !== undefined && alive(stray)) process.kill(stray, 'SIGKILL');
    stray = undefined;
  });

  test('a push that runs into the timeout fails with sync and kills the remote side', async () => {
    await create(agent(), 'B');
    const head = await revParse(agentWc(), 'HEAD');
    const dir = await tempDir();
    const line = lifeline(dir);
    const hang = join(dir, 'receive-pack');
    // Statt git-receive-pack: PID in die FIFO, die offen bleibt, und warten, ohne je zu antworten.
    await writeFile(hang, `#!/bin/sh\nexec 3>'${line.path}'\necho $$ >&3\nexec sleep 300\n`);
    await chmod(hang, 0o755);
    await git(['config', 'remote.origin.receivepack', hang], { cwd: agentWc() });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    let pushing: () => void = () => {};
    const atPush = new Promise<void>((resolve) => {
      pushing = resolve;
    });
    const running = catchErrAsync(() =>
      syncNow(agent(), deps({ hooks: { beforePush: async () => pushing() } })),
    );
    // Erst der Hook sagt, dass der Push beginnt; danach nur noch das Starten des Skripts abwarten.
    // Endet die Runde vorher, scheitert der Test hier statt am Timeout.
    expect(
      await Promise.race([atPush.then(() => 'push'), running.then(() => 'vorher zu Ende')]),
    ).toBe('push');
    const pid = await line.pid;
    expect(pid).toBeGreaterThan(0);
    stray = pid;
    // Die Frist des Push ist der einzige offene Timer; ohne sie hinge die Runde.
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(120_000);
    const err = await running;

    expect(err.code).toBe('sync');
    expect(err.message).toBe(
      'Push nach origin fehlgeschlagen: git push: Zeitüberschreitung nach 120000 ms',
    );
    expect(sleeps).toEqual([]);
    expect(await revParse(agentWc(), 'HEAD')).toBe(head);
    vi.useRealTimers();
    // Das Dateiende der FIFO: Der Prozess, der sie offen hielt, ist beendet.
    await line.gone;
  });
});

test('a failed push keeps the replayed commits for the next round', async () => {
  await create(spw(), 'A');
  await pushSpw();
  const tip = await revParse(t.spw.root, 'HEAD');
  await create(agent(), 'B');
  const hook = join(t.remote, 'hooks', 'pre-receive');
  await writeFile(hook, '#!/bin/sh\necho abgelehnt >&2\nexit 1\n');
  await chmod(hook, 0o755);

  const err = await catchErrAsync(() => syncNow(agent(), deps()));

  expect(err.code).toBe('sync');
  expect(err.message).toMatch(/^Push nach origin fehlgeschlagen: /);
  expect(sleeps).toEqual([]);
  const replayed = await revParse(agentWc(), 'HEAD');
  expect(await revParse(agentWc(), 'HEAD^')).toBe(tip);
  expect(await statusShort(agentWc())).toEqual([]);
  expect(await readLocalState(agentWc(), 'upstream')).toBe(tip);

  await rm(hook);
  const r = await syncNow(agent(), deps());

  expect(r).toMatchObject({ fetched: 0, replayed: 0, pushed: replayed });
  expect(await remoteHead()).toBe(replayed);
});

test('a force-pushed remote is refused', async () => {
  await create(spw(), 'A');
  await pushSpw();
  await syncNow(agent(), deps());
  const upstream = await readLocalState(agentWc(), 'upstream');
  await git(['reset', '-q', '--hard', 'HEAD~1'], { cwd: t.spw.root });
  await create(spw(), 'A2');
  await git(['push', '-q', '-f', 'origin', 'main'], { cwd: t.spw.root });
  await create(agent(), 'B');
  const head = await revParse(agentWc(), 'HEAD');

  const err = await catchErrAsync(() => syncNow(agent(), deps()));

  expect(err.code).toBe('verify');
  expect(EXIT_CODES[err.code]).toBe(5);
  expect(await readLocalState(agentWc(), 'upstream')).toBe(upstream);
  expect(await revParse(agentWc(), 'HEAD')).toBe(head);
  expect((await readSyncState(agentWc())).last_error?.code).toBe('verify');
});

test('a remote with a foreign root commit is refused', async () => {
  const other = await testBacklog({ remote: true });
  await git(['push', '-q', '-f', other.remote as string, 'main'], { cwd: other.root });
  await git(['remote', 'set-url', 'origin', other.remote as string], { cwd: agentWc() });
  const head = await revParse(agentWc(), 'HEAD');

  const err = await catchErrAsync(() => syncNow(agent(), deps()));

  expect(err.code).toBe('verify');
  expect(await revParse(agentWc(), 'HEAD')).toBe(head);
});

/** Ein gültiger Admin-Commit von spw setzt `verify` in der Backlog-Config. */
async function setVerify(mode: 'warn' | 'off'): Promise<void> {
  const config = await readFile(join(t.spw.root, BACKLOG_CONFIG), 'utf8');
  await executeWrite(spw(), {
    kind: 'manual',
    subject: `verify: ${mode}`,
    changes: [
      {
        path: BACKLOG_CONFIG,
        content: config.replace(/\n}\n$/, `,\n  "verify": "${mode}"\n}\n`),
      },
    ],
  });
}

describe('invalid incoming commits', () => {
  test('an invalid incoming commit in warn mode is reported and taken', async () => {
    await setVerify('warn');
    await pushSpw();
    await syncNow(agent(), deps());
    const clean = await readLocalState(agentWc(), 'clean');
    const bad = await rawCommit(t.spw.root, {
      files: { 'notes.md': 'x\n' },
      actor: 'spw',
      op: 'manual',
    });
    await pushSpw();

    const r = await syncNow(agent(), deps());

    expect(r.notices).toEqual([`${bad.slice(0, 7)}: unsigniert`]);
    expect(await revParse(agentWc(), 'HEAD')).toBe(bad);
    expect(await readLocalState(agentWc(), 'upstream')).toBe(bad);
    expect(await readLocalState(agentWc(), 'clean')).toBe(clean);
  });

  test('warn mode reports an invalid incoming commit once', async () => {
    await setVerify('warn');
    await pushSpw();
    await syncNow(agent(), deps());
    const bad = await rawCommit(t.spw.root, {
      files: { 'notes.md': 'x\n' },
      actor: 'spw',
      op: 'manual',
    });
    await pushSpw();

    const first = await syncNow(agent(), deps());
    await create(spw(), 'Danach');
    await pushSpw();
    const second = await syncNow(agent(), deps());
    const third = await syncNow(agent(), deps());

    expect(first.notices).toEqual([`${bad.slice(0, 7)}: unsigniert`]);
    expect(second).toMatchObject({ fetched: 1, notices: [] });
    expect(third.notices).toEqual([]);
    expect(await revParse(agentWc(), 'HEAD')).toBe(await remoteHead());
    // Gemerkt sind nur die ungültigen Commits, die noch im geprüften Bereich liegen.
    expect(await readLocalState(agentWc(), 'warned')).toBe(bad);

    await quarantineCommit(spw(), { sha: bad, decision: 'accepted', reason: 'harmlos' });
    await pushSpw();
    await syncNow(agent(), deps());
    expect(await readLocalState(agentWc(), 'warned')).toBeUndefined();
  });

  test('a warning is remembered only after the round succeeded', async () => {
    await setVerify('warn');
    await pushSpw();
    await syncNow(agent(), deps());
    const bad = await rawCommit(t.spw.root, {
      files: { 'notes.md': 'x\n' },
      actor: 'spw',
      op: 'manual',
    });
    await pushSpw();
    const path = join(agentWc(), 'notes.md');
    const hooks = { afterFetch: () => writeFile(path, 'von Hand\n') };

    const err = await catchErrAsync(() => syncNow(agent(), deps({ hooks })));
    expect(err.code).toBe('conflict');
    expect(await readLocalState(agentWc(), 'warned')).toBeUndefined();

    await rm(path);
    const r = await syncNow(agent(), deps());
    expect(r.notices).toEqual([`${bad.slice(0, 7)}: unsigniert`]);
  });

  test('in off mode an invalid incoming commit is taken silently', async () => {
    await setVerify('off');
    await pushSpw();
    await syncNow(agent(), deps());
    const bad = await rawCommit(t.spw.root, { files: { 'notes.md': 'x\n' } });
    await pushSpw();

    const r = await syncNow(agent(), deps());

    expect(r.notices).toEqual([]);
    expect(await revParse(agentWc(), 'HEAD')).toBe(bad);
  });

  test('in strict mode an invalid incoming commit stops the round', async () => {
    const before = await revParse(agentWc(), 'HEAD');
    const upstream = await readLocalState(agentWc(), 'upstream');
    await rawCommit(t.spw.root, { files: { 'notes.md': 'x\n' }, actor: 'spw', op: 'manual' });
    await pushSpw();

    const err = await catchErrAsync(() => syncNow(agent(), deps()));

    expect(err.code).toBe('verify');
    expect(await revParse(agentWc(), 'HEAD')).toBe(before);
    expect(await readLocalState(agentWc(), 'upstream')).toBe(upstream);
  });
});

describe('a replay verify would reject', () => {
  /** Lokaler Commit des Agenten, dann eine Änderung von spw auf dem Remote; liefert HEAD und `tip`. */
  async function diverge(remoteChange: () => Promise<unknown>) {
    await create(agent(), 'B');
    const head = await revParse(agentWc(), 'HEAD');
    await remoteChange();
    await pushSpw();
    return { head, tip: await remoteHead() };
  }

  async function expectUntouched(err: BackeError, head: string, tip: string) {
    expect(err.code).toBe('verify');
    expect(err.hint).toContain('identities.acme.claude-1.key');
    expect(await revParse(agentWc(), 'HEAD')).toBe(head);
    expect(await remoteHead()).toBe(tip);
    expect(await listConflicts(agentWc())).toEqual([]);
    expect(await statusShort(agentWc())).toEqual([]);
    expect((await readSyncState(agentWc())).last_error?.code).toBe('verify');
  }

  test('a key revoked on the remote stops the round before anything changes', async () => {
    const claude = await testKey('claude-1');
    const { head, tip } = await diverge(() =>
      revokeKey(spw(), 'claude-1', sshFingerprint(claude.line)),
    );

    const err = await catchErrAsync(() => syncNow(agent(), deps()));

    await expectUntouched(err, head, tip);
    expect(err.message).toContain('widerrufen');
  });

  test('a user removed on the remote stops the round before anything changes', async () => {
    const { head, tip } = await diverge(() => removeUser(spw(), 'claude-1'));

    const err = await catchErrAsync(() => syncNow(agent(), deps()));

    await expectUntouched(err, head, tip);
    expect(err.message).toContain('claude-1 ist im Stand von');
  });

  test('a configured key that is not one of the identity stops the round', async () => {
    const { head, tip } = await diverge(() => create(spw(), 'A'));
    await setIdentity(t.agent.host.homes, 'acme', 'claude-1', (await testKey('other')).priv);
    const other = await t.agent.host.context();

    const err = await catchErrAsync(() => syncNow(other, deps()));

    await expectUntouched(err, head, tip);
    expect(err.message).toContain('gehört nicht zu claude-1');
  });

  test('a replay onto a frozen state that changes a tainted path stops the round', async () => {
    await setVerify('warn');
    const x = await sharedIssue('X');
    const path = issueFile(x);
    const text = await readFile(join(t.spw.root, path), 'utf8');
    await rawCommit(t.spw.root, { files: { [path]: `${text}Fremd.\n` }, actor: 'spw' });
    await pushSpw();
    const tip = await remoteHead();
    await writeOp(agent(), setTitle(x, 'X', 'Lokal'));
    const head = await revParse(agentWc(), 'HEAD');

    const err = await catchErrAsync(() => syncNow(agent(), deps()));

    await expectUntouched(err, head, tip);
    expect(err.message).toContain('baut auf ungültigem Commit');
  });
});

test('a round first recovers the journal of a crashed write', async () => {
  const b = await create(agent(), 'B');
  // Absturz nach dem Ref-Update, bevor das Journal entfernt war.
  const journal = join(await stateDir(agentWc()), 'write.journal');
  await writeFile(
    journal,
    JSON.stringify({ head: await revParse(agentWc(), 'HEAD^'), paths: [issueFile(b)] }),
  );
  await create(spw(), 'A');
  await pushSpw();

  const r = await syncNow(agent(), deps());

  expect(r.replayed).toBe(1);
  expect(await exists(journal)).toBe(false);
  await create(agent(), 'C');
  expect(await statusShort(agentWc())).toEqual([]);
});

describe('a foreground round waits for sync.lock', () => {
  let offset: number;

  beforeEach(async () => {
    offset = 0;
    const now = Date.now.bind(Date);
    vi.spyOn(Date, 'now').mockImplementation(() => now() + offset);
    await writeFile(
      await syncFile(agentWc(), 'sync.lock'),
      `${process.pid}\n${new Date().toISOString()}\n`,
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Jede Prüfung des Halters rückt die Uhr um `step` ms vor; tot ist er ab `aliveFor` ms. */
  const holder = (step: number, aliveFor = Number.POSITIVE_INFINITY) => ({
    retryMs: 1,
    isAlive: () => {
      offset += step;
      return offset < aliveFor;
    },
  });

  test('a holder busy for minutes is waited for', async () => {
    await create(agent(), 'B');

    const r = await syncNow(agent(), deps({ lock: holder(60_000, 240_000) }));

    expect(offset).toBeGreaterThanOrEqual(240_000);
    expect(r.pushed).toBe(await remoteHead());
  });

  test('after five minutes the round gives up with conflict', async () => {
    const err = await catchErrAsync(() => syncNow(agent(), deps({ lock: holder(100_000) })));

    expect(err.code).toBe('conflict');
    expect(offset).toBe(300_000);
  });

  test('injected lock options still win', async () => {
    const err = await catchErrAsync(() =>
      syncNow(agent(), deps({ lock: { ...holder(1_000), timeoutMs: 2_000 } })),
    );

    expect(err.code).toBe('conflict');
    expect(offset).toBe(2_000);
  });
});

describe('several identities write on one host', () => {
  /** claude-1 schreibt auch auf dem Host von spw, mit seinem Key; liefert seinen Kontext dort. */
  async function claudeOnSpwHost(): Promise<ResolvedContext> {
    await setIdentity(t.spw.homes, 'acme', 'claude-1', agent().user.key as string);
    return t.spw.context({ as: 'claude-1', backlog: 'acme' });
  }

  /** Ein Commit des Agent-Hosts landet zuerst auf dem Remote. */
  async function foreignPush(): Promise<void> {
    await create(agent(), 'fremd');
    await syncNow(agent(), deps());
  }

  const authorOf = async (sha: string) =>
    (await git(['log', '-1', '--format=%an <%ae>', sha], { cwd: t.spw.root })).stdout.trim();

  test('a replay after a foreign push re-signs each local commit with the key of its author', async () => {
    const asClaude = await claudeOnSpwHost();
    await create(spw(), 'von spw');
    await create(asClaude, 'von claude');
    await foreignPush();
    const foreign = await remoteHead();

    const r = await syncNow(await t.spw.context(), deps());

    const head = await revParse(t.spw.root, 'HEAD');
    expect(r).toMatchObject({ fetched: 1, replayed: 2, conflicts: [], pushed: head });
    expect(await revParse(t.spw.root, 'HEAD~2')).toBe(foreign);
    expect((await logTrailers(t.spw.root)).slice(0, 2).map((c) => c.actor)).toEqual([
      'claude-1',
      'spw',
    ]);
    expect([await authorOf('HEAD'), await authorOf('HEAD~1')]).toEqual([
      'Claude <claude-1@backe.invalid>',
      'spw <spw@backe.invalid>',
    ]);
    expect((await verifyRange(t.spw.root)).invalid).toEqual([]);
    expect(await statusShort(t.spw.root)).toEqual([]);
  });

  test('a local author without key on this host stops the round; nothing is lost', async () => {
    const asClaude = await claudeOnSpwHost();
    const id = await create(asClaude, 'von claude');
    await foreignPush();
    const head = await revParse(t.spw.root, 'HEAD');
    const remote = await remoteHead();
    // Die Config dieses Hosts kennt den Key von claude-1 nicht mehr.
    const ctx = await t.spw.context();
    const withoutKey = {
      ...ctx,
      userConfig: {
        ...ctx.userConfig,
        identities: { acme: { spw: { key: t.spw.key.priv } } },
      },
    };

    const err = await catchErrAsync(() => syncNow(withoutKey, deps()));

    expect(err.code).toBe('usage');
    expect(err.message).toBe(
      'Lokale Commits von »claude-1« brauchen zum Neusignieren dessen Key auf diesem Host',
    );
    expect(err.hint).toContain('identities.acme.claude-1.key');
    expect(await revParse(t.spw.root, 'HEAD')).toBe(head);
    expect(await remoteHead()).toBe(remote);
    expect(existsSync(join(t.spw.root, issueFile(id)))).toBe(true);
    expect(await statusShort(t.spw.root)).toEqual([]);

    // Mit dem Key geht die nächste Runde durch.
    expect(await syncNow(ctx, deps())).toMatchObject({ replayed: 1, conflicts: [] });
    expect((await verifyRange(t.spw.root)).invalid).toEqual([]);
  });
});

test('a foreign local commit blocks the sync', async () => {
  const bad = await rawCommit(agentWc(), { files: { 'notes.md': 'x\n' } });

  const err = await catchErrAsync(() => syncNow(agent(), deps()));

  expect(err).toMatchObject({
    code: 'verify',
    message: `Lokaler Commit ${bad.slice(0, 7)} ist nicht von backe signiert`,
  });
  expect(await remoteHead()).not.toBe(bad);
});

test('a manual text conflict stops the round and records the commit', async () => {
  const notes = (text: string) => ({ path: 'notes.md', content: text });
  await executeWrite(spw(), { kind: 'manual', subject: 'notes', changes: [notes('a\n')] });
  await pushSpw();
  await syncNow(agent(), deps());
  await executeWrite(spw(), { kind: 'manual', subject: 'remote', changes: [notes('remote\n')] });
  await pushSpw();
  await executeWrite(agent(), { kind: 'manual', subject: 'lokal', changes: [notes('lokal\n')] });
  const head = await revParse(agentWc(), 'HEAD');

  const err = await catchErrAsync(() => syncNow(agent(), deps()));

  expect(err.code).toBe('conflict');
  expect(await revParse(agentWc(), 'HEAD')).toBe(head);
  expect((await readSyncState(agentWc())).last_error).toMatchObject({
    code: 'conflict',
    commit: head,
    paths: ['notes.md'],
  });
});

test('a violated unit goes to the conflict store and the rest is pushed', async () => {
  const x = await sharedIssue('X');
  await writeOp(spw(), setTitle(x, 'X', 'Remote'));
  await pushSpw();
  await writeOp(agent(), setTitle(x, 'X', 'Lokal'));
  await create(agent(), 'B');

  const r = await syncNow(agent(), deps({ randomBytes: (n) => new Uint8Array(n).fill(1) }));

  const stored = await listConflicts(agentWc());
  expect(r.conflicts).toEqual(stored.map((e) => e.id));
  expect(r.conflicts).toEqual(['20261120T080000Z-010101']);
  expect(r).toMatchObject({ replayed: 1, pushed: await revParse(agentWc(), 'HEAD') });
});

test('the claim unit lost in replay comes back as claimLost', async () => {
  const x = await sharedIssue('X');
  await writeOp(spw(), { op: 'issue.claim', id: x });
  await pushSpw();
  await writeOp(agent(), { op: 'issue.claim', id: x });
  const claimSha = await revParse(agentWc(), 'HEAD');

  const r = await syncNow(agent(), deps(), { claimSha });

  expect(r.claimLost?.id).toBe(x);
  expect(r.claimLost?.error.code).toBe('conflict');
  expect(r.pushed).toBeUndefined();
  expect(await revParse(agentWc(), 'HEAD')).toBe(await remoteHead());
});

test('an unpushed claim lost in a plain round is dropped with a notice', async () => {
  const x = await sharedIssue('X');
  await writeOp(spw(), { op: 'issue.claim', id: x });
  await pushSpw();
  await writeOp(agent(), { op: 'issue.claim', id: x });

  const r = await syncNow(agent(), deps());

  expect(r.conflicts).toEqual([]);
  expect(r.claimLost).toBeUndefined();
  expect(r.notices).toEqual([`Claim ${x} verloren: ${x} ist nicht claimbar (State in_progress)`]);
  expect(await listConflicts(agentWc())).toEqual([]);
  expect(await revParse(agentWc(), 'HEAD')).toBe(await remoteHead());
});

test('a claim after a shelved unit on the same issue is no follower', async () => {
  const x = await sharedIssue('X');
  await writeOp(spw(), setTitle(x, 'X', 'Remote'));
  await pushSpw();
  await writeOp(agent(), setTitle(x, 'X', 'Lokal'));
  await writeOp(agent(), { op: 'issue.claim', id: x });

  const r = await syncNow(agent(), deps());

  const [entry] = await listConflicts(agentWc());
  expect(entry?.units.map((u) => u.ops[0]?.op)).toEqual(['issue.edit']);
  expect(r).toMatchObject({ replayed: 1, pushed: await remoteHead() });
});

test('a claim re-signed in rejected rounds is still recognised when it is lost', async () => {
  const x = await sharedIssue('X');
  await create(spw(), 'Y');
  await pushSpw();
  await writeOp(agent(), { op: 'issue.claim', id: x });
  const claimSha = await revParse(agentWc(), 'HEAD');

  const r = await syncNow(
    agent(),
    deps({
      hooks: {
        beforePush: async (round) => {
          if (round === 1) await create(spw(), 'Y2');
          if (round === 2) await writeOp(spw(), { op: 'issue.claim', id: x });
          if (round <= 2) await pushSpw();
        },
      },
    }),
    { claimSha },
  );

  expect(r).toMatchObject({ rounds: 3, conflicts: [], pushed: undefined, replayed: 0 });
  expect(r.claimLost?.id).toBe(x);
  expect(sleeps).toEqual([200, 400]);
  expect(await listConflicts(agentWc())).toEqual([]);
  expect(await revParse(agentWc(), 'HEAD')).toBe(await remoteHead());
});

test('an empty remote takes a history of several identities', async () => {
  await create(agent(), 'B');
  await syncNow(agent(), deps());
  await syncNow(spw(), deps());
  await create(spw(), 'A');
  const fresh = join(t.remote, '..', 'fresh.git');
  await git(['init', '--bare', '-q', '-b', 'main', fresh], { cwd: t.remote });
  await git(['remote', 'set-url', 'origin', fresh], { cwd: t.spw.root });

  const r = await syncNow(spw(), deps());

  expect(r.pushed).toBe(await revParse(t.spw.root, 'HEAD'));
  expect(await revParse(fresh, 'refs/heads/main')).toBe(r.pushed);
});

test('an empty remote branch gets HEAD pushed', async () => {
  const fresh = join(t.remote, '..', 'fresh.git');
  await git(['init', '--bare', '-q', '-b', 'main', fresh], { cwd: t.remote });
  await git(['remote', 'set-url', 'origin', fresh], { cwd: t.spw.root });
  await create(spw(), 'A');

  const r = await syncNow(spw(), deps());

  expect(r).toMatchObject({ fetched: 0, pushed: await revParse(t.spw.root, 'HEAD') });
  expect(await revParse(fresh, 'refs/heads/main')).toBe(r.pushed);
});

test('a working copy without remote skips', async () => {
  const solo = await testBacklog();
  expect(await syncNow(await solo.context(), deps())).toMatchObject({
    skipped: 'no_remote',
    rounds: 0,
  });
  expect(await readSyncState(solo.root)).toEqual({});
  // Ohne Runde bleibt ein Claim-Commit, wo er war.
  expect(await syncHeld(await solo.context(), deps(), { claimSha: 'c'.repeat(40) })).toMatchObject({
    skipped: 'no_remote',
    claimSha: 'c'.repeat(40),
  });
});

test('hooks see each round', async () => {
  const seen: string[] = [];
  await create(agent(), 'B');
  await syncNow(
    agent(),
    deps({
      hooks: {
        afterFetch: async (round) => {
          seen.push(`fetch ${round}`);
        },
        beforePush: async (round) => {
          seen.push(`push ${round}`);
        },
        afterRound: async () => {
          seen.push('round');
        },
      },
    }),
  );
  expect(seen).toEqual(['fetch 1', 'push 1', 'round']);
});

test('syncRemote names the url of a git remote', async () => {
  expect(await syncRemote(agentWc(), 'origin')).toBe(t.remote);
  expect(await syncRemote(agentWc(), 'upstream')).toBeUndefined();
});

test('effectiveMode prefers the user config', async () => {
  const text = await readFile(join(t.spw.root, BACKLOG_CONFIG), 'utf8');
  const config = BacklogConfigSchema.parse(readJsonc(text, BACKLOG_CONFIG));
  expect(effectiveMode(spw(), config)).toBe('auto');
  expect(effectiveMode(spw(), { ...config, sync: { ...config.sync, mode: 'manual' } })).toBe(
    'manual',
  );
  const ctx: ResolvedContext = {
    ...spw(),
    userConfig: {
      ...spw().userConfig,
      backlogs: { acme: { ...spw().userConfig.backlogs?.acme, sync: { mode: 'manual' } } },
    },
  };
  expect(effectiveMode(ctx, config)).toBe('manual');
});

describe('the incoming check after an own push', () => {
  /**
   * Die Commits je Signaturprüfung über git, die eine Runde des Agents startet, wie in einem
   * frischen Prozess; scheitert die Runde, steht ihr Fehler daneben.
   */
  async function checkedRound(): Promise<{ checks: string[][]; error?: BackeError }> {
    clearGitCache();
    const calls = vi.mocked(git).mock.calls;
    const before = calls.length;
    const error = await syncNow(agent(), deps()).then(
      () => undefined,
      (err: BackeError) => err,
    );
    const checks = calls
      .slice(before)
      .filter(([args]) => args.includes('log') && args.includes('--stdin'))
      .map(([, opts]) =>
        String(opts?.input ?? '')
          .trim()
          .split('\n'),
      );
    return error === undefined ? { checks } : { checks, error };
  }

  /** Der Agent schreibt zwei Issues und pusht sie; danach liegt sein `written` auf dem Remote. */
  async function pushOwn(): Promise<string> {
    await create(agent(), 'B1');
    await create(agent(), 'B2');
    await syncNow(agent(), deps());
    return revParse(agentWc(), 'HEAD');
  }

  test('a round after the own push checks no signature with git and records the state', async () => {
    const head = await pushOwn();

    expect(await checkedRound()).toEqual({ checks: [] });
    for (const name of ['upstream', 'verified', 'clean'] as const) {
      expect(await readLocalState(agentWc(), name)).toBe(head);
    }
  });

  test('a round after a pushed part of the written chain checks no signature with git', async () => {
    await pushOwn();
    await create(agent(), 'B3');
    const head = await revParse(agentWc(), 'HEAD');

    expect(await checkedRound()).toEqual({ checks: [] });
    expect(await remoteHead()).toBe(head);
    expect(await readLocalState(agentWc(), 'clean')).not.toBe(head);
    expect(await checkedRound()).toEqual({ checks: [] });
    expect(await readLocalState(agentWc(), 'clean')).toBe(head);
  });

  test('a foreign valid commit after the own push is the only one checked', async () => {
    await pushOwn();
    await syncNow(spw(), deps());
    await create(spw(), 'C');
    await pushSpw();
    const foreign = await revParse(t.spw.root, 'HEAD');

    expect(await checkedRound()).toEqual({ checks: [[foreign]] });
    expect(await readLocalState(agentWc(), 'clean')).toBe(foreign);
  });

  test('a foreign invalid commit after the own push stops the round', async () => {
    const head = await pushOwn();
    await syncNow(spw(), deps());
    // Signiert mit einem Key, der zu keinem User gehört: Nur die Prüfung über git erkennt das.
    const bad = await rawCommit(t.spw.root, {
      files: { 'notes.md': 'x\n' },
      key: await testKey('mallory'),
      actor: 'spw',
      op: 'manual',
    });
    await pushSpw();
    const clean = await readLocalState(agentWc(), 'clean');

    const { checks, error } = await checkedRound();

    // Danach liest der Modus den Stand vor dem ungültigen Commit, mit einem Gang ab dem Anker.
    expect(checks[0]).toEqual([bad]);
    expect(error?.code).toBe('verify');
    expect(await revParse(agentWc(), 'HEAD')).toBe(head);
    expect(await readLocalState(agentWc(), 'clean')).toBe(clean);
  });

  test('a remote reset onto an older commit of the own chain is refused', async () => {
    const head = await pushOwn();
    await git(['push', '-q', '-f', 'origin', `${head}~1:refs/heads/main`], { cwd: agentWc() });

    const { checks, error } = await checkedRound();

    expect(checks).toEqual([]);
    expect(error?.code).toBe('verify');
    expect(await revParse(agentWc(), 'HEAD')).toBe(head);
  });

  test('replayed commits are no longer in the chain and are checked once by git', async () => {
    await create(spw(), 'A');
    await pushSpw();
    await create(agent(), 'B');
    await syncNow(agent(), deps());
    const head = await revParse(agentWc(), 'HEAD');

    expect(await checkedRound()).toEqual({ checks: [[head]] });
    expect(await checkedRound()).toEqual({ checks: [] });
  });
});

test('a round with nothing to do changes nothing', async () => {
  await syncNow(agent(), deps());
  const head = await revParse(agentWc(), 'HEAD');

  const r = await syncNow(agent(), deps());

  expect(r).toMatchObject({ fetched: 0, replayed: 0, pushed: undefined, rounds: 1 });
  expect(await revParse(agentWc(), 'HEAD')).toBe(head);
});

test('without upstream the incoming state only has to descend from the anchor', async () => {
  await clearLocalState(agentWc(), 'upstream');
  await create(spw(), 'A');
  await pushSpw();

  await syncNow(agent(), deps());

  expect(await readLocalState(agentWc(), 'upstream')).toBe(await revParse(t.spw.root, 'HEAD'));
});

test('without upstream a rewritten remote must still descend from the last known remote state', async () => {
  const before = await revParse(t.spw.root, 'HEAD');
  await sharedIssue('X');
  await clearLocalState(agentWc(), 'upstream');
  await git(['reset', '-q', '--hard', before], { cwd: t.spw.root });
  await create(spw(), 'Y');
  await git(['push', '-q', '-f', 'origin', 'main'], { cwd: t.spw.root });
  const head = await revParse(agentWc(), 'HEAD');

  const err = await catchErrAsync(() => syncNow(agent(), deps()));

  expect(err.code).toBe('verify');
  expect(err.message).toContain('kein Nachfahre des zuletzt verifizierten Stands');
  expect(await revParse(agentWc(), 'HEAD')).toBe(head);
});

test('a host without working copy clones it first', async () => {
  const key = await testKey('claude-2');
  await writeOp(spw(), {
    op: 'user.add',
    handle: 'claude-2',
    name: 'Claude 2',
    kind: 'agent',
    operator: 'spw',
    keys: [key.line],
  });
  await syncNow(spw(), deps());
  const host = await otherHost(t.spw, 'claude-2', key.priv);

  const r = await syncNow(await host.context(), deps());

  expect(r).toMatchObject({ fetched: 0, pushed: undefined, rounds: 1 });
  expect(await revParse(managedClonePath(host.homes, 'acme'), 'HEAD')).toBe(await remoteHead());
});

test('an id collision in the replay is reported as a notice', async () => {
  await executeWrite(
    spw(),
    { kind: 'op', op: { op: 'issue.create', title: 'remote' } },
    { randomBytes: seqBytes() },
  );
  await pushSpw();
  const mine = await executeWrite(
    agent(),
    { kind: 'op', op: { op: 'issue.create', title: 'lokal' } },
    { randomBytes: seqBytes() },
  );
  const id = (mine.recorded[0] as { id: string }).id;

  const r = await syncNow(agent(), deps({ randomBytes: seqBytes(100) }));

  expect(r.notices).toEqual([
    expect.stringMatching(new RegExp(`^ID-Kollision: ${id} heißt jetzt `)),
  ]);
  expect(r.pushed).toBe(await remoteHead());
});

test('a manual text conflict can be resolved by the resolver', async () => {
  const notes = (text: string) => ({ path: 'notes.md', content: text });
  await executeWrite(spw(), { kind: 'manual', subject: 'notes', changes: [notes('a\n')] });
  await pushSpw();
  await syncNow(agent(), deps());
  await executeWrite(spw(), { kind: 'manual', subject: 'remote', changes: [notes('remote\n')] });
  await pushSpw();
  await executeWrite(agent(), { kind: 'manual', subject: 'lokal', changes: [notes('lokal\n')] });

  const r = await syncNow(agent(), deps({ resolveManual: async () => ({ kind: 'local' }) }));

  expect(r).toMatchObject({ replayed: 1, pushed: await remoteHead() });
  expect(await readFile(join(agentWc(), 'notes.md'), 'utf8')).toBe('lokal\n');
});

test('SIGINT during the local section is raised once after the write lock is free', async () => {
  const notes = (text: string) => ({ path: 'notes.md', content: text });
  await executeWrite(spw(), { kind: 'manual', subject: 'notes', changes: [notes('a\n')] });
  await pushSpw();
  await syncNow(agent(), deps());
  await executeWrite(spw(), { kind: 'manual', subject: 'remote', changes: [notes('remote\n')] });
  await pushSpw();
  await executeWrite(agent(), { kind: 'manual', subject: 'lokal', changes: [notes('lokal\n')] });
  const lock = join(await stateDir(agentWc()), 'write.lock');
  const raised: { signal: string; locked: boolean }[] = [];
  const real = process.kill.bind(process);
  const kill = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    if (pid !== process.pid || signal !== 'SIGINT') return real(pid, signal);
    raised.push({ signal, locked: existsSync(lock) });
    return true;
  });
  try {
    const r = await syncNow(
      agent(),
      deps({
        // Läuft im Replay, also unter dem Write-Lock.
        resolveManual: async () => {
          expect(existsSync(lock)).toBe(true);
          process.emit('SIGINT');
          process.emit('SIGINT');
          expect(raised).toEqual([]);
          return { kind: 'local' };
        },
      }),
    );
    expect(r).toMatchObject({ replayed: 1, pushed: await remoteHead() });
  } finally {
    kill.mockRestore();
  }
  expect(raised).toEqual([{ signal: 'SIGINT', locked: false }]);
});

const lfs = (await git(['lfs', 'version'], { cwd: '/' }).then(
  () => true,
  () => false,
)) as boolean;

describe('with attachments.lfs', () => {
  /** spw schaltet attachments.lfs an; beide Seiten haben den Stand danach. */
  async function lfsOn(): Promise<void> {
    const config = await readFile(join(t.spw.root, BACKLOG_CONFIG), 'utf8');
    await executeWrite(spw(), {
      kind: 'manual',
      subject: 'lfs an',
      changes: [
        {
          path: BACKLOG_CONFIG,
          content: config.replace(/\n}\n$/, ',\n  "attachments": { "lfs": true }\n}\n'),
        },
      ],
    });
    await syncNow(spw(), deps());
    await syncNow(agent(), deps());
  }

  const attach = (ctx: ResolvedContext, id: string) =>
    writeOp(ctx, {
      op: 'attach.add',
      id,
      name: 'log',
      file: 'log.txt',
      content: Buffer.from('viele Bytes\n'),
    });

  test.skipIf(!lfs)('a round whose lfs objects are missing on the remote reports it', async () => {
    await lfsOn();
    const id = await create(spw(), 'mit Anhang');
    await attach(spw(), id);
    // Ohne pre-push-Hook kommt der Commit an, das LFS-Objekt nicht; der Agent fände es sonst über
    // die Alternates seines Clones bei spw.
    await git(['push', '-q', '--no-verify', 'origin', 'main'], { cwd: t.spw.root });
    await rm(join(t.spw.root, '.git', 'lfs', 'objects'), { recursive: true });

    const r = await syncNow(agent(), deps());

    expect(r.fetched).toBe(2);
    expect(r.notices).toEqual([expect.stringMatching(/^git lfs pull fehlgeschlagen: \S/)]);
    expect(await revParse(agentWc(), 'HEAD')).toBe(await remoteHead());
    // Der Anhang liegt als Pointer da (attach get erkennt ihn), die Arbeitskopie ist sauber.
    const stored = await readFile(join(agentWc(), attachmentsDir(id), 'log.txt'), 'utf8');
    expect(stored).toMatch(/^version https:\/\/git-lfs\.github\.com\/spec\/v1\n/);
    expect(await statusShort(agentWc())).toEqual([]);
  });

  // root ignoriert die Dateirechte, chmod 0o555 lässt den LFS-Push dann nicht scheitern.
  test.skipIf(!lfs || process.getuid?.() === 0)(
    'an lfs push that fails stops the round before the git push',
    async () => {
      await lfsOn();
      const id = await create(agent(), 'mit Anhang');
      await attach(agent(), id);
      const before = await remoteHead();
      const store = join(t.remote, 'lfs');
      await mkdir(store, { recursive: true });
      await chmod(store, 0o555);
      try {
        const err = await catchErrAsync(() => syncNow(agent(), deps()));
        expect(err.code).toBe('sync');
        expect(err.message).toMatch(/^LFS-Push nach origin fehlgeschlagen: \S/);
      } finally {
        await chmod(store, 0o755);
      }
      expect(await remoteHead()).toBe(before);
    },
  );

  test.skipIf(!lfs)('a round that brings lfs pulls the attachment content', async () => {
    const config = await readFile(join(t.spw.root, BACKLOG_CONFIG), 'utf8');
    await executeWrite(spw(), {
      kind: 'manual',
      subject: 'lfs an',
      changes: [
        {
          path: BACKLOG_CONFIG,
          content: config.replace(/\n}\n$/, ',\n  "attachments": { "lfs": true }\n}\n'),
        },
      ],
    });
    const id = await create(spw(), 'mit Anhang');
    const bytes = 'viele Bytes\n';
    await writeOp(spw(), {
      op: 'attach.add',
      id,
      name: 'log',
      file: 'log.txt',
      content: Buffer.from(bytes),
    });
    expect((await syncNow(spw(), deps())).pushed).toBe(await remoteHead());

    // Die Config der Arbeitskopie hat lfs noch aus; erst der Stand dieser Runde schaltet es an.
    const r = await syncNow(agent(), deps());

    expect(r.notices).toEqual([]);
    const path = `${attachmentsDir(id)}/log.txt`;
    expect(await readFile(join(agentWc(), path), 'utf8')).toBe(bytes);
    expect(await statusShort(agentWc())).toEqual([]);

    await create(agent(), 'B');
    expect((await syncNow(agent(), deps())).pushed).toBe(await remoteHead());
  });
});
