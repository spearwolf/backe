/**
 * Vorbereitung einer `integrate`-Runde nach `backstube.md §2.6.4` (Punkte 1 und 2) und §2.7.1:
 * den frisch geholten Ziel-Branch in den Issue-Branch mergen, Konfliktmarker stehen lassen, das
 * Feedback-Objekt bauen und als Anhang `integrate-<round>.json` ans Issue hängen. Den Batch, der
 * das Issue in die Phase `integrate` setzt, und den Start der Session macht der Executor.
 *
 * Wiederaufnahme: Steht im Worktree noch der Merge eines abgebrochenen Versuchs (`MERGE_HEAD`),
 * setzt die Vorbereitung auf ihm auf, statt neu zu mergen, und `integrate_head:<issue>` bleibt.
 * Ein Anhang gleichen Namens, auf den keine andere Zeile in `failures` verweist, stammt von einem
 * solchen Versuch derselben Runde und wird nicht ein zweites Mal angehängt.
 *
 * Dazu der frische Stand vor einer Phase mit `fresh_base` (`mergeFreshBase`, §2.6.1): derselbe
 * Merge des Ziel-Branches, aber ein Konflikt wird abgebrochen und als Runde ohne Merge-Job gebucht.
 */
import { readFile } from 'node:fs/promises';
import { BackeError } from '../../core/errors.ts';
import type { Issue } from '../../core/schemas.ts';
import { git } from '../../git/exec.ts';
import { addAttachment, getAttachment } from '../../services/attachments.ts';
import { authorOf } from '../../services/env.ts';
import { openSnapshot } from '../../services/read.ts';
import type { locateRepo } from '../../services/repo-local.ts';
import { targetMergeFailedText } from '../backlog-texts.ts';
import {
  type FailureRow,
  kvDelete,
  kvGet,
  kvSet,
  listFailures,
  listMergeJobs,
} from '../db/tables.ts';
import type { EngineDeps } from '../execute.ts';
import { issueBranch } from '../workdirs.ts';
import { matchingRemote, resolveBase } from '../worktree.ts';
import { buildFeedback, type FeedbackObject, filesFromOutput } from './feedback.ts';
import { BacklogLineError, issuesSince, mergeTargetInto, pendingMerge } from './git.ts';
import { m } from './integrate.messages.ts';
import { mergeWorktreePath } from './worktree.ts';

/** `kv`-Schlüssel der Spitze des Issue-Branches vor dem Sync (`backstube.md §2.6.4`, Punkt 1). */
export const integrateHeadKey = (issue: string): string => `integrate_head:${issue}`;

/** `kv`-Schlüssel der Phase, in die `integrate` nach einem Konflikt beim frischen Stand zurückführt. */
export const integrateReturnKey = (issue: string): string => `integrate_return:${issue}`;

/** Länge der gekürzten Commits im Feedback-Objekt und im Start-Prompt, wie im Beispiel aus §2.7.1. */
export const SHORT_SHA = 7;

/**
 * Name des Feedback-Anhangs der Runde `round` für die Zeile `failure`: `integrate-<round>.json`.
 * Nach einem Fortsetzen mit `backstube.round: 0` (`backstube.md §2.7.4`) beginnen die Runden von
 * vorn; trägt eine andere Zeile den Namen schon, heißt der Anhang `integrate-<round>-<id>.json`.
 */
export function feedbackName(rows: readonly FailureRow[], failure: FailureRow, round: number) {
  const taken = new Set(rows.filter((r) => r.id !== failure.id).map((r) => r.feedback));
  const plain = `integrate-${round}.json`;
  return taken.has(plain) ? `integrate-${round}-${failure.id}.json` : plain;
}

/** Hat das Issue einen Anhang dieses Namens? */
export const attached = (issue: Issue, name: string): boolean =>
  (issue.attachments ?? []).some((a) => a.name === name);

type Repo = Awaited<ReturnType<typeof locateRepo>>;

export type IntegrateInput = {
  deps: EngineDeps;
  issue: Issue;
  /** Das Arbeitsverzeichnis der Session (mit `backstube.dir` ein Unterverzeichnis des Worktrees). */
  cwd: string;
  repo: Repo;
  failure: FailureRow;
  /** Die Runde, die beginnt: `backstube.round + 1`. */
  round: number;
  /** Name des Feedback-Anhangs (`feedbackName`). */
  name: string;
};

async function stdout(args: string[], cwd: string, okExitCodes?: number[]) {
  const r = await git(args, { cwd, ...(okExitCodes === undefined ? {} : { okExitCodes }) });
  return r.exitCode === 0 ? r.stdout.trim() : undefined;
}

