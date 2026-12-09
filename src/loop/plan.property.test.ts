import fc from 'fast-check';
import {
  arbPlanCase,
  arbSplitCase,
  failure,
  held,
  mergeJob,
  partIds,
  planConfig,
  planCtx,
  run,
  STALE,
  snapshot,
} from '../../test/helpers/loop-arbitraries.ts';
import type { Issue } from '../core/schemas.ts';
import type { Action } from './actions.ts';
import type { MergeJobRow, MergeJobStatus, RunRow } from './db/tables.ts';
import { backstubeView, mainRepoRef } from './issue-view.ts';
import { planTick } from './plan.ts';
import { eligible } from './rules/merge-queues.ts';
import { openDecisions } from './rules/questions.ts';
import { hasOpenMergeJob } from './rules/shared.ts';
import type { LoopSnapshot } from './snapshot.ts';
import { inDocsLoop } from './split.ts';
import { resolveStart, resolveWorkflows } from './workflows.ts';

/**
 * Invarianten des Planers über beliebige Snapshots (`backstube.md §5` »Property-Based«): Die
 * Eingabe hält sie ein, `planTick` darf keine verletzen. Lebende Sessions zählen auch dann, wenn
 * dieser Tick sie beendet: Ein Start im selben Tick verlässt sich nicht darauf, dass das Beenden
 * gelingt.
 */

type Start = Extract<Action, { kind: 'start_phase' | 'restart' | 'start_integrate' }>;

const starts = (actions: Action[]): Start[] =>
  actions.filter(
    (a): a is Start =>
      a.kind === 'start_phase' || a.kind === 'restart' || a.kind === 'start_integrate',
  );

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

/** Dispatch: Regeln 3.x aus `backstube.md §2.9.3`. */
const isDispatch = (a: Action) => a.rule.startsWith('3.');

/** Neue Arbeit, gleich aus welcher Regel: ein Start, ein Neustart, ein Claim, ein Merge-Job. */
const NEW_WORK: readonly Action['kind'][] = [
  'start_phase',
  'restart',
  'start_integrate',
  'claim',
  'enqueue_merge',
];
const isHalted = (a: Action) => isDispatch(a) || NEW_WORK.includes(a.kind);

/**
 * Name des Haupt-Repos (`mainRepoRef` ohne Ref). Die Workflows der Arbitraries verlangen alle ein
 * Repo oder lassen es offen, `repo: none` kommt nicht vor.
 */
