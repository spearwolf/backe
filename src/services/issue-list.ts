/**
 * `issue list` (backe.md §2.17, §2.18): Filter aus Kontext und Flags, Properties, Bereitschaft,
 * Sortierung, Baumansicht und Limit. Liest nur; der Snapshot kommt aus der Arbeitskopie.
 */
import type { ResolvedContext } from '../context/resolve.ts';
import { BackeError } from '../core/errors.ts';
import type { State } from '../core/state.ts';
import { type SelectedIssue, selectIssues } from '../ops/issue-query.ts';
import { checkPropFilter, parsePropFilter } from '../ops/props.ts';
import type { BacklogSnapshot, Problem } from '../store/snapshot.ts';
import { m } from './issue-list.messages.ts';
import {
  effectiveFilter,
  type ListHeader,
  normalizeStates,
  openSnapshot,
  resolveHandle,
  resolveIssueRef,
} from './read.ts';

export type IssueListQuery = {
  states?: string[];
  projects?: string[];
  exact?: boolean;
  sprints?: string[];
  repos?: string[];
  /** `me`, `none` (kein Assignee) oder ein Handle. */
  assignee?: string;
  creator?: string;
  mode?: 'blocked' | 'unblockable' | 'ready';
  parent?: string;
  topLevel?: boolean;
  props?: string[];
  hasProps?: string[];
  text?: string;
  tree?: boolean;
  sort?: 'rank' | 'created';
  all?: boolean;
  limit?: number;
  type?: 'decision';
  /** `human`, `agent`, `me` oder ein Handle (rueckfragen.md §2.11.4). */
  decidedBy?: string;
};

export type IssueListItem = SelectedIssue;

export type IssueListResult = {
  header: ListHeader;
  items: IssueListItem[];
  truncated: boolean;
  problems: Problem[];
};

/** `--sort rank|created` für `issue list` und `sprint show`; sonst `validation`. */
export function listSort(value: string | undefined): IssueListQuery['sort'] {
  if (value === undefined || value === 'rank' || value === 'created') return value;
  throw new BackeError('validation', m.invalidSort(value), {
    hint: m.sortChoices,
  });
}

export async function listIssues(
  ctx: ResolvedContext,
  q: IssueListQuery,
): Promise<IssueListResult> {
  // Die Eingabe zuerst: Ein falsches `--state` ist `validation`, auch ohne Arbeitskopie, und
  // kostet kein Laden des Backlogs.
  const states = checkListQuery(q);
  const { snapshot } = await openSnapshot(ctx);
  return selectListed(ctx, snapshot, q, states);
}

/** Prüft die Anfrage ohne Backlog; liefert die normalisierten States. */
function checkListQuery(q: IssueListQuery): State[] | 'all' | undefined {
  if (q.parent !== undefined && q.topLevel === true) {
    throw new BackeError('usage', m.parentAndTopLevelExclusive);
  }
  if (q.limit !== undefined && !(Number.isInteger(q.limit) && q.limit >= 1)) {
    throw new BackeError('validation', m.invalidLimit(q.limit), {
      hint: m.limitExpects,
    });
  }
  return q.states === undefined ? undefined : normalizeStates(q.states);
}

/**
 * Wie `listIssues`, über einen schon geladenen Snapshot `s` statt der Arbeitskopie des Kontexts;
 * den Kontext braucht es nur für Handles und Kontextfilter.
 */
export function listIssuesIn(
  ctx: ResolvedContext,
  s: BacklogSnapshot,
  q: IssueListQuery,
): IssueListResult {
  return selectListed(ctx, s, q, checkListQuery(q));
}

/** Filtert `s` nach der geprüften Anfrage `q` mit ihren normalisierten `states`. */
function selectListed(
  ctx: ResolvedContext,
  s: BacklogSnapshot,
  q: IssueListQuery,
  states: State[] | 'all' | undefined,
): IssueListResult {
  const assignee =
    q.assignee === undefined || q.assignee === 'none' ? q.assignee : resolveHandle(ctx, q.assignee);
  const creator = q.creator === undefined ? undefined : resolveHandle(ctx, q.creator);
  const decidedBy =
    q.decidedBy === undefined || q.decidedBy === 'human' || q.decidedBy === 'agent'
      ? q.decidedBy
      : resolveHandle(ctx, q.decidedBy);
  const parent = q.parent === undefined ? undefined : resolveIssueRef(s, q.parent);
  const propFilters = (q.props ?? []).map(parsePropFilter);
  for (const f of propFilters) checkPropFilter(f, s.config);
  const needle = q.text?.toLowerCase();

  const filter = effectiveFilter(
    ctx,
    {
      ...(q.projects === undefined ? {} : { project: q.projects }),
      ...(q.sprints === undefined ? {} : { sprint: q.sprints }),
      ...(q.repos === undefined ? {} : { repo: q.repos }),
    },
    q.all === true,
  );

  const ordered = selectIssues(s, {
    ...(states === undefined ? {} : { states }),
    filter,
    exact: q.exact === true,
    ...(assignee === undefined ? {} : { assignee }),
    ...(creator === undefined ? {} : { creator }),
    ...(parent === undefined ? {} : { parent }),
    topLevel: q.topLevel === true,
    props: propFilters,
    ...(q.hasProps === undefined ? {} : { hasProps: q.hasProps }),
    ...(q.mode === undefined ? {} : { mode: q.mode }),
    ...(needle === undefined ? {} : { text: needle }),
    tree: q.tree === true,
    ...(q.sort === undefined ? {} : { sort: q.sort }),
    ...(q.type === undefined ? {} : { type: q.type }),
    ...(decidedBy === undefined ? {} : { decidedBy }),
  });

  const cut = q.limit === undefined ? ordered : ordered.slice(0, q.limit);
  return {
    header: filter.header,
    items: cut,
    truncated: cut.length < ordered.length,
    problems: s.problems.filter((p) => p.kind === 'issue'),
  };
}
