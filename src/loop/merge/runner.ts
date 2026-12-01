/**
 * Ein Merge-Job nach `backstube.md §2.6.3`: Basis festhalten, anwenden, Gates prüfen, Verify,
 * Veröffentlichen per Compare-and-Swap, Abschluss als ein Batch. Jeder Schritt steht vorher als
 * `step` in `merge_jobs` und als Eintrag im Journal (Regel 3.3). Der Runner setzt den Endstand des
 * Jobs selbst und liefert ihn; `activeJobs` und das Starten gehören der Engine.
 *
 * Wiederaufnahme: Jeder Versuch beginnt mit Fetch und hartem Reset und veröffentlicht nur per CAS.
 * Hat ein früherer Versuch schon veröffentlicht, findet Schritt 1 den Commit über den Trailer
 * `Backe-Issue` (bei einem Revert-Job `Backe-Revert`) und schreibt nur noch den Abschluss.
 *
 * Doku-Jobs (`backstube.md §2.5.5`, Schritt 2): Commit-Titel »Spec und Pläne: <Titel>« bzw.
 * »Doku: <Titel>«, Schritt 3 prüft nur `gates.paths`, ein leerer Branch endet ohne Commit, und der
 * Abschluss-Batch legt statt `done` die Sub-Issues an (Split) bzw. schließt nach `close` ab.
 *
 * Revert-Jobs (`backstube.md §2.6.5`, »Rückgängig«): `branch` trägt den Squash-Commit des Issues.
 * Schritt 2 ist `git revert`, Schritt 3 entfällt, Schritt 6 ist der Reopen-Batch. Was einen
 * Issue-Job nach `integrate` oder auf `on_hold` schickte, beendet einen Revert-Job mit einem
 * Kommentar am Issue, das `done` bleibt: Sein Code steht weiter im Ziel, und es gibt keinen
 * Issue-Code, den eine Session anpassen könnte. Keine Zeile in `failures`, kein `integrate`.
 */
import { Buffer } from 'node:buffer';
import type { Issue } from '../../core/schemas.ts';
import { isSettled } from '../../core/state.ts';
import { git } from '../../git/exec.ts';
import type { Operation, OpOf } from '../../ops/operation.ts';
import { addAttachment } from '../../services/attachments.ts';
import { authorOf } from '../../services/env.ts';
import { openSnapshot } from '../../services/read.ts';
import { locateRepo } from '../../services/repo-local.ts';
import type { BacklogSnapshot } from '../../store/snapshot.ts';
import {
  closePartStoppedText,
  docsManifestInvalidText,
  docsOpenPartsText,
  docsTitle,
  docsWithoutPartsText,
  holdText,
  mergeApprovalBody,
  mergeApprovalTitle,
  mergeCheckedOutText,
  mergedComment,
  mergeEmptyBranchText,
  mergeErrorText,
  mergeHeldText,
  mergePushDeniedText,
  mergePushRejectedText,
  revertCheckedOutReason,
  revertConflictReason,
  revertEmptyReason,
  revertErrorReason,
  revertedComment,
  revertFailedText,
  revertPushDeniedReason,
  revertPushRejectedReason,
  revertReopenedReason,
  revertUnrevertableReason,
  revertVerifyReason,
} from '../backlog-texts.ts';
import {
  checkExpect,
  editProps,
  hold,
  issueIn,
  readIssue,
  type Target,
  type WriteDeps,
  writeBackstube,
  writeIssue,
} from '../backlog-writes.ts';
import { childrenIn, closeBlocker, closeOps, closeParts } from '../close-batch.ts';
import {
  insertFailure,
  kvDelete,
  kvGet,
  kvSet,
  type MergeJobPatch,
  type MergeJobRow,
  type MergeJobStatus,
  type OrderRow,
  updateMergeJob,
} from '../db/tables.ts';
import type { EngineDeps } from '../execute.ts';
import { journaled, Skipped } from '../journal.ts';
import { mergePortBase, ownHome } from '../session.ts';
import { orderOfIssue, readPaused } from '../snapshot.ts';
import {
  attachedManifest,
  awaitPartsOps,
  hasManifest,
  isPaused,
  type Manifest,
  maxRank,
  noWayOut,
  splitGateKey,
  splitOps,
} from '../split.ts';
import { backstubeView, type HoldReason, mergeDue } from '../workflows.ts';
import { branchExists, resolveBase } from '../worktree.ts';
import { conflictFingerprint, verifyFingerprint } from './fingerprint.ts';
import { approvalOf, gatedPaths, isMergeApproval, MERGE_GATE_PREFIX } from './gates.ts';
import {
  type Applied,
  applyIssue,
  applyRevert,
  type Base,
  backlogLineOf,
  changedPaths,
  findTrailer,
  type GitAuthor,
  publish,
  type RevertApplied,
  targetCheckedOut,
} from './git.ts';
import { revertMessage } from './revert-message.ts';
import { mergeEnv, runVerify, type Timers, type VerifyResult } from './verify.ts';
import { mergeWorktreePath, prepareIfChanged, resetMergeWorktree } from './worktree.ts';

/**
 * Stellen, an denen ein Test eingreift (wie `CrashPoint`): nach Schritt 2, 4 und 5 und im Abschluss
 * eines Doku-Jobs zwischen dem Lesen des Issues und seinem Batch.
 */
export type JobPoint = 'applied' | 'verified' | 'published' | 'finishing';

export type JobOutcome = {
  status: 'merged' | 'conflict' | 'verify_failed' | 'push_rejected' | 'gated' | 'pending' | 'held';
  newSha?: string;
};

/** `hooks.jobPoint` (aus `EngineDeps`): Wirft er, bricht der Job an `p` ab wie bei einem Absturz. */
export type JobDeps = EngineDeps & {
  /** Bricht den Job ab: Er endet auf `pending` und veröffentlicht nichts mehr. */
  signal: AbortSignal;
  /** Zeitgeber für Verify und `prepare`; Tests geben eigene. */
  timers?: Timers;
};

type Step = 'base' | 'apply' | 'gate' | 'verify' | 'publish' | 'finish';

/** Was ein Job über sein Repo weiß; fest für alle Versuche eines Aufrufs. */
type Run = {
  job: MergeJobRow;
  deps: JobDeps;
  id: string;
  clone: string;
  canonical: string;
  target: string;
  worktree: string;
  verify: string[];
  prepare: { run: string[]; when_changed: string[] } | undefined;
  author: GitAuthor;
  /** Titel des Issues, bei einem Doku-Job `docsTitle` (`backstube.md §2.5.5`, Schritt 2). */
  title: string;
  /** `base_sha` des letzten Versuchs: Ab dort sucht die Wiederaufnahme den Trailer. */
  lastBase: string | null;
  pushAttempts: number;
};

/** Was Journal, Endstand und Abschluss eines Jobs brauchen; auch vor `setup` verfügbar. */
type JobRef = Pick<Run, 'job' | 'deps' | 'id'>;

