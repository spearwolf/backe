/**
 * Graph und Liste des Tabs Loop (ui.md §2.18): die Issues im Bereich des Loops aus dem Store-Snapshot
 * und dem Lesemodell der Backstube (backstube.md §2.14), rein und ohne Ansicht. Kanten, Sammelknoten
 * und Voraussetzungen kommen aus `dep-graph.ts`, damit Graph und Abschnitt Abhängigkeiten
 * (ui.md §2.9.5) dieselben Regeln teilen.
 */
import { isLegacyDecision, triagedQuestions } from '@backe/core/decision.ts';
import type { Issue } from '@backe/core/schemas.ts';
import { isSettled } from '@backe/core/state.ts';
import {
  type CoursePass,
  currentStep,
  issueCourse,
  phaseMarks,
  type StepOutcome,
} from '@backe/loop/course.ts';
import { backstubeView, type PhaseStatus } from '@backe/loop/issue-view.ts';
import { graphOf } from '@backe/ops/graph.ts';
import type { BacklogSnapshot } from '@backe/store/snapshot.ts';
import type { LoopJson } from '@backe/ui/api.ts';
import { m } from '../views/loop.messages.ts';
import { DEP_NODE_LIMIT, type DepEdge, dependentsOf, prerequisitesOf } from './dep-graph.ts';

/** Schritte eines Merge-Jobs in Reihenfolge (backstube.md §2.6.3). */
export const MERGE_STEPS = ['base', 'apply', 'verify', 'publish', 'finish'] as const;

/** `'3/5 verify'` für `verify`; `undefined` ohne Schritt oder für einen unbekannten. */
export function mergeStepLabel(step: string | null): string | undefined {
  const i = (MERGE_STEPS as readonly string[]).indexOf(step ?? '');
  return i < 0 ? undefined : `${i + 1}/${MERGE_STEPS.length} ${MERGE_STEPS[i]}`;
}

export type LoopMark =
  | {
      kind: 'escalated' | 'stalled' | 'decision' | 'on_hold' | 'blocked' | 'allowlist';
    }
  | { kind: 'queued'; position: number; repo: string }
  /** Der laufende Job einer Merge-Queue; `step` wie `mergeStepLabel`, ohne bekannten Schritt keiner. */
  | { kind: 'merging'; repo: string; step?: string };

export type StepperPhase = {
  phase: string;
  state: 'done' | 'current' | 'todo';
  /** Nur an der aktuellen Phase. */
  status?: PhaseStatus;
  /** Ausgang je Durchgang; leer ohne Verlauf (dann zählt `state` wie bisher). */
  marks: StepOutcome[];
};

/**
 * Was ein Knoten dem Menschen sagt (ui.md §2.18): `working` die Backstube arbeitet daran, `answer`
 * eine offene Entscheidung an ihn, `decision` eine offene Entscheidung an jemand anderen oder
 * niemanden (backstube.md §2.10.1), `needs_you` ein Issue, das er selbst anfassen muss (`on_hold`,
 * Allowlist), `stalled` die Phase hängt und die Backstube startet sie neu oder eskaliert,
 * `waiting` wartet auf seine Antwort auf die Entscheidungen in `waitsOn`, `triage` wartet auf die Triage, die die
 * Fragen in `waitsOn` prüft, `failed` die Phase scheiterte, `settled` erledigt, sonst `idle`.
 */
export type LoopTone =
  | 'working'
  | 'answer'
  | 'decision'
  | 'needs_you'
  | 'stalled'
  | 'waiting'
  | 'triage'
  | 'failed'
  | 'settled'
  | 'idle';

export type LoopNode = {
  id: string;
  tone: LoopTone;
  /** Bei `waiting` die offenen Entscheidungen, bei `triage` die offenen Fragen, auf die es wartet. */
  waitsOn?: string[];
  /** Bei `decision` ihr Assignee; ohne ist sie niemandem zugewiesen. */
  assignee?: string;
  /** `undefined`: das Issue fehlt im Store (Knoten nur mit ID). */
  title?: string;
  /** Erledigt laut Store. */
  faded: boolean;
  /**
   * Nicht selbst im Bild (kein Mitglied oder ein Mitglied außerhalb des Auftragsfilters):
   * erledigte direkte Voraussetzung eines Knotens im Bild.
   */
  context: boolean;
  /** Erledigt: State aus dem Store, Zeit und Nummer aus der Mitgliedschaft. */
  settled?: { state: string; at?: string; seq?: number };
  /**
   * Phasen des Workflows aus `issue_workflows` des Lesemodells, sonst aus `backstube.workflow`;
   * leer ohne beides oder bei einem Workflow, den das Lesemodell nicht kennt.
   */
  stepper: StepperPhase[];
  /** Laufender Durchgang und seine Phase; fehlt ohne Läufe. */
  pass?: { n: number; phase: string };
  holder?: { handle: string; role: 'slot' | 'reviewer' | 'triage' };
  /** Start des laufenden Phasenlaufs. */
  phaseStartedAt?: string;
  /** `r1/3`, ab `backstube.round ≥ 1`. */
  round?: string;
  marks: LoopMark[];
  /** Nur bei Issues mit Sub-Issues: erledigte von allen. */
  progress?: { done: number; total: number };
};

