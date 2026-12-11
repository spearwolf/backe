/**
 * `backe loop doctor --reset <ziel>` und `--clear` (`backstube.md §2.15`): gibt Issues aus der
 * Backstube an den Menschen zurück. Erst das Arbeitsverzeichnis (nur mit `discard`), dann ein
 * Batch im Backlog als der Mensch, dann `state.db`; so findet ein zweiter Aufruf nach einem
 * Abbruch die Reste und räumt sie ab. Für die Dauer trägt sich der Lauf als Instanz ein.
 */
import { hostname } from 'node:os';
import type { DatabaseSync } from 'node:sqlite';
import type { LockOptions } from '../context/lock.ts';
import type { Env, Homes } from '../context/paths.ts';
import type { ResolvedContext } from '../context/resolve.ts';
import { BackeError } from '../core/errors.ts';
import type { Issue } from '../core/schemas.ts';
import { isSettled, moveSteps, PAUSED, type State } from '../core/state.ts';
import type { Operation } from '../ops/operation.ts';
import { openSnapshot } from '../services/read.ts';
import { executeWrite } from '../services/write.ts';
import type { BacklogSnapshot } from '../store/snapshot.ts';
import { PROPOSAL_DECLINED_PREFIX } from './approval.ts';
import { RESET_REASON, resetMootText } from './backlog-texts.ts';
import { editProps } from './backlog-writes.ts';
import { type LoopConfig, readLoopConfig } from './config.ts';
import { openStateDb } from './db/open.ts';
import {
  deleteFailures,
  deleteMergeJob,
  kvDelete,
  kvGet,
  kvSet,
  LIVE_ORDER,
  listFailures,
  listMergeJobs,
  listOrders,
  listRuns,
  OPEN_JOB,
  RECONSTRUCT_KEY,
  type RunStatus,
  setOrderState,
  updateRun,
} from './db/tables.ts';
import { isDecision } from './decision-read.ts';
import { roleContexts } from './engine.ts';
import { acquireInstance, releaseInstance } from './instance.ts';
import { journalEvent } from './journal.ts';
import { integrateHeadKey, integrateReturnKey } from './merge/integrate.ts';
import { jobErrorsKey } from './merge/runner.ts';
import { resolveOrderTarget } from './orders.ts';
import { resumeVetoesKey } from './park.ts';
import { loopPaths } from './paths.ts';
import { m } from './reset.messages.ts';
import { loopRoles } from './setup.ts';
import { closeShiftIfIdle, inTransaction } from './shift.ts';
import {
  ASK_CALL_PREFIX,
  ASK_SEEN_PREFIX,
  ASKED_MS_PREFIX,
  FAILURE_ESCALATED_PREFIX,
  orderScope,
  STUCK_SEEN_PREFIX,
} from './snapshot.ts';
import { splitGateKey } from './split.ts';
import { type CleanedBranch, loopWorkdirs } from './workdirs.ts';

/** Was der Reset an einem Issue tut; `assignee` nur, wenn eine Rolle es hielt. */
export type ResetIssue = {
  id: string;
  from: State;
  /** Der State danach: `todo`, oder `from`, wenn der Reset ihn nicht ändert. */
  to: State;
  assignee?: string;
  /** Entscheidungen einer Rolle, die mit dem Issue auf `cancelled` gehen. */
  cancelled: string[];
  /** Was in `state.db` am Issue hängt: offene Runs, offene Merge-Jobs, Zeilen in `failures`. */
  residue: { runs: number; jobs: number; failures: number };
  /** Mit `discard`: die gelöschten Branches. */
  branches?: CleanedBranch[];
};

export type ResetPlan = {
  orders: number[];
  issues: ResetIssue[];
  discard: boolean;
  /** Nur bei `clear`: offene Runs und Merge-Jobs, die an keinem dieser Issues hängen. */
  loose: { runs: number; jobs: number };
};
export type ResetResult = { applied: boolean; orders: number[]; issues: ResetIssue[] };

export type ResetInput = {
  /** Der Mensch, der den Befehl aufruft: Er schreibt den Batch. */
  ctx: ResolvedContext;
  homes: Homes;
  env: Env;
  /** `--reset <ziel>`: Issue (mit Sub-Issues) oder Sprint. */
  ref?: string;
  /** `--clear`: alle Aufträge und jedes Issue mit Spuren. */
  clear?: boolean;
  /** Worktree, Branch und Scratch-Verzeichnis der Issues abräumen. */
  discard?: boolean;
  /** Ohne Nachfrage; sonst entscheidet `confirm` über die Vorschau. */
  yes?: boolean;
  confirm?: (plan: ResetPlan) => Promise<boolean>;
  /** Kontexte der Rollen; ohne Angabe aufgelöst wie in der Engine (`roleContexts`). */
  as?: (role: string) => Promise<ResolvedContext>;
  lock?: LockOptions;
  now?: () => Date;
};