/** Autor der Merge-Commits der Backstube: die Identität `backstube` mit ihrem Namen im Backlog. */
async function backstubeAuthor(deps: EngineDeps) {
  const { snapshot } = await openSnapshot(await deps.as('backstube'));
  return authorOf('backstube', snapshot.users.get('backstube')?.data.name ?? 'backstube');
}

/** Inhalt der Verify-Ausgabe `name` am Issue; fehlt sie, ist sie leer. */
async function verifyLog(deps: EngineDeps, issue: string, name: string | null): Promise<string> {
  if (name === null) return '';
  try {
    const attachment = await getAttachment(await deps.as('backstube'), issue, name);
    return 'path' in attachment ? await readFile(attachment.path, 'utf8') : '';
  } catch (error) {
    if (error instanceof BackeError && error.code === 'not_found') return '';
    throw error;
  }
}

/**
 * Ein unerwarteter Fehler beim Merge des Ziel-Branches in den Issue-Branch: die Meldung aus dem
 * Katalog, fürs Backlog eine feste englische Zeile (`BacklogLineError`), deren Grund die
 * Backlog-Zeile der Ursache ist, sofern sie eine trägt.
 */
function targetMergeError(branch: string, ref: string, cause: unknown): BacklogLineError {
  const reason = cause instanceof Error ? cause.message : String(cause);
  const line = cause instanceof BacklogLineError ? cause.backlogLine : firstLine(reason);
  return new BacklogLineError(
    m.mergeFailed(branch, ref, reason),
    targetMergeFailedText(branch, ref, line),
  );
}

const firstLine = (text: string): string => text.split('\n').find((l) => l.trim() !== '') ?? text;

/**
 * Merged den frisch geholten Ziel-Branch in den Worktree des Issues, baut das Feedback-Objekt und
 * hängt es an (`backstube.md §2.6.4`, §2.7.1). Der Abzweigpunkt für `since` ist der gemeinsame
 * Vorfahr von Issue-Branch und Ziel vor dem Merge. Stehen im Worktree Dateien, die der Merge
 * überschriebe, merged nichts, und das Ergebnis nennt sie (`overwritten`) samt Ziel-Ref; das Issue
 * hält dann der Aufrufer an. Scheitert `git merge` sonst ohne Konflikt, wirft das `unexpected`; der
 * nächste Tick versucht es neu, und der Executor zählt die Fehler (`integrate_errors:<failure-id>`).
 */
export async function syncIntegrate(
  i: IntegrateInput,
): Promise<FeedbackObject | { overwritten: string[]; target: string }> {
  const { deps, failure } = i;
  const id = i.issue.id as string;
  const ctx = await deps.as('backstube');
  const worktree = (await stdout(['rev-parse', '--show-toplevel'], i.cwd)) as string;
  const base = await resolveBase(i.repo.path, {
    canonical: i.repo.canonical,
    defaultRef: i.repo.defaultRef as string,
  });
  const tip = (await stdout(['rev-parse', 'HEAD'], worktree)) as string;
  const fork = await stdout(['merge-base', tip, base.ref], worktree, [1]);
  let conflicts = await pendingMerge(worktree);
  if (conflicts === undefined) {
    const before = kvGet(deps.db, integrateHeadKey(id));
    kvSet(deps.db, integrateHeadKey(id), tip);
    const author = await backstubeAuthor(i.deps);
    let merged: Awaited<ReturnType<typeof mergeTargetInto>>;
    try {
      merged = await mergeTargetInto({ worktree, ref: base.ref, author });
    } catch (error) {
      throw targetMergeError(issueBranch(id), base.ref, error);
    }
    if ('overwritten' in merged) {
      // Nichts gemerged: Die Spitze vor dem Sync bleibt die der früheren Runde.
      if (before === undefined) kvDelete(deps.db, integrateHeadKey(id));
      else kvSet(deps.db, integrateHeadKey(id), before);
      return { overwritten: merged.overwritten, target: base.ref };
    }
    conflicts = merged.ok ? [] : merged.conflicts;
  }
  const since = fork === undefined ? [] : await issuesSince(i.repo.path, fork, base.ref);

  const job = listMergeJobs(deps.db).find((j) => j.id === failure.merge_job_id);
  const history = listFailures(deps.db, id)
    .filter((f) => f.id < failure.id)
    .sort((a, b) => a.id - b.id)
    .map((f) => ({ round: f.round, kind: f.kind, fingerprint: f.fingerprint }));
  let output: string;
  let files = conflicts;
  const log = failure.kind === 'verify_failed' ? (job?.log_ref ?? null) : null;
  if (failure.kind === 'verify_failed') {
    output = await verifyLog(deps, id, log);
    // Pfade im Log sind die des Merge-Worktrees, in dem Verify lief (`backstube.md §2.6.2`).
    const root = mergeWorktreePath(deps.cfg, deps.paths, ctx.homes, i.repo.name);
    files = [...new Set([...filesFromOutput(output, root), ...conflicts])].sort();
  } else {
    output = [`Merging ${base.ref} left conflicts in:`, ...conflicts.map((f) => `- ${f}`)].join(
      '\n',
    );
  }
  // Ohne Job (Konflikt beim frischen Stand, `backstube.md §2.6.1`) die Spitze des Ziel-Branches.
  const baseSha =
    failure.merge_job_id === null
      ? ((await stdout(['rev-parse', base.ref], worktree)) ?? '')
      : (job?.base_sha ?? '');
  const feedback = buildFeedback({
    kind: failure.kind,
    round: i.round,
    base: baseSha.slice(0, SHORT_SHA),
    files,
    fingerprint: failure.fingerprint,
    history,
    since,
    ...(log === null ? {} : { log }),
    output,
  });
  if (!attached(i.issue, i.name)) {
    await addAttachment(ctx, id, {
      name: i.name,
      source: { kind: 'json', text: JSON.stringify(feedback) },
    });
  }
  return feedback;
}

