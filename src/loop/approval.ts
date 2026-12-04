/**
 * Freigabe eines Proposals im Entwurf (`backstube.md §2.5.7` Punkt 2): Die Backstube fragt sie
 * als Entscheidung an, und nach der Freigabe setzt sie die Status-Zeile im Branch des Issues. Git
 * braucht der Mensch dafür nicht.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Issue } from '../core/schemas.ts';
import { git } from '../git/exec.ts';
import type { OpOf } from '../ops/operation.ts';
import { authorOf } from '../services/env.ts';
import { openSnapshot } from '../services/read.ts';
import {
  approvalBody,
  approvalComment,
  approvalCommit,
  approvalOptions,
  approvalTitle,
  holdText,
} from './backlog-texts.ts';
import { hold, type Target, type WriteDeps, writeBackstube, writeIssue } from './backlog-writes.ts';
import type { LoopConfig } from './config.ts';
import { kvDelete, kvGet, kvSet } from './db/tables.ts';
import { gitIdentity } from './merge/git.ts';
import { approvalOf, specifyStatus } from './proposal.ts';

/** `kv`-Präfix: die abgelehnte Freigabe, mit der das Issue zuletzt angehalten wurde. */
export const PROPOSAL_DECLINED_PREFIX = 'proposal_declined:';

type ApprovalDeps = WriteDeps & { db: DatabaseSync; cfg: LoopConfig };

/**
 * Vor dem ersten Start eines Issues, dessen Proposal im Entwurf steht: Eine erledigte Freigabe
 * lässt es starten (`approved`). Sonst wartet es auf `blocked`, auf eine offene Freigabe für
 * dasselbe Proposal oder eine neue (`awaiting`). Eine abgelehnte hält es an (`held`); setzt der
 * Mensch es danach fort, fragt die Backstube neu.
 */
export async function approvalGate(
  deps: ApprovalDeps,
  t: Target,
  issue: Issue,
  proposal: { path: string; status: string; repo: string },
): Promise<{ approved: string } | { awaiting: string } | { held: string }> {
  const { path, repo } = proposal;
  const { snapshot } = await openSnapshot(await deps.as('backstube'));
  const found = approvalOf(
    [...snapshot.issues.values()].map((stored) => stored.data),
    path,
    repo,
  );
  if (found?.state === 'approved') return { approved: found.id };
  const key = `${PROPOSAL_DECLINED_PREFIX}${issue.id}`;
  if (found?.state === 'declined' && kvGet(deps.db, key) !== found.id) {
    kvSet(deps.db, key, found.id);
    return hold(
      deps,
      t,
      holdText({ code: 'proposal_declined', detail: { path, decision: found.id } }),
    );
  }
  kvDelete(deps.db, key);
  if (found?.state === 'open') {
    await writeIssue(deps, t, (current) => [
      { op: 'issue.move', id: t.issue, from: current.state, to: 'blocked', blocked_by: [found.id] },
      { op: 'comment.add', id: t.issue, body: approvalComment(found.id, path) },
    ]);
    return { awaiting: found.id };
  }
  const refs = await writeIssue(deps, t, (current) => {
    const decision: OpOf<'issue.create'> = {
      op: 'issue.create',
      ref: '$a1',
      title: approvalTitle(path),
      body: approvalBody(t.issue, path, proposal.status),
      assignee: deps.cfg.human,
      repos: [repo],
      props: {
        kind: 'decision',
        'backstube.proposal': path,
        'decision.options': approvalOptions(t.issue),
        'decision.recommended': 'approve',
      },
    };
    if ((current.projects ?? []).length > 0) decision.projects = current.projects;
    if ((current.sprints ?? []).length > 0) decision.sprints = current.sprints;
    return [
      decision,
      { op: 'issue.move', id: t.issue, from: current.state, to: 'blocked', blocked_by: ['$a1'] },
    ];
  });
  const id = refs.$a1 as string;
  await writeBackstube(deps, () => [
    { op: 'comment.add', id: t.issue, body: approvalComment(id, path) },
  ]);
  return { awaiting: id };
}

/**
 * Nach der Freigabe `decision`: im Arbeitsverzeichnis `cwd` die Status-Zeile des Proposals auf
 * `spezifiziert` setzen und als `backstube` committen. Steht im letzten Commit schon kein Entwurf
 * mehr, etwa nach einem abgebrochenen Start, bleibt alles, wie es ist. Entschieden wird nach dem
 * Commit, nicht nach der Datei: Lehnt etwa ein Hook den Commit ab, stellt die Funktion die Datei
 * wieder her und wirft, und der nächste Versuch committet erneut, statt eine geänderte Zeile
 * liegen zu lassen.
 */
export async function specifyInBranch(
  deps: WriteDeps,
  cwd: string,
  path: string,
  decision: string,
): Promise<void> {
  const committed = await git(['show', `HEAD:./${path}`], { cwd });
  const specified = specifyStatus(committed.stdout);
  if (specified === undefined) return;
  await writeFile(join(cwd, path), specified);
  const { snapshot } = await openSnapshot(await deps.as('backstube'));
  const name = snapshot.users.get('backstube')?.data.name ?? 'backstube';
  try {
    await git(
      [
        ...gitIdentity(authorOf('backstube', name)),
        'commit',
        '-q',
        '-m',
        approvalCommit(path, decision),
        '--',
        path,
      ],
      { cwd },
    );
  } catch (error) {
    await git(['checkout', '--', path], { cwd });
    throw error;
  }
}