/**
 * Führt einen Merge-Job aus. Abbruch per `signal`, Pause vor dem Veröffentlichen und ein
 * Hindernis vor dem ersten Schritt lassen ihn auf `pending` (ein Hindernis nur, solange sein Issue
 * auf seiner Merge-Phase steht, `leftEarly`); ein abgelehnter CAS beginnt im selben
 * Aufruf neu bei Schritt 1, bis `limits.push_retries` erreicht ist. Ein Hindernis eines
 * Revert-Jobs beendet ihn dagegen (`revertFailed`), denn sein Issue bleibt `done` und hielte die
 * Queue nicht an.
 */
export async function runMergeJob(job: MergeJobRow, deps: JobDeps): Promise<JobOutcome> {
  let out: JobOutcome;
  try {
    out = await runJob(job, deps);
  } catch (error) {
    return erred(job, deps, error);
  }
  kvDelete(deps.db, jobErrorsKey(job.id));
  return out;
}

/** `kv`-Schlüssel der unerwarteten Fehler eines Merge-Jobs in Folge (`backstube.md §2.6.3`). */
export const jobErrorsKey = (job: number): string => `job_errors:${job}`;

/** Erste Zeile eines Fehlers für den Kommentar am Issue, unabhängig vom Locale (`backlogLineOf`). */
export const errorLine = backlogLineOf;

/**
 * Ein unerwarteter Fehler des Jobs (`backstube.md §2.6.3`, »Unerwartete Fehler«): Unter
 * `limits.attempts` Fehlern in Folge zählt `job_errors:<job>` ihn und wirft weiter; die Engine
 * bucht ihn und stellt den Job zurück. Der Fehler, der die Grenze erreicht, hält das Issue mit
 * seiner ersten Zeile an, sofern es noch auf seiner Merge-Phase steht, sonst endet der Job ohne
 * Hold (`leftEarly`; ein Revert-Job endet über `revertFailed`, sein Issue bleibt `done`), und der
 * Zähler fällt weg. Ein abgebrochener Job zählt nicht: Sein Fehler kommt vom Abbruch.
 */
async function erred(job: MergeJobRow, deps: JobDeps, error: unknown): Promise<JobOutcome> {
  if (deps.signal.aborted) throw error;
  const key = jobErrorsKey(job.id);
  const count = Number(kvGet(deps.db, key) ?? 0) + 1;
  if (count < deps.cfg.limits.attempts) {
    kvSet(deps.db, key, String(count));
    throw error;
  }
  const line = errorLine(error);
  const out =
    job.kind === 'revert'
      ? await revertFailed(job, deps, revertErrorReason(count, line), 'conflict')
      : ((await leftEarly(job, deps)) ?? (await held(job, deps, mergeErrorText(count, line))));
  kvDelete(deps.db, key);
  return out;
}

async function runJob(job: MergeJobRow, deps: JobDeps): Promise<JobOutcome> {
  const r = await setup(job, deps);
  if ('hold' in r) {
    if (job.kind === 'revert') {
      return revertFailed(job, deps, holdText(r.hold), 'conflict', r.target);
    }
    return (await leftEarly(job, deps)) ?? held(job, deps, holdText(r.hold));
  }
  for (;;) {
    const out = await attempt(r);
    if (out !== 'retry') return out;
  }
}

/**
 * Ein Hindernis vor dem ersten Schritt oder der Fehler an der Grenze `limits.attempts` hält nur ein
 * Issue an, das noch auf seiner Merge-Phase steht (`finishDue`). Hat der Mensch es inzwischen
 * weitergesetzt, etwa nach einem früheren Hold auf eine frühere Phase und fortgesetzt, endet der Job
 * wie in Schritt 1 (`left`), ohne Commit; ein Hold beendete sonst die Session der neuen Phase
 * (Regel 2.1), und das bei jedem `resume` wieder. `undefined`, wenn der Hold gilt.
 */
async function leftEarly(job: MergeJobRow, deps: JobDeps): Promise<JobOutcome | undefined> {
  const ref: JobRef = { job, deps, id: job.issue_id };
  const { issue, due } = await readFinishing(ref);
  return due(issue) ? undefined : left(ref, undefined, leftOf(issue));
}

/** Repo, Ziel, Merge-Worktree und Autor; fehlen `verify` oder `default_ref`, ein Hindernis. */
async function setup(
  job: MergeJobRow,
  deps: JobDeps,
): Promise<Run | { hold: HoldReason; target?: string }> {
  const ctx = await deps.as('backstube');
  const repo = await locateRepo(ctx, job.repo);
  const settings = deps.cfg.repos[job.repo];
  const verify = settings?.verify ?? [];
  if (verify.length === 0) {
    const hold: HoldReason = { code: 'verify_missing', detail: { repo: job.repo } };
    return repo.defaultRef === undefined ? { hold } : { hold, target: repo.defaultRef };
  }
  if (repo.defaultRef === undefined) {
    return { hold: { code: 'target_missing', detail: { repo: job.repo } } };
  }
  const { snapshot } = await openSnapshot(ctx);
  const issue = issueIn(snapshot, job.issue_id);
  const name = snapshot.users.get('backstube')?.data.name ?? 'backstube';
  return {
    job,
    deps,
    id: job.issue_id,
    clone: repo.path,
    canonical: repo.canonical,
    target: repo.defaultRef,
    worktree: mergeWorktreePath(deps.cfg, deps.paths, ctx.homes, job.repo),
    verify,
    prepare: settings?.prepare,
    author: authorOf('backstube', name),
    title: job.kind === 'docs' ? docsTitle(issue.title, hasManifest(issue)) : issue.title,
    lastBase: job.base_sha,
    pushAttempts: job.push_attempts,
  };
}

// --- Bausteine ----------------------------------------------------------------------------------

function patch(job: MergeJobRow, deps: JobDeps, p: MergeJobPatch): void {
  updateMergeJob(deps.db, job.id, p, deps.now());
}

function step(r: JobRef, s: Step, p: MergeJobPatch = {}): void {
  patch(r.job, r.deps, { status: 'running', step: s, ...p });
}

/** Ein Schritt im Journal: `started` davor, Ergebnis oder Fehler danach (Regel 3.3). */
function journal<T>(r: JobRef, action: string, fn: () => Promise<T>, payload?: object): Promise<T> {
  return journaled(
    r.deps.db,
    {
      tick: r.deps.tick,
      issue_id: r.id,
      action,
      rule: '3.3',
      payload: { job: r.job.id, ...payload },
    },
    fn,
    { now: r.deps.now },
  );
}

/** Endstände eines Versuchs; mit ihnen gilt eine Freigabe (`merge_gate:<job>`) nicht mehr. */
const SETTLED: readonly MergeJobStatus[] = ['merged', 'conflict', 'verify_failed', 'push_rejected'];

/** Status ohne laufenden Schritt; ein Endstand löscht `merge_gate:<job>` (Freigabe je Job). */
function settle(job: MergeJobRow, deps: JobDeps, status: MergeJobStatus, p: MergeJobPatch = {}) {
  updateMergeJob(deps.db, job.id, { status, step: null, ...p }, deps.now());
  if (SETTLED.includes(status)) kvDelete(deps.db, `${MERGE_GATE_PREFIX}${job.id}`);
}

function end(r: JobRef, status: MergeJobStatus, p: MergeJobPatch = {}): void {
  settle(r.job, r.deps, status, p);
}

/** Abgebrochen oder pausiert: zurück in die Queue, ohne Fehler und ohne Zeile in `failures`. */
function pend(r: Run): JobOutcome {
  end(r, 'pending');
  return { status: 'pending' };
}

