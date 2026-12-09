import fc from 'fast-check';
import type { Issue } from '../../src/core/schemas.ts';
import type { PlanContext } from '../../src/loop/actions.ts';
import { type LoopConfig, LoopConfigSchema } from '../../src/loop/config.ts';
import type {
  FailureRow,
  MergeJobRow,
  MergeJobStatus,
  OrderRow,
  RunRow,
  RunStatus,
} from '../../src/loop/db/tables.ts';
import type { LoopSnapshot } from '../../src/loop/snapshot.ts';
import { resolveWorkflows } from '../../src/loop/workflows.ts';

/**
 * Snapshots für die Tests des Planers: ein kleiner Builder für Tabellenfälle und Arbitraries für
 * die Property-Tests. Feste Zeiten, keine Wanduhr.
 */

export const NOW = new Date('2026-06-01T12:00:00.000Z');
/** Start der laufenden Instanz; Runs davor stammen von einer früheren (Regel 2.8). */
export const INSTANCE = '2026-06-01T10:00:00.000Z';
/** Ein Zeitpunkt in der laufenden Instanz, weit unter dem Phasen-Timeout. */
export const RECENT = '2026-06-01T11:30:00.000Z';
/** Ein Zeitpunkt vor der laufenden Instanz. */
export const STALE = '2026-06-01T09:00:00.000Z';

export function planConfig(extra: Record<string, unknown> = {}): LoopConfig {
  return LoopConfigSchema.parse({
    human: 'spw',
    harness: 'fake',
    harnesses: { fake: { runtime: 'acp', command: ['fake'] } },
    ...extra,
  });
}

export function planCtx(cfg: LoopConfig = planConfig()): Omit<PlanContext, 'planned' | 'touched'> {
  return { now: NOW, cfg, workflows: resolveWorkflows(cfg) };
}

/** Issue mit `backstube.*`-Properties aus `bs` (ohne Präfix). */
export function issue(
  id: string,
  over: Partial<Issue> & { bs?: Record<string, string | number | boolean> } = {},
): Issue {
  const { bs, ...rest } = over;
  const props: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(bs ?? {})) props[`backstube.${k}`] = v;
  return {
    id,
    title: id,
    state: 'todo',
    creator: 'spw',
    created: '2026-06-01T08:00:00.000Z',
    ...(bs === undefined ? {} : { props }),
    ...rest,
  } as Issue;
}

/** Ein Issue, das ein Slot hält (`in_progress`, Assignee `slot`). */
export function held(
  id: string,
  bs: Record<string, string | number | boolean> = {},
  over: Partial<Issue> = {},
): Issue {
  return issue(id, { state: 'in_progress', assignee: 'bs-w1', bs, ...over });
}

export function run(issueId: string, over: Partial<RunRow> = {}): RunRow {
  return {
    id: `bs-${issueId}-${over.phase ?? 'build'}-1`,
    issue_id: issueId,
    phase: 'build',
    slot: 'bs-w1',
    harness: 'fake',
    cwd: '/scratch',
    handle: `h-${issueId}`,
    status: 'running',
    started_at: RECENT,
    heartbeat_at: RECENT,
    ended_at: null,
    acp_session: null,
    resumed_from: null,
    asking_since: null,
    ...over,
  };
}

export function mergeJob(
  id: number,
  issueId: string,
  status: MergeJobStatus,
  over: Partial<MergeJobRow> = {},
): MergeJobRow {
  return {
    id,
    issue_id: issueId,
    kind: 'issue',
    repo: 'r',
    target: 'main',
    branch: `backstube/${issueId}`,
    status,
    step: null,
    started_at: null,
    verify_started_at: null,
    base_sha: null,
    new_sha: null,
    push_attempts: 0,
    log_ref: null,
    created_at: RECENT,
    updated_at: RECENT,
    ...over,
  };
}