function repoOf(issue: Issue): string | undefined {
  return mainRepoRef(issue)?.split('@')[0];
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

  test('every held in_progress issue without session gets an action', () => {
    fc.assert(
      fc.property(arbPlanCase(), ({ snapshot, cfg }) => {
        const actions = planTick(snapshot, planCtx(cfg));
        const occ = occupancy(snapshot, actions);
        const withSession = new Set(sessions(snapshot).map((r) => r.issue_id));
        for (const [id, issue] of snapshot.issues) {
          const view = backstubeView(issue);
          if (issue.state !== 'in_progress' || !cfg.slots.includes(issue.assignee ?? '')) continue;
          if (withSession.has(id) || view.skip) continue;
          // Die Pause hält den Dispatch an; laufen kann nur, was Reconcile ohnehin tut.
          if (dispatchPaused(snapshot, issue)) continue;
          // Die Identität, die das Issue bräuchte, ist belegt: Es wartet auf den nächsten Tick.
          const order = snapshot.orders.find((o) => snapshot.orderIssues.get(o.id)?.includes(id));
          const start = resolveStart(issue, order, cfg, resolveWorkflows(cfg));
          const reviewer =
            !('hold' in start) && !('reset' in start) && start.phase.role === 'reviewer';
          if (occ.has(reviewer ? cfg.reviewer : (issue.assignee as string))) continue;
          // Ein offener Merge-Job läuft für das Issue; die Merge-Queue ist am Zug. Offen ist auch
          // ein Job, dessen Strang noch aktiv ist, obwohl sein Status schon ein Endstand ist.
          if (hasOpenMergeJob(snapshot, id)) continue;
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

  /**
   * Ein Neustart nach Regel 2.8 entsteht in etwa einem von 200 Fällen; mit `PAUSE_RUNS` kommt er
   * in jedem Lauf vielfach vor, sonst bliebe ein Neustart unter Pause meist unentdeckt.
   */
  const PAUSE_RUNS = { numRuns: 3000 };

  test('under a global pause no rule plans dispatch or new work', () => {
    fc.assert(
      fc.property(arbPlanCase(), ({ snapshot, cfg }) => {
        const paused = { all: true, repos: snapshot.paused.repos };
        expect(planTick({ ...snapshot, paused }, planCtx(cfg)).filter(isHalted)).toEqual([]);
      }),
      PAUSE_RUNS,
    );
  });

  test('no dispatch and no new work for an issue of a paused repo; claims exclude it', () => {
    fc.assert(
      fc.property(arbPlanCase(), ({ snapshot, cfg }) => {
        const actions = planTick(snapshot, planCtx(cfg));
        const paused = [...snapshot.issues]
          .filter(([, issue]) => dispatchPaused(snapshot, issue))
          .map(([id]) => id);
        for (const a of actions.filter(isHalted)) {
          if ('issue' in a) expect(paused).not.toContain(a.issue);
          if (a.kind === 'claim') for (const id of paused) expect(a.exclude).toContain(id);
        }
      }),
      PAUSE_RUNS,
    );
  });

  test('never more running jobs plus start_job than verify_concurrency, per queue one job', () => {
    fc.assert(
      fc.property(arbPlanCase(), ({ snapshot: s, cfg }) => {
        const started = planTick(s, planCtx(cfg)).flatMap((a) =>
          a.kind === 'start_job' ? [a.job] : [],
        );
        const queue = (id: number) => {
          const job = s.mergeJobs.find((j) => j.id === id) as MergeJobRow;
          return `${job.repo} ${job.target}`;
        };
        // Ein Job belegt Queue und Semaphor vom Start bis zum Ende (`backstube.md §2.12`).
        const busy = s.mergeJobs.filter((j) => j.status === 'running' || s.activeJobs.has(j.id));
        if (started.length > 0) {
          expect(busy.length + started.length).toBeLessThanOrEqual(cfg.limits.verify_concurrency);
        }
        const perQueue = new Map<string, number>();
        for (const j of busy) perQueue.set(queue(j.id), (perQueue.get(queue(j.id)) ?? 0) + 1);
        for (const id of started) {
          expect(perQueue.get(queue(id)) ?? 0).toBe(0);
          perQueue.set(queue(id), 1);
          expect(s.mergeJobs.find((j) => j.id === id)?.status).toBe('pending');
        }
      }),
    );
  });

  test('2.11 finishes an order only when none of its issues is open, live or merging', () => {
    fc.assert(
      fc.property(arbPlanCase(), ({ snapshot, cfg }) => {
        for (const a of planTick(snapshot, planCtx(cfg))) {
          if (a.kind !== 'finish_order') continue;
          for (const id of snapshot.orderIssues.get(a.order) ?? []) {
            const issue = snapshot.issues.get(id);
            if (issue) expect(['done', 'cancelled', 'rejected']).toContain(issue.state);
            expect(sessions(snapshot).some((r) => r.issue_id === id)).toBe(false);
            // Ein Job auf `pending`, den die Queue nie startet, hält den Auftrag nicht auf.
            const merging = snapshot.mergeJobs.filter(
              (j) =>
                j.issue_id === id &&
                (j.status === 'running' || (j.status === 'pending' && eligible(snapshot, j))),
            );
            expect(merging).toEqual([]);
          }
        }
      }),
    );
  });

  test('2.11 never declares an order stuck while the tick starts work for one of its issues', () => {
    const work = ['start_phase', 'restart', 'start_integrate', 'start_job', 'enqueue_merge'];
    fc.assert(
      fc.property(arbPlanCase(), ({ snapshot, cfg }) => {
        const actions = planTick(snapshot, planCtx(cfg));
        for (const a of actions) {
          if (a.kind !== 'order_stuck') continue;
          const scope = new Set(snapshot.orderIssues.get(a.order) ?? []);
          const started = actions.filter(
            (x) => work.includes(x.kind) && 'issue' in x && scope.has(x.issue),
          );
          expect(started).toEqual([]);
        }
      }),
    );
  });

  /** Was eine offene Rückfrage nie trifft: Sie endet nur mit Antwort oder Parken. */
  const NEVER_ASKING: readonly Action['kind'][] = [
    'stall',
    'kill',
    'close_run',
    'book_crash',
    'restart',
  ];

  test('a run with an open question is never stalled, killed, closed, crashed or restarted (rueckfragen.md §2.4)', () => {
    fc.assert(
      fc.property(arbPlanCase(), ({ snapshot, cfg }) => {
        const asking = new Set(
          snapshot.runs
            .filter(
              (r) =>
                r.status === 'running' &&
                r.asking_since !== null &&
                snapshot.issues.has(r.issue_id),
            )
            .map((r) => r.id),
        );
        for (const a of planTick(snapshot, planCtx(cfg))) {
          if (!NEVER_ASKING.includes(a.kind) || !('run' in a) || a.run === undefined) continue;
          expect(asking.has(a.run)).toBe(false);
        }
      }),
      { numRuns: 1000 },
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

/**
 * Task-Issues (`cwd: repo`) in 1 bis 3 Repos, jedes von einem eigenen Slot gehalten. Je Repo hat
 * höchstens eins eine lebende Session: Das hält die Eingabe ein, der Planer darf es nicht brechen.
 */
const arbRepoModeCase = fc
  .record({
    repos: fc.integer({ min: 1, max: 3 }),
    issues: fc.array(
      fc.record({
        repo: fc.integer({ min: 0, max: 2 }),
        mode: fc.constantFrom('idle', 'live', 'stale'),
        /** Die Identität ist von einer anderen Session belegt: ein Neustart wartet. */
        slotBusy: fc.boolean(),
        withRepo: fc.integer({ min: 0, max: 7 }).map((n) => n !== 0),
      }),
      { minLength: 2, maxLength: 3 },
    ),
  })
  .map(({ repos, issues: specs }) => {
    const slots = ['bs-w1', 'bs-w2', 'bs-w3'];
    const cfg = planConfig({ slots });
    const ids = ['bck-0000a', 'bck-0000b', 'bck-0000c'];
    const withSession = new Set<string>();
    const issues: Issue[] = [];
    const runs: RunRow[] = [];
    const live: string[] = [];
    specs.forEach((spec, n) => {
      const repo = `repo${spec.repo % repos}`;
      const id = ids[n] as string;
      const slot = slots[n] as string;
      const lives = spec.mode === 'live' && !withSession.has(repo);
      const stale = spec.mode === 'stale';
      if (lives) withSession.add(repo);
      const props: Record<string, string> = {
        workflow: 'task',
        ...(spec.withRepo ? { repo } : {}),
      };
      issues.push(
        held(id, lives || stale ? { ...props, status: 'running' } : props, { assignee: slot }),
      );
      if (lives) {
        const row = run(id, { phase: 'run', slot });
        runs.push(row);
        live.push(row.id);
      }
      // Ein Run einer früheren Instanz: seine Session lebt nicht mehr, Regel 2.8 startet neu.
      if (stale) runs.push(run(id, { phase: 'run', slot, started_at: STALE }));
      if (stale && spec.slotBusy) {
        const filler = `bck-0000${'xyz'[n]}`;
        issues.push(held(filler, { workflow: 'direct', status: 'running' }, { assignee: 'spw' }));
        const row = run(filler, { phase: 'build', slot });
        runs.push(row);
        live.push(row.id);
      }
    });
    return { snapshot: snapshot({ issues, runs, live }), cfg };
  });

describe('mode repo property', () => {
  test('per repo at most one session with cwd repo, live sessions and planned starts together', () => {
    fc.assert(
      fc.property(arbRepoModeCase, ({ snapshot: s, cfg }) => {
        const workflows = resolveWorkflows(cfg);
        const clones = new Map<string, number>();
        const add = (id: string) => {
          const issue = s.issues.get(id) as Issue;
          const repo = repoOf(issue);
          if (repo === undefined || workflows.get('task')?.cwd !== 'repo') return;
          clones.set(repo, (clones.get(repo) ?? 0) + 1);
        };
        for (const r of sessions(s)) add(r.issue_id);
        for (const a of starts(planTick(s, planCtx(cfg)))) add(a.issue);
        for (const n of clones.values()) expect(n).toBeLessThanOrEqual(1);
      }),
      { numRuns: 500 },
    );
  });
});

/**
 * Merge-Queues (`backstube.md §2.9.3` Punkt 3.3): Issues in Phase `merge` ohne Sessions, je eins
 * mit einem Job in einer von 2–3 Queues, `verify_concurrency` 1–3 und Pause. Die Eingabe hält ein,
 * was die Engine garantiert: je Queue höchstens ein laufender Job, insgesamt höchstens
 * `verify_concurrency`.
 */
const HALTED = ['blocked', 'on_hold', 'cancelled', 'rejected'] as const;
const QUEUE_REPOS = ['webapp', 'api', 'lib'];

const arbQueueCase = fc
  .record({
    repos: fc.integer({ min: 2, max: 3 }),
    concurrency: fc.oneof(
      { weight: 1, arbitrary: fc.constant(1) },
      { weight: 3, arbitrary: fc.integer({ min: 2, max: 3 }) },
    ),
    paused: fc.oneof(
      { weight: 6, arbitrary: fc.constant({ all: false, repos: [] as string[] }) },
      { weight: 1, arbitrary: fc.constant({ all: true, repos: [] as string[] }) },
      {
        weight: 1,
        arbitrary: fc.subarray(QUEUE_REPOS, { minLength: 1 }).map((repos) => ({
          all: false,
          repos,
        })),
      },
    ),
    jobs: fc.array(
      fc.record({
        repo: fc.integer({ min: 0, max: 2 }),
        status: fc.oneof(
          { weight: 6, arbitrary: fc.constant<MergeJobStatus>('pending') },
          { weight: 1, arbitrary: fc.constant<MergeJobStatus>('running') },
        ),
        /** Läuft der Strang noch? Ohne stellt Regel 2.9 den Job zurück. */
        live: fc.integer({ min: 0, max: 4 }).map((n) => n !== 0),
        state: fc.oneof(
          { weight: 6, arbitrary: fc.constant<string>('review') },
          { weight: 1, arbitrary: fc.constant<string>('in_progress') },
          { weight: 1, arbitrary: fc.constantFrom<string>(...HALTED) },
        ),
        skip: fc.integer({ min: 0, max: 9 }).map((n) => n === 0),
        gone: fc.integer({ min: 0, max: 9 }).map((n) => n === 0),
      }),
      { minLength: 1, maxLength: 10 },
    ),
  })
  .map(({ repos, concurrency, paused, jobs: specs }) => {
    const cfg = planConfig({ limits: { verify_concurrency: concurrency } });
    const issues: Issue[] = [];
    const mergeJobs: MergeJobRow[] = [];
    const activeJobs: number[] = [];
    const runningIn = new Set<string>();
    specs.forEach((spec, n) => {
      const id = `bck-q${String(n).padStart(4, '0')}`;
      const repo = QUEUE_REPOS[spec.repo % repos] as string;
      let status = spec.status;
      if (status === 'running' && (runningIn.has(repo) || runningIn.size >= concurrency)) {
        status = 'pending';
      }
      if (status === 'running') runningIn.add(repo);
      const job = n + 1;
      mergeJobs.push(mergeJob(job, id, status, { repo }));
      if (status === 'running' && spec.live) activeJobs.push(job);
      if (spec.gone) return;
      const bs: Record<string, string | boolean> = { phase: 'merge', repo };
      if (spec.skip) bs.skip = true;
      issues.push(held(id, bs, { state: spec.state as Issue['state'] }));
    });
    return { cfg, snapshot: snapshot({ issues, mergeJobs, activeJobs, paused }) };
  });

describe('merge queue properties (backstube.md §2.9.3 Punkt 3.3, §2.12)', () => {
  test('semaphor, one job per queue, no start for halted issues, FIFO among eligible jobs', () => {
    let multi = 0;
    fc.assert(
      fc.property(arbQueueCase, ({ snapshot: s, cfg }) => {
        const actions = planTick(s, planCtx(cfg));
        const jobOf = (id: number) => s.mergeJobs.find((j) => j.id === id) as MergeJobRow;
        const queue = (j: MergeJobRow) => `${j.repo} ${j.target}`;
        const started = actions.flatMap((a) => (a.kind === 'start_job' ? [jobOf(a.job)] : []));
        if (started.length >= 2) multi += 1;
        const busy = s.mergeJobs.filter((j) => j.status === 'running' || s.activeJobs.has(j.id));

        expect(busy.length + started.length).toBeLessThanOrEqual(cfg.limits.verify_concurrency);

        const perQueue = new Map<string, number>();
        for (const j of [...busy, ...started]) {
          perQueue.set(queue(j), (perQueue.get(queue(j)) ?? 0) + 1);
        }
        for (const n of perQueue.values()) expect(n).toBeLessThanOrEqual(1);

        const eligible = (j: MergeJobRow) => {
          const issue = s.issues.get(j.issue_id);
          return (
            issue !== undefined &&
            !(HALTED as readonly string[]).includes(issue.state) &&
            !backstubeView(issue).skip
          );
        };
        for (const j of started) {
          expect(j.status).toBe('pending');
          expect(eligible(j)).toBe(true);
          expect(s.paused.all || s.paused.repos.includes(j.repo)).toBe(false);
          // FIFO: kein älterer startbarer Job derselben Queue wartet.
          const older = s.mergeJobs.filter(
            (o) => queue(o) === queue(j) && o.id < j.id && o.status === 'pending' && eligible(o),
          );
          expect(older).toEqual([]);
        }
      }),
      { numRuns: 2000 },
    );
    // Gegen eine leere Aussage: Mehrere Starts in einem Tick müssen oft vorkommen (beobachtet
    // 175–195 von 2000 Fällen; die Grenze liegt weit darunter, damit kein Seed sie reißt).
    expect(multi).toBeGreaterThan(100);
  });

  test('announce_questions only for blocked issues with an open decision outside askSeen', () => {
    let announced = 0;
    fc.assert(
      fc.property(arbPlanCase(), ({ snapshot, cfg }) => {
        const actions = planTick(snapshot, planCtx(cfg));
        for (const a of actions) {
          if (a.kind !== 'announce_questions') continue;
          announced += 1;
          const issue = snapshot.issues.get(a.issue) as Issue;
          expect(issue.state).toBe('blocked');
          const open = openDecisions(issue, snapshot.blockers, cfg.human)
            .map((d) => d.id as string)
            .sort();
          expect(open.length).toBeGreaterThan(0);
          expect(a.decisions).toEqual(open);
          const seen = snapshot.askSeen.get(a.issue) ?? [];
          expect(open.some((id) => !seen.includes(id))).toBe(true);
        }
      }),
      { numRuns: 1000 },
    );
    // Gegen eine leere Aussage: Rückfragen müssen vorkommen.
    expect(announced).toBeGreaterThan(20);
  });

  test('at most one announce_questions per issue and tick', () => {
    fc.assert(
      fc.property(arbPlanCase(), ({ snapshot, cfg }) => {
        const per = new Map<string, number>();
        for (const a of planTick(snapshot, planCtx(cfg))) {
          if (a.kind === 'announce_questions') per.set(a.issue, (per.get(a.issue) ?? 0) + 1);
        }
        for (const n of per.values()) expect(n).toBe(1);
      }),
    );
  });
});

describe('circuit breaker property (backstube.md §2.7.4)', () => {
  /**
   * Ein Issue durchläuft Runde um Runde: Jeder Job scheitert mit dem nächsten Fingerprint aus
   * `fingerprints`, der Planer entscheidet über die anstehende Zeile. Ein `start_integrate` bucht
   * die Runde (`feedback`, `round + 1`), eine Eskalation beendet den Lauf, denn danach ist das
   * Issue `blocked`. Nach einer Wiederholung oder Oszillation darf nie ein `start_integrate`
   * folgen, und jede gestartete Runde trägt einen Fingerprint, den es vorher nicht gab.
   */
  test('no further start_integrate after a detected repetition or oscillation', () => {
    let oscillations = 0;
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom('A', 'B', 'C', 'D'), { minLength: 1, maxLength: 8 }),
        fc.integer({ min: 1, max: 6 }),
        (fingerprints, limit) => {
          const cfg = planConfig({ limits: { integrate_rounds: limit } });
          const id = 'bck-0000a';
          const rows: ReturnType<typeof failure>[] = [];
          let round = 0;
          for (const [n, fp] of fingerprints.entries()) {
            const job = n + 1;
            const pending = failure(job, id, job, { round: round + 1, fingerprint: fp });
            const s = snapshot({
              issues: [held(id, { status: 'done', phase: 'merge', round }, { state: 'review' })],
              mergeJobs: [...rows, pending].map((r) =>
                mergeJob(r.merge_job_id as number, id, 'conflict'),
              ),
              failures: [...rows, pending],
            });
            const actions = planTick(s, planCtx(cfg)).filter((a) => 'issue' in a && a.issue === id);
            const seen = rows.map((r) => r.fingerprint);
            const verdict =
              seen.at(-1) === fp ? 'repeated' : seen.includes(fp) ? 'oscillation' : undefined;
            if (verdict === 'oscillation') oscillations += 1;
            if (verdict !== undefined) {
              expect(actions.map((a) => a.kind)).toEqual(['escalate']);
              expect(actions[0]).toMatchObject({ reason: verdict, fingerprint: fp });
              return;
            }
            const started = actions.filter((a) => a.kind === 'start_integrate');
            if (started.length === 0) {
              expect(actions).toMatchObject([{ kind: 'escalate', reason: 'integrate_rounds' }]);
              expect(round).toBeGreaterThanOrEqual(limit);
              return;
            }
            expect(seen).not.toContain(fp);
            expect(round).toBeLessThan(limit);
            rows.push({ ...pending, feedback: `integrate-${round + 1}.json` });
            round += 1;
          }
        },
      ),
      { numRuns: 500 },
    );
    // Gegen eine leere Aussage: Oszillationen müssen oft vorkommen.
    expect(oscillations).toBeGreaterThan(20);
  });
});

/**
 * Split-Parents (`backstube.md §2.5.5`, §2.9.3 Punkt 3.1): Teile entstehen nur aus dem Split und
 * aus dem Abschluss-Batch des Doku-Jobs. Der Split darf deshalb nie neben einem offenen oder
 * ungemergten Doku-Job stehen, und Abschluss sowie Start eines Teils setzen voraus, dass davor
 * alles gemergt ist.
 */
describe('split properties (backstube.md §2.5.5)', () => {
  const STARTS: readonly Action['kind'][] = [
    'start_phase',
    'restart',
    'start_integrate',
    'enqueue_merge',
    'claim_close',
  ];

  /** Steht der jüngste Merge-Job des Issues als Doku-Job aus (nicht gemergt oder noch aktiv)? */
  function docsUnmerged(s: LoopSnapshot, id: string): boolean {
    const latest = s.mergeJobs.filter((j) => j.issue_id === id).at(-1);
    return latest?.kind === 'docs' && (latest.status !== 'merged' || s.activeJobs.has(latest.id));
  }

  test('no part of a plan set exists before the docs job of its parent is merged', () => {
    let splits = 0;
    let unmerged = 0;
    let partStarts = 0;
    fc.assert(
      fc.property(arbSplitCase(), ({ snapshot: s, cfg, parents }) => {
        const actions = planTick(s, planCtx(cfg));
        for (const [parent, stage] of parents) {
          const mine = actions.filter((a) => 'issue' in a && a.issue === parent);
          if (docsUnmerged(s, parent)) {
            unmerged += 1;
            expect(stage).toBe('docs');
            // Weder Split noch Abschluss: Erst der Abschluss-Batch des Doku-Jobs legt Teile an.
            for (const a of mine)
              expect(['split', 'close_issue', 'claim_close']).not.toContain(a.kind);
          }
          for (const a of mine.filter((x) => x.kind === 'split')) {
            splits += 1;
            expect(inDocsLoop(s.mergeJobs, a.issue)).toBe(false);
            expect(hasOpenMergeJob(s, a.issue)).toBe(false);
          }
          // Ein Teil startet nur, wenn der Doku-Job seines Parents gemergt ist und seine
          // Abhängigkeiten `done` sind.
          for (const part of partIds(parent)) {
            const issue = s.issues.get(part);
            for (const a of actions.filter((x) => 'issue' in x && x.issue === part)) {
              if (!STARTS.includes(a.kind)) continue;
              partStarts += 1;
              expect(stage).toBe('parts');
              expect(docsUnmerged(s, parent)).toBe(false);
              for (const dep of issue?.depends_on ?? []) {
                expect(s.issues.get(dep)?.state).toBe('done');
              }
            }
          }
        }
      }),
      { numRuns: 1500 },
    );
    // Gegen eine leere Aussage: Splits, ausstehende Doku-Jobs und Starts von Teilen kommen oft vor.
    expect(splits).toBeGreaterThan(100);
    expect(unmerged).toBeGreaterThan(100);
    expect(partStarts).toBeGreaterThan(50);
  });

  test('split is planned at most once per issue and tick and never next to a start of the same issue', () => {
    let splits = 0;
    fc.assert(
      fc.property(arbSplitCase(), ({ snapshot: s, cfg }) => {
        const actions = planTick(s, planCtx(cfg));
        const per = new Map<string, Action['kind'][]>();
        for (const a of actions) {
          if (!('issue' in a)) continue;
          per.set(a.issue, [...(per.get(a.issue) ?? []), a.kind]);
        }
        for (const [id, kinds] of per) {
          const n = kinds.filter((k) => k === 'split').length;
          if (n === 0) continue;
          splits += 1;
          expect(n).toBe(1);
          expect(kinds.filter((k) => STARTS.includes(k))).toEqual([]);
          // Neben einer lebenden Session handelt kein Split: Sie schreibt womöglich noch ab.
          expect(sessions(s).some((r) => r.issue_id === id)).toBe(false);
        }
      }),
      { numRuns: 1500 },
    );
    expect(splits).toBeGreaterThan(100);
  });
});