/**
 * Hält das Issue mit `reason` an (`on_hold` und Kommentar). Der Job geht zurück auf `pending` (wie
 * nach einer abgelehnten Freigabe, `backstube.md §2.6.5`) bzw. auf `status`: Die Queue startet ihn
 * erst, wenn der Mensch das Issue fortsetzt.
 */
async function held(
  job: MergeJobRow,
  deps: JobDeps,
  reason: string,
  status: MergeJobStatus = 'pending',
  write: () => Promise<unknown> = () => hold(deps, { issue: job.issue_id }, reason),
): Promise<JobOutcome> {
  await journaled(
    deps.db,
    {
      tick: deps.tick,
      issue_id: job.issue_id,
      action: 'backe.batch',
      rule: '3.3',
      payload: { job: job.id, reason },
    },
    write,
    { now: deps.now },
  );
  settle(job, deps, status);
  return { status: 'held' };
}

async function point(r: Run, p: JobPoint): Promise<void> {
  await r.deps.hooks?.jobPoint?.(r.job.id, p);
}

/** Zeile in `failures`: eine anstehende `integrate`-Runde (`backstube.md §2.7.1`). */
async function recordFailure(
  r: Run,
  kind: 'conflict' | 'verify_failed',
  fingerprint: string,
): Promise<void> {
  const round = backstubeView(await readIssue(r.deps, r.id)).round + 1;
  insertFailure(
    r.deps.db,
    { issue_id: r.id, round, kind, fingerprint, merge_job_id: r.job.id },
    r.deps.now(),
  );
}

// --- Ein Versuch ---------------------------------------------------------------------------------

/**
 * Seit wann ein Commit dieses Jobs im Ziel stehen kann: `base_sha` des letzten Versuchs, ohne ihn
 * (etwa nach einer rekonstruierten Datenbank) der Abzweigpunkt des Issue-Branches. Ohne Branch
 * oder gemeinsamen Vorfahren keiner: Dann sucht die Wiederaufnahme nicht, denn über die ganze
 * Historie fände sie einen älteren Commit desselben Issues (etwa vor einem Revert).
 */
async function publishedSince(r: Run, ref: string): Promise<string | undefined> {
  if (r.lastBase !== null) return r.lastBase;
  if (!(await branchExists(r.clone, r.job.branch))) return undefined;
  const fork = await git(['merge-base', ref, `refs/heads/${r.job.branch}`], {
    cwd: r.clone,
    okExitCodes: [1],
  });
  return fork.exitCode === 0 ? fork.stdout.trim() : undefined;
}

/**
 * Trägt der veröffentlichte Commit `sha` alles, was der Branch des Jobs heute bringt? Nur dann ist
 * ein Treffer über den Trailer die Arbeit dieses Jobs. Der Branch, auf den Schritt 2 angewendet
 * würde, ergibt auf dem Elternteil von `sha` denselben Baum wie `sha` selbst (`git merge-tree`,
 * dieselbe Zusammenführung wie Schritt 2, ohne Commit). Hat der Branch seither neue Arbeit, etwa
 * nach einem Hold vor `done` und einer Runde über eine frühere Phase, weicht der Baum ab, und der
 * Job läuft weiter wie ohne Treffer; sonst schlösse er mit dem alten Commit ab, und das Abräumen
 * löschte die neue Arbeit (`backstube.md §2.6.3`, Wiederaufnahme). Ohne Branch gibt es nichts,
 * was verloren ginge.
 */
async function covers(r: Run, sha: string): Promise<boolean> {
  if (!(await branchExists(r.clone, r.job.branch))) return true;
  const tree = (await git(['rev-parse', `${sha}^{tree}`], { cwd: r.clone })).stdout.trim();
  const merged = await git(
    ['merge-tree', '--write-tree', `${sha}^`, `refs/heads/${r.job.branch}`],
    { cwd: r.clone, okExitCodes: [1] },
  );
  return merged.exitCode === 0 && merged.stdout.split('\n')[0]?.trim() === tree;
}

/**
 * Ist `newSha` ein echter Nachfolger von `baseSha` mit Änderungen? Sonst schriebe das
 * Veröffentlichen die Historie des Ziels um (ein umgeschriebener Tip, ohne Remote per
 * `update-ref`) oder legte einen leeren Commit ab.
 */
async function advances(r: Run, baseSha: string, newSha: string): Promise<boolean> {
  if (newSha === baseSha) return false;
  const ancestor = await git(['merge-base', '--is-ancestor', baseSha, newSha], {
    cwd: r.worktree,
    okExitCodes: [1],
  });
  if (ancestor.exitCode !== 0) return false;
  return (await changedPaths(r.worktree, baseSha, newSha)).length > 0;
}

type Based =
  | { published: string }
  | { reopened: string }
  | { left: string }
  | { checkedOut: string }
  | { base: Base; baseSha: string; recreated: boolean };