/** Eine Zeile in `failures`; ohne `feedback` steht die `integrate`-Runde noch an. */
export function failure(
  id: number,
  issueId: string,
  job: number | null,
  over: Partial<FailureRow> = {},
): FailureRow {
  return {
    id,
    issue_id: issueId,
    round: 1,
    kind: 'conflict',
    fingerprint: `fp-${id}`,
    merge_job_id: job,
    feedback: null,
    created_at: RECENT,
    ...over,
  };
}

/** Zwei Optionen für Entscheidungen in Fixtures (rueckfragen.md §2.11.1). */
export const OPTIONS = [
  { key: 'a', title: 'A', consequence: '' },
  { key: 'b', title: 'B', consequence: '' },
];

/** Eine Entscheidung (`type: decision`); mit `chosen` beantwortet von `by` und `done`. */
export function typedDecision(
  id: string,
  over: Partial<Issue> & { chosen?: string; by?: string } = {},
): Issue {
  const { chosen, by = 'spw', ...rest } = over;
  return issue(id, {
    type: 'decision',
    decision: { options: OPTIONS },
    ...(chosen === undefined ? {} : { state: 'done', answer: { chosen, by, at: RECENT } }),
    ...rest,
  });
}

/** Eine Rückfrage an den Menschen, gestellt aus der Arbeit an `asker` (`backstube.md §2.10.2`). */
export function decision(
  id: string,
  asker: string,
  answer: 'open' | 'done' | 'cancelled' = 'open',
): Issue {
  return typedDecision(id, {
    title: `Question of ${asker}`,
    assignee: 'spw',
    creator: 'backstube',
    state: answer === 'open' ? 'todo' : answer,
    ...(answer === 'done' ? { chosen: 'a' } : {}),
    props: { 'backstube.asked_by': asker },
  });
}

export function order(id: number, state: OrderRow['state'] = 'active'): OrderRow {
  return {
    id,
    kind: 'sprint',
    ref: `s${id}`,
    level: null,
    workflow: null,
    target: null,
    close: 1,
    state,
    created_at: RECENT,
    ended_at: null,
  };
}

export type SnapInput = {
  issues?: Issue[];
  /** Auftrags-ID → Issue-IDs; ohne Angabe ein aktiver Auftrag 1 mit allen Issues. */
  orderIssues?: Record<number, string[]>;
  orders?: OrderRow[];
  runs?: RunRow[];
  /** IDs lebender Runs; ohne Angabe alle Runs auf `running` mit Handle. */
  live?: string[];
  mergeJobs?: MergeJobRow[];
  activeJobs?: number[];
  failures?: FailureRow[];
  /** IDs eskalierter Zeilen in `failures` (`failure_escalated:<id>`, `backstube.md §2.7.4`). */
  escalatedFailures?: number[];
  blockers?: Issue[];
  /**
   * Sub-Issues außerhalb des Umfangs: Mit den Sub-Issues in `issues` bilden sie `parts` für jedes
   * Issue in `issues`.
   */
  parts?: Issue[];
  /** Issue-ID → sortierte IDs aus `kv` `ask_seen:<issue>` (`backstube.md §2.9.3` Punkt 2.12). */
  askSeen?: Record<string, string[]>;
  /** Auftrags-ID → IDs aus `kv` `stuck_seen:<order>` (`backstube.md §2.3.3`). */
  stuckSeen?: Record<number, string[]>;
  /** Run-ID → abgelehnte Kommandos mit Grund `not_listed` (`backstube.md §2.11.2`). */
  denials?: Record<string, string[]>;
  unblockable?: string[];
  /** Pause-Zustand aus `kv` (`backstube.md §2.6.5`); ohne Angabe ist nichts pausiert. */
  paused?: { all?: boolean; repos?: readonly string[] };
  /** Erste Frage → Fehlversuche ihres Bündels aus `kv` `triage_attempts:<id>` (`backstube.md §2.10.3`). */
  triageAttempts?: Record<string, number>;
  /** Run-ID → Dauer offener Rückfragen in ms aus `kv` `asked_ms:<run>` (`rueckfragen.md §2.4`). */
  askedMs?: Record<string, number>;
};

