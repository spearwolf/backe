/**
 * Start-Prompt einer Worker-Session nach `backstube.md §2.8`. Fest englisch und unabhängig von der
 * Host-Locale, wie die Ausgaben von `backe mcp`; der Vertrag steckt im Skill. Die Übergänge der
 * Phase stehen im Prompt, weil der Worker die Workflows der Host-Config nicht sieht.
 */
import type { ChoiceState } from './choices.ts';
import type { WorkflowDef } from './config.ts';
import {
  CLOSE_PHASE,
  INTEGRATE_PHASE,
  integrateTarget,
  nextPhase,
  previousPhase,
} from './workflows.ts';

/** Was der Worker im Abschluss-Batch schreibt: nächste Phase, State danach, Rücksprung nach »changes«. */
export type PhaseTransitions = {
  /** Folgephase im Workflow; `undefined` nach der letzten Phase. */
  next: string | undefined;
  /** `state_after` der Phase; `undefined` heißt: der State bleibt. */
  stateAfter: string | undefined;
  /** Nur bei `role: reviewer` mit Vorgänger: die Phase, in die »changes« zurückführt. */
  onChanges?: string;
};

/**
 * Übergänge der Phase `phase` in `wf` (`backstube.md §2.5.1`, §2.5.2). `integrate` führt zurück zur
 * Phase mit `role: reviewer` vor `merge`, State danach `review` (§2.6.4, Punkt 4); nach einem
 * Konflikt beim frischen Stand (`returnTo`, `kv` `integrate_return:<issue>`) in diese Phase mit State
 * `in_progress` (§2.6.1). `close` führt zu `merge` mit State `review` (§2.5.5).
 */
export function phaseTransitions(
  wf: WorkflowDef,
  phase: string,
  returnTo?: string,
): PhaseTransitions {
  if (phase === CLOSE_PHASE.name) return { next: 'merge', stateAfter: 'review' };
  if (phase === INTEGRATE_PHASE.name) {
    if (returnTo !== undefined) return { next: returnTo, stateAfter: 'in_progress' };
    const next = integrateTarget(wf)?.name;
    return { next, stateAfter: next === undefined ? undefined : 'review' };
  }
  const def = wf.phases.find((p) => p.name === phase);
  const back = def?.role === 'reviewer' ? previousPhase(wf, phase)?.name : undefined;
  return {
    next: nextPhase(wf, phase)?.name,
    stateAfter: def?.state_after,
    ...(back === undefined ? {} : { onChanges: back }),
  };
}

const code = (s: string) => `\`${s}\``;

/** `, sprint <slug>` für beide Start-Prompts; ohne Sprint nichts. */
const sprintClause = (sprint: string | undefined): string =>
  sprint === undefined ? '' : `, sprint ${code(sprint)}`;

/** Eine Prozessfrage im Prompt (`backstube.md §2.8`): Wert am Issue, fest, empfohlen oder offen. */
function choiceEntry(c: ChoiceState): string {
  const values = (c.values ?? [])
    .map((v) => (v.skills.length === 0 ? v.key : `${v.key} (${v.skills.join(', ')})`))
    .join(' / ');
  const head =
    c.source === 'issue' || c.source === 'fixed'
      ? `${c.name} = ${c.value ?? c.default} (${c.source})`
      : c.source === 'recommended'
        ? `${c.name} recommended, values ${values}, default ${c.default}`
        : `${c.name} ask, values ${values}`;
  return c.note === undefined ? head : `${head}, note: ${c.note}`;
}

export function startPrompt(
  i: {
    issue: string;
    workflow: string;
    /** `cwd` des Workflows: Im Modus `repo` verbietet der Vertrag Commits und Branch-Wechsel. */
    mode: WorkflowDef['cwd'];
    phase: string;
    skills: string[];
    /** `human` der Host-Config: Ihm weist der Worker Entscheidungen zu (`backstube.md §2.10.2`). */
    human: string;
    /** `triage` der Host-Config, wenn sie aktiv ist: Ihr stellt der Worker Fragen (§2.10.3). */
    triage?: string;
    /** Sprint des Auftrags, wenn er ein Ziel hat (`goalSprintOf`); die Session lädt es per `sprint_get`. */
    sprint?: string;
    /**
     * Nur beim Review nach einer `integrate`-Runde: das Feedback-Objekt der Runde und die Spitze
     * des Issue-Branches vor dem Sync (`kv` `integrate_head:<issue>`, gekürzt).
     */
    afterIntegrate?: { feedback: string; since: string };
    /** Prozessfragen des Workflows; nur Phasen mit `role: slot` außer `integrate` (§2.8). */
    choices?: ChoiceState[];
    /** Split-Grenzen für Phasen `plan` und `intake` (`limits.plan_tasks`, `limits.split_parts`). */
    split?: { planTasks: number; parts: number };
    /** Gate der Phase, wenn es für das Issue aktiv ist. */
    gate?: string;
  } & PhaseTransitions,
): string {
  const skills = i.skills.length > 0 ? i.skills.map(code).join(', ') : 'none';
  const next = i.next === undefined ? 'none' : code(i.next);
  const state = i.stateAfter === undefined ? 'unchanged' : code(i.stateAfter);
  const changes =
    i.onChanges === undefined
      ? ''
      : `, on changes: phase ${code(i.onChanges)}, state ${code('in_progress')}`;
  const integrated =
    i.afterIntegrate === undefined
      ? ''
      : `, after integrate: feedback ${code(i.afterIntegrate.feedback)}, diff since ${code(i.afterIntegrate.since)}`;
  const split =
    i.split === undefined
      ? ''
      : `, split: at most ${i.split.planTasks} tasks per plan, at most ${i.split.parts} parts`;
  const gate = i.gate === undefined ? '' : `, gate ${i.gate}`;
  const triage = i.triage === undefined ? '' : `, triage ${code(i.triage)}`;
  const sprint = sprintClause(i.sprint);
  const choices =
    i.choices === undefined || i.choices.length === 0
      ? ''
      : ` Process choices: ${i.choices.map(choiceEntry).join(' | ')}.`;
  return `Backstube worker. Issue ${code(i.issue)}, workflow ${code(i.workflow)}, mode ${code(i.mode)}, phase ${code(i.phase)}, next phase ${next}, state after ${state}, human ${code(i.human)}${triage}${sprint}${changes}${integrated}${split}${gate}. Skills for this phase: ${skills}.${choices} Load the skill ${code('backstube-worker')}.`;
}

/**
 * Start-Prompt einer Triage-Session nach `backstube.md §2.10.3`: das Bündel, das fragende Issue
 * (`none` bei einer Frage ohne `backstube.asked_by`), der Mensch, an den sie eskaliert, und der
 * Sprint des Auftrags, wenn er ein Ziel hat.
 */
export function triagePrompt(i: {
  questions: string[];
  askedBy: string | undefined;
  human: string;
  sprint?: string;
}): string {
  const by = i.askedBy === undefined ? 'none' : code(i.askedBy);
  return `Backstube triage. Questions ${i.questions.map(code).join(', ')} asked by ${by}, human ${code(i.human)}${sprintClause(i.sprint)}. Load the skill ${code('backstube-triage')}.`;
}