async function attempt(r: Run): Promise<JobOutcome | 'retry'> {
  const { deps } = r;
  const revert = r.job.kind === 'revert';
  if (deps.signal.aborted) return pend(r);

  // 1 · Basis festhalten
  step(r, 'base', { started_at: deps.now().toISOString(), verify_started_at: null });
  const based = await journal(r, 'git.fetch', async (): Promise<Based> => {
    const base = await resolveBase(r.clone, { canonical: r.canonical, defaultRef: r.target });
    // Ein Revert kann erst nach dem Squash-Commit, den er rückgängig macht, im Ziel stehen; ein
    // älterer Revert desselben Issues (vor einem erneuten Merge) liegt davor.
    const since = revert ? (r.lastBase ?? r.job.branch) : await publishedSince(r, base.ref);
    if (since !== undefined) {
      const trailer = revert ? 'Backe-Revert' : 'Backe-Issue';
      const sha = await findTrailer(r.clone, base.ref, trailer, r.id, since);
      if (sha !== undefined && (revert || (await covers(r, sha)))) return { published: sha };
    }
    // Ein Issue- oder Doku-Job, dessen Issue die Merge-Phase verlassen hat (`finishDue`), wendet
    // nichts mehr an: Sein Abschluss ist geschrieben (ein Abbruch danach), oder der Mensch hat das
    // Issue weitergesetzt, etwa nach einem Hold auf eine frühere Phase, und auf dem Branch baut
    // womöglich schon eine neue Phase (`backstube.md §2.6.3`, §2.5.5, Schritt 3).
    if (!revert) {
      const { issue, due } = await readFinishing(r);
      if (!due(issue)) return { left: leftOf(issue) };
    }
    // Ein Revert gilt einem erledigten Issue; hat der Mensch es inzwischen selbst geöffnet, baut
    // womöglich schon ein Slot daran, und der Revert nähme ihm den Boden (`backstube.md §2.6.5`).
    if (revert) {
      const { state } = await readIssue(deps, r.id);
      if (state !== 'done') return { reopened: state };
    }
    if (base.remote === undefined) {
      const at = await targetCheckedOut(r.clone, r.target);
      if (at !== undefined) return { checkedOut: at };
    }
    const baseSha = (
      await git(['rev-parse', `${base.ref}^{commit}`], { cwd: r.clone })
    ).stdout.trim();
    const { recreated } = await resetMergeWorktree({
      clone: r.clone,
      path: r.worktree,
      baseSha,
      keep: deps.cfg.repos[r.job.repo]?.keep ?? [],
    });
    // Ein neu angelegter Worktree hat keine Caches mehr: `prepare` läuft wieder.
    if (recreated) kvDelete(deps.db, `prepare_hash:${r.job.repo}`);
    return { base, baseSha, recreated };
  });
  if ('published' in based) return finish(r, based.published, undefined);
  if ('reopened' in based) return stopRevert(r, revertReopenedReason(based.reopened));
  if ('left' in based) return left(r, undefined, based.left);
  if ('checkedOut' in based) {
    if (revert) return stopRevert(r, revertCheckedOutReason(r.target, based.checkedOut));
    return held(r.job, deps, mergeCheckedOutText(r.target, based.checkedOut));
  }
  const { base, baseSha } = based;
  r.lastBase = baseSha;
  patch(r.job, deps, { base_sha: baseSha, new_sha: null });

  // 2 · Anwenden
  if (deps.signal.aborted) return pend(r);
  step(r, 'apply');
  const applied = revert ? await revertApply(r) : await issueApply(r, baseSha);
  if ('unrevertable' in applied) {
    return stopRevert(r, revertUnrevertableReason(applied.unrevertable));
  }
  if ('empty' in applied) {
    if (revert) return stopRevert(r, revertEmptyReason());
    // Ein Doku-Job ohne Änderungen endet ohne Commit mit demselben Abschluss-Batch (§2.6.3, 6).
    if (r.job.kind === 'docs') return finishDocs(r, undefined, undefined);
    return held(r.job, deps, mergeEmptyBranchText(r.job.branch, r.target));
  }
  if (!applied.ok) {
    if (revert) return stopRevert(r, revertConflictReason(applied.conflicts));
    await recordFailure(r, 'conflict', conflictFingerprint(applied.conflicts));
    end(r, 'conflict');
    return { status: 'conflict' };
  }
  const newSha = applied.sha;
  patch(r.job, deps, { new_sha: newSha });
  await point(r, 'applied');

  // 3 · Gates: `gates.paths` für Issue- und Doku-Jobs; `backstube.merge: manual` fragt die Queue
  // vorher, und nur für Issue-Jobs (Regel 3.3). Hat sie einen Issue-Job unter `manual` ohne
  // Freigabe gestartet, weil sein voriger Job schon veröffentlicht hatte, Schritt 1 den Commit aber
  // nicht fand (etwa nach neuer Arbeit am Branch), fragt dieser Schritt (`backstube.md §2.6.5`).
  if (deps.signal.aborted) return pend(r);
  if (!revert) {
    step(r, 'gate');
    const gate = await journal(r, 'gate', async () => {
      const paths = gatedPaths(
        await changedPaths(r.worktree, baseSha, newSha),
        deps.cfg.gates.paths,
      );
      if (paths.length === 0 && !(await manualJob(r))) return { paths };
      const asked = kvGet(deps.db, `${MERGE_GATE_PREFIX}${r.job.id}`);
      const decision = asked === undefined ? undefined : await issueOrUndefined(deps, asked);
      const approval = approvalOf(decision);
      if (approval === 'approved') return { paths, approved: asked };
      // Eine offene Frage zu diesem Job wird nicht ein zweites Mal gestellt.
      if (approval === 'pending') return { paths, pending: asked };
      if (approval === 'declined') return { paths, declined: asked };
      return { paths, decision: await askMergeApproval(deps, r.job, { issue: r.id }, paths) };
    });
    if ('pending' in gate) {
      end(r, 'gated');
      return { status: 'gated' };
    }
    if ('declined' in gate) {
      // Abgelehnt (`backstube.md §2.6.5`): Issue auf `on_hold`, Zuordnung weg, Job zurück.
      const reason = mergeHeldText(r.id, gate.declined as string);
      return held(r.job, deps, reason, 'pending', () =>
        dropApproval(deps, r.job.id, { issue: r.id }, reason),
      );
    }
    if ('decision' in gate) return { status: 'gated' };
  }

  // 4 · Verify
  if (deps.signal.aborted) return pend(r);
  step(r, 'verify', { verify_started_at: deps.now().toISOString() });
  let result: VerifyResult | undefined;
  await journal(r, 'verify', async () => {
    result = await verifyRun(r);
    return result.ok
      ? { ok: true }
      : { ok: false, reason: result.reason, failed: result.failed.map((f) => f.index) };
  });
  const verified = result as VerifyResult;
  if (!verified.ok) {
    if (verified.reason === 'aborted') return pend(r);
    await verifyFailed(r, verified);
    return { status: 'verify_failed' };
  }
  await point(r, 'verified');

  // 5 · Veröffentlichen per Compare-and-Swap
  step(r, 'publish');
  const cas = await journal(
    r,
    'publish',
    async () => {
      // Die Notbremse und ein Abbruch wirken bis unmittelbar vor dem Veröffentlichen.
      const paused = readPaused(deps.db);
      if (paused.all || paused.repos.includes(r.job.repo)) return new Skipped('paused');
      if (deps.signal.aborted) return new Skipped('aborted');
      // Ohne Remote noch einmal: Ein `checkout` des Menschen während Verify bekäme sonst ein
      // Ref-Update unter sein Arbeitsverzeichnis (`backstube.md §0.4`).
      if (base.remote === undefined) {
        const at = await targetCheckedOut(r.clone, r.target);
        if (at !== undefined) return { checkedOut: at };
      }
      return publish({ clone: r.clone, base, target: r.target, baseSha, newSha });
    },
    { base_sha: baseSha, new_sha: newSha },
  );
  if (cas instanceof Skipped) return pend(r);
  if (typeof cas === 'object' && 'denied' in cas) {
    // Hook, Branch-Protection oder fehlende Rechte: Keine weitere Runde behebt das.
    if (revert) return stopRevert(r, revertPushDeniedReason(cas.denied), 'push_rejected');
    return held(r.job, deps, mergePushDeniedText(r.target, cas.denied));
  }
  if (typeof cas === 'object') {
    if (revert) return stopRevert(r, revertCheckedOutReason(r.target, cas.checkedOut));
    return held(r.job, deps, mergeCheckedOutText(r.target, cas.checkedOut));
  }
  if (cas === 'published') {
    await point(r, 'published');
    return finish(r, newSha, r.verify.length);
  }
  r.pushAttempts += 1;
  patch(r.job, deps, { push_attempts: r.pushAttempts });
  if (r.pushAttempts < deps.cfg.limits.push_retries) return 'retry';
  if (revert) return stopRevert(r, revertPushRejectedReason(r.pushAttempts), 'push_rejected');
  return held(r.job, deps, mergePushRejectedText(r.target, r.pushAttempts), 'push_rejected');
}