export type LoopScopeOpts = {
  /** ID eines Auftrags aus `loop.orders`; ohne gilt der ganze `scope`. */
  order?: number;
  /** Nur Issues mit laufendem Run und ihre direkten Nachbarn. */
  activeOnly: boolean;
  /** Eigenes Handle: »deine« Entscheidungen sind die ihm zugewiesenen; `null` ohne Handle. */
  me: string | null;
  /** Nur die Mitglieder von `loop.shift` (eine per UUID gewählte Schicht). */
  pinned?: boolean;
};

const ATTENTION_MARKS = ['escalated', 'stalled', 'decision', 'on_hold', 'allowlist'] as const;

/** Ein Issue, das im Store fehlt, zählt als offen. */
const isOpen = (s: BacklogSnapshot, id: string): boolean => {
  const issue = s.issues.get(id)?.data;
  return issue === undefined || !isSettled(issue.state);
};

/** Eine Entscheidung mit Typ oder, in Formatversion 1, über `props.kind` (backe.md §2.25). */
const isDecision = (s: BacklogSnapshot, issue: Issue): boolean =>
  issue.type === 'decision' || isLegacyDecision(issue, s.config.version);

/** `settled_at` je Mitglied von `loop.shift` und die laufende Nummer je Issue. */
type ShiftLookup = { members: Map<string, string | undefined>; seqs: Map<string, number> };

/**
 * Laufende Nummer der erledigten Mitglieder mit `settled_at` (ui.md §2.18): Rang nach `settled_at`
 * über die ganze Schicht, Gleichstand nach ID, ab 1. Eine Entscheidung zählt nicht, eine
 * beantwortete Frage ist kein Bauschritt.
 */
function shiftLookup(s: BacklogSnapshot, loop: LoopJson): ShiftLookup {
  const issues = loop.shift?.issues ?? [];
  const numbered = issues.flatMap((m) => {
    const issue = s.issues.get(m.id)?.data;
    return m.settled_at === undefined ||
      issue === undefined ||
      !isSettled(issue.state) ||
      isDecision(s, issue)
      ? []
      : [{ id: m.id, at: m.settled_at }];
  });
  numbered.sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
  return {
    members: new Map(issues.map((m) => [m.id, m.settled_at])),
    seqs: new Map(numbered.map((m, i) => [m.id, i + 1])),
  };
}

/**
 * Die IDs im Bild, in der Reihenfolge, in der die Knotengrenze sie behält: offene, erledigte
 * Mitglieder von neu nach alt (ohne `settled_at` zuerst), abgeschwächte Voraussetzungen hinten.
 * Ohne Schicht die offenen aus dem Bereich; mit Schicht ihre Mitglieder, ohne `pinned` dazu die
 * offenen aus `scope`, die noch kein Tick aufgenommen hat (ui.md §2.18). `context` sind die
 * abgeschwächten Voraussetzungen, auch Mitglieder außerhalb des Auftragsfilters.
 */
function scopeIds(
  s: BacklogSnapshot,
  loop: LoopJson,
  opts: LoopScopeOpts,
  { members }: ShiftLookup,
): { ids: string[]; context: Set<string> } {
  const order =
    opts.order === undefined
      ? undefined
      : (loop.orders.find((o) => o.id === opts.order)?.issues ?? []);
  const base =
    loop.shift === undefined
      ? (order ?? loop.scope)
      : [...new Set([...loop.scope, ...members.keys()])].filter(
          (id) => (order === undefined || order.includes(id)) && (members.has(id) || !opts.pinned),
        );
  const open = base.filter((id) => isOpen(s, id));
  // Ohne `settled_at` ist ein Mitglied eben erst erledigt, die Zeit kommt mit dem nächsten Tick:
  // Es zählt als neuestes, sonst fiele es über der Knotengrenze kurz heraus und käme wieder.
  const settled = base
    .filter((id) => members.has(id) && !isOpen(s, id))
    .sort((a, b) => {
      const ta = members.get(a);
      const tb = members.get(b);
      if (ta === undefined || tb === undefined) {
        if (ta !== tb) return ta === undefined ? -1 : 1;
        return a.localeCompare(b);
      }
      return tb.localeCompare(ta) || a.localeCompare(b);
    });
  const shown = new Set([...open, ...settled]);
  const faded: string[] = [];
  for (const id of [...open, ...settled]) {
    for (const { id: pre } of prerequisitesOf(s, id, false)) {
      if (shown.has(pre) || !s.issues.has(pre) || isOpen(s, pre)) continue;
      shown.add(pre);
      faded.push(pre);
    }
  }
  const ids = [...open, ...settled, ...faded];
  const context = new Set(faded);
  if (!opts.activeOnly) return { ids, context };

  // Laufend ist eine Phase mit Session wie ein Merge-Job (backstube.md §2.6.3).
  const active = new Set([
    ...loop.runs.filter((r) => r.status === 'running').map((r) => r.issue),
    ...loop.queues.flatMap((q) => (q.running === undefined ? [] : [q.running.issue])),
  ]);
  const keep = new Set<string>();
  for (const id of ids) {
    if (!active.has(id)) continue;
    keep.add(id);
    for (const n of [...prerequisitesOf(s, id, true), ...dependentsOf(s, id, true)]) keep.add(n.id);
  }
  return { ids: ids.filter((id) => keep.has(id)), context };
}

