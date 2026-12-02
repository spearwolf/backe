/**
 * Die Sync-Runde (backe.md §2.16.2): `fetch`, Eingehendes prüfen, unter dem Write-Lock
 * Fast-Forward oder Replay der lokalen Commits und genau ein `git reset --keep`, dann `push`.
 * Netz läuft nie unter dem Write-Lock; bis zum `reset --keep` entstehen nur Git-Objekte, ein
 * Abbruch davor lässt Arbeitskopie und HEAD, wie sie waren.
 */
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { type LockOptions, withFileLock } from '../context/lock.ts';
import { identityKey, type ResolvedContext } from '../context/resolve.ts';
import { userConfigPath } from '../context/user-config.ts';
import { BackeError } from '../core/errors.ts';
import { sshFingerprint } from '../core/fingerprint.ts';
import type { BacklogConfig } from '../core/schemas.ts';
import { git, transportEnv } from '../git/exec.ts';
import { countCommits, isAncestor, readBlobs, resolveCommit, treeChanges } from '../git/history.ts';
import { clearLocalState, readLocalState, stateDir, writeLocalState } from '../git/local-state.ts';
import { assertOnBranch, dirtyPaths } from '../git/repo.ts';
import { readPublicKey } from '../git/ssh.ts';
import { openRepo } from '../git/store/profile.ts';
import { isValidName, resolveRef } from '../git/store/refs.ts';
import { parseEntityFile } from '../store/frontmatter.ts';
import { userFile } from '../store/layout.ts';
import { authorOf, isoNow } from './env.ts';
import { firstStderrLine } from './init.ts';
import { LFS_TIMEOUT_MS, lfsPull, requireLfs, SKIP_SMUDGE } from './lfs.ts';
import { type ManualResolver, readUnits, replayOnto, type Signing } from './replay.ts';
import { type SpawnFn, scheduleDeferred, syncRemote } from './schedule.ts';
import { raiseSignal, withDeferredSignals } from './signals.ts';
import { m } from './sync.messages.ts';
import {
  readSyncState,
  type SyncState,
  syncFile,
  writeConflicts,
  writeSyncState,
} from './sync-state.ts';
import { builtCommitReasons, verifyRange, writeCommitBasis } from './verify.ts';
import { activeFingerprints } from './verify-state.ts';
import { descentBase, ensureWorkingCopy, judgeReportOnce } from './working-copy.ts';
import { headConfig, recoverJournal, requireHeadConfig } from './write.ts';

/** Nur für Tests: Reihenfolge und Pausen zwischen den Schritten einer Runde. */
export type SyncHooks = {
  afterFetch?: (round: number) => Promise<void>;
  beforePush?: (round: number, sha: string) => Promise<void>;
  afterRound?: () => Promise<void>;
  /** Der Hintergrund-Sync hat `sync.dirty` zum letzten Mal geprüft und gibt gleich `sync.lock` frei. */
  beforeRelease?: () => Promise<void>;
  /** Der Hintergrund-Sync fand `sync.lock` gehalten und setzt gleich `sync.dirty`. */
  lockBusy?: () => Promise<void>;
};

type Env = ResolvedContext['env'];

export { effectiveMode, type SpawnFn, syncRemote } from './schedule.ts';

export type SyncDeps = {
  now?: () => Date;
  randomBytes?: (n: number) => Uint8Array;
  /** Wartet den Backoff zwischen zwei Runden ab. */
  sleep?: (ms: number) => Promise<void>;
  hooks?: SyncHooks;
  lock?: LockOptions;
  resolveManual?: ManualResolver;
  /** Startet den Hintergrund-Prozess (Default: detached `child_process.spawn`). */
  spawn?: SpawnFn;
};

export type SyncOutcome = {
  fetched: number;
  replayed: number;
  /** IDs der neu abgelegten Konflikt-Einträge. */
  conflicts: string[];
  pushed: string | undefined;
  rounds: number;
  skipped?: 'no_remote';
  notices: string[];
  claimLost?: { id: string; error: BackeError };
  /** Der Commit der Claim-Einheit nach der Runde (nach einem Replay neu signiert); nur mit Claim. */
  claimSha?: string;
};

/**
 * So lange wartet ein Vordergrund-Befehl (`sync`, `--sync`, Claim) auf `sync.lock`: Ein
 * Hintergrund-Lauf hält ihn über Fetch, Push und Backoff, und ein Claim, der daran scheitert,
 * gälte als verloren. Tote Halter werden wie sonst übernommen.
 */