/** Schritt 2 eines Issue-Jobs: Squash, Rebase oder Merge nach `merge.strategy`, mit Trailer. */
function issueApply(r: Run, baseSha: string): Promise<Applied | { empty: true }> {
  return journal(r, 'git.merge', async () => {
    const fork = (
      await git(['merge-base', baseSha, r.job.branch], { cwd: r.worktree, okExitCodes: [1] })
    ).stdout.trim();
    // Ohne eigene Änderungen gibt es nichts zu mergen; unter `rebase` bekäme sonst die Spitze
    // des Ziel-Branches den Trailer.
    if (fork !== '' && (await changedPaths(r.worktree, fork, r.job.branch)).length === 0) {
      return { empty: true as const };
    }
    const out = await applyIssue({
      worktree: r.worktree,
      branch: r.job.branch,
      issue: r.id,
      strategy: r.deps.cfg.merge.strategy,
      message: `${r.title}\n\nBacke-Issue: ${r.id}\n`,
      author: r.author,
    });
    // Schon im Ziel enthalten (Cherry-Pick, Merge vor einem Verlust der Datenbank): nichts.
    if (out.ok && !(await advances(r, baseSha, out.sha))) return { empty: true as const };
    return out;
  });
}

/** Schritt 2 eines Revert-Jobs: `git revert --no-commit <squash>` und der Commit mit Trailer. */
function revertApply(r: Run): Promise<RevertApplied> {
  return journal(r, 'git.revert', () =>
    applyRevert({
      worktree: r.worktree,
      sha: r.job.branch,
      message: revertMessage({ title: r.title, sha: r.job.branch, issue: r.id }),
      author: r.author,
    }),
  );
}

/** Ein Revert-Job, der nicht veröffentlicht: `revertFailed` mit dem Ziel des Laufs. */
function stopRevert(
  r: Run,
  reason: string,
  status: 'conflict' | 'verify_failed' | 'push_rejected' = 'conflict',
): Promise<JobOutcome> {
  return revertFailed(r.job, r.deps, reason, status, r.target);
}

/**
 * Ein Revert-Job endet ohne Veröffentlichen (`backstube.md §2.6.5`, »Rückgängig«): Kommentar mit
 * dem Grund am Issue, das `done` bleibt, und der Job auf `status`. Konflikt und ein Hindernis
 * enden auf `conflict`, rotes Verify auf `verify_failed`, abgelehnte Veröffentlichungen auf
 * `push_rejected`. Ein erneutes `backe loop revert` stellt einen neuen Job ein.
 */
async function revertFailed(
  job: MergeJobRow,
  deps: JobDeps,
  reason: string,
  status: 'conflict' | 'verify_failed' | 'push_rejected',
  target?: string,
): Promise<JobOutcome> {
  const body = revertFailedText({ sha: job.branch, reason, ...(target ? { target } : {}) });
  await journaled(
    deps.db,
    {
      tick: deps.tick,
      issue_id: job.issue_id,
      action: 'backe.batch',
      rule: '3.3',
      payload: { job: job.id, reason },
    },
    () =>
      writeIssue(deps, { issue: job.issue_id }, () => [
        { op: 'comment.add', id: job.issue_id, body },
      ]),
    { now: deps.now },
  );
  settle(job, deps, status);
  return { status };
}

async function issueOrUndefined(deps: JobDeps, id: string): Promise<Issue | undefined> {
  const { snapshot } = await openSnapshot(await deps.as('backstube'));
  return snapshot.issues.get(id)?.data;
}

/**
 * `prepare` nach Bedarf, dann die Kommandos aus `verify`, beides über `runVerify` (eigene
 * Prozessgruppe, Timeout `limits.verify_timeout_min` je Lauf, Env des Merge-Jobs, dasselbe
 * Signal). Ein rotes oder abgebrochenes `prepare` ist das Ergebnis.
 */
async function verifyRun(r: Run): Promise<VerifyResult> {
  const { deps } = r;
  const home = ownHome(deps.backe.env, deps.backe.backeHome);
  const env = mergeEnv({
    issue: r.id,
    portBase: mergePortBase(deps.cfg, r.job.repo),
    base: deps.backe.env,
    ...(home === undefined ? {} : { backeHome: home }),
  });
  const run = (commands: readonly string[]) =>
    runVerify({
      cwd: r.worktree,
      commands,
      env,
      timeoutMs: deps.cfg.limits.verify_timeout_min * 60_000,
      signal: deps.signal,
      ...(deps.timers === undefined ? {} : { timers: deps.timers }),
    });
  let prepared: VerifyResult | undefined;
  const state = await prepareIfChanged({
    db: deps.db,
    repo: r.job.repo,
    path: r.worktree,
    prepare: r.prepare,
    run: async (cmd) => {
      prepared = await run([cmd]);
      return prepared.ok ? 0 : 1;
    },
  });
  if (state === 'failed') return prepared as VerifyResult;
  return run(r.verify);
}

/** Log als Anhang `verify-<job>.log` vor jeder Zeile, die darauf verweist; dann `failures`. */
async function verifyFailed(r: Run, v: Extract<VerifyResult, { ok: false }>): Promise<void> {
  const { deps } = r;
  const name = `verify-${r.job.id}.log`;
  await journal(
    r,
    'backe.batch',
    async () => {
      await addAttachment(await deps.as('backstube'), r.id, {
        name,
        source: { kind: 'file', fileName: name, content: Buffer.from(v.log, 'utf8') },
      });
      return { attachment: name };
    },
    { attachment: name },
  );
  patch(r.job, deps, { log_ref: name });
  if (r.job.kind === 'revert') {
    await stopRevert(r, revertVerifyReason(name), 'verify_failed');
    return;
  }
  await recordFailure(r, 'verify_failed', verifyFingerprint(v.failed, r.worktree));
  end(r, 'verify_failed');
}

/**
 * 6 · Abschluss: ein Batch als `backstube` (Link `<repo>@<sha>`, Kommentar, `done`, ohne
 * `backstube.status`), danach Worktree und Branch des Issues abräumen; die gelöschten Branches
 * hält das Journal fest wie beim Reaper. Wie bei einem Doku-Job entscheidet das erste Lesen, ob der
 * Abschluss aussteht (`finishDue`); sonst gibt es keinen Batch (`left`, ein Abbruch nach dem Batch
 * oder ein Issue, das der Mensch weitergesetzt hat), und ein Batch, der unter dem Write-Lock ein
 * solches Issue findet, schreibt nichts. `failures` des Issues bleiben. Bei einem Revert-Job ist
 * der Batch der Reopen-Batch (`reopenOps`); das Abräumen löscht dann einen noch stehenden Branch
 * `backstube/<id>`, damit ein späterer Build von einem frischen Branch ausgeht und die
 * Wiederaufnahme nicht den alten Commit findet, aber nur nach dem eigenen Reopen (`ownReopen`).
 */
