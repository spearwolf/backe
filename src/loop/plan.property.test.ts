import fc from 'fast-check';
import { arbPlanCase, planCtx } from '../../test/helpers/loop-arbitraries.ts';
import type { Issue } from '../core/schemas.ts';
import type { Action } from './actions.ts';
import { backstubeView } from './issue-view.ts';
import { planTick } from './plan.ts';
import type { LoopSnapshot } from './snapshot.ts';
import { resolveStart, resolveWorkflows } from './workflows.ts';

/**
 * Invarianten des Planers über beliebige Snapshots (`backstube.md §5` »Property-Based«): Die
 * Eingabe hält sie ein, `planTick` darf keine verletzen. Lebende Sessions zählen auch dann, wenn
 * dieser Tick sie beendet: Ein Start im selben Tick verlässt sich nicht darauf, dass das Beenden
 * gelingt.
 */

type Start = Extract<Action, { kind: 'start_phase' | 'restart' }>;

const starts = (actions: Action[]): Start[] =>
  actions.filter((a): a is Start => a.kind === 'start_phase' || a.kind === 'restart');

const sessions = (s: LoopSnapshot) => s.runs.filter((r) => s.live.has(r.id));

/** Identitäten mit lebender Session oder geplantem Start (Claims eingeschlossen). */
function occupancy(s: LoopSnapshot, actions: Action[]): Map<string, number> {
  const count = new Map<string, number>();
  const add = (who: string) => count.set(who, (count.get(who) ?? 0) + 1);
  for (const r of sessions(s)) add(r.slot);
  for (const a of starts(actions)) add(a.slot);
  for (const a of actions) if (a.kind === 'claim') add(a.slot);
  return count;
}

const OPEN_JOB = ['pending', 'running', 'gated'];

/** Dispatch: Regeln 3.x aus `backstube.md §2.9.3`. */
const isDispatch = (a: Action) => a.rule.startsWith('3.');

/**
 * Repo eines Issues nach `backstube.md §2.5.3`: `backstube.repo`, sonst der erste Eintrag in
 * `repos`, ohne Ref. Die Workflows der Arbitraries verlangen alle ein Repo oder lassen es offen.
 */
function repoOf(issue: Issue): string | undefined {
  return (backstubeView(issue).repo ?? issue.repos?.[0])?.split('@')[0];
}

/** Hält die Pause den Dispatch für dieses Issue an (`backstube.md §2.6.5`)? */
function dispatchPaused(s: LoopSnapshot, issue: Issue): boolean {
  const repo = repoOf(issue);
  return s.paused.all || (repo !== undefined && s.paused.repos.includes(repo));
}