/** Der Laufzustand am Issue; was der Mensch einstellt (`backstube.workflow` …), gehört nicht dazu. */
const RUN_PROPS = [
  'backstube.phase',
  'backstube.status',
  'backstube.session',
  'backstube.attempts',
  'backstube.round',
] as const;

/** Runs, die noch etwas erwarten: eine Session, eine Fortsetzung oder eine Antwort. */
const OPEN_RUN: RunStatus[] = ['running', 'parked', 'waiting'];

/** States, aus denen ein zurückgesetztes Issue auf `todo` geht. */
const TO_TODO: readonly State[] = ['in_progress', 'review', 'blocked', 'on_hold'];

/** `kv`-Schlüssel, die an einem Issue hängen (`backstube.md §2.9.1`). */
const ISSUE_KEYS: ((issue: string) => string)[] = [
  integrateHeadKey,
  integrateReturnKey,
  splitGateKey,
  resumeVetoesKey,
  (issue) => `${PROPOSAL_DECLINED_PREFIX}${issue}`,
  (issue) => `fresh_base_errors:${issue}`,
  (issue) => `${ASK_SEEN_PREFIX}${issue}`,
];

const held = (issue: Issue, roles: ReadonlySet<string>): boolean =>
  issue.assignee !== undefined && roles.has(issue.assignee);

/** Trägt das Issue im Backlog Spuren der Backstube: eine Rolle als Assignee oder Laufzustand? */
const touched = (issue: Issue, roles: ReadonlySet<string>): boolean =>
  held(issue, roles) || RUN_PROPS.some((key) => issue.props?.[key] !== undefined);

/**
 * Offene Entscheidungen einer Rolle, die am Issue hängen: in seinem `blocked_by` oder mit ihm als
 * `backstube.asked_by` (eine Rückfrage im Live-Fenster blockiert noch nicht).
 */
function decisionsOf(s: BacklogSnapshot, issue: Issue, roles: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (const [id, stored] of s.issues) {
    const d = stored.data;
    if (!isDecision(d) || isSettled(d.state) || !roles.has(d.creator)) continue;
    const asked = d.props?.['backstube.asked_by'] === issue.id;
    if (asked || (issue.blocked_by ?? []).includes(id)) out.push(id);
  }
  return out.sort();
}

/** Die Moves nach `todo`: im strikten Modus über die Nachbarn, aus der Pause über ihren Anker. */
function movesToTodo(issue: Issue, strict: boolean): [State, State][] {
  const { state } = issue;
  if (!PAUSED.includes(state)) return moveSteps(state, 'todo', strict);
  const anchor = issue.paused_from;
  if (!strict || anchor === undefined || anchor === 'todo') return [[state, 'todo']];
  const [first, ...rest] = moveSteps(anchor, 'todo', true) as [[State, State], ...[State, State][]];
  return [[state, first[1]], ...rest];
}

/** Die Operationen des Resets für ein Issue mit Spuren im Backlog, ohne die Entscheidungen. */
function issueOps(issue: Issue, roles: ReadonlySet<string>, strict: boolean): Operation[] {
  const id = issue.id as string;
  const ops: Operation[] = [];
  if (TO_TODO.includes(issue.state)) {
    const steps = movesToTodo(issue, strict);
    steps.forEach(([from, to], i) => {
      const last = i === steps.length - 1;
      ops.push({ op: 'issue.move', id, from, to, ...(last ? { reason: RESET_REASON } : {}) });
    });
  }
  const unset = Object.fromEntries(RUN_PROPS.map((key) => [key, null]));
  const [edit] = editProps(issue, unset);
  const assignee = held(issue, roles)
    ? { set: { assignee: { from: issue.assignee as string, to: null } } }
    : undefined;
  if (edit !== undefined) ops.push({ ...edit, ...assignee });
  else if (assignee !== undefined) ops.push({ op: 'issue.edit', id, ...assignee });
  return ops;
}