/** Die Triage-Identität: der Slot mit Rolle `triage`; ohne ihn ist die Triage aus (backstube.md §2.10.3). */
export function triageHandle(loop: LoopJson): string | undefined {
  return loop.slots.find((x) => x.role === 'triage')?.handle;
}

/** Offene Fragen an die Triage in `blocked_by` (backstube.md §2.10.3). */
function triageQuestions(s: BacklogSnapshot, loop: LoopJson, issue: Issue | undefined): string[] {
  const handle = triageHandle(loop);
  if (handle === undefined) return [];
  return (issue?.blocked_by ?? []).filter((b) => {
    const q = s.issues.get(b)?.data;
    // Eine Frage ist eine Entscheidung (rueckfragen.md §2.11.4).
    return q?.type === 'decision' && q.assignee === handle && !isSettled(q.state);
  });
}

/**
 * Verlauf eines Issues aus Läufen und Merge-Jobs des Lesemodells (backstube.md §2.14); ohne beides
 * zählt allein der Stand. Knoten, Liste und Schnellansicht rechnen ihn hier, damit sie nicht
 * auseinanderlaufen. `phases`: die Phasen seines Workflows, wenn der bekannt ist.
 */
export function loopCourse(
  loop: LoopJson,
  id: string,
  issue: Issue | undefined,
): { course: CoursePass[]; phases: string[] | undefined } {
  const view = issue === undefined ? undefined : backstubeView(issue);
  // Aufgelöst wird im Lesemodell nach der Regel der Engine; die Property bleibt der Rückfall.
  const workflow = loop.issue_workflows[id] ?? view?.workflow;
  const phases = workflow === undefined ? undefined : loop.workflows[workflow];
  // Nach einem Konflikt beim frischen Stand führt `integrate` dorthin zurück (backstube.md §2.14).
  const integrateTo =
    loop.integrate_returns[id] ??
    (workflow === undefined ? undefined : loop.integrate_targets[workflow]);
  const triage = triageHandle(loop);
  const course = issueCourse({
    runs: loop.runs.filter((r) => r.issue === id),
    merges: loop.merges.filter((j) => j.issue === id),
    phases: phases ?? [],
    open: issue === undefined || !isSettled(issue.state),
    ...(view?.phase === undefined ? {} : { phase: view.phase }),
    ...(triage === undefined ? {} : { triage }),
    ...(integrateTo === undefined ? {} : { integrateTo }),
  });
  return { course, phases };
}

/** Ein Verlauf hat begonnen, sobald ein Schritt nicht mehr aussteht. */
export const courseStarted = (course: readonly CoursePass[]): boolean =>
  course.some((p) => p.steps.some((step) => step.outcome !== 'todo'));

/**
 * Ein Knoten wie im Graphen, auch für die Schnellansicht (ui.md §2.18). `context`: nicht selbst im
 * Bild; ohne Angabe ist es jedes erledigte Issue, das kein Mitglied ist.
 */
