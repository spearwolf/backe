/** Sprints (backe.md §2.10, §2.14, §2.18): anlegen, listen, zeigen, bearbeiten, abschließen. */
import type { ResolvedContext } from '../context/resolve.ts';
import { compareCodeUnits } from '../core/compare.ts';
import { BackeError } from '../core/errors.ts';
import type { Issue, Sprint } from '../core/schemas.ts';
import { isSettled, type State } from '../core/state.ts';
import { compareCreated, hasOpenDeps, matchesFilter } from '../ops/issue-query.ts';
import type { OpOf } from '../ops/operation.ts';
import { compareIssues } from '../ops/order.ts';
import type { IssueListItem } from './issue-list.ts';
import { bodyEdit } from './issues.ts';
import { type WriteOutcome, writeOp } from './outcome.ts';
import { effectiveFilter, type ListHeader, openSnapshot } from './read.ts';
import { m } from './sprints.messages.ts';
import type { WriteDeps } from './write.ts';

/** Reihenfolge der States in Gruppen und Zählungen: Hauptlinie, Pausen, Abbrüche. */
export const STATE_ORDER: readonly State[] = [
  'backlog',
  'todo',
  'in_progress',
  'review',
  'done',
  'blocked',
  'on_hold',
  'cancelled',
  'rejected',
];

export function createSprint(
  ctx: ResolvedContext,
  input: { slug: string; title?: string; start?: string; end?: string; body?: string },
  deps?: WriteDeps,
): Promise<WriteOutcome> {
  const op: OpOf<'sprint.create'> = {
    op: 'sprint.create',
    slug: input.slug,
    title: input.title ?? input.slug,
  };
  if (input.start !== undefined) op.start = input.start;
  if (input.end !== undefined) op.end = input.end;
  if (input.body !== undefined) op.body = input.body;
  return writeOp(ctx, () => op, deps);
}

export async function listSprints(ctx: ResolvedContext): Promise<
  {
    slug: string;
    title: string;
    start?: string;
    end?: string;
    closed: boolean;
    open: number;
  }[]
> {
  const { snapshot: s } = await openSnapshot(ctx);
  const open = new Map<string, number>();
  for (const { data } of s.issues.values()) {
    if (isSettled(data.state)) continue;
    for (const slug of new Set(data.sprints ?? [])) open.set(slug, (open.get(slug) ?? 0) + 1);
  }
  const rows = [...s.sprints.entries()].map(([slug, { data }]) => ({
    slug,
    title: data.title,
    ...(data.start === undefined ? {} : { start: data.start }),
    ...(data.end === undefined ? {} : { end: data.end }),
    closed: data.closed === true,
    open: open.get(slug) ?? 0,
  }));
  return rows.sort((a, b) => {
    if (a.closed !== b.closed) return a.closed ? 1 : -1;
    if (a.start !== b.start) {
      if (a.start === undefined) return 1;
      if (b.start === undefined) return -1;
      return compareCodeUnits(a.start, b.start);
    }
    return compareCodeUnits(a.slug, b.slug);
  });
}

export async function showSprint(
  ctx: ResolvedContext,
  slug: string,
  q: { projects?: string[]; repos?: string[]; all?: boolean; sort?: 'rank' | 'created' } = {},
): Promise<{
  header: ListHeader;
  sprint: Sprint;
  body: string;
  groups: { state: State; items: IssueListItem[] }[];
}> {
  const { snapshot: s } = await openSnapshot(ctx);
  const stored = s.sprints.get(slug);
  if (stored === undefined) throw new BackeError('not_found', m.sprintNotFound(slug));

  // Der Sprint ist der Gegenstand; nur Projekt und Repo des Kontexts grenzen weiter ein.
  const { project, repo, header } = effectiveFilter(
    ctx,
    {
      ...(q.projects === undefined ? {} : { project: q.projects }),
      ...(q.repos === undefined ? {} : { repo: q.repos }),
    },
    q.all === true,
  );
  const filter = {
    ...(project === undefined ? {} : { project }),
    ...(repo === undefined ? {} : { repo }),
  };
  // Der Sprint steht im Titel der Ausgabe; der Header nennt nur Projekt und Repo aus dem Kontext.
  const { sprint: _sprint, ...contextual } = header.values;
  const shownHeader: ListHeader =
    contextual.project === undefined && contextual.repo === undefined
      ? { values: {} }
      : { ...header, values: contextual };

  const compare: (a: Issue, b: Issue) => number =
    q.sort === 'created' ? compareCreated : compareIssues;
  const members = [...s.issues.values()]
    .map((e) => e.data)
    .filter((i) => (i.sprints ?? []).includes(slug) && matchesFilter(i, filter, false))
    .sort(compare);
  const groups = STATE_ORDER.map((state) => ({
    state,
    items: members
      .filter((i) => i.state === state)
      .map((issue) => ({ issue, openDeps: hasOpenDeps(s, issue) })),
  })).filter((g) => g.items.length > 0);
  return { header: shownHeader, sprint: stored.data, body: stored.body, groups };
}

export type SprintEditInput = {
  title?: string;
  /** `null` entfernt das Datum. */
  start?: string | null;
  end?: string | null;
  /** Das Sprint-Ziel; ein leerer Text leert es. */
  body?: string;
};

/**
 * Titel, Daten und Ziel eines Sprints ändern, als `entity.edit` wie ein Hand-Edit (backe.md §2.10).
 * Ein Feld, das schon den Zielwert trägt, ist ein No-op der Operation; das Schema prüft das
 * Ergebnis (Ende nicht vor Beginn).
 */
export function editSprint(
  ctx: ResolvedContext,
  slug: string,
  input: SprintEditInput,
  deps?: WriteDeps,
): Promise<WriteOutcome> {
  const { body, ...fields } = input;
  const changes = Object.entries(fields).filter(([, to]) => to !== undefined);
  if (changes.length === 0 && body === undefined) {
    throw new BackeError('usage', m.nothingToChange);
  }
  return writeOp(
    ctx,
    (s) => {
      const current = s.sprints.get(slug);
      if (current === undefined) throw new BackeError('not_found', m.sprintNotFound(slug));
      const op: OpOf<'entity.edit'> = { op: 'entity.edit', kind: 'sprint', key: slug };
      if (changes.length > 0) {
        const { title, start, end } = current.data;
        const data: Record<string, string | undefined> = { title, start, end };
        op.set = Object.fromEntries(
          changes.map(([field, to]) => [field, { from: data[field] ?? null, to }]),
        );
      }
      if (body !== undefined) op.body = bodyEdit(current.body, body);
      return op;
    },
    deps,
  );
}

export function closeSprint(
  ctx: ResolvedContext,
  slug: string,
  input: { carryOver?: string },
  deps?: WriteDeps,
): Promise<WriteOutcome> {
  const op: OpOf<'sprint.close'> = { op: 'sprint.close', slug };
  if (input.carryOver !== undefined) op.carry_over = input.carryOver;
  return writeOp(ctx, () => op, deps);
}
