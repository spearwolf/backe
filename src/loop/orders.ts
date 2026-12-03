/**
 * Aufträge (`backstube.md §2.3.1`): das Ziel eines `start`/`stop` auflösen, den Auftrag in
 * `state.db` anlegen und zurückziehen. Ob ein `--workflow` existiert, prüft der Aufrufer.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { ResolvedContext } from '../context/resolve.ts';
import { BackeError } from '../core/errors.ts';
import { tooShortForShortId } from '../core/ids.ts';
import { resolveIssueRef } from '../services/read.ts';
import type { BacklogSnapshot } from '../store/snapshot.ts';
import {
  insertOrder,
  kvDelete,
  LIVE_ORDER,
  listOrders,
  type OrderKind,
  type OrderRow,
  setOrderState,
} from './db/tables.ts';
import { m } from './orders.messages.ts';
import { STUCK_SEEN_PREFIX } from './snapshot.ts';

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
 * Kontexts, wobei ein leerer als keiner zählt. Issues gehen auch per Kurzform (`backe.md §2.5`);
 * `ref` eines Issues ist immer die volle ID, damit `stop` mit einer Kurzform denselben Auftrag
 * trifft. Ein `ref`, das auf Sprint und Issue passt, ist `ambiguous`; unbekannte Ziele sind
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
  if (args.issue !== undefined) return { kind: 'issue', ref: resolveIssueRef(s, args.issue) };
  if (args.project !== undefined) {
    if (!s.projects.has(args.project)) {
      throw new BackeError('not_found', m.projectNotFound(args.project));
    }
    return { kind: 'project', ref: args.project };
  }
  if (args.ref === undefined) {
    const sprint = ctx.sprint.value;
    if (sprint === undefined || sprint === '') {
      throw new BackeError('usage', m.noTarget, { hint: m.noTargetHint });
    }
    return { kind: 'sprint', ref: sprint };
  }
  const isSprint = s.sprints.has(args.ref);
  const issue = issueOf(s, args.ref, isSprint);
  if (isSprint && issue !== undefined) throw sprintOrIssue(args.ref);
  if (isSprint) return { kind: 'sprint', ref: args.ref };
  if (issue !== undefined) return { kind: 'issue', ref: issue };
  throw new BackeError('not_found', m.notFound(args.ref));
}

const sprintOrIssue = (ref: string) =>
  new BackeError('ambiguous', m.ambiguous(ref), { hint: m.ambiguousHint });

/**
 * Die volle Issue-ID, die das Positionsargument als ID oder Kurzform trifft (`resolveIssueRef`,
 * `backe.md §2.5`); trifft es keine, `undefined`, denn es kann ein Sprint sein. Aus demselben
 * Grund ist ein Argument, das für eine Kurzform zu kurz ist, kein Fehler. Ein mehrdeutiger Anfang
 * bleibt der Fehler des Resolvers, außer das Argument ist zugleich ein Sprint.
 */
function issueOf(s: BacklogSnapshot, ref: string, isSprint: boolean): string | undefined {
  if (tooShortForShortId(ref)) return undefined;
  try {
    return resolveIssueRef(s, ref);
  } catch (error) {
    if (!(error instanceof BackeError)) throw error;
    if (error.code === 'not_found') return undefined;
    if (error.code === 'ambiguous' && isSprint) throw sprintOrIssue(ref);
    throw error;
  }
}

/** Der laufende Auftrag (`active` oder `stuck`) für das Ziel, falls es einen gibt. */
export function liveOrder(db: DatabaseSync, target: OrderTarget): OrderRow | undefined {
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

/** Optionen eines Auftrags, die `start` angeben kann. */
export type OrderOption = 'level' | 'workflow' | 'target' | 'close';

/**
 * Die angegebenen Optionen in `args`, die der laufende Auftrag `order` nicht trägt, in fester
 * Reihenfolge. Was `args` nicht angibt, weicht nie ab; ein Auftrag ohne `level` oder `target`
 * trägt deren Defaults `leaf` und `default`.
 */
export function ignoredOptions(order: OrderRow, args: OrderArgs): OrderOption[] {
  const differs: Record<OrderOption, boolean> = {
    level: args.level !== undefined && args.level !== (order.level ?? 'leaf'),
    workflow: args.workflow !== undefined && args.workflow !== order.workflow,
    target: args.target !== undefined && args.target !== (order.target ?? 'default'),
    close: args.close === false && order.close !== 0,
  };
  return (['level', 'workflow', 'target', 'close'] as const).filter((key) => differs[key]);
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
  if (!setOrderState(db, existing.id, 'stopped', endedAt, LIVE_ORDER)) {
    throw new BackeError('not_found', m.noActiveOrder(target.kind, target.ref), {
      hint: m.noActiveOrderHint,
    });
  }
  kvDelete(db, `${STUCK_SEEN_PREFIX}${existing.id}`);
  return { ...existing, state: 'stopped', ended_at: endedAt };
}