export function loopNode(
  s: BacklogSnapshot,
  loop: LoopJson,
  id: string,
  me: string | null,
  shift: ShiftLookup = shiftLookup(s, loop),
  context: boolean = !shift.members.has(id),
): LoopNode {
  const issue: Issue | undefined = s.issues.get(id)?.data;
  const view = issue === undefined ? undefined : backstubeView(issue);
  const node: LoopNode = {
    id,
    tone: 'idle',
    faded: issue !== undefined && isSettled(issue.state),
    context: false,
    stepper: [],
    marks: [],
  };
  if (issue !== undefined) node.title = issue.title;
  if (node.faded && issue !== undefined) {
    node.context = context;
    node.settled = { state: issue.state };
    // Ein Kontextknoten trägt weder Zeit noch Nummer, auch als Mitglied außerhalb des Auftrags.
    const at = context ? undefined : shift.members.get(id);
    const seq = context ? undefined : shift.seqs.get(id);
    if (at !== undefined) node.settled.at = at;
    if (seq !== undefined) node.settled.seq = seq;
  }
  const triageSlot = triageHandle(loop);
  // Eine Entscheidung gehört dem Menschen und durchläuft keinen Workflow (backstube.md §2.10.1).
  // Eine Frage an die Triage gehört nicht dem Menschen und bleibt hier keine Entscheidung.
  const decision =
    issue !== undefined &&
    isDecision(s, issue) &&
    (issue.assignee === undefined || issue.assignee !== triageSlot);

  const { course, phases } = loopCourse(loop, id, issue);
  const at = currentStep(course, view?.phase);
  if (at !== undefined) node.pass = { n: at.pass, phase: at.step.phase };
  // Auch eine Frage an die Triage durchläuft keinen Workflow.
  if (
    view !== undefined &&
    phases !== undefined &&
    !(issue !== undefined && isDecision(s, issue))
  ) {
    const current = view.phase === undefined ? -1 : phases.indexOf(view.phase);
    const marks = at === undefined ? [] : phaseMarks(course, phases);
    node.stepper = phases.map((phase, i): StepperPhase => {
      const own = marks[i]?.marks ?? [];
      if (i < current) return { phase, state: 'done', marks: own };
      if (i > current) return { phase, state: 'todo', marks: own };
      return view.status === undefined
        ? { phase, state: 'current', marks: own }
        : { phase, state: 'current', status: view.status, marks: own };
    });
  }

  const slot = loop.slots.find((x) => x.issue === id);
  if (slot !== undefined) node.holder = { handle: slot.handle, role: slot.role };

  // Die Phase `merge` läuft ohne Session als Job ihrer Queue (backstube.md §2.6.3).
  const merging = loop.queues.filter((q) => q.running?.issue === id);
  const started = [
    ...loop.runs.filter((r) => r.issue === id && r.status === 'running').map((r) => r.started_at),
    ...merging.flatMap((q) => q.running?.started_at ?? []),
  ]
    .sort()
    .at(-1);
  if (started !== undefined) node.phaseStartedAt = started;

  if (view !== undefined && view.round >= 1) {
    const limit =
      view.phase === 'integrate' ? loop.limits.integrate_rounds : loop.limits.review_rounds;
    node.round = `r${view.round}/${limit}`;
  }

  const kinds = new Set(loop.attention.filter((a) => a.issue === id).map((a) => a.kind));
  for (const kind of ATTENTION_MARKS) if (kinds.has(kind)) node.marks.push({ kind });
  if (issue?.state === 'blocked') node.marks.push({ kind: 'blocked' });
  for (const q of merging) {
    const step = mergeStepLabel(q.running?.step ?? null);
    node.marks.push(
      step === undefined
        ? { kind: 'merging', repo: q.repo }
        : { kind: 'merging', repo: q.repo, step },
    );
  }
  for (const q of loop.queues) {
    const at = q.pending.findIndex((p) => p.issue === id);
    if (at >= 0) node.marks.push({ kind: 'queued', position: at + 1, repo: q.repo });
  }

  const own = loop.attention.filter((a) => a.issue === id);
  // Bernstein nur für Entscheidungen an dich (ui.md §2.9.6, backstube.md §2.10.1).
  const yours = (d: string) => me !== null && s.issues.get(d)?.data.assignee === me;
  const waitsOn = [
    ...new Set(
      own.flatMap((a) => (a.decision !== undefined && yours(a.decision) ? [a.decision] : [])),
    ),
  ];
  const triage = triageQuestions(s, loop, issue);
  if (node.faded) node.tone = 'settled';
  else if (decision && yours(id)) node.tone = 'answer';
  else if (decision) {
    node.tone = 'decision';
    if (issue?.assignee !== undefined) node.assignee = issue.assignee;
  } else if (kinds.has('on_hold') || kinds.has('allowlist')) node.tone = 'needs_you';
  else if (kinds.has('stalled')) node.tone = 'stalled';
  else if (started !== undefined || merging.length > 0) node.tone = 'working';
  else if (waitsOn.length > 0) {
    node.tone = 'waiting';
    node.waitsOn = waitsOn;
  } else if (triage.length > 0) {
    node.tone = 'triage';
    node.waitsOn = triage;
  } else if (view?.status === 'failed') node.tone = 'failed';

  const children = graphOf(s).children.get(id) ?? [];
  if (children.length > 0) {
    node.progress = {
      done: children.filter((c) => !isOpen(s, c)).length,
      total: children.length,
    };
  }
  return node;
}