export const FOREGROUND_SYNC_LOCK_MS = 300_000;

/** Lock-Optionen eines Vordergrund-Befehls für `sync.lock`; injizierte Optionen gehen vor. */
export const foregroundLock = (lock: LockOptions | undefined): LockOptions => ({
  timeoutMs: FOREGROUND_SYNC_LOCK_MS,
  ...lock,
});

const MAX_ROUNDS = 5;
const BACKOFF_MS = 200;
/** Frist eines Fetches bzw. Pushes gegen den Remote; auch die Merge-Queue der Backstube nutzt sie. */
export const FETCH_TIMEOUT_MS = 60_000;
export const PUSH_TIMEOUT_MS = 120_000;

/** Ein Git-Aufruf ist mit einem Exit-Code gescheitert und hat dabei `pattern` auf stderr gemeldet. */
function stderrMatches(err: unknown, pattern: RegExp): boolean {
  const stderr = err instanceof BackeError ? (err.details as { stderr?: string })?.stderr : '';
  return pattern.test(stderr ?? '');
}

/**
 * Holt den Sync-Branch in seinen Remote-Tracking-Ref und liefert dessen Commit; einen leeren
 * Remote-Branch (frischer Hub, frisches Remote) gibt es nicht, dann `undefined`.
 */
async function fetchTip(
  wc: string,
  env: Env,
  remote: string,
  branch: string,
): Promise<string | undefined> {
  const tracking = `refs/remotes/${remote}/${branch}`;
  const refspec = `+refs/heads/${branch}:${tracking}`;
  try {
    await git(['fetch', '-q', '--no-tags', '--end-of-options', remote, refspec], {
      cwd: wc,
      env: transportEnv(env),
      timeoutMs: FETCH_TIMEOUT_MS,
    });
  } catch (err) {
    if (stderrMatches(err, /couldn't find remote ref/)) return undefined;
    throw new BackeError('sync', m.fetchFailed(remote, firstStderrLine(err)));
  }
  return resolveCommit(wc, tracking);
}

/** Bestandene Prüfung ohne ungültigen Commit: aufzuzeichnen, sobald HEAD `tip` enthält. */
type Passed = { tip: string; since: string | undefined };

/**
 * Prüft Eingehendes bis `tip` (backe.md §2.13), ohne aufzuzeichnen: Abstammung von `descent`
 * (`descentBase` vor dem Fetch: `upstream`, sonst wie beim Clone; ohne beides genügt der Anker),
 * dann die Commits — ab `clean`, wenn das ein Vorfahre von `tip` ist, sonst ab dem Anker.
 * Ungültige Commits beurteilt der Modus (`judgeReportOnce`): Im Modus `warn` warnt er nur zu
 * Commits, die nicht in `warned` stehen, und `warned` im Ergebnis ist das neue Gedächtnis. Nur ohne
 * ungültige Commits gibt es `passed`.
 */
async function verifyIncoming(
  wc: string,
  tip: string,
  descent: string | undefined,
  warned: ReadonlySet<string>,
): Promise<{ notices: string[]; warned: string[]; passed?: Passed }> {
  const ancestor = descent ?? (await readLocalState(wc, 'anchor'));
  const clean = await readLocalState(wc, 'clean');
  const since =
    clean !== undefined && (await isAncestor(wc, clean, tip).catch(() => false))
      ? clean
      : undefined;
  const report = await verifyRange(wc, {
    to: tip,
    ...(ancestor === undefined ? {} : { ancestor }),
    ...(since === undefined ? {} : { since }),
  });
  const judged = await judgeReportOnce(wc, report, tip, warned);
  return report.invalid.length === 0 ? { ...judged, passed: { tip, since } } : judged;
}

/** Die schon gemeldeten ungültigen Commits (`warned` in `.git/backe`). */
async function readWarned(wc: string): Promise<Set<string>> {
  const value = await readLocalState(wc, 'warned');
  return new Set(value === undefined ? [] : value.split(' ').filter((s) => s !== ''));
}

async function writeWarned(wc: string, warned: ReadonlySet<string>): Promise<void> {
  if (warned.size === 0) await clearLocalState(wc, 'warned');
  else await writeLocalState(wc, 'warned', [...warned].join(' '));
}

/**
 * Zeichnet den geprüften Stand auf, wenn `head` (HEAD nach dem lokalen Abschnitt) ihn enthält:
 * `verified` = `tip`, und `clean` = `tip`, wenn der Gang bei `clean` begann (oder beim Anker) —
 * wie `verifyRange` mit `record`.
 */
async function recordPassed(wc: string, passed: Passed, head: string): Promise<void> {
  if (!(await isAncestor(wc, passed.tip, head))) return;
  await writeLocalState(wc, 'verified', passed.tip);
  const clean = await readLocalState(wc, 'clean');
  if (passed.since === undefined || passed.since === clean) {
    await writeLocalState(wc, 'clean', passed.tip);
  }
}

/** Commit-Autor aus `users/<handle>.md` in `rev`; ohne lesbaren Namen der Handle. */
async function authorAt(wc: string, rev: string, handle: string) {
  const spec = `${rev}:${userFile(handle)}`;
  const blob = (await readBlobs(wc, [spec])).get(spec);
  let name: unknown;
  try {
    name = blob == null ? undefined : parseEntityFile(blob.toString('utf8'), spec).data.name;
  } catch {
    name = undefined;
  }
  return authorOf(handle, typeof name === 'string' ? name : handle);
}

/**
 * Die einzige Änderung der Arbeitskopie: `git reset --keep <to>`. Vorher dürfen die Pfade, die
 * sich zwischen `from` und `to` unterscheiden, keine ungesicherten Änderungen tragen; sonst
 * bleibt alles, wie es ist. Hand-Edits auf anderen Pfaden überstehen den Reset. LFS-Anhänge kommen
 * dabei als Pointer an (`SKIP_SMUDGE`); ein Objekt, das dem Remote fehlt, hielte sonst jede Runde
 * auf.
 */
export async function resetKeep(wc: string, from: string, to: string): Promise<void> {
  const paths = (await treeChanges(wc, from, to)).map((c) => c.path);
  const dirty = await dirtyPaths(wc, paths);
  if (dirty.length > 0) {
    throw new BackeError('conflict', m.dirtyBlocksSync(dirty.join(', ')), {
      hint: m.dirtyHint(wc),
      details: { paths: dirty },
    });
  }
  await git(['reset', '-q', '--keep', to], { cwd: wc, env: SKIP_SMUDGE });
}

type Local = {
  fetched: number;
  replayed: number;
  conflicts: string[];
  notices: string[];
  claimLost?: SyncOutcome['claimLost'];
  /** Der Commit der Claim-Einheit nach diesem Durchgang (neu signiert nach einem Replay). */
  claimSha?: string;
  /** Zu pushen; ohne lokale Commits `undefined`. */
  push: string | undefined;
  /** HEAD und Arbeitsbaum sind auf einen anderen Stand gesprungen. */
  moved: boolean;
};

type Round = { ctx: ResolvedContext; wc: string; deps: SyncDeps };

/** Was der lokale Abschnitt eines Durchgangs braucht. */
type Section = {
  branch: string;
  tip: string | undefined;
  upstream: string | undefined;
  passed: Passed | undefined;
  claimSha: string | undefined;
};

/**
 * `verify` würde die neu signierten Commits ablehnen: Meist passen Key oder Identität eines
 * Akteurs nicht mehr zum Remote-Stand (Key widerrufen, User entfernt).
 */
function replayRejected(ctx: ResolvedContext, handle: string, reasons: readonly string[]) {
  return new BackeError('verify', m.replayRejected(reasons.join('; ')), {
    hint: m.replayRejectedHint(
      `identities.${ctx.backlog.value}.${handle}.key`,
      userConfigPath(ctx.homes.backeHome),
      userFile(handle),
    ),
    details: { reasons: [...reasons] },
  });
}

/**
 * Key und Autor je Akteur lokaler Commits, die auf `tip` neu signiert werden (backe.md §2.16.2):
 * der Key aus `identities` der User-Config dieses Hosts, der Autor aus `users/` in `tip`. Fehlt
 * ein Key, bleibt alles, wie es ist (`usage`). Jeder Key muss im Stand, gegen den `verify` den
 * nächsten Commit auf `tip` beurteilt (eingefroren, solange ungültige Commits offen sind), ein
 * aktiver Key seines Akteurs sein — sonst entstünden nur Commits, die `verify` ablehnt.
 */
export async function hostSigners(
  ctx: ResolvedContext,
  wc: string,
  tip: string,
  actors: Iterable<string>,
): Promise<(actor: string) => Signing> {
  const signers = new Map<string, Signing>();
  const wanted = [...new Set(actors)];
  const { users } =
    wanted.length === 0 ? { users: undefined } : (await writeCommitBasis(wc, tip)).state;
  for (const actor of wanted) {
    const key = identityKey(ctx.userConfig, ctx.homes, ctx.backlog.value, actor);
    if (key === undefined) {
      throw new BackeError('usage', m.noAuthorKey(actor), {
        hint: m.noAuthorKeyHint(ctx.backlog.value, actor, userConfigPath(ctx.homes.backeHome)),
      });
    }
    const user = users?.get(actor);
    const fingerprint = sshFingerprint(await readPublicKey(key));
    if (!activeFingerprints(user).has(fingerprint)) {
      const revoked = (user?.revoked_keys ?? []).some((k) => sshFingerprint(k.key) === fingerprint);
      const reason =
        user === undefined
          ? m.signerNotAUser(actor, tip.slice(0, 7))
          : revoked
            ? m.signerKeyRevoked(fingerprint, actor)
            : m.signerKeyForeign(fingerprint, actor);
      throw replayRejected(ctx, actor, [reason]);
    }
    signers.set(actor, { key, author: await authorAt(wc, tip, actor) });
  }
  return (actor) => signers.get(actor) as Signing;
}

/**
 * Der lokale Abschnitt unter dem Write-Lock: lokale Commits sind `HEAD --not tip`. Keine →
 * Fast-Forward auf `tip`; `tip` schon in HEAD → nichts zu tun, HEAD wird gepusht; sonst Replay
 * auf `tip` und `reset --keep` auf das Ergebnis, jede Einheit mit dem Key ihres Akteurs. Lokale
 * Commits müssen backe-Commits sein (`readUnits`), auch ohne Replay; ohne `tip` (leerer
 * Remote-Branch) zählen sie ab `upstream` bzw. `verified`, nie ab der Wurzel. Erst danach — HEAD
 * enthält `tip` — wird der
 * geprüfte Stand aufgezeichnet und landen abgelegte Einheiten in der Konfliktablage.
 */
async function localSection(r: Round, s: Section): Promise<Local> {
  const { wc } = r;
  const { tip } = s;
  await recoverJournal(wc);
  const head = await assertOnBranch(wc, s.branch);
  const local: Local = {
    fetched: 0,
    replayed: 0,
    conflicts: [],
    notices: [],
    ...(s.claimSha === undefined ? {} : { claimSha: s.claimSha }),
    push: head,
    moved: false,
  };
  /** `now` ist HEAD nach dem Abschnitt. */
  const done = async (out: Local, now: string) => {
    if (s.passed !== undefined) await recordPassed(wc, s.passed, now);
    return out;
  };
  // Commits nur in HEAD (`ahead`) und nur in `tip` (`behind`), beide Richtungen in einem Aufruf;
  // steht HEAD schon auf `tip`, gibt es nichts zu zählen, das ist der Normalfall eines Ticks.
  let ahead = 0;
  let behind = 0;
  if (tip !== undefined && head !== tip) {
    [ahead, behind] = await countCommits(wc, head, tip);
    local.fetched = behind;
  }
  if (tip !== undefined && ahead === 0) {
    // HEAD ist Vorfahre von `tip`: Fast-Forward.
    local.push = undefined;
    if (head !== tip) {
      await resetKeep(wc, head, tip);
      local.moved = true;
    }
    return done(local, tip);
  }
  const base = tip ?? s.upstream ?? (await readLocalState(wc, 'verified'));
  const units = await readUnits(wc, { base, head });
  // `tip` ist Vorfahre von HEAD: nichts zu replayen, HEAD wird gepusht.
  if (tip === undefined || behind === 0) return done(local, head);
  const actors = units.map((u) => u.actor);
  const signer = await hostSigners(r.ctx, wc, tip, actors);
  const now = r.deps.now ?? (() => new Date());
  const replay = await replayOnto(wc, {
    onto: tip,
    units,
    signer,
    env: r.ctx.env,
    now,
    ...(r.deps.randomBytes === undefined ? {} : { randomBytes: r.deps.randomBytes }),
    ...(s.claimSha === undefined ? {} : { claimSha: s.claimSha }),
    ...(r.deps.resolveManual === undefined ? {} : { resolveManual: r.deps.resolveManual }),
  });
  const reasons = await builtCommitReasons(wc, { base: tip, head: replay.head });
  if (reasons.length > 0) {
    const one = new Set(actors).size === 1 ? (actors[0] as string) : '<handle>';
    throw replayRejected(r.ctx, one, reasons);
  }
  await resetKeep(wc, head, replay.head);
  await writeConflicts(wc, replay.conflicts);
  const { claimSha: _, ...rest } = local;
  return done(
    {
      ...rest,
      replayed: replay.replayed,
      conflicts: replay.conflicts.map((e) => e.id),
      notices: replay.notices.map((n) => n.message),
      ...(replay.claimLost === undefined ? {} : { claimLost: replay.claimLost }),
      ...(replay.claimSha === undefined ? {} : { claimSha: replay.claimSha }),
      push: replay.head === tip ? undefined : replay.head,
      moved: true,
    },
    replay.head,
  );
}

/** Läuft unter dem Write-Lock der Arbeitskopie; SIGINT/SIGTERM erst nach dessen Freigabe. */
export async function underWriteLock<T>(
  wc: string,
  fn: () => Promise<T>,
  lock?: LockOptions,
): Promise<T> {
  let deferred: NodeJS.Signals | undefined;
  try {
    return await withFileLock(
      join(await stateDir(wc), 'write.lock'),
      () =>
        withDeferredSignals(fn, {
          raise: (signal) => {
            deferred = signal;
          },
        }),
      lock,
    );
  } finally {
    if (deferred !== undefined) raiseSignal(deferred);
  }
}

/**
 * Mit `attachments.lfs` nach einer Baumänderung: `git lfs pull`; Filter-Einrichtung und Checkout
 * laufen unter dem Write-Lock wie jeder Abschnitt, der den Arbeitsbaum ändert — samt
 * Journal-Recovery.
 */
const lfsPullRound = (r: Round, remote: string): Promise<string[]> =>
  lfsPull(r.wc, remote, r.ctx.env, (fn) =>
    underWriteLock(
      r.wc,
      async () => {
        await recoverJournal(r.wc);
        return fn();
      },
      r.deps.lock,
    ),
  );

/** Mit `attachments.lfs` vor jedem Push: `git lfs push`; ohne git-lfs wie beim Write. */
async function lfsPush(wc: string, env: Env, remote: string, sha: string): Promise<void> {
  await requireLfs(wc);
  try {
    await git(['lfs', 'push', remote, sha], {
      cwd: wc,
      env: transportEnv(env),
      timeoutMs: LFS_TIMEOUT_MS,
    });
  } catch (err) {
    throw new BackeError('sync', m.lfsPushFailed(remote, firstStderrLine(err)));
  }
}

/** Pusht `sha` auf den Sync-Branch, nie mit `--force`; abgelehnt heißt: jemand war schneller. */
async function pushSha(
  wc: string,
  env: Env,
  remote: string,
  branch: string,
  sha: string,
): Promise<'pushed' | 'rejected'> {
  try {
    await git(['push', '-q', '--end-of-options', remote, `${sha}:refs/heads/${branch}`], {
      cwd: wc,
      env: transportEnv(env),
      timeoutMs: PUSH_TIMEOUT_MS,
    });
  } catch (err) {
    if (stderrMatches(err, /\[rejected\]|non-fast-forward|fetch first/)) return 'rejected';
    throw new BackeError('sync', m.pushFailed(remote, firstStderrLine(err)));
  }
  // Bildet die Fetch-Refspec des Remotes den Branch ab, zieht `push` die Remote-Tracking-Ref
  // schon selbst nach (backe.md §2.26); nur sonst setzt backe sie.
  const tracking = `refs/remotes/${remote}/${branch}`;
  const profile = openRepo(wc);
  const tracked = profile && isValidName(tracking) ? resolveRef(profile, tracking) : undefined;
  if (tracked !== sha) await git(['update-ref', tracking, sha], { cwd: wc });
  return 'pushed';
}

/**
 * Die Durchgänge bis zum gelungenen Push, höchstens `MAX_ROUNDS`, mit Backoff dazwischen.
 * `replayed` zählt nur den letzten Durchgang (ein abgelehnter wird ja neu gebaut); der Claim wird
 * über seinen jeweils neuen SHA durch die Durchgänge gereicht. `attachments.lfs` gilt aus der
 * Config, die HEAD nach dem lokalen Abschnitt trägt. `upstream` wird erst nach dem gelungenen
 * lokalen Abschnitt gesetzt: Bricht dieser ab, prüft die nächste Runde denselben Stand erneut.
 * `warned` (die schon gemeldeten ungültigen Commits) schreibt die Funktion fort; aufzeichnen
 * darf es der Aufrufer erst, wenn die Runde samt ihrer Hinweise gelungen ist.
 */
async function runRounds(
  r: Round,
  remote: string,
  branch: string,
  warned: Set<string>,
  claimSha?: string,
) {
  const { wc, ctx, deps } = r;
  const sleep = deps.sleep ?? ((ms: number) => delay(ms));
  const out: Omit<SyncOutcome, 'skipped'> = {
    fetched: 0,
    replayed: 0,
    conflicts: [],
    pushed: undefined,
    rounds: 0,
    notices: [],
  };
  let claim = claimSha;
  for (let round = 1; ; round++) {
    out.rounds = round;
    // Vor dem Fetch: Ohne `upstream` zählt der Remote-Tracking-Ref, wie er vorher stand.
    const descent = await descentBase(wc);
    const tip = await fetchTip(wc, ctx.env, remote, branch);
    await deps.hooks?.afterFetch?.(round);
    const upstream = await readLocalState(wc, 'upstream');
    let passed: Passed | undefined;
    if (tip !== undefined && (tip !== upstream || (await readLocalState(wc, 'verified')) !== tip)) {
      const incoming = await verifyIncoming(wc, tip, descent, warned);
      out.notices.push(...incoming.notices);
      passed = incoming.passed;
      warned.clear();
      for (const sha of incoming.warned) warned.add(sha);
    }
    const section: Section = { branch, tip, upstream, passed, claimSha: claim };
    const local = await underWriteLock(wc, () => localSection(r, section), deps.lock);
    if (tip !== undefined && tip !== upstream) await writeLocalState(wc, 'upstream', tip);
    claim = local.claimSha;
    out.fetched += local.fetched;
    out.replayed = local.replayed;
    out.conflicts.push(...local.conflicts);
    out.notices.push(...local.notices);
    if (local.claimLost !== undefined) out.claimLost = local.claimLost;
    // LFS zählt nur, wenn HEAD sich bewegt hat oder gepusht wird; sonst ist die Config nicht nötig.
    const lfs =
      (local.moved || local.push !== undefined) &&
      ((await headConfig(wc))?.attachments.lfs ?? false);
    if (local.moved && lfs) out.notices.push(...(await lfsPullRound(r, remote)));
    let rejected = false;
    if (local.push !== undefined) {
      await deps.hooks?.beforePush?.(round, local.push);
      if (lfs) await lfsPush(wc, ctx.env, remote, local.push);
      rejected = (await pushSha(wc, ctx.env, remote, branch, local.push)) === 'rejected';
      if (!rejected) {
        await writeLocalState(wc, 'upstream', local.push);
        out.pushed = local.push;
      }
    }
    await deps.hooks?.afterRound?.();
    if (!rejected) return claim === undefined ? out : { ...out, claimSha: claim };
    if (round === MAX_ROUNDS) {
      throw new BackeError('sync', m.pushRejectedAfterRounds(MAX_ROUNDS));
    }
    await sleep(BACKOFF_MS * 2 ** (round - 1));
  }
}

/** `last_error` aus einem Fehler der Runde; Pfade und Commit aus den Details, falls vorhanden. */
function lastError(err: unknown, at: string): NonNullable<SyncState['last_error']> {
  if (!(err instanceof BackeError)) {
    return { code: 'unexpected', message: err instanceof Error ? err.message : String(err), at };
  }
  const details = (err.details ?? {}) as { paths?: unknown; commit?: unknown };
  const paths = Array.isArray(details.paths) ? (details.paths as string[]) : undefined;
  const commit = typeof details.commit === 'string' ? details.commit : undefined;
  return {
    code: err.code,
    message: err.message,
    at,
    ...(paths === undefined ? {} : { paths }),
    ...(commit === undefined ? {} : { commit }),
  };
}

type Prepared = Round & { config: BacklogConfig; notices: string[]; remote: boolean };

/**
 * Arbeitskopie (bei Bedarf geklont oder aus Clones einer älteren Installation zusammengeführt),
 * Config aus ihrem HEAD und ob der Git-Remote existiert. Eine Identität braucht der Sync nicht:
 * Neu signiert wird mit den Keys der Akteure (`hostSigners`).
 */
async function prepare(ctx: ResolvedContext, deps: SyncDeps): Promise<Prepared> {
  const { root: wc, notices } = await ensureWorkingCopy(ctx);
  const config = await requireHeadConfig(wc);
  const remote = (await syncRemote(wc, config.sync.remote)) !== undefined;
  return { ctx, wc, deps, config, notices, remote };
}

const skipped = (notices: string[]): SyncOutcome => ({
  fetched: 0,
  replayed: 0,
  conflicts: [],
  pushed: undefined,
  rounds: 0,
  skipped: 'no_remote',
  notices,
});

/**
 * Wie eine Runde aufgerufen wird: `claimSha` markiert die Claim-Einheit (backe.md §2.16.5).
 * `unseen`: Die Hinweise erreichen keinen User (der Hintergrund-Sync schreibt sie nur nach
 * `sync.log`); dann meldet die Runde jede Warnung im Modus `warn` und lässt das Gedächtnis
 * `warned` unberührt, damit die nächste Runde im Vordergrund sie noch bringt.
 */
export type RoundOptions = { claimSha?: string; unseen?: boolean };

/** Die Runde, während der Aufrufer `sync.lock` hält; `sync.json` hält Zeit und Ergebnis. */
async function heldRound(p: Prepared, opts: RoundOptions): Promise<SyncOutcome> {
  const { wc, config, deps } = p;
  const now = deps.now ?? (() => new Date());
  const before = await readSyncState(wc);
  const attempt = isoNow(now());
  try {
    const warned = opts.unseen === true ? new Set<string>() : await readWarned(wc);
    const out = await runRounds(p, config.sync.remote, config.sync.branch, warned, opts.claimSha);
    if (opts.unseen !== true) await writeWarned(wc, warned);
    await writeSyncState(wc, { last_attempt: attempt, last_success: isoNow(now()) });
    return { ...out, notices: [...p.notices, ...out.notices] };
  } catch (err) {
    const { last_error: _, ...kept } = before;
    await writeSyncState(wc, {
      ...kept,
      last_attempt: attempt,
      last_error: lastError(err, attempt),
    });
    throw err;
  }
}

/**
 * Eine Sync-Runde (backe.md §2.16.2) unter `sync.lock` (wartend): bis zu fünf Durchgänge aus
 * `fetch`, Verify, lokalem Abschnitt und `push`. Ohne Git-Remote `sync.remote` → `skipped`.
 * `sync.json` hält Zeit und Ergebnis; ein Fehler steht dort als `last_error` und wird dann neu
 * geworfen. `claimSha` markiert die Claim-Einheit (backe.md §2.16.5). Hat ein Hintergrund-Lauf
 * währenddessen nur `sync.dirty` gesetzt, startet nach der Freigabe der Hintergrund-Sync
 * (`scheduleDeferred`).
 */
export async function syncNow(
  ctx: ResolvedContext,
  deps: SyncDeps = {},
  opts: { claimSha?: string } = {},
): Promise<SyncOutcome> {
  const p = await prepare(ctx, deps);
  if (!p.remote) return skipped(p.notices);
  try {
    return await withFileLock(
      await syncFile(p.wc, 'sync.lock'),
      () => heldRound(p, opts),
      foregroundLock(deps.lock),
    );
  } finally {
    await scheduleDeferred(ctx, p.wc, deps);
  }
}

/**
 * Wie `syncNow`, aber für einen Aufrufer, der `sync.lock` schon hält (der Hintergrund-Sync dreht
 * darunter mehrere Runden, der Claim hält ihn über Runde, Write und Push). Der Hintergrund-Sync
 * setzt `unseen` (`RoundOptions`).
 */
export async function syncHeld(
  ctx: ResolvedContext,
  deps: SyncDeps = {},
  opts: RoundOptions = {},
): Promise<SyncOutcome> {
  const p = await prepare(ctx, deps);
  if (p.remote) return heldRound(p, opts);
  // Ohne Runde bleibt der Claim-Commit, wo er ist.
  const { claimSha } = opts;
  return claimSha === undefined ? skipped(p.notices) : { ...skipped(p.notices), claimSha };
}
