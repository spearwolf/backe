/**
 * Verlauf eines Issues aus seinen Läufen und Merge-Jobs (`backstube.md §2.14`): Schritte mit
 * Ausgang, gruppiert in Durchgänge, dahinter die ausstehenden Phasen. Reine Funktion ohne Imports
 * zur Laufzeit; `web/` importiert sie unter `@backe/loop/course.ts`.
 */
import type { LoopState } from './read-model-types.ts';

type Run = LoopState['runs'][number];
type Merge = LoopState['merges'][number];

export type RunEnd =
  | 'running'
  | 'asking'
  | 'done'
  | 'failed'
  | 'stalled'
  | 'killed'
  | 'asked'
  | 'parked';
export type StepOutcome =
  | 'running'
  | 'asking'
  | 'done'
  | 'rejected'
  | 'failed'
  | 'stalled'
  | 'killed'
  | 'queued'
  | 'merged'
  | 'conflict'
  | 'verify_failed'
  | 'push_rejected'
  | 'todo';
export type CourseRun = {
  id: string;
  slot: string;
  harness: string | null;
  started_at: string;
  ended_at?: string;
  end: RunEnd;
};
export type CourseStep = {
  phase: string;
  outcome: StepOutcome;
  started_at?: string;
  ended_at?: string;
  runs: CourseRun[];
  merges: Merge[];
};
export type CoursePass = { n: number; steps: CourseStep[] };

type Event = { at: string; id: string | number; phase: string } & ({ run: Run } | { merge: Merge });

/** Ausgänge eines Schritts, der noch nicht geendet hat: Er läuft, fragt oder wartet in der Queue. */
const UNENDED: readonly StepOutcome[] = ['running', 'asking', 'queued'];

/** `waiting` ist ein Ende: Die Session hat gefragt (Regel 2.2), ein Folgelauf setzt die Phase fort. */
function runEnd(r: Run): RunEnd {
  if (r.status === 'running') return r.asking_until !== undefined ? 'asking' : 'running';
  return r.status === 'waiting' ? 'asked' : r.status;
}

function outcome(e: Event, later: boolean, rejump: boolean, open: boolean): StepOutcome {
  if ('merge' in e) return e.merge.status === 'pending' ? 'queued' : e.merge.status;
  const end = runEnd(e.run);
  // Eine Rückfrage, auf die ein anderer Schritt folgt oder deren Issue erledigt ist, wurde
  // verlassen, nicht beantwortet.
  if (end === 'asked' || end === 'parked') return later || !open ? 'killed' : 'asking';
  return end === 'done' && rejump ? 'rejected' : end;
}

function endedAt(e: Event): string | undefined {
  if ('run' in e) return e.run.ended_at;
  return e.merge.status === 'pending' || e.merge.status === 'running'
    ? undefined
    : e.merge.updated_at;
}