/** Knoten im Bild und die Zahl im Sammelknoten; Graph und Liste teilen sich diese Auswahl. */
function pick(s: BacklogSnapshot, loop: LoopJson, opts: LoopScopeOpts) {
  const shift = shiftLookup(s, loop);
  const { ids, context } = scopeIds(s, loop, opts, shift);
  const kept = ids.slice(0, DEP_NODE_LIMIT);
  const nodes = kept.map((id) => loopNode(s, loop, id, opts.me, shift, context.has(id)));
  return { nodes, kept, more: ids.length - kept.length };
}

/** Der Start der Schicht; Issue-IDs tragen keinen Doppelpunkt (`ids.ts`). */
export const START_ID = ':start';
/** Der Merge-Kreis eines Issues. */
export const mergeNodeId = (issue: string) => `${issue}:merge`;

export type StartNode = { kind: 'start'; id: string; at: string; shift: string; orders: string[] };

/**
 * Stand aus dem jüngsten Job, der die Arbeit des Issues mergt (jede Art außer `docs` und
 * `revert`), `attempts` die Zahl dieser Jobs (ui.md §2.18). `reverted`: der jüngste ist gemergt,
 * und ein jüngerer `revert` ist gemergt; `sha` und `at` sind dann die des Reverts.
 */
export type MergeNode = {
  kind: 'merge';
  id: string;
  issue: string;
  state:
    | 'queued'
    | 'running'
    | 'merged'
    | 'conflict'
    | 'verify_failed'
    | 'push_rejected'
    | 'reverted';
  /** In der Queue: Platz des Jobs unter den wartenden seines Repos, ab 1. */
  position?: number;
  /** Läuft: Schritt wie `mergeStepLabel`. */
  step?: string;
  target: string;
  sha?: string;
  /** Beendet: Zeit des letzten Wechsels. */
  at?: string;
  attempts: number;
};

/**
 * Wer an einer Entscheidung dran ist oder war (ui.md §2.18): `triage` die Triage prüft sie,
 * `vetoed` nach einem Veto wieder offen, `pending` wartet an der Triage ohne laufenden Lauf,
 * `escalated` von der Triage an dich, `answer` braucht deine Antwort, `other` jemand anderes oder
 * niemand; erledigt `triaged` bzw. `invalid` durch die Triage, `cancelled` ohne Antwort, sonst
 * `answered`.
 */
export type DecisionStand =
  | 'triage'
  | 'vetoed'
  | 'pending'
  | 'escalated'
  | 'answer'
  | 'other'
  | 'triaged'
  | 'invalid'
  | 'cancelled'
  | 'answered';

export type DecisionNode = {
  kind: 'decision';
  id: string;
  title?: string;
  /** Eine Rückfrage: `backstube.asked_by` ist gesetzt. */
  question: boolean;
  stand: DecisionStand;
  /** Bei `triage` der Slot, bei `pending` und `other` der Assignee, bei `answered` wer antwortete. */
  who?: string;
  /**
   * Gewählte Optionen (Schlüssel, mit Komma) oder die eigene Antwort; ohne Typ (Formatversion 1)
   * `decision.chosen` aus den Properties.
   */
  chosen?: string;
  /** Erledigt: `settled_at` der Mitgliedschaft. */
  at?: string;
  /** Bei `triage` der Start des Laufs. */
  since?: string;
  /** Ein Veto steht an ihr: gebucht (Flag) oder noch nicht (Stand `vetoed`), auch nach einer Antwort. */
  vetoed?: true;
  faded: boolean;
};

export type IssueNode = LoopNode & { kind: 'issue' };
export type LoopGraphNode = IssueNode | DecisionNode | StartNode | MergeNode;

/**
 * Die Läufe der Triage an einer Entscheidung: an ihr oder an der ersten Frage ihres Bündels (die
 * Fragen mit demselben `backstube.asked_by`, backstube.md §2.10.3).
 */
function triageRuns(s: BacklogSnapshot, loop: LoopJson, issue: Issue): LoopJson['runs'] {
  const triage = triageHandle(loop);
  const asked = issue.props?.['backstube.asked_by'];
  return loop.runs.filter(
    (r) =>
      r.slot === triage &&
      (r.issue === issue.id ||
        (asked !== undefined &&
          s.issues.get(r.issue)?.data.props?.['backstube.asked_by'] === asked)),
  );
}

