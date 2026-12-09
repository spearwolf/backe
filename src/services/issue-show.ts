/**
 * `issue show` (backe.md §2.6, §2.22, §2.23): ein Issue mit Vorfahren, Abhängigkeiten,
 * Abhängigen, Sub-Issues, Fortschritt und Kommentaren. Liest nur.
 */
import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { ResolvedContext } from '../context/resolve.ts';
import { questionnaire } from '../core/decision.ts';
import { BackeError } from '../core/errors.ts';
import type { Answer, Comment, Issue } from '../core/schemas.ts';
import type { State } from '../core/state.ts';
import { ancestors, childProgress, graphOf } from '../ops/graph.ts';
import type { Notice } from '../ops/notice.ts';
import { settledDependencyNotice, unblockableNotice } from '../ops/notice.ts';
import { compareIssues } from '../ops/order.ts';
import { listComments, type StoredEntity } from '../store/snapshot.ts';
import { m } from './issue-show.messages.ts';
import { openSnapshot, resolveIssueRef } from './read.ts';

export type IssueRefView = { id: string; state: State; title: string; assignee?: string };

/** Eine Referenz, deren Issue es im Backlog nicht (mehr) gibt. */
export type MissingRefView = { id: string; missing: true };

export type CommentView = {
  file: string;
  author: string;
  created: string;
  kind?: 'transition';
  from?: State;
  to?: State;
  /** Die Antwort, die ein `reopen` aus `done` entfernt hat (rueckfragen.md §2.11.2). */
  answer?: Answer;
  body: string;
};

export type IssueDetail = {
  issue: Issue;
  body: string;
  raw: string;
  parents: IssueRefView[];
  /** Blocker aus `blocked_by` mit ihrem State, in der Reihenfolge der Datei. */
  blockedBy: IssueRefView[];
  /** `depends_on` in der Reihenfolge der Datei; eine ID ohne Issue bleibt als `missing` stehen. */
  dependsOn: (IssueRefView | MissingRefView)[];
  dependents: IssueRefView[];
  children: IssueRefView[];
  progress?: { settled: number; total: number };
  commentsCount: number;
  lastReason?: CommentView;
  comments: CommentView[];
  rawComments: string[];
  notices: Notice[];
  /** Die übrigen offenen Entscheidungen desselben Fragebogens (rueckfragen.md §2.11.5). */
  questionnaire?: IssueRefView[];
  /**
   * Formatversion des Backlogs: Nur unter 2 ist `props.kind: decision` eine Entscheidung
   * (backe.md §2.25).
   */
  formatVersion: number;
};

export function commentView(c: StoredEntity<Comment>): CommentView {
  const { author, created, kind, from, to, answer } = c.data;
  return {
    file: basename(c.path),
    author,
    created,
    ...(kind === 'transition'
      ? { kind, from, to, ...(answer === undefined ? {} : { answer }) }
      : {}),
    body: c.body,
  };
}

export async function showIssue(
  ctx: ResolvedContext,
  ref: string,
  opts: { comments?: number | 'all' } = {},
): Promise<IssueDetail> {
  const want = opts.comments ?? 0;
  if (want !== 'all' && (!Number.isInteger(want) || want < 0)) {
    throw new BackeError('validation', m.invalidCommentCount(want), {
      hint: m.commentCountExpects,
    });
  }
  const { root, snapshot: s } = await openSnapshot(ctx);
  const id = resolveIssueRef(s, ref);
  const stored = s.issues.get(id) as StoredEntity<Issue>;
  const issue = stored.data;
  const view = (other: string): IssueRefView[] => {
    const o = s.issues.get(other)?.data;
    return o === undefined
      ? []
      : [
          {
            id: o.id,
            state: o.state,
            title: o.title,
            ...(o.assignee === undefined ? {} : { assignee: o.assignee }),
          },
        ];
  };
  const sorted = (ids: readonly string[] | undefined): IssueRefView[] =>
    (ids ?? [])
      .flatMap((x) => s.issues.get(x)?.data ?? [])
      .sort(compareIssues)
      .flatMap((i) => view(i.id));

  const graph = graphOf(s);
  const childIds = graph.children.get(id) ?? [];
  const progress = childProgress(s, id);

  const all = await listComments(root, id);
  const lastTransition = all.findLast(
    (c) => c.data.kind === 'transition' && c.data.to === issue.state,
  );
  const lastReason = lastTransition === undefined ? undefined : commentView(lastTransition);
  const picked = want === 'all' ? all : want === 0 ? [] : all.slice(-want);

  const others = questionnaire(s, issue).flatMap((o) => view(o.id));

  const notices = [settledDependencyNotice(s, issue), unblockableNotice(s, [issue])].filter(
    (n): n is Notice => n !== undefined,
  );

  return {
    issue,
    body: stored.body,
    raw: await readFile(join(root, stored.path), 'utf8'),
    parents: ancestors(s, id).flatMap(view),
    blockedBy: (issue.blocked_by ?? []).flatMap(view),
    dependsOn: (issue.depends_on ?? []).map((dep) => view(dep)[0] ?? { id: dep, missing: true }),
    dependents: sorted(graph.dependents.get(id)),
    children: sorted(childIds),
    ...(progress === undefined ? {} : { progress }),
    commentsCount: all.length,
    ...(lastReason ? { lastReason } : {}),
    comments: picked.map(commentView),
    rawComments: await Promise.all(picked.map((c) => readFile(join(root, c.path), 'utf8'))),
    notices,
    ...(others.length === 0 ? {} : { questionnaire: others }),
    formatVersion: s.config.version,
  };
}