export function issueCourse(input: {
  runs: readonly Run[];
  merges: readonly Merge[];
  phases: readonly string[];
  open: boolean;
  phase?: string;
  triage?: string;
  /** Ziel von `integrate` im Workflow des Issues (`integrate_targets`); fehlt, wenn unbekannt. */
  integrateTo?: string;
}): CoursePass[] {
  const { phases, integrateTo } = input;
  const rank = (phase: string) => {
    const i = phases.indexOf(phase);
    if (i >= 0) return i;
    if (phase === 'merge') return phases.length;
    return phase === 'close' ? phases.length + 1 : -1;
  };
  // Ein Revert öffnet immer einen Durchgang, sonst ein Rücksprung oder `integrate`; nie der Schritt
  // direkt nach `integrate` oder `close`, denn ihnen folgt der Weg zum Merge. Zurückgewiesen hat
  // nur ein Rücksprung; vor `integrate` und einem Revert bleibt ein erledigter Schritt erledigt.
  const opens = (prev: string, next: string) => {
    if (phases.length === 0) return false;
    if (next === 'revert') return true;
    if (prev === 'integrate' || prev === 'close') return false;
    return next === 'integrate' || rank(next) <= rank(prev);
  };
  // Was hinter einer Phase aussteht: hinter `integrate` die Phasen ab seinem Ziel, ohne Ziel sicher
  // nur `merge`; hinter `close` (ob ein Doku-Merge folgt, hängt am Proposal-Bezug) und einem Revert
  // nichts, das sich ableiten ließe.
  const after = (phase: string): readonly string[] => {
    if (phase === 'close' || phase === 'revert') return [];
    if (phase !== 'integrate') return phases.slice(rank(phase) + 1);
    const target = integrateTo === undefined ? -1 : phases.indexOf(integrateTo);
    return target < 0 ? phases.filter((p) => p === 'merge') : phases.slice(target);
  };
  const events: Event[] = [
    ...input.runs
      .filter((run) => run.slot !== input.triage)
      .map((run) => ({ at: run.started_at, id: run.id, phase: run.phase, run })),
    ...input.merges.map((merge) => ({
      at: merge.created_at,
      id: merge.id,
      phase: merge.kind === 'revert' ? 'revert' : 'merge',
      merge,
    })),
  ].sort(
    (a, b) =>
      (a.at < b.at ? -1 : a.at > b.at ? 1 : 0) ||
      String(a.id).localeCompare(String(b.id), 'en', { numeric: true }),
  );

  const passes: CoursePass[] = [];
  let step: CourseStep | undefined;
  let last: Event | undefined;
  // Ausgang und Ende eines Schritts stehen erst fest, wenn klar ist, was ihm folgt.
  const settle = (later: boolean, rejump: boolean) => {
    if (step === undefined || last === undefined) return;
    step.outcome = outcome(last, later, rejump, input.open);
    const ended = endedAt(last);
    if (ended !== undefined) step.ended_at = ended;
  };
  for (const e of events) {
    if (step?.phase !== e.phase) {
      const fresh = step === undefined || opens(step.phase, e.phase);
      settle(true, fresh && e.phase !== 'integrate' && e.phase !== 'revert');
      if (fresh) passes.push({ n: passes.length + 1, steps: [] });
      step = { phase: e.phase, outcome: 'todo', started_at: e.at, runs: [], merges: [] };
      passes.at(-1)?.steps.push(step);
    }
    if ('run' in e) {
      const { id, slot, harness, started_at, ended_at } = e.run;
      const end = runEnd(e.run);
      step.runs.push({ id, slot, harness, started_at, ...(ended_at ? { ended_at } : {}), end });
    } else {
      step.merges.push(e.merge);
    }
    last = e;
  }
  // Hat der letzte Schritt geendet und steht `backstube.phase` schon woanders, hat die Session sie
  // beim Abschluss weitergesetzt (nach »changes« auf den Rücksprung): Diese Phase steht als nächster
  // Schritt aus, als folgte sie wirklich. Eine unbekannte Phase zählt nicht.
  const next = input.phase;
  if (
    input.open &&
    step !== undefined &&
    last !== undefined &&
    next !== undefined &&
    next !== step.phase &&
    (rank(next) >= 0 || next === 'integrate') &&
    !UNENDED.includes(outcome(last, false, false, input.open))
  ) {
    const fresh = opens(step.phase, next);
    settle(true, fresh && next !== 'integrate');
    if (fresh) passes.push({ n: passes.length + 1, steps: [] });
    step = { phase: next, outcome: 'todo', runs: [], merges: [] };
    passes.at(-1)?.steps.push(step);
  } else {
    settle(false, false);
  }

  if (!input.open || step?.outcome === 'merged') return passes;
  const start = input.phase ?? phases[0];
  let todo: readonly string[];
  if (step !== undefined) todo = after(step.phase);
  else if (start !== undefined && phases.includes(start))
    todo = phases.slice(phases.indexOf(start));
  else if (start === 'integrate' || start === 'close') todo = [start, ...after(start)];
  else todo = [];
  if (todo.length === 0) return passes;
  if (passes.length === 0) passes.push({ n: 1, steps: [] });
  passes
    .at(-1)
    ?.steps.push(
      ...todo.map((phase): CourseStep => ({ phase, outcome: 'todo', runs: [], merges: [] })),
    );
  return passes;
}

/** Je Phase des Workflows die Ausgänge über die Durchgänge, in Reihenfolge. */
export function phaseMarks(
  course: readonly CoursePass[],
  phases: readonly string[],
): { phase: string; marks: StepOutcome[] }[] {
  return phases.map((phase) => ({
    phase,
    marks: course.flatMap((p) => p.steps.filter((s) => s.phase === phase).map((s) => s.outcome)),
  }));
}

/**
 * Laufender bzw. letzter Schritt und sein Durchgang. Mit `phase` (`backstube.phase`) ist es nach
 * einem beendeten Schritt der ausstehende dahinter, sofern das Issue schon auf dessen Phase steht.
 */
export function currentStep(
  course: readonly CoursePass[],
  phase?: string,
): { pass: number; step: CourseStep } | undefined {
  const steps = course.flatMap((p) => p.steps.map((step) => ({ pass: p.n, step })));
  const i = steps.findLastIndex((x) => x.step.outcome !== 'todo');
  const at = steps[i];
  if (at === undefined) return undefined;
  const next = steps[i + 1];
  return next !== undefined &&
    phase !== undefined &&
    next.step.phase === phase &&
    at.step.phase !== phase &&
    !UNENDED.includes(at.step.outcome)
    ? next
    : at;
}