/** Die Issues, die der Reset anfasst, mit dem, was er an jedem tut. */
function planIssues(
  db: DatabaseSync,
  s: BacklogSnapshot,
  scope: readonly string[],
  roles: ReadonlySet<string>,
): ResetIssue[] {
  const out: ResetIssue[] = [];
  for (const id of [...scope].sort()) {
    const issue = s.issues.get(id)?.data;
    if (issue === undefined || isSettled(issue.state) || isDecision(issue)) continue;
    const residue = {
      runs: listRuns(db, { issues: [id], status: OPEN_RUN }).length,
      jobs: listMergeJobs(db, { issues: [id], status: [...OPEN_JOB] }).length,
      failures: listFailures(db, id).length,
    };
    const inBacklog = touched(issue, roles);
    if (!inBacklog && residue.runs + residue.jobs + residue.failures === 0) continue;
    out.push({
      id,
      from: issue.state,
      to: inBacklog && TO_TODO.includes(issue.state) ? 'todo' : issue.state,
      ...(held(issue, roles) ? { assignee: issue.assignee as string } : {}),
      cancelled: inBacklog ? decisionsOf(s, issue, roles) : [],
      residue,
    });
  }
  return out;
}

/** Schließt, was in `state.db` am Issue hängt; beendete Runs und Merge-Jobs bleiben als Verlauf. */
function clearRows(db: DatabaseSync, issue: string, now: string): void {
  killRuns(db, now, [issue]);
  for (const f of listFailures(db, issue)) {
    kvDelete(db, `${FAILURE_ESCALATED_PREFIX}${f.id}`);
    kvDelete(db, `integrate_errors:${f.id}`);
  }
  deleteFailures(db, issue);
  dropOpenJobs(db, [issue]);
  for (const key of ISSUE_KEYS) kvDelete(db, key(issue));
}

/** Offene Runs auf `killed`, mit ihren Schlüsseln; ohne `issues` alle. */
function killRuns(db: DatabaseSync, now: string, issues?: string[]): void {
  const filter = issues === undefined ? {} : { issues };
  for (const r of listRuns(db, { ...filter, status: OPEN_RUN })) {
    updateRun(db, r.id, { status: 'killed', ended_at: r.ended_at ?? now });
    kvDelete(db, `${ASK_CALL_PREFIX}${r.id}`);
    kvDelete(db, `${ASKED_MS_PREFIX}${r.id}`);
  }
}

/** Offene Merge-Jobs fallen weg, mit ihrem Fehlerzähler; ohne `issues` alle. */
function dropOpenJobs(db: DatabaseSync, issues?: string[]): void {
  const filter = issues === undefined ? {} : { issues };
  for (const j of listMergeJobs(db, { ...filter, status: [...OPEN_JOB] })) {
    deleteMergeJob(db, j.id);
    kvDelete(db, jobErrorsKey(j.id));
  }
}

/** Die Issues des Ziels: bei `clear` alle, sonst der Umfang wie bei einem Auftrag (§2.3.1). */
function scopeOf(input: ResetInput, s: BacklogSnapshot): string[] {
  if (input.clear === true) return [...s.issues.keys()];
  let target: ReturnType<typeof resolveOrderTarget>;
  try {
    target = resolveOrderTarget(input.ctx, s, { ref: input.ref as string });
  } catch (error) {
    if (!(error instanceof BackeError) || error.code !== 'ambiguous') throw error;
    throw new BackeError('ambiguous', error.message, { hint: m.ambiguousHint });
  }
  const all = new Map<string, Issue>();
  for (const [id, stored] of s.issues) all.set(id, stored.data);
  return orderScope(input.ctx, target, s, all);
}

/** Trägt den Lauf als Instanz ein; lebt eine, ist es `conflict` mit dem Hinweis, sie zu beenden. */
function holdInstance(db: DatabaseSync, lock: LockOptions | undefined): void {
  try {
    acquireInstance(
      db,
      { host: lock?.host ?? hostname(), pid: process.pid, started_at: new Date().toISOString() },
      lock,
    );
  } catch (error) {
    if (!(error instanceof BackeError) || error.code !== 'conflict') throw error;
    const holder = JSON.parse(kvGet(db, 'instance') ?? 'null') as {
      host?: string;
      pid?: number;
    } | null;
    throw new BackeError(
      'conflict',
      holder?.host === undefined || holder.pid === undefined || holder.pid === process.pid
        ? m.starting
        : m.running(holder.host, holder.pid),
      { hint: m.runningHint },
    );
  }
}