function partsOf(issues: readonly Issue[], outside: readonly Issue[]): Map<string, Issue[]> {
  const all = [...issues, ...outside];
  const out = new Map<string, Issue[]>();
  for (const issue of issues) {
    const children = all.filter((x) => x.parent === issue.id);
    if (children.length > 0) out.set(issue.id as string, children);
  }
  return out;
}

export function snapshot(i: SnapInput = {}): LoopSnapshot {
  const issues = i.issues ?? [];
  const runs = i.runs ?? [];
  const orderIssues = i.orderIssues ?? { 1: issues.map((x) => x.id as string) };
  const orders = i.orders ?? Object.keys(orderIssues).map((id) => order(Number(id)));
  return {
    tick: 1,
    instanceStartedAt: INSTANCE,
    orders,
    issues: new Map(issues.map((x) => [x.id as string, x])),
    orderIssues: new Map(Object.entries(orderIssues).map(([k, v]) => [Number(k), v])),
    unblockable: new Set(i.unblockable ?? []),
    blockers: new Map((i.blockers ?? []).map((x) => [x.id as string, x])),
    parts: partsOf(issues, i.parts ?? []),
    runs,
    live: new Set(
      i.live ?? runs.filter((r) => r.status === 'running' && r.handle !== null).map((r) => r.id),
    ),
    mergeJobs: i.mergeJobs ?? [],
    activeJobs: new Set(i.activeJobs ?? []),
    failures: i.failures ?? [],
    escalatedFailures: new Set(i.escalatedFailures ?? []),
    askSeen: new Map(Object.entries(i.askSeen ?? {})),
    stuckSeen: new Map(Object.entries(i.stuckSeen ?? {}).map(([k, v]) => [Number(k), v])),
    paused: { all: i.paused?.all ?? false, repos: [...(i.paused?.repos ?? [])] },
    triageAttempts: new Map(Object.entries(i.triageAttempts ?? {})),
    askedMs: new Map(Object.entries(i.askedMs ?? {})),
    denials: new Map(
      Object.entries(i.denials ?? {}).map(([run, commands]) => [
        run,
        commands.map((command) => ({
          view: { kind: 'execute', command, paths: [] },
          reason: 'not_listed',
        })),
      ]),
    ),
  };
}

// --- Arbitraries -------------------------------------------------------------

const ISSUE_IDS = ['bck-0000a', 'bck-0000b', 'bck-0000c', 'bck-0000d', 'bck-0000e', 'bck-0000f'];
const STATES = [
  'backlog',
  'todo',
  'in_progress',
  'review',
  'done',
  'blocked',
  'on_hold',
  'cancelled',
  'rejected',
] as const;
const RUN_STATUSES: RunStatus[] = [
  'running',
  'done',
  'failed',
  'waiting',
  'stalled',
  'killed',
  'parked',
];
const JOB_STATUSES: MergeJobStatus[] = ['pending', 'running', 'merged', 'conflict'];
const TIMES = [STALE, RECENT, '2026-06-01T10:30:00.000Z', '2026-06-01T07:00:00.000Z'];

const REPOS = ['webapp', 'api'];

const optional = <T>(arb: fc.Arbitrary<T>) => fc.option(arb, { nil: undefined });

/** Meist `common`, sonst irgendetwas aus `rare`: Die interessanten Fälle sollen oft vorkommen. */
const mostly = <T>(common: T[], rare: T[]) =>
  fc.oneof(
    { weight: 3, arbitrary: fc.constantFrom(...common) },
    { weight: 1, arbitrary: fc.constantFrom(...rare) },
  );

const arbProps = fc.record({
  status: optional(fc.constantFrom('running', 'asking', 'waiting', 'done', 'failed', 'stalled')),
  phase: optional(mostly(['build', 'review'], ['merge', 'run', 'bogus'])),
  workflow: optional(mostly(['direct'], ['task', 'nope'])),
  attempts: fc.integer({ min: 0, max: 3 }),
  round: fc.integer({ min: 0, max: 4 }),
});