/**
 * Der Lauf der Triage einer Entscheidung. Im Stand `triage` der laufende, den auch die Stand-Regel
 * findet. Sonst kommen die Läufe an ihr oder an einer Frage desselben `backstube.asked_by` in
 * Frage, die nicht vor ihrer Anlage endeten, in Startreihenfolge; gezeigt wird der erste
 * erledigte, sonst der letzte, denn ein gescheiterter Lauf ist durch den Neuversuch ersetzt und
 * eine Frage gehört zu einem Bündel.
 */
export function triageRunOf(
  s: BacklogSnapshot,
  loop: LoopJson,
  issue: Issue,
  stand: DecisionStand,
): LoopJson['runs'][number] | undefined {
  const runs = triageRuns(s, loop, issue);
  if (stand === 'triage') return runs.find((r) => r.status === 'running');
  const own = runs
    .filter((r) => r.ended_at === undefined || r.ended_at >= issue.created)
    .sort((a, b) => a.started_at.localeCompare(b.started_at));
  return own.find((r) => r.status === 'done') ?? own.at(-1);
}

/**
 * Stand einer Entscheidung, die erste zutreffende Regel gilt (ui.md §2.18). Offen an der Triage
 * ist sie wie in `openAtTriage` (backstube.md §2.10.3): ihr zugewiesen und von ihr nicht schon
 * entschieden. Ein Lauf der Triage steht an der ersten Frage seines Bündels und gilt allen offenen
 * Fragen an die Triage mit demselben `backstube.asked_by`.
 */
function decisionNode(
  s: BacklogSnapshot,
  loop: LoopJson,
  issue: Issue,
  me: string | null,
  at: string | undefined,
): DecisionNode {
  const p = issue.props ?? {};
  const asked = p['backstube.asked_by'];
  const route = p['backstube.route'];
  const decided = route === 'answered' || route === 'invalid';
  const node: DecisionNode = {
    kind: 'decision',
    id: issue.id,
    title: issue.title,
    question: asked !== undefined,
    stand: 'other',
    faded: isSettled(issue.state),
  };
  if (p['backstube.vetoed'] === true) node.vetoed = true;
  if (!node.faded) {
    const triage = triageHandle(loop);
    const atTriage = triage !== undefined && issue.assignee === triage && !decided;
    const run = atTriage ? triageRunOf(s, loop, issue, 'triage') : undefined;
    if (run !== undefined) {
      node.stand = 'triage';
      node.who = run.slot;
      node.since = run.started_at;
      // Wieder offen nach einer Entscheidung der Triage ist ein Veto, auch bevor es gebucht ist.
    } else if (p['backstube.vetoed'] === true || decided) {
      node.stand = 'vetoed';
      node.vetoed = true;
    } else if (atTriage) node.stand = 'pending';
    else if (me !== null && issue.assignee === me) {
      node.stand = route === 'escalated' ? 'escalated' : 'answer';
    }
    if ((node.stand === 'pending' || node.stand === 'other') && issue.assignee !== undefined) {
      node.who = issue.assignee;
    }
    return node;
  }
  const answer = issue.answer;
  const given =
    answer?.own ?? (answer?.chosen === undefined ? undefined : [answer.chosen].flat().join(', '));
  const legacy = issue.type === 'decision' ? undefined : p['decision.chosen'];
  const chosen = given ?? (typeof legacy === 'string' ? legacy : undefined);
  if (route === 'answered' && p['backstube.vetoed'] !== true) node.stand = 'triaged';
  else if (route === 'invalid') node.stand = 'invalid';
  else if (chosen === undefined) node.stand = 'cancelled';
  else {
    node.stand = 'answered';
    if (answer !== undefined) node.who = answer.by;
  }
  if (chosen !== undefined) node.chosen = chosen;
  if (at !== undefined) node.at = at;
  return node;
}

/** Der Knoten einer Entscheidung wie im Graphen, auch für die Schnellansicht; sonst `undefined`. */
export function loopDecision(
  s: BacklogSnapshot,
  loop: LoopJson,
  id: string,
  me: string | null,
  shift: ShiftLookup = shiftLookup(s, loop),
): DecisionNode | undefined {
  const issue = s.issues.get(id)?.data;
  return issue !== undefined && isDecision(s, issue)
    ? decisionNode(s, loop, issue, me, shift.members.get(id))
    : undefined;
}

/**
 * Der Merge-Kreis eines Issues aus den Jobs, die seine Arbeit mergen; `docs` und `revert` mergen
 * sie nicht. Ohne solchen Job keiner.
 */