/**
 * Ergebnis des frischen Stands (`mergeFreshBase`): gemerged, ohne Ziel-Ref nichts zu mergen
 * (`skipped`), Konflikt (abgebrochen, nichts gemerged) oder Dateien im Worktree, die der Merge
 * überschriebe. `fetchFailed` nennt einen gescheiterten Fetch; gemerged wurde dann der zuletzt
 * geholte Stand.
 */
export type FreshBase = (
  | { merged: true }
  | { skipped: true }
  | { conflicts: string[]; target: string }
  | { overwritten: string[]; target: string }
) & { fetchFailed?: string };

/**
 * Frischer Stand vor einer Phase mit `fresh_base` (`backstube.md §2.6.1`): den frisch geholten
 * Ziel-Branch (`<basis>` nach §2.5.3, Punkt 2) in den Issue-Branch mergen. Ein Konflikt bricht den
 * Merge ab (`git merge --abort`), denn die Runde, die ihn löst, merged in `syncIntegrate` neu.
 * Ein gescheiterter Fetch hält nichts an (§2.5.3): Dann merged der zuletzt geholte Stand des
 * Remote-Tracking-Refs; fehlt der, merged nichts. Einen Merge, den ein abgebrochener Versuch im
 * Worktree stehen ließ (`MERGE_HEAD`), bricht der nächste zuerst ab. Scheitert `git merge` sonst
 * (etwa an einem Hook), wirft das `unexpected`, ohne einen Merge stehen zu lassen; der Executor
 * zählt die Fehler (`fresh_base_errors:<issue>`).
 */
export async function mergeFreshBase(i: {
  deps: EngineDeps;
  /** Das Arbeitsverzeichnis der Session (mit `backstube.dir` ein Unterverzeichnis des Worktrees). */
  cwd: string;
  repo: Repo;
  /** Der Issue-Branch, für die Fehlermeldung. */
  branch: string;
}): Promise<FreshBase> {
  const worktree = (await stdout(['rev-parse', '--show-toplevel'], i.cwd)) as string;
  const abortLeftover = async () => {
    if ((await pendingMerge(worktree)) !== undefined) {
      await git(['merge', '--abort'], { cwd: worktree });
    }
  };
  await abortLeftover();
  const defaultRef = i.repo.defaultRef as string;
  let ref: string;
  let fetch: { fetchFailed?: string } = {};
  try {
    ref = (await resolveBase(i.repo.path, { canonical: i.repo.canonical, defaultRef })).ref;
  } catch (error) {
    if (!(error instanceof BackeError)) throw error;
    fetch = { fetchFailed: error.message };
    const remote = await matchingRemote(i.repo.path, i.repo.canonical);
    ref =
      remote === undefined ? `refs/heads/${defaultRef}` : `refs/remotes/${remote}/${defaultRef}`;
    if ((await stdout(['rev-parse', '-q', '--verify', ref], worktree, [1])) === undefined) {
      return { skipped: true, ...fetch };
    }
  }
  let merged: Awaited<ReturnType<typeof mergeTargetInto>>;
  try {
    merged = await mergeTargetInto({ worktree, ref, author: await backstubeAuthor(i.deps) });
  } catch (error) {
    await abortLeftover();
    throw targetMergeError(i.branch, ref, error);
  }
  if (merged.ok) return { merged: true, ...fetch };
  if ('overwritten' in merged) return { overwritten: merged.overwritten, target: ref, ...fetch };
  await git(['merge', '--abort'], { cwd: worktree });
  return { conflicts: merged.conflicts, target: ref, ...fetch };
}