const arbIssueSpec = (roles: string[]) =>
  fc.record({
    state: mostly<(typeof STATES)[number]>(['in_progress', 'review', 'blocked'], [...STATES]),
    assignee: optional(mostly(['bs-w1', 'bs-w2'], [...roles, 'spw'])),
    props: arbProps,
    skip: fc.integer({ min: 0, max: 9 }).map((n) => n === 0),
    runs: fc.array(
      fc.record({
        phase: fc.constantFrom('build', 'review', 'run'),
        slot: fc.constantFrom(...roles),
        status: fc.constantFrom(...RUN_STATUSES),
        started_at: fc.constantFrom(...TIMES),
        handle: fc.boolean(),
        live: fc.boolean(),
        /** Seit wann eine Rückfrage offen ist (`asking_since`), nur an Runs auf `running`. */
        asking: optional(fc.constantFrom(...TIMES)),
      }),
      { maxLength: 2 },
    ),
    job: optional(
      fc.record({
        status: fc.constantFrom(...JOB_STATUSES),
        active: fc.boolean(),
      }),
    ),
    ordered: fc.boolean(),
    unblockable: fc.boolean(),
    blocker: optional(
      fc.record({
        done: fc.boolean(),
        byBackstube: fc.boolean(),
        /** Eine Entscheidung an den Menschen, mit oder ohne `backstube.asked_by` (Rückfrage). */
        decision: fc.constantFrom<'none' | 'plain' | 'asked'>('none', 'plain', 'asked'),
        /** `ask_seen` des Issues: schon das Ziel gemeldet, ein anderes oder nichts. */
        seen: fc.constantFrom<'blocker' | 'other' | 'nothing'>('blocker', 'other', 'nothing'),
      }),
    ),
    /** Repo per `backstube.repo` (auch mit Ref) oder als erster Eintrag in `repos`. */
    repo: optional(
      fc.record({
        name: fc.constantFrom(...REPOS),
        via: fc.constantFrom('prop', 'prop@ref', 'repos'),
      }),
    ),
  });

/** Meist nichts pausiert, sonst alles oder einzelne Repos (`backstube.md §2.6.5`). */
const arbPaused: fc.Arbitrary<LoopSnapshot['paused']> = fc.oneof(
  { weight: 2, arbitrary: fc.constant<LoopSnapshot['paused']>({ all: false, repos: [] }) },
  {
    weight: 1,
    arbitrary: fc.record({
      all: fc.boolean(),
      repos: fc.subarray([...REPOS, 'elsewhere']),
    }),
  },
);

export type PlanCase = { snapshot: LoopSnapshot; cfg: LoopConfig };

/**
 * Beliebige Snapshots, die die Invarianten der Eingabe einhalten: höchstens eine lebende Session
 * je Issue und je Identität (Slot bzw. Reviewer), lebende Runs stehen auf `running` und haben ein
 * Handle; `blocked_by` nur im State `blocked`. Alles andere ist frei, auch Unsinn wie ein
 * Review-Run im Slot.
 */