function mergeNode(id: string, loop: LoopJson): MergeNode | undefined {
  const jobs = loop.merges.filter((j) => j.issue === id);
  const work = jobs.filter((j) => j.kind !== 'docs' && j.kind !== 'revert');
  // `merges` steht nach ID: der letzte ist der jüngste.
  const last = work.at(-1);
  if (last === undefined) return undefined;
  // Ein Revert, der aussteht, läuft oder scheitert, ändert nichts.
  const revert =
    last.status === 'merged'
      ? jobs.findLast((j) => j.kind === 'revert' && j.status === 'merged' && j.id > last.id)
      : undefined;
  const node: MergeNode = {
    kind: 'merge',
    id: mergeNodeId(id),
    issue: id,
    state: revert !== undefined ? 'reverted' : last.status === 'pending' ? 'queued' : last.status,
    target: last.target,
    attempts: work.length,
  };
  if (node.state === 'queued') {
    for (const q of loop.queues) {
      const i = q.pending.findIndex((x) => x.id === last.id);
      if (i >= 0) node.position = i + 1;
    }
  } else if (node.state === 'running') {
    const step = mergeStepLabel(last.step ?? null);
    if (step !== undefined) node.step = step;
  } else node.at = (revert ?? last).updated_at;
  const sha = (revert ?? last).new_sha;
  if (sha !== undefined) node.sha = sha;
  return node;
}

/**
 * Graph des Loops (ui.md §2.18): Issues und Entscheidungen im Bild, je Issue mit Merge-Job ein
 * Merge-Kreis, mit Schicht und ohne »Nur aktiv« der Start. Die Grenze zählt Issues und
 * Entscheidungen; Start- und Merge-Kreise kommen mit ihren Issues. `depends_on`-Kanten beginnen
 * am Merge-Kreis ihrer Quelle, denn erst der Merge erfüllt die Voraussetzung.
 */
export function loopGraph(
  s: BacklogSnapshot,
  loop: LoopJson,
  opts: LoopScopeOpts,
): { nodes: LoopGraphNode[]; edges: DepEdge[]; more: number } {
  const { nodes: picked, kept, more } = pick(s, loop, opts);
  const nodes: LoopGraphNode[] = [];
  const merges: MergeNode[] = [];
  for (const n of picked) {
    const issue = s.issues.get(n.id)?.data;
    if (issue !== undefined && isDecision(s, issue)) {
      nodes.push(decisionNode(s, loop, issue, opts.me, n.settled?.at));
      continue;
    }
    nodes.push({ ...n, kind: 'issue' });
    const merge = mergeNode(n.id, loop);
    if (merge !== undefined) merges.push(merge);
  }
  const merged = new Set(merges.map((x) => x.issue));

  const inGraph = new Set(kept);
  const edges: DepEdge[] = [];
  const seen = new Set<string>();
  for (const to of kept) {
    for (const { id: from, kind } of prerequisitesOf(s, to, true)) {
      const key = `${from}>${to}:${kind}`;
      if (!inGraph.has(from) || seen.has(key)) continue;
      seen.add(key);
      const source = kind === 'depends_on' && merged.has(from) ? mergeNodeId(from) : from;
      edges.push({ from: source, to, kind });
    }
  }
  for (const x of merges) edges.push({ from: x.issue, to: x.id, kind: 'merge' });
  nodes.push(...merges);

  if (loop.shift !== undefined && !opts.activeOnly && kept.length > 0) {
    const { id, started_at } = loop.shift;
    const ids = loop.shifts.find((x) => x.id === id)?.orders ?? [];
    nodes.push({
      kind: 'start',
      id: START_ID,
      at: started_at,
      shift: id,
      orders: loop.orders.filter((o) => ids.includes(o.id)).map((o) => m.orderLabel(o.kind, o.ref)),
    });
    // Ein Kontextknoten ist nicht selbst im Bild (`LoopNode.context`), der Start gilt ihm nicht.
    // Eine beendete Schicht beginnt nur ihre Mitglieder; ein Issue, das der nächste Tick erst
    // aufnimmt, gehört der offenen.
    const entered = new Set(edges.map((e) => e.to));
    const members = new Set(loop.shift.issues.map((i) => i.id));
    const open = loop.shift.ended_at === undefined;
    for (const n of picked) {
      if (entered.has(n.id) || n.context || !(open || members.has(n.id))) continue;
      edges.push({ from: START_ID, to: n.id, kind: 'start' });
    }
  }
  return { nodes, edges, more };
}

export type LoopRow = {
  id: string;
  title?: string;
  faded: boolean;
  phase?: string;
  status?: PhaseStatus;
  slot?: string;
  /** Zahl für die Sortierung; 0 ohne Runde. */
  roundNumber: number;
  /** `r1/3` wie am Knoten. */
  round?: string;
  /** Laufender Durchgang wie `LoopNode.pass`. */
  pass?: number;
  marks: LoopMark[];
  /** State eines erledigten Issues, sein Ausgang wie am Knoten. */
  outcome?: string;
  /** Zeit und Nummer wie `LoopNode.settled`. */
  settledAt?: string;
  seq?: number;
  /** Bei einer Entscheidung ihr Knoten wie im Graphen: Die Spalte Status zeigt seinen Stand. */
  decision?: DecisionNode;
};

