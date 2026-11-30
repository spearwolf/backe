/**
 * Start-Prompt einer Worker-Session nach `backstube.md §2.8`. Fest englisch und unabhängig von der
 * Host-Locale, wie die Ausgaben von `backe mcp`; der Vertrag steckt im Skill. Die Übergänge der
 * Phase stehen im Prompt, weil der Worker die Workflows der Host-Config nicht sieht.
 */
import type { WorkflowDef } from './config.ts';
import { INTEGRATE_PHASE, integrateTarget, nextPhase, previousPhase } from './workflows.ts';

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
 * Phase mit `role: reviewer` vor `merge`, State danach `review` (§2.6.4, Punkt 4).
 */
export function phaseTransitions(wf: WorkflowDef, phase: string): PhaseTransitions {
  if (phase === INTEGRATE_PHASE.name) {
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
    /**
     * Nur beim Review nach einer `integrate`-Runde: das Feedback-Objekt der Runde und die Spitze
     * des Issue-Branches vor dem Sync (`kv` `integrate_head:<issue>`, gekürzt).
     */
    afterIntegrate?: { feedback: string; since: string };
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
  return `Backstube worker. Issue ${code(i.issue)}, workflow ${code(i.workflow)}, mode ${code(i.mode)}, phase ${code(i.phase)}, next phase ${next}, state after ${state}, human ${code(i.human)}${changes}${integrated}. Skills for this phase: ${skills}. Load the skill ${code('backstube-worker')}.`;
}