export function arbPlanCase(): fc.Arbitrary<PlanCase> {
  return fc
    .record({
      slots: fc.integer({ min: 1, max: 3 }),
      issues: fc.array(arbIssueSpec(['bs-w1', 'bs-w2', 'bs-w3', 'bs-review']), {
        maxLength: ISSUE_IDS.length,
      }),
      orders: fc.array(fc.constantFrom<OrderRow['state']>('active', 'stuck'), { maxLength: 2 }),
      paused: arbPaused,
      concurrency: fc.integer({ min: 1, max: 3 }),
    })
    .map(({ slots, issues: specs, orders: orderStates, paused, concurrency }) => {
      const cfg = planConfig({
        slots: ['bs-w1', 'bs-w2', 'bs-w3'].slice(0, slots),
        limits: { verify_concurrency: concurrency },
      });
      const issues: Issue[] = [];
      const runs: RunRow[] = [];
      const live: string[] = [];
      const busy = new Set<string>();
      const mergeJobs: MergeJobRow[] = [];
      const activeJobs: number[] = [];
      const blockers: Issue[] = [];
      const unblockable: string[] = [];
      const askSeen: Record<string, string[]> = {};
      const ordered: string[] = [];
      specs.forEach((spec, n) => {
        const id = ISSUE_IDS[n] as string;
        const bs: Record<string, string | number | boolean> = {
          attempts: spec.props.attempts,
          round: spec.props.round,
        };
        if (spec.props.status) bs.status = spec.props.status;
        if (spec.props.phase) bs.phase = spec.props.phase;
        if (spec.props.workflow) bs.workflow = spec.props.workflow;
        if (spec.skip) bs.skip = true;
        if (spec.repo && spec.repo.via !== 'repos') {
          bs.repo = spec.repo.via === 'prop' ? spec.repo.name : `${spec.repo.name}@main`;
        }
        const blockerId = `bck-b000${n}`;
        // `blocked_by` gibt es nur im State `blocked` (`backe.md §2.4`).
        const blocker = spec.state === 'blocked' ? spec.blocker : undefined;
        issues.push(
          issue(id, {
            state: spec.state,
            ...(spec.assignee === undefined ? {} : { assignee: spec.assignee }),
            ...(blocker === undefined ? {} : { blocked_by: [blockerId] }),
            ...(spec.repo?.via === 'repos' ? { repos: [spec.repo.name] } : {}),
            bs,
          }),
        );
        if (blocker) {
          const asDecision = blocker.decision !== 'none';
          const fields = {
            state: blocker.done ? ('done' as const) : ('todo' as const),
            creator: blocker.byBackstube ? 'backstube' : 'spw',
          };
          blockers.push(
            asDecision
              ? typedDecision(blockerId, {
                  ...fields,
                  ...(blocker.done ? { chosen: 'a' } : {}),
                  assignee: 'spw',
                  ...(blocker.decision === 'asked' ? { props: { 'backstube.asked_by': id } } : {}),
                })
              : issue(blockerId, fields),
          );
          if (blocker.seen === 'blocker') askSeen[id] = [blockerId];
          if (blocker.seen === 'other') askSeen[id] = ['bck-gone'];
        }
        let sessionForIssue = false;
        spec.runs.forEach((r, k) => {
          const row = run(id, {
            id: `bs-${id}-${r.phase}-${k + 1}`,
            phase: r.phase,
            slot: r.slot,
            status: r.status,
            started_at: r.started_at,
            heartbeat_at: r.started_at,
            handle: r.handle ? `h-${id}-${k}` : null,
            asking_since: r.status === 'running' ? (r.asking ?? null) : null,
          });
          runs.push(row);
          const canLive =
            r.live && row.status === 'running' && row.handle !== null && !sessionForIssue;
          if (canLive && !busy.has(row.slot)) {
            live.push(row.id);
            busy.add(row.slot);
            sessionForIssue = true;
          }
        });
        if (spec.job) {
          // Die Queue ist das Haupt-Repo des Issues, wie beim Einstellen (`enqueue_merge`).
          mergeJobs.push(mergeJob(n + 1, id, spec.job.status, { repo: spec.repo?.name ?? 'r' }));
          if (spec.job.active) activeJobs.push(n + 1);
        }
        if (spec.unblockable) unblockable.push(id);
        if (spec.ordered) ordered.push(id);
      });
      const orders = orderStates.map((state, k) => order(k + 1, state));
      const orderIssues: Record<number, string[]> = {};
      for (const o of orders) orderIssues[o.id] = ordered;
      return {
        cfg,
        snapshot: snapshot({
          issues,
          orders,
          orderIssues,
          runs,
          live,
          mergeJobs,
          activeJobs,
          blockers,
          unblockable,
          askSeen,
          paused,
        }),
      };
    });
}

