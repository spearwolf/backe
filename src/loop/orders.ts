/**
 * Aufträge (`backstube.md §2.3.1`): das Ziel eines `start`/`stop` auflösen, den Auftrag in
 * `state.db` anlegen und zurückziehen. Ob ein `--workflow` existiert, prüft der Aufrufer.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { ResolvedContext } from '../context/resolve.ts';
import { BackeError } from '../core/errors.ts';
import type { BacklogSnapshot } from '../store/snapshot.ts';
import {
  insertOrder,
  listOrders,
  type OrderKind,
  type OrderRow,
  setOrderState,
} from './db/tables.ts';
import { m } from './orders.messages.ts';

export type OrderArgs = {
  ref?: string;
  sprint?: string;
  issue?: string;
  project?: string;
  level?: 'leaf' | 'top';
  workflow?: string;
  target?: 'default' | 'sprint';
  close?: boolean;
};

/** `ref` ist, was `orderScope` je Art erwartet: Sprint-Slug, Issue-ID bzw. Projektpfad. */
export type OrderTarget = { kind: OrderKind; ref: string };

/**
 * Löst das Ziel auf: genau eines aus `ref`, `--sprint`, `--issue`, `-p`; ohne Angabe der Sprint des
 * Kontexts. Ein `ref`, das auf Sprint und Issue passt, ist `ambiguous`; unbekannte Ziele sind
 * `not_found`. `--target sprint` ist noch nicht gebaut (`usage`).
 */
export function resolveOrderTarget(
  ctx: ResolvedContext,
  s: BacklogSnapshot,
  args: OrderArgs,
): OrderTarget {
  if (args.target === 'sprint') {
    throw new BackeError('usage', m.targetSprint, { hint: m.targetSprintHint });
  }
  const given = (['ref', 'sprint', 'issue', 'project'] as const).filter(
    (key) => args[key] !== undefined,
  );
  if (given.length > 1) {
    throw new BackeError('usage', m.twoTargets(given[0] as string, given[1] as string), {
      hint: m.twoTargetsHint,
    });
  }
  if (args.sprint !== undefined) {
    if (!s.sprints.has(args.sprint)) {
      throw new BackeError('not_found', m.sprintNotFound(args.sprint));
    }
    return { kind: 'sprint', ref: args.sprint };
  }
  if (args.issue !== undefined) {
    if (!s.issues.has(args.issue)) throw new BackeError('not_found', m.issueNotFound(args.issue));
    return { kind: 'issue', ref: args.issue };
  }
  if (args.project !== undefined) {
    if (!s.projects.has(args.project)) {
      throw new BackeError('not_found', m.projectNotFound(args.project));
    }
    return { kind: 'project', ref: args.project };
  }
  if (args.ref === undefined) {
    const sprint = ctx.sprint.value;
    if (sprint === undefined) {
      throw new BackeError('usage', m.noTarget, { hint: m.noTargetHint });
    }
    return { kind: 'sprint', ref: sprint };
  }
  const isSprint = s.sprints.has(args.ref);
  const isIssue = s.issues.has(args.ref);
  if (isSprint && isIssue) {
    throw new BackeError('ambiguous', m.ambiguous(args.ref), { hint: m.ambiguousHint });
  }
  if (isSprint) return { kind: 'sprint', ref: args.ref };
  if (isIssue) return { kind: 'issue', ref: args.ref };
  throw new BackeError('not_found', m.notFound(args.ref));
}

/** Der laufende Auftrag (`active` oder `stuck`) für das Ziel, falls es einen gibt. */
function liveOrder(db: DatabaseSync, target: OrderTarget): OrderRow | undefined {
  return listOrders(db, { state: ['active', 'stuck'] }).find(
    (o) => o.kind === target.kind && o.ref === target.ref,
  );
}

/**
 * Legt den Auftrag an. Gibt es für das Ziel schon einen laufenden (`active` oder `stuck`),
 * entsteht kein zweiter: `created` ist `false` und der vorhandene kommt zurück.
 */
export function placeOrder(
  db: DatabaseSync,
  target: OrderTarget,
  args: OrderArgs,
  now?: Date,
): { order: OrderRow; created: boolean } {
  const existing = liveOrder(db, target);
  if (existing !== undefined) return { order: existing, created: false };
  const order = insertOrder(
    db,
    {
      ...target,
      ...(args.level === undefined ? {} : { level: args.level }),
      ...(args.workflow === undefined ? {} : { workflow: args.workflow }),
      ...(args.target === undefined ? {} : { target: args.target }),
      close: args.close === false ? 0 : 1,
    },
    now,
  );
  return { order, created: true };
}

/** Zieht den laufenden Auftrag für das Ziel zurück (`stopped`); ohne einen ist es `not_found`. */
export function withdrawOrder(db: DatabaseSync, target: OrderTarget, now?: Date): OrderRow {
  const existing = liveOrder(db, target);
  if (existing === undefined) {
    throw new BackeError('not_found', m.noActiveOrder(target.kind, target.ref), {
      hint: m.noActiveOrderHint,
    });
  }
  const endedAt = (now ?? new Date()).toISOString();
  setOrderState(db, existing.id, 'stopped', endedAt);
  return { ...existing, state: 'stopped', ended_at: endedAt };
}