async function finish(r: Run, sha: string, verify: number | undefined): Promise<JobOutcome> {
  if (r.job.kind === 'docs') return finishDocs(r, sha, verify);
  const { deps } = r;
  step(r, 'finish', { new_sha: sha });
  const verified = verify === undefined ? {} : { verify };
  const revert = r.job.kind === 'revert';
  // Erst lesen, dann schreiben wie `finishDocs`; ein Revert-Job prüft im Batch selbst (`reopenOps`).
  const reading = revert ? undefined : await readFinishing(r);
  if (reading !== undefined && !reading.due(reading.issue)) {
    return left(r, sha, leftOf(reading.issue));
  }
  let cleanup = true;
  await journal(
    r,
    'backe.batch',
    async () => {
      await writeIssue(deps, { issue: r.id }, (issue) => {
        if (reading !== undefined) {
          // Inzwischen weitergesetzt: nichts schreiben, abräumen nur nach einem fremden `done`.
          if (!reading.due(issue)) {
            cleanup = issue.state === 'done';
            return [];
          }
          const ops = mergedOps(
            r,
            issue,
            sha,
            mergedComment({ sha, target: r.target, ...verified }),
          );
          // Ein angehaltenes Issue behält Worktree und Branch für den Wiedereinstieg.
          cleanup = !isPaused(issue);
          return ops;
        }
        const ops = reopenOps(issue, revertedComment({ sha, target: r.target, ...verified }));
        cleanup = ops.length > 0 || ownReopen(issue);
        return ops;
      });
      return revert ? { reverted: sha } : { merged: sha };
    },
    { new_sha: sha },
  );
  return merged(r, sha, cleanup);
}

/** Worktree und Branch des Issues abräumen (die Branches hält das Journal fest), Job `merged`. */
async function merged(r: JobRef, sha: string | undefined, cleanup = true): Promise<JobOutcome> {
  if (cleanup) {
    await journal(r, 'cleanup', async () => ({ branches: await r.deps.workdirs.cleanup(r.id) }), {
      issue: r.id,
    });
  }
  end(r, 'merged', { new_sha: sha ?? null });
  return sha === undefined ? { status: 'merged' } : { status: 'merged', newSha: sha };
}

/**
 * 6 · Abschluss eines Doku-Jobs (`backstube.md §2.5.5`, Schritte 2, 3 und 5), ein Batch als
 * `backstube`; `sha` fehlt, wenn der Branch nichts mitbrachte (dann kein Link und kein
 * Merge-Kommentar). Mit `split.json` der Split-Batch samt Link auf den Merge-Commit; ein Manifest,
 * das `parseManifest` jetzt abweist, hält das Issue an, und nichts entsteht. Ohne `split.json`
 * schließt er nach `close` ab wie Regel 2.6 (Kommentar mit den Teilen, `done`); mit offenen Teilen
 * wartet das Issue wie nach dem Split auf `close`, mit einem Teil auf `cancelled` oder `rejected` und
 * ohne Teile hält er es aus diesem Wartezustand mit Begründung an (`holdWaitingOps`). Steht das
 * Issue beim ersten Lesen nicht mehr auf seiner Merge-Phase oder auf `done` (`finishDue`: ein
 * Abbruch nach dem Batch, oder der Mensch hat es weitergesetzt), gibt es keinen Batch
 * (`left`), auch wenn es bis zum Write-Lock wieder auf ihr steht; ein Batch, der unter dem
 * Lock ein solches Issue findet, schreibt nichts. Nach dem Split-Batch fällt `split_gate:<issue>`
 * weg. Danach Worktree und Branch abräumen wie jeder Merge-Job; ohne geschriebenen Batch nur, wenn
 * das Issue so dasteht, wie ein Abschluss-Batch es hinterlässt (`docsFinished`).
 */
async function finishDocs(
  r: Run,
  sha: string | undefined,
  verify: number | undefined,
): Promise<JobOutcome> {
  const { deps } = r;
  step(r, 'finish', { new_sha: sha ?? null });
  // Erst lesen, dann schreiben: Der Batch leitet sich unter dem Write-Lock nur aus dem Snapshot ab.
  // Ob der Abschluss aussteht, entscheidet dieses Lesen; der Batch prüft es nur noch enger nach.
  const { issue: current, due } = await readFinishing(r);
  if (!due(current)) return left(r, sha, leftOf(current));
  const manifest = hasManifest(current) ? await attachedManifest(deps, r.id) : undefined;
  await point(r, 'finishing');
  if (manifest !== undefined && 'invalid' in manifest) {
    return held(r.job, deps, docsManifestInvalidText(sha, manifest.invalid));
  }
  let cleanup = true;
  await journal(
    r,
    'backe.batch',
    async () => {
      await writeBackstube(deps, (snapshot) => {
        const { ops, keep } = docsOps(r, snapshot, due, manifest, sha, verify);
        const issue = issueIn(snapshot, r.id);
        // Ohne erlaubten Weg aus dem Hold bleibt das Issue auf Phase `merge`: nichts räumen.
        const stuck = due(issue) && noWayOut(issue, snapshot.config.workflow.strict);
        cleanup = !keep && !stuck && (ops.length > 0 || docsFinished(issue));
        return ops;
      });
      return sha === undefined ? { docs: 'without_commit' } : { merged: sha };
    },
    sha === undefined ? {} : { new_sha: sha },
  );
  // Die Freigabe galt diesem Manifest; ein Abbruch zwischen ihrem Write und `kvDelete` in
  // `runSplit` darf keine Antwort stehen lassen, die ein späteres Manifest wiederverwendet.
  if (manifest !== undefined) kvDelete(deps.db, splitGateKey(r.id));
  return merged(r, sha, cleanup);
}

/**
 * Ein Issue- oder Doku-Job, dessen Issue die Merge-Phase verlassen hat (`finishDue`), vor dem
 * Abschluss: kein Batch, im Journal als übersprungener Abschluss mit der Phase bzw. dem State des
 * Issues. Worktree und Branch räumt er nur ab, wenn das Issue so dasteht, wie ein Abschluss-Batch
 * es hinterlässt (`done`, bei einem Doku-Job `docsFinished`); sonst gehören sie womöglich schon
 * einer neuen Phase. Der Job endet auf `merged`, mit `sha`, falls sein Commit schon veröffentlicht
 * war; ohne `sha` übergeht ihn `last_merge` im Read-Model.
 */
async function left(r: JobRef, sha: string | undefined, where: string): Promise<JobOutcome> {
  step(r, 'finish', { new_sha: sha ?? null });
  await journal(r, 'finish', async () => new Skipped(`issue left its merge phase: ${where}`), {
    left: where,
  });
  const issue = await readIssue(r.deps, r.id);
  return merged(r, sha, r.job.kind === 'docs' ? docsFinished(issue) : issue.state === 'done');
}

/** Das Issue aus dem frischen Stand und die Prüfung, ob der Abschluss seines Jobs aussteht. */
type Finishing = { issue: Issue; due: (issue: Issue) => boolean };

/**
 * Liest das Issue für den Abschluss eines Issue- oder Doku-Jobs. `due` prüft `finishDue` gegen
 * den Auftrag aus diesem Lesen, aus dem `pickWorkflow` wie in Regel 3.1 den Workflow ableitet; so
 * prüft der Batch unter dem Write-Lock synchron dasselbe nach.
 */
async function readFinishing(r: JobRef): Promise<Finishing> {
  const ctx = await r.deps.as('backstube');
  const { snapshot } = await openSnapshot(ctx);
  const order = orderOfIssue(ctx, r.deps.db, snapshot, r.id);
  return { issue: issueIn(snapshot, r.id), due: (issue) => finishDue(r, issue, order) };
}

/** Wo ein Issue steht, das die Merge-Phase verlassen hat: seine Phase, ohne sie sein State. */
function leftOf(issue: Issue): string {
  return issue.state === 'done' ? 'done' : (backstubeView(issue).phase ?? issue.state);
}