// --- Split-Parents (`backstube.md §2.5.5`) -------------------------------------------------------

const SPLIT_PARENTS = ['bck-0000p', 'bck-0000q'];
const SPLIT_SLOTS = ['bs-w1', 'bs-w2'];
const MANIFEST = { name: 'split.json', file: 'split.json' };
const ALL_JOB_STATUSES: MergeJobStatus[] = [...JOB_STATUSES, 'verify_failed', 'push_rejected'];

/** Die Teile eines Split-Parents in Manifest-Reihenfolge, als Kette über `depends_on`. */
export const partIds = (parent: string): string[] =>
  [1, 2, 3].map((n) => `${parent.slice(0, -1)}${n}${parent.slice(-1)}`);

/**
 * Wo ein Split-Parent steht: `manifest` (Manifest am Issue, kein Doku-Job als jüngster Job),
 * `docs` (Manifest am Issue, jüngster Job ein Doku-Job, der noch nicht gemergt ist) oder `parts`
 * (Doku-Job gemergt, Teile angelegt, Parent auf `close`).
 */
export type SplitStage = 'manifest' | 'docs' | 'parts';

const arbSplitParent = fc.record({
  stage: fc.oneof(
    { weight: 2, arbitrary: fc.constant<SplitStage>('manifest') },
    { weight: 1, arbitrary: fc.constantFrom<SplitStage>('docs', 'parts') },
  ),
  slot: fc.constantFrom(...SPLIT_SLOTS),
  /** Meist `done`, damit der Split oft ansteht. */
  status: mostly(['done'], ['running', 'waiting', 'failed', 'stalled', 'none']),
  phase: mostly(['build', 'plan'], ['spec', 'review', 'merge', 'integrate', 'close']),
  state: mostly(['in_progress'], ['review', 'blocked', 'todo']),
  /** Ein früherer Merge-Job vor dem jüngsten: keiner, ein Issue-Job oder ein Doku-Job, gemergt. */
  earlier: fc.constantFrom<'none' | 'issue' | 'docs'>('none', 'issue', 'docs'),
  /** Jüngster Job im Stadium `manifest`: keiner oder ein Issue-Job in beliebigem Status. */
  issueJob: fc.oneof(
    { weight: 3, arbitrary: fc.constant(undefined) },
    { weight: 1, arbitrary: fc.constantFrom(...ALL_JOB_STATUSES) },
  ),
  docsJob: fc.constantFrom<MergeJobStatus>(
    'pending',
    'running',
    'conflict',
    'verify_failed',
    'push_rejected',
  ),
  /** Der Strang des jüngsten Jobs lebt noch. */
  active: fc.boolean(),
  /** Eine lebende Session des Parents (nur im Slot, der ihn hält). */
  live: fc.integer({ min: 0, max: 4 }).map((n) => n === 0),
  /** Fortschritt der Kette: so viele Teile sind `done`; der nächste steht in `current`. */
  progress: fc.integer({ min: 0, max: 3 }),
  current: fc.record({
    state: mostly(['in_progress'], ['todo', 'review', 'blocked', 'cancelled']),
    phase: fc.constantFrom('build', 'review', 'merge', 'integrate'),
    status: optional(fc.constantFrom('done', 'running', 'failed')),
    slot: fc.constantFrom(...SPLIT_SLOTS),
    job: optional(fc.constantFrom(...ALL_JOB_STATUSES)),
  }),
  proposal: fc.boolean(),
});

export type SplitCase = PlanCase & {
  /** Split-Parent → sein Stadium. */
  parents: Map<string, SplitStage>;
};

/**
 * Snapshots mit ein oder zwei Split-Parents (`superpowers`, Repo `webapp`) und einem fremden,
 * gehaltenen Issue. Die Eingabe hält die Invariante der Engine ein: Teile existieren erst, wenn
 * der Doku-Job ihres Parents gemergt ist (Stadium `parts`), und ein Teil ist erst begonnen, wenn
 * sein Vorgänger `done` ist. Alles andere ist frei: Status, Phase, State, Jobs, Sessions, Pause.
 */
