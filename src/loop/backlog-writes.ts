/**
 * Backlog-Writes der Engine: jeder als ein Batch über den Service-Layer, als `backstube`, abgeleitet
 * unter dem Write-Lock aus dem frischen Stand (`backstube.md §2.9.3`, §3.17). Executor und
 * Merge-Runner teilen sie.
 */
import { isDeepStrictEqual } from 'node:util';
import type { ResolvedContext } from '../context/resolve.ts';
import { BackeError } from '../core/errors.ts';
import type { Issue, PropValue } from '../core/schemas.ts';
import type { Operation, OpOf } from '../ops/operation.ts';
import { openSnapshot } from '../services/read.ts';
import { executeWrite } from '../services/write.ts';
import type { BacklogSnapshot } from '../store/snapshot.ts';
import type { Expect } from './actions.ts';
import { m } from './backlog-writes.messages.ts';
import { backstubeView } from './workflows.ts';

/** Was die Writes von der Engine brauchen: die Kontexte der Rollen. */
export type WriteDeps = { as(role: string): Promise<ResolvedContext> };

export type Props = Record<string, PropValue | null>;
type Derive = (s: BacklogSnapshot) => Operation[];

export function issueIn(s: BacklogSnapshot, id: string): Issue {
  const stored = s.issues.get(id);
  if (stored === undefined) throw new BackeError('not_found', m.issueNotFound(id));
  return stored.data;
}

export async function readIssue(deps: WriteDeps, id: string): Promise<Issue> {
  const { snapshot } = await openSnapshot(await deps.as('backstube'));
  return issueIn(snapshot, id);
}

/** `issue.edit` mit Vorbedingungen aus dem frischen Stand; ohne wirksame Änderung keine Operation. */
export function editProps(issue: Issue, props: Props): OpOf<'issue.edit'>[] {
  const changes: NonNullable<OpOf<'issue.edit'>['props']> = {};
  for (const [key, to] of Object.entries(props)) {
    const own = issue.props !== undefined && Object.hasOwn(issue.props, key);
    const from = (own ? issue.props?.[key] : null) ?? null;
    if (!isDeepStrictEqual(from, to)) changes[key] = { from, to };
  }
  return Object.keys(changes).length === 0
    ? []
    : [{ op: 'issue.edit', id: issue.id, props: changes }];
}

/** Ein Batch als `backstube`, abgeleitet unter dem Write-Lock; liefert die aufgelösten Platzhalter. */
export async function writeBackstube(
  deps: WriteDeps,
  derive: Derive,
): Promise<Record<string, string>> {
  const r = await executeWrite(await deps.as('backstube'), { kind: 'derive', derive });
  return r.refs;
}

/** Das Ziel eines Writes: das Issue und der Stand, gegen den die Aktion geplant wurde. */
export type Target = { issue: string; expect?: Expect };

/** Steht das Issue nicht mehr so da, wie die Aktion es vorfand, ist sie überholt: `conflict`. */
export function checkExpect(issue: Issue, expect: Expect | undefined): void {
  if (expect === undefined) return;
  const view = backstubeView(issue);
  const now: Expect = {
    state: issue.state,
    ...(view.status === undefined ? {} : { status: view.status }),
    attempts: view.attempts,
    round: view.round,
  };
  if (!isDeepStrictEqual(now, expect)) {
    throw new BackeError('conflict', m.changedSincePlan(issue.id), { details: { expect, now } });
  }
}

/** Ein Batch als `backstube` für ein Issue, nur solange es dasteht wie geplant. */
export function writeIssue(
  deps: WriteDeps,
  t: Target,
  build: (issue: Issue) => Operation[],
): Promise<Record<string, string>> {
  return writeBackstube(deps, (s) => {
    const issue = issueIn(s, t.issue);
    checkExpect(issue, t.expect);
    return build(issue);
  });
}

export async function writeProps(deps: WriteDeps, t: Target, props: Props): Promise<undefined> {
  await writeIssue(deps, t, (issue) => editProps(issue, props));
  return undefined;
}

/**
 * Das Issue auf `on_hold`, mit `reason` als Begründung des Wechsels: Der Kommentar steht wie beim
 * Menschen am Übergang nach `on_hold`, dort findet ihn die UI als Grund (`ui.md §2.18`).
 */
export async function hold(deps: WriteDeps, t: Target, reason: string): Promise<{ held: string }> {
  await writeIssue(deps, t, (issue) => [
    { op: 'issue.move', id: t.issue, from: issue.state, to: 'on_hold', reason },
  ]);
  return { held: reason };
}