/** Ein Issue-Job, dessen Issue im frischen Stand `backstube.merge: manual` trägt (Freigabe je Job). */
async function manualJob(r: Run): Promise<boolean> {
  if (r.job.kind !== 'issue') return false;
  return backstubeView(await readIssue(r.deps, r.id)).merge === 'manual';
}

/**
 * Der Abschluss-Batch eines Doku-Jobs aus dem frischen Stand (`finishDocs`); `keep` lässt Worktree
 * und Branch stehen, weil das Issue in Phase `merge` bleibt.
 */
function docsOps(
  r: Run,
  snapshot: BacklogSnapshot,
  due: (issue: Issue) => boolean,
  manifest: Manifest | undefined,
  sha: string | undefined,
  verify: number | undefined,
): { ops: Operation[]; keep?: true } {
  const issue = issueIn(snapshot, r.id);
  if (!due(issue)) return { ops: [] };
  const strict = snapshot.config.workflow.strict;
  const verified = verify === undefined ? {} : { verify };
  const comment: Operation[] =
    sha === undefined
      ? []
      : [
          {
            op: 'comment.add',
            id: r.id,
            body: mergedComment({ sha, target: r.target, ...verified }),
          },
        ];
  if (hasManifest(issue)) {
    // Erst nach dem Lesen angehängt: Der nächste Versuch liest es.
    if (manifest === undefined) throw new Error(`${r.id}: split.json appeared during the finish`);
    const rankAfter = maxRank(snapshot.issues.values());
    return {
      ops: [
        ...comment,
        ...splitOps(issue, manifest, { ...(sha === undefined ? {} : { sha }), rankAfter, strict }),
      ],
    };
  }
  const link: Operation[] =
    sha === undefined ? [] : [{ op: 'issue.link', id: r.id, repo: r.job.repo, ref: sha }];
  // Weder Manifest noch Teile: kein Split und kein Abschluss nach `close`; das Issue ginge sonst
  // mit gemergter Spec, aber ungebauten Plänen auf `done` (§2.5.5, Punkt 5).
  const parts = childrenIn(snapshot, r.id);
  if (parts.length === 0) {
    return {
      ops: [...link, ...comment, ...holdWaitingOps(issue, strict, docsWithoutPartsText(sha))],
    };
  }
  // Offene Teile (etwa während der `close`-Session wieder geöffnet): Das Issue ist nicht bereit,
  // es wartet wie nach dem Split auf `close`, und Regel 2.6 schließt es ab, sobald sie erledigt sind.
  const open = parts.filter((p) => !isSettled(p.state)).map((p) => p.id);
  if (open.length > 0) {
    return {
      ops: [
        ...link,
        ...comment,
        ...awaitPartsOps(issue, strict),
        { op: 'comment.add', id: r.id, body: docsOpenPartsText(open.sort()) },
      ],
    };
  }
  // Ein Teil `cancelled` oder `rejected`: nicht stillschweigend `done`, wie Regel 2.6 (§2.5.5,
  // Punkt 5); der Mensch entscheidet.
  const blocker = closeBlocker(snapshot, r.id);
  if (blocker !== undefined && 'stopped' in blocker) {
    const { stopped } = blocker;
    const reason = closePartStoppedText(stopped.id, stopped.state);
    return { ops: [...link, ...comment, ...holdWaitingOps(issue, strict, reason)] };
  }
  // Der Mensch hat das Issue angehalten oder blockiert: Sein Stand gewinnt gegen `done`. Dieser Fall
  // ist nur nach einer `close`-Runde erreichbar; der Batch hält Link und Merge-Kommentar fest und
  // lässt Phase `merge`, Worktree und Branch stehen. Nach einem `resume` stellt Regel 3.1 wieder
  // einen Doku-Job ein, der den Commit im Ziel findet und mit `closeOps` abschließt; der Wartezustand
  // stellte dagegen eine zweite `close`-Session auf einem schon abgeräumten Branch ein (Regel 2.6).
  if (isPaused(issue)) return { ops: [...link, ...comment], keep: true };
  return { ops: [...link, ...comment, ...closeOps(issue, closeParts(snapshot, r.id), strict)] };
}

/**
 * Hält ein Issue nach seinem Doku-Job aus dem Wartezustand nach dem Split an (`awaitPartsOps`,
 * dann `todo` → `on_hold` mit `reason`). Ein `resume` des Menschen führt so dorthin zurück, wo
 * Regel 2.6 das Issue abschließt, sobald seine Teile erledigt sind (`backstube.md §2.5.5`, Schritt
 * 3); in Phase `merge` stellte es sonst einen Merge-Job auf dem schon abgeräumten Branch ein, und
 * sein Slot belegte den Teilbaum.
 */
function holdWaitingOps(issue: Issue, strict: boolean, reason: string): Operation[] {
  return [
    // Steht das Issue schon auf `on_hold` oder `blocked`, endet `awaitPartsOps` auf `on_hold`: Ein
    // `blocked` ohne Hinweis ließe das Issue nach dem Ende des Blockers ohne Teile liegen.
    ...awaitPartsOps(issue, strict, 'hold'),
    ...(isPaused(issue)
      ? []
      : [{ op: 'issue.move', id: issue.id, from: 'todo', to: 'on_hold' } as const]),
    { op: 'comment.add', id: issue.id, body: reason },
  ];
}

/**
 * Steht der Abschluss eines Issue- oder Doku-Jobs noch aus? Nur, solange sein Issue nicht `done`
 * ist und auf der Phase mit `role: backstube` seines Workflows steht (`onBackstubePhase`), auf der
 * Regel 3.1 den Job eingestellt hat: Jeder Abschluss-Batch führt es aus dieser Phase heraus (`done`
 * bzw. der Wartezustand auf `close`), außer dem eines angehaltenen oder blockierten Issues, der nur
 * Link und Merge-Kommentar schreibt. Steht es anders da, war es ein Abbruch nach dem Batch, oder
 * der Mensch hat es inzwischen weitergesetzt, etwa wieder geöffnet und auf eine frühere Phase; dann
 * schreibt der Abschluss nichts (`backstube.md §2.6.3`, Wiederaufnahme, und §2.5.5, Schritt 3).
 * Kriterium ist die Rolle, nicht der Name `merge`: Wie Regel 3.1 folgt es dem Workflow des Issues.
 */
function finishDue(r: JobRef, issue: Issue, order: OrderRow | undefined): boolean {
  return mergeDue(issue, order, r.deps.cfg, r.deps.workflows);
}

/**
 * Steht das Issue so da, wie ein Abschluss-Batch eines Doku-Jobs es hinterlässt: `done` oder im
 * Wartezustand nach dem Split (`todo`, `backstube.phase: close`, `backstube.status: done`, ohne
 * Manifest), auch daraus angehalten (`holdWaitingOps`)? Dann holt das Abräumen nach einem Abbruch
 * nach; sonst gehören Worktree und Branch womöglich schon einer neuen Phase (wie `ownReopen`).
 */
function docsFinished(issue: Issue): boolean {
  if (issue.state === 'done') return true;
  const view = backstubeView(issue);
  const waiting = issue.state === 'todo' || (isPaused(issue) && issue.paused_from === 'todo');
  return waiting && view.phase === 'close' && view.status === 'done' && !hasManifest(issue);
}