export function arbSplitCase(): fc.Arbitrary<SplitCase> {
  return fc
    .record({
      parents: fc.array(arbSplitParent, { minLength: 1, maxLength: SPLIT_PARENTS.length }),
      other: fc.boolean(),
      paused: arbPaused,
    })
    .map(({ parents: specs, other, paused }) => {
      const cfg = planConfig({ slots: SPLIT_SLOTS });
      const issues: Issue[] = [];
      const runs: RunRow[] = [];
      const live: string[] = [];
      const busy = new Set<string>();
      const mergeJobs: MergeJobRow[] = [];
      const activeJobs: number[] = [];
      const stages = new Map<string, SplitStage>();
      const job = (issueId: string, status: MergeJobStatus, kind: 'issue' | 'docs') => {
        const row = mergeJob(mergeJobs.length + 1, issueId, status, { repo: 'webapp', kind });
        mergeJobs.push(row);
        return row;
      };
      specs.forEach((spec, n) => {
        const id = SPLIT_PARENTS[n] as string;
        stages.set(id, spec.stage);
        const base = {
          workflow: 'superpowers',
          repo: 'webapp',
          ...(spec.proposal ? { proposal: 'docs/proposals/p.md' } : {}),
        };
        if (spec.earlier !== 'none') job(id, 'merged', spec.earlier);
        if (spec.stage === 'parts') {
          job(id, 'merged', 'docs');
          issues.push(issue(id, { bs: { ...base, phase: 'close', status: 'done' } }));
          partIds(id).forEach((part, k) => {
            const before = partIds(id)[k - 1];
            const dependsOn = before === undefined ? {} : { depends_on: [before] };
            const bs = { ...base, phase: 'build', plan: `docs/superpowers/plans/${part}.md` };
            if (k < spec.progress) {
              issues.push(issue(part, { parent: id, state: 'done', ...dependsOn, bs }));
              return;
            }
            if (k > spec.progress) {
              issues.push(issue(part, { parent: id, ...dependsOn, bs }));
              return;
            }
            const c = spec.current;
            const taken =
              c.state === 'in_progress' || c.state === 'review' || c.state === 'blocked';
            issues.push(
              issue(part, {
                parent: id,
                state: c.state as Issue['state'],
                ...(taken ? { assignee: c.slot } : {}),
                ...dependsOn,
                bs: {
                  ...bs,
                  phase: c.phase,
                  ...(c.status === undefined ? {} : { status: c.status }),
                },
              }),
            );
            if (taken && c.job !== undefined) {
              const row = job(part, c.job, 'issue');
              if (spec.active) activeJobs.push(row.id);
            }
          });
          return;
        }
        const status = spec.status === 'none' ? {} : { status: spec.status };
        issues.push(
          issue(id, {
            state: spec.state as Issue['state'],
            ...(spec.state === 'todo' ? {} : { assignee: spec.slot }),
            attachments: [MANIFEST],
            bs: { ...base, phase: spec.phase, ...status },
          } as Partial<Issue>),
        );
        const latest =
          spec.stage === 'docs'
            ? job(id, spec.docsJob, 'docs')
            : spec.issueJob === undefined
              ? undefined
              : job(id, spec.issueJob, 'issue');
        if (latest !== undefined && spec.active) activeJobs.push(latest.id);
        const row = run(id, { phase: spec.phase, slot: spec.slot, handle: `h-${id}` });
        if (spec.live && !busy.has(spec.slot)) {
          runs.push(row);
          live.push(row.id);
          busy.add(spec.slot);
        }
      });
      if (other) issues.push(held('bck-0000z', { workflow: 'direct', phase: 'build' }));
      return {
        cfg,
        parents: stages,
        snapshot: snapshot({ issues, runs, live, mergeJobs, activeJobs, paused }),
      };
    });
}