describe('planTick properties', () => {
  test('never two sessions for one issue', () => {
    fc.assert(
      fc.property(arbPlanCase(), ({ snapshot, cfg }) => {
        const actions = planTick(snapshot, planCtx(cfg));
        const per = new Map<string, number>();
        for (const r of sessions(snapshot)) per.set(r.issue_id, (per.get(r.issue_id) ?? 0) + 1);
        for (const a of starts(actions)) per.set(a.issue, (per.get(a.issue) ?? 0) + 1);
        for (const n of per.values()) expect(n).toBeLessThanOrEqual(1);
      }),
    );
  });

  test('at most one session per slot and for the reviewer, never more slot sessions than slots', () => {
    fc.assert(
      fc.property(arbPlanCase(), ({ snapshot, cfg }) => {
        const occ = occupancy(snapshot, planTick(snapshot, planCtx(cfg)));
        for (const n of occ.values()) expect(n).toBeLessThanOrEqual(1);
        const slotSessions = cfg.slots.reduce((sum, slot) => sum + (occ.get(slot) ?? 0), 0);
        expect(slotSessions).toBeLessThanOrEqual(cfg.slots.length);
        expect(occ.get(cfg.reviewer) ?? 0).toBeLessThanOrEqual(1);
      }),
    );
  });

  test('every held in_progress issue without session and not waiting gets an action', () => {
    fc.assert(
      fc.property(arbPlanCase(), ({ snapshot, cfg }) => {
        const actions = planTick(snapshot, planCtx(cfg));
        const occ = occupancy(snapshot, actions);
        const withSession = new Set(sessions(snapshot).map((r) => r.issue_id));
        for (const [id, issue] of snapshot.issues) {
          const view = backstubeView(issue);
          if (issue.state !== 'in_progress' || !cfg.slots.includes(issue.assignee ?? '')) continue;
          if (withSession.has(id) || view.status === 'waiting' || view.skip) continue;
          // Die Pause hält den Dispatch an; laufen kann nur, was Reconcile ohnehin tut.
          if (dispatchPaused(snapshot, issue)) continue;
          // Die Identität, die das Issue bräuchte, ist belegt: Es wartet auf den nächsten Tick.
          const order = snapshot.orders.find((o) => snapshot.orderIssues.get(o.id)?.includes(id));
          const start = resolveStart(issue, order, cfg, resolveWorkflows(cfg));
          const reviewer = !('hold' in start) && start.phase.role === 'reviewer';
          if (occ.has(reviewer ? cfg.reviewer : (issue.assignee as string))) continue;
          // Ein offener Merge-Job läuft für das Issue; die Merge-Queue ist am Zug.
          if (snapshot.mergeJobs.some((j) => j.issue_id === id && OPEN_JOB.includes(j.status))) {
            continue;
          }
          expect(actions.some((a) => 'issue' in a && a.issue === id)).toBe(true);
        }
      }),
    );
  });

  test('never more claims than free slots, each for a distinct free slot', () => {
    fc.assert(
      fc.property(arbPlanCase(), ({ snapshot, cfg }) => {
        const claimed = planTick(snapshot, planCtx(cfg)).flatMap((a) =>
          a.kind === 'claim' ? [a.slot] : [],
        );
        const busy = new Set(sessions(snapshot).map((r) => r.slot));
        const free = cfg.slots.filter((slot) => !busy.has(slot));
        expect(claimed.length).toBeLessThanOrEqual(free.length);
        expect(new Set(claimed).size).toBe(claimed.length);
        for (const slot of claimed) expect(free).toContain(slot);
      }),
    );
  });

  test('a global pause leaves exactly the reconcile actions of the unpaused plan', () => {
    fc.assert(
      fc.property(arbPlanCase(), ({ snapshot, cfg }) => {
        const free = planTick({ ...snapshot, paused: { all: false, repos: [] } }, planCtx(cfg));
        const paused = planTick(
          { ...snapshot, paused: { all: true, repos: snapshot.paused.repos } },
          planCtx(cfg),
        );
        expect(paused.some(isDispatch)).toBe(false);
        expect(paused).toEqual(free.filter((a) => !isDispatch(a)));
      }),
    );
  });

  test('no dispatch for an issue of a paused repo, and every claim excludes those issues', () => {
    fc.assert(
      fc.property(arbPlanCase(), ({ snapshot, cfg }) => {
        const actions = planTick(snapshot, planCtx(cfg));
        const paused = [...snapshot.issues]
          .filter(([, issue]) => dispatchPaused(snapshot, issue))
          .map(([id]) => id);
        for (const a of actions.filter(isDispatch)) {
          if ('issue' in a) expect(paused).not.toContain(a.issue);
          if (a.kind === 'claim') for (const id of paused) expect(a.exclude).toContain(id);
        }
      }),
    );
  });

  test('every action carries a rule, and planning is deterministic', () => {
    fc.assert(
      fc.property(arbPlanCase(), ({ snapshot, cfg }) => {
        const actions = planTick(snapshot, planCtx(cfg));
        for (const a of actions) expect(typeof a.rule).toBe('string');
        expect(planTick(snapshot, planCtx(cfg))).toEqual(actions);
      }),
    );
  });
});