/** Dieselben Issues wie `loopGraph` bei gleichen `opts`, ohne Kanten. */
export function loopRows(
  s: BacklogSnapshot,
  loop: LoopJson,
  opts: LoopScopeOpts,
): { rows: LoopRow[]; more: number } {
  const { nodes, more } = pick(s, loop, opts);
  const rows = nodes.map((n): LoopRow => {
    const issue = s.issues.get(n.id)?.data;
    const view = issue === undefined ? undefined : backstubeView(issue);
    const row: LoopRow = {
      id: n.id,
      faded: n.faded,
      roundNumber: view?.round ?? 0,
      marks: n.marks,
    };
    if (n.title !== undefined) row.title = n.title;
    const flow = issue !== undefined && !isDecision(s, issue);
    if (issue !== undefined && !flow) {
      row.decision = decisionNode(s, loop, issue, opts.me, n.settled?.at);
    }
    if (flow && view?.phase !== undefined) row.phase = view.phase;
    // Ein erledigtes Issue zeigt seinen Ausgang; ein übrig gebliebener Status gilt nicht mehr.
    if (flow && view?.status !== undefined && n.settled === undefined) row.status = view.status;
    if (n.holder !== undefined) row.slot = n.holder.handle;
    if (n.round !== undefined) row.round = n.round;
    // `build 3` nur, wo der Durchgang zur Phase der Zeile gehört.
    if (n.pass !== undefined && n.pass.phase === row.phase) row.pass = n.pass.n;
    if (n.settled !== undefined) row.outcome = n.settled.state;
    if (n.settled?.at !== undefined) row.settledAt = n.settled.at;
    if (n.settled?.seq !== undefined) row.seq = n.settled.seq;
    return row;
  });
  return { rows, more };
}

export type LoopSortKey = 'id' | 'title' | 'phase' | 'status' | 'slot' | 'round' | 'settled';

const STATUS_ORDER: readonly string[] = ['running', 'waiting', 'stalled', 'failed', 'done'];
const OUTCOME_ORDER: readonly string[] = ['done', 'cancelled', 'rejected'];

/** `undefined`: die Zeile hat für die Spalte keinen Wert. */
function sortValue(key: LoopSortKey, r: LoopRow): string | number | undefined {
  switch (key) {
    case 'id':
      return r.id;
    case 'title':
      return r.title;
    case 'phase':
      return r.phase;
    case 'status':
      // Erledigte Zeilen zeigen ihren Ausgang: hinter jedem Status, untereinander nach Ausgang.
      // Offene Entscheidungen zeigen ihren Stand: zwischen beiden.
      if (r.outcome !== undefined) {
        const i = OUTCOME_ORDER.indexOf(r.outcome);
        return STATUS_ORDER.length + 1 + (i < 0 ? OUTCOME_ORDER.length : i);
      }
      if (r.decision !== undefined) return STATUS_ORDER.length;
      return r.status === undefined ? undefined : STATUS_ORDER.indexOf(r.status);
    case 'slot':
      return r.slot;
    case 'round':
      return r.roundNumber === 0 ? undefined : r.roundNumber;
    case 'settled':
      return r.settledAt;
  }
}

/** Neue Reihenfolge; Zeilen ohne Wert stehen in beide Richtungen hinten, Gleiche nach ID. */
export function sortLoopRows(
  rows: readonly LoopRow[],
  key: LoopSortKey,
  dir: 'asc' | 'desc',
): LoopRow[] {
  const sign = dir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    const va = sortValue(key, a);
    const vb = sortValue(key, b);
    if ((va === undefined) !== (vb === undefined)) return va === undefined ? 1 : -1;
    if (va === undefined || vb === undefined) return a.id.localeCompare(b.id);
    const order =
      typeof va === 'number' && typeof vb === 'number'
        ? va - vb
        : String(va).localeCompare(String(vb));
    return sign * order || a.id.localeCompare(b.id);
  });
}

/**
 * »Von der Triage entschieden« (ui.md §2.18): dieselbe Liste wie `triaged` im Lesemodell
 * (`triagedQuestions`, backstube.md §2.14), aus dem Store, damit ein Veto sofort sichtbar wird.
 */
export function triageDecided(s: BacklogSnapshot, now: number): Issue[] {
  const all = [...s.issues.values()].map((e) => e.data);
  return triagedQuestions(all, now).flatMap((t) => s.issues.get(t.id)?.data ?? []);
}