/**
 * Steht das Issue so da, wie der eigene Reopen-Batch es hinterlässt (`on_hold` ohne
 * `backstube.phase`)? Dann war es ein Abbruch nach dem Batch, und das Abräumen holt nach. Sonst hat
 * der Mensch es geöffnet, und Worktree und Branch gehören womöglich schon einem neuen Build.
 */
function ownReopen(issue: Issue): boolean {
  return issue.state === 'on_hold' && backstubeView(issue).phase === undefined;
}

/** Der Abschluss-Batch eines Issue-Jobs, dessen Abschluss aussteht (`finishDue`). */
function mergedOps(r: Run, issue: Issue, sha: string, comment: string): Operation[] {
  const record: Operation[] = [
    { op: 'issue.link', id: r.id, repo: r.job.repo, ref: sha },
    { op: 'comment.add', id: r.id, body: comment },
  ];
  // Der Mensch hat das Issue nach dem Veröffentlichen angehalten oder blockiert: Sein Stand gewinnt
  // gegen `done` (im strikten Modus wäre der Move auch kein erlaubter Übergang). Der Batch hält nur
  // Link und Kommentar fest; Phase und Status bleiben. Nach einem `resume` stellt Regel 3.1 einen
  // neuen Merge-Job ein, der den Commit im Ziel findet und mit diesem Batch abschließt.
  if (isPaused(issue)) return record;
  return [
    ...record,
    ...editProps(issue, { 'backstube.status': null }),
    { op: 'issue.move', id: r.id, from: issue.state, to: 'done' },
  ];
}

/**
 * Der Reopen-Batch (`backstube.md §2.6.5`, »Rückgängig«): `issue.reopen` nach `backlog`, gleich
 * weiter nach `on_hold` mit `comment`, `backstube.phase` und `backstube.status` entfernt,
 * `backstube.round` und `backstube.attempts` auf 0. Ein wieder geöffnetes Issue stünde sonst
 * bereit, und der nächste Tick nähme es sofort wieder auf. Steht das Issue nicht mehr auf `done`
 * (ein Abbruch nach dem Batch, oder der Mensch hat es selbst geöffnet), schreibt er nichts.
 */
function reopenOps(issue: Issue, comment: string): Operation[] {
  if (issue.state !== 'done') return [];
  return [
    { op: 'issue.reopen', id: issue.id, from: 'done' },
    { op: 'issue.move', id: issue.id, from: 'backlog', to: 'on_hold' },
    { op: 'comment.add', id: issue.id, body: comment },
    ...editProps(issue, {
      'backstube.phase': null,
      'backstube.status': null,
      'backstube.round': 0,
      'backstube.attempts': 0,
    }),
  ];
}

// --- Freigabe ------------------------------------------------------------------------------------

/** States, in denen ein Issue schon angehalten ist; eine abgelehnte Freigabe hält es nicht erneut an. */
const STOPPED = ['on_hold', 'cancelled', 'rejected'];

/**
 * Die offene Frage »Mergen?« eines Issues, falls eine steht: `kind: decision`,
 * `backstube.asked_by: <issue>`, Titel `mergeApprovalTitle`, noch nicht entschieden. Bei mehreren
 * die kleinste ID.
 */
async function openApproval(deps: WriteDeps, issue: string): Promise<string | undefined> {
  const { snapshot } = await openSnapshot(await deps.as('backstube'));
  const open: string[] = [];
  for (const [id, stored] of snapshot.issues) {
    const d = stored.data;
    if (isMergeApproval(d, issue) && approvalOf(d) === 'pending') open.push(id);
  }
  return open.sort()[0];
}

/**
 * Stellt die Frage »Mergen?« (`backstube.md §2.6.5`, Freigabe je Job) in einem Batch als
 * `backstube`: `backstube.merge: manual` (nicht bei einem Doku-Job), die Entscheidung an den
 * Menschen (`manual`, wenn keine Pfade das Gate auslösten) und `blocked` mit `blocked_by` darauf. Danach `merge_gate:<job>` und
 * der Job auf `gated`. Steht schon eine offene Frage des Issues, gilt sie für diesen Job, und
 * nichts wird geschrieben: Ein Abbruch zwischen Batch und Zuordnung fragte sonst ein zweites Mal.
 * Liefert die ID der Entscheidung.
 */
export async function askMergeApproval(
  deps: Pick<EngineDeps, 'as' | 'cfg' | 'db' | 'now'>,
  job: MergeJobRow,
  target: Target,
  paths: string[],
): Promise<string> {
  const { issue } = target;
  let id = await openApproval(deps, issue);
  if (id !== undefined) checkExpect(await readIssue(deps, issue), target.expect);
  else {
    const refs = await writeIssue(deps, target, (current) => {
      const decision: OpOf<'issue.create'> = {
        op: 'issue.create',
        ref: '$d1',
        title: mergeApprovalTitle(issue),
        body: mergeApprovalBody({ issue, paths, manual: paths.length === 0 }),
        assignee: deps.cfg.human,
        props: { kind: 'decision', 'backstube.asked_by': issue },
      };
      if ((current.projects ?? []).length > 0) decision.projects = current.projects;
      if ((current.sprints ?? []).length > 0) decision.sprints = current.sprints;
      return [
        // Ein Doku-Job setzt das Feld nicht: Regel 3.3 liest es für ihn nie, und die Teile erbten
        // es über den Split (`backstube.md §2.5.5`, Schritt 2).
        ...(job.kind === 'docs' ? [] : editProps(current, { 'backstube.merge': 'manual' })),
        decision,
        { op: 'issue.move', id: issue, from: current.state, to: 'blocked', blocked_by: ['$d1'] },
      ];
    });
    id = refs.$d1 as string;
  }
  // Erst die Frage, dann die Zuordnung: Umgekehrt zeigte sie auf eine Frage, die es nie gab.
  kvSet(deps.db, `${MERGE_GATE_PREFIX}${job.id}`, id);
  updateMergeJob(deps.db, job.id, { status: 'gated', step: null }, deps.now());
  return id;
}

/**
 * Abgelehnte Freigabe (`backstube.md §2.6.5`): das Issue mit `reason` als Kommentar auf `on_hold`
 * (steht es schon angehalten, abgebrochen oder abgelehnt da, bleibt es unberührt), danach
 * `merge_gate:<job>` weg und der Job zurück auf `pending`. Setzt der Mensch das Issue fort, fragt
 * die Queue wegen `backstube.merge: manual` erneut. Bricht es nach dem Hold ab, findet der nächste
 * Tick die abgelehnte Zuordnung noch und räumt nur noch auf. Runner und `drop_job` teilen es.
 */
export async function dropApproval(
  deps: Pick<EngineDeps, 'as' | 'db' | 'now'>,
  job: number,
  target: Target,
  reason: string,
): Promise<{ held: string }> {
  await writeIssue(deps, target, (issue) =>
    STOPPED.includes(issue.state)
      ? []
      : [
          { op: 'issue.move', id: target.issue, from: issue.state, to: 'on_hold' },
          { op: 'comment.add', id: target.issue, body: reason },
        ],
  );
  kvDelete(deps.db, `${MERGE_GATE_PREFIX}${job}`);
  updateMergeJob(deps.db, job, { status: 'pending', step: null }, deps.now());
  return { held: reason };
}
