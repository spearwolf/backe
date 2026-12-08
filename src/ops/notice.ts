import type { Issue } from '../core/schemas.ts';
import type { BacklogSnapshot } from '../store/snapshot.ts';
import { isUnblockable } from './graph.ts';
import { m } from './notice.messages.ts';
import type { Operation } from './operation.ts';

/** Hinweise, die eine Operation neben ihrem Ergebnis meldet. */
export type NoticeCode =
  | 'open_children'
  | 'forced_done'
  | 'blocker_deleted'
  | 'settled_dependency'
  | 'unblockable'
  | 'id_rewritten'
  | 'claim_local'
  | 'claim_lost'
  | 'unknown_repo'
  | 'repo_registered'
  | 'repo_without_url'
  | 'repo_entry_kept'
  | 'kind_prop';

/** `repo` und `path` trägt `repo_registered`: Nick und gebundener Pfad (repos.md §2.6). */
export type Notice = {
  code: NoticeCode;
  message: string;
  ids: string[];
  repo?: string;
  path?: string;
};

/** Hinweis auf abgebrochene oder abgelehnte `depends_on` eines Issues (backe.md §2.22). */
export function settledDependencyNotice(s: BacklogSnapshot, issue: Issue): Notice | undefined {
  const settled = (issue.depends_on ?? []).filter((d) => {
    const state = s.issues.get(d)?.data.state;
    return state === 'cancelled' || state === 'rejected';
  });
  if (settled.length === 0) return undefined;
  return {
    code: 'settled_dependency',
    message: m.settledDependency(issue.id, settled.join(', ')),
    ids: settled,
  };
}

/**
 * Hinweis auf entblockbare Issues (backe.md §2.6): alle Blocker erledigt; war ein Blocker
 * `cancelled` oder `rejected` statt `done`, steht das ausdrücklich dabei. Nicht entblockbare
 * Issues der Eingabe werden ignoriert.
 */
export function unblockableNotice(
  s: BacklogSnapshot,
  issues: readonly Issue[],
): Notice | undefined {
  const unblockable = issues.filter((i) => isUnblockable(s, i.id));
  if (unblockable.length === 0) return undefined;
  const parts = unblockable.map((i) => {
    const odd = (i.blocked_by ?? []).flatMap((b) => {
      const state = s.issues.get(b)?.data.state;
      return state === 'cancelled' || state === 'rejected' ? [`${b} (${state})`] : [];
    });
    return odd.length > 0 ? m.notDone(i.id, odd.join(', ')) : i.id;
  });
  return {
    code: 'unblockable',
    message: m.allBlockersSettled(parts.join('; ')),
    ids: unblockable.map((i) => i.id),
  };
}

/**
 * Hinweis auf Writes, die `props.kind: decision` setzen: Ab Formatversion 2 ist die Entscheidung
 * ein Typ (rueckfragen.md §2.11.6).
 */
export function kindPropNotice(ops: readonly Operation[]): Notice | undefined {
  const ids: string[] = [];
  for (const op of ops) {
    if (op.op === 'issue.create' && op.props?.kind === 'decision' && op.id !== undefined) {
      ids.push(op.id);
    } else if (op.op === 'issue.edit' && op.props?.kind?.to === 'decision') {
      ids.push(op.id);
    }
  }
  if (ids.length === 0) return undefined;
  return { code: 'kind_prop', message: m.kindProp(ids.join(', ')), ids };
}
