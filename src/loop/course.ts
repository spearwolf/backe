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

/** `waiting` ist ein Ende: Die Session hat gefragt (Regel 2.2), ein Folgelauf setzt die Phase fort. */
function runEnd(r: Run): RunEnd {
  if (r.status === 'running') return r.asking_until !== undefined ? 'asking' : 'running';
  return r.status === 'waiting' ? 'asked' : r.status;
}

function outcome(e: Event, later: boolean, rejump: boolean): StepOutcome {
  if ('merge' in e) return e.merge.status === 'pending' ? 'queued' : e.merge.status;
  const end = runEnd(e.run);
  // Eine Rückfrage, auf die ein anderer Schritt folgt, wurde verlassen, nicht beantwortet.
  if (end === 'asked' || end === 'parked') return later ? 'killed' : 'asking';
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
}): CoursePass[] {
  const { phases } = input;
  const rank = (phase: string) => {
    const i = phases.indexOf(phase);
    if (i >= 0) return i;
    if (phase === 'merge') return phases.length;
    return phase === 'close' ? phases.length + 1 : -1;
  };
  const events: Event[] = [
    ...input.runs
      .filter((run) => run.slot !== input.triage)
      .map((run) => ({ at: run.started_at, id: run.id, phase: run.phase, run })),
    ...input.merges.map((merge) => ({ at: merge.created_at, id: merge.id, phase: 'merge', merge })),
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
    step.outcome = outcome(last, later, rejump);
    const ended = endedAt(last);
    if (ended !== undefined) step.ended_at = ended;
  };
  for (const e of events) {
    if (step?.phase !== e.phase) {
      // Rücksprung: `integrate` oder eine Phase, die nicht hinter der vorigen liegt; nie direkt nach `integrate`.
      const fresh =
        step === undefined ||
        (phases.length > 0 &&
          step.phase !== 'integrate' &&
          (e.phase === 'integrate' || rank(e.phase) <= rank(step.phase)));
      settle(true, fresh && e.phase !== 'integrate');
      if (fresh) passes.push({ n: passes.length + 1, steps: [] });
      step = { phase: e.phase, outcome: 'todo', started_at: e.at, runs: [], merges: [] };
      passes.at(-1)?.steps.push(step);
    }
    if ('run' in e) {
      const { id, slot, harness, started_at, ended_at } = e.run;
      step.runs.push({ id, slot, harness, started_at, ended_at, end: runEnd(e.run) });
    } else {
      step.merges.push(e.merge);
    }
    last = e;
  }
  settle(false, false);

  if (!input.open || step?.outcome === 'merged') return passes;
  // Hinter `integrate` steht sicher nur `merge` aus; ob ein Review dazwischen kommt, hängt an der
  // Rolle der Phasen (`integrateTarget` in `workflows.ts`), die der Verlauf nicht kennt.
  const from =
    step === undefined
      ? input.phase === undefined
        ? 0
        : phases.indexOf(input.phase)
      : step.phase === 'integrate'
        ? phases.indexOf('merge')
        : rank(step.phase) + 1;
  const todo = from < 0 ? [] : phases.slice(from);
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

/** Laufender bzw. letzter Schritt und sein Durchgang. */
export function currentStep(
  course: readonly CoursePass[],
): { pass: number; step: CourseStep } | undefined {
  for (const pass of course.toReversed()) {
    const step = pass.steps.findLast((s) => s.outcome !== 'todo');
    if (step !== undefined) return { pass: pass.n, step };
  }
  return undefined;
}