export async function runReset(input: ResetInput): Promise<ResetResult> {
  if ((input.ref === undefined) === (input.clear !== true)) {
    throw new BackeError('usage', m.oneTarget);
  }
  if (input.yes !== true && input.confirm === undefined) {
    throw new BackeError('usage', m.needsYes, { hint: m.needsYesHint });
  }
  const backlog = input.ctx.backlog.value;
  const paths = loopPaths(input.homes, backlog);
  const cfg: LoopConfig | undefined = await readLoopConfig(paths.config);
  if (cfg === undefined) {
    throw new BackeError('not_found', m.noConfig(backlog), { hint: m.noConfigHint });
  }
  const roles = new Set(loopRoles(cfg));
  const now = () => (input.now ?? (() => new Date()))().toISOString();

  const { db, fresh } = openStateDb(paths.stateDb);
  try {
    if (fresh) kvSet(db, RECONSTRUCT_KEY, '1');
    holdInstance(db, input.lock);
    try {
      const { snapshot } = await openSnapshot(input.ctx);
      const issues = planIssues(db, snapshot, scopeOf(input, snapshot), roles);
      const orders =
        input.clear === true ? listOrders(db, { state: [...LIVE_ORDER] }).map((o) => o.id) : [];
      const planned = new Set(issues.map((i) => i.id));
      const elsewhere = (rows: { issue_id: string }[]) =>
        input.clear === true ? rows.filter((r) => !planned.has(r.issue_id)).length : 0;
      const loose = {
        runs: elsewhere(listRuns(db, { status: OPEN_RUN })),
        jobs: elsewhere(listMergeJobs(db, { status: [...OPEN_JOB] })),
      };
      const plan: ResetPlan = { orders, issues, discard: input.discard === true, loose };
      if (issues.length === 0 && orders.length === 0 && loose.runs + loose.jobs === 0) {
        return { applied: false, orders, issues };
      }
      if (input.yes !== true && !(await input.confirm?.(plan))) {
        return { applied: false, orders, issues };
      }

      const tick = Number(kvGet(db, 'tick') ?? 0);
      if (plan.discard) {
        const as = input.as ?? roleContexts(input.homes, input.env, backlog);
        const workdirs = loopWorkdirs({ paths, homes: input.homes, cfg, as });
        // Der Commit steht im Journal, sobald der Branch weg ist: Scheitert der Batch im Backlog
        // danach, ist er dort nachzulesen (`git branch <branch> <sha>`).
        for (const issue of issues) {
          const branches = await workdirs.cleanup(issue.id);
          issue.branches = branches;
          if (branches.length === 0) continue;
          journalEvent(
            db,
            { tick, issue_id: issue.id, action: 'discard', rule: 'doctor', payload: { branches } },
            'succeeded',
            () => new Date(now()),
          );
        }
      }

      await executeWrite(input.ctx, {
        kind: 'derive',
        derive: (s) => {
          const strict = s.config.workflow.strict;
          const ops: Operation[] = [];
          const cancelled = new Set<string>();
          for (const { id } of issues) {
            const issue = s.issues.get(id)?.data;
            if (issue === undefined || isSettled(issue.state) || !touched(issue, roles)) continue;
            for (const decision of decisionsOf(s, issue, roles)) {
              if (cancelled.has(decision)) continue;
              cancelled.add(decision);
              const from = s.issues.get(decision)?.data.state as State;
              ops.push({
                op: 'issue.move',
                id: decision,
                from,
                to: 'cancelled',
                reason: resetMootText(id),
              });
            }
            ops.push(...issueOps(issue, roles, strict));
          }
          return ops;
        },
      });

      const at = now();
      inTransaction(db, () => {
        for (const id of orders) {
          setOrderState(db, id, 'stopped', at, LIVE_ORDER);
          kvDelete(db, `${STUCK_SEEN_PREFIX}${id}`);
        }
        for (const issue of issues) clearRows(db, issue.id, at);
        if (input.clear === true) {
          killRuns(db, at);
          dropOpenJobs(db);
        }
      });
      closeShiftIfIdle(db, new Date(at));

      for (const { id, residue: _residue, branches: _branches, ...payload } of issues) {
        journalEvent(
          db,
          { tick, issue_id: id, action: 'reset', rule: 'doctor', payload },
          'succeeded',
          () => new Date(at),
        );
      }
      return { applied: true, orders, issues };
    } finally {
      releaseInstance(db, process.pid);
    }
  } finally {
    db.close();
  }
}
