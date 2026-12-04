import type { LoopConfig, PhaseDef, WorkflowDef } from './config.ts';
import type { BackstubeView } from './issue-view.ts';
import type { Hold } from './workflows.ts';

/** Eine aufgelöste Prozessfrage (`backstube.md §2.5.6`). */
export type ChoiceState = {
  name: string;
  /** Gesetzt bei `issue` und `fixed`; bei `recommended` und `ask` entscheidet die Session bzw. der Mensch. */
  value?: string;
  source: 'issue' | 'fixed' | 'recommended' | 'ask';
  default: string;
  /** `note` des geltenden Werts, sonst des Defaults. */
  note?: string;
  /**
   * Bei `recommended` und `ask` die Werte samt Skills: Skills benennen ihre Optionen mit eigenen
   * Worten, die Session bildet sie über die Skills auf einen Wert ab (`backstube.md §2.5.6`).
   */
  values?: { key: string; skills: string[] }[];
};

/**
 * Löst die Prozessfragen eines Workflows gegen `backstube.choices` (`backstube.md §2.5.6`, »Wer
 * antwortet«): ein Wert am Issue gilt, sonst entscheidet `policy`. Ein Wert, den `values` nicht
 * kennt, ist ein Hold `unknown_choice`.
 */
export function resolveChoices(wf: WorkflowDef, view: BackstubeView): ChoiceState[] | Hold {
  const out: ChoiceState[] = [];
  for (const [name, def] of Object.entries(wf.choices)) {
    const given = view.choices?.[name];
    const state: ChoiceState = { name, source: def.policy, default: def.default };
    if (given !== undefined) {
      const value = typeof given === 'string' ? given : JSON.stringify(given);
      if (typeof given !== 'string' || !Object.hasOwn(def.values, given)) {
        return {
          hold: {
            code: 'unknown_choice',
            detail: { choice: name, value, known: Object.keys(def.values).join(', ') },
          },
        };
      }
      state.source = 'issue';
      state.value = value;
    } else if (def.policy === 'fixed') {
      state.value = def.default;
    }
    const note = def.values[state.value ?? def.default]?.note;
    if (note !== undefined) state.note = note;
    if (state.source === 'recommended' || state.source === 'ask') {
      state.values = Object.entries(def.values).map(([key, v]) => ({ key, skills: v.skills }));
    }
    out.push(state);
  }
  return out;
}

/**
 * Skills einer Phase beim Start: `phase.skills`, die Skills des Werts aus `skills_from` (Wert am
 * Issue, sonst `default`), bei Proposal-Bezug `proposal_skills`; ohne Duplikate, stabile Reihenfolge.
 */
export function phaseSkills(
  wf: WorkflowDef,
  phase: PhaseDef,
  view: BackstubeView,
  choices: ChoiceState[],
): string[] {
  const skills = [...phase.skills];
  if (phase.skills_from !== undefined) {
    const state = choices.find((c) => c.name === phase.skills_from);
    const def = wf.choices[phase.skills_from];
    if (state && def) {
      const value = state.source === 'issue' ? (state.value ?? state.default) : state.default;
      skills.push(...(def.values[value]?.skills ?? []));
    }
  }
  if (view.proposal !== undefined) skills.push(...phase.proposal_skills);
  return [...new Set(skills)];
}

/**
 * Ist das Gate der Phase für das Issue aktiv (`backstube.md §2.4`, §2.8)? `backstube.gate: none`
 * schaltet es ab, ein gleichnamiger Wert an; sonst gilt `gates.plan` für das Plan-Gate.
 */
export function planGateActive(phase: PhaseDef, view: BackstubeView, cfg: LoopConfig): boolean {
  if (phase.gate === undefined || view.gate === 'none') return false;
  if (view.gate === phase.gate) return true;
  return phase.gate === 'plan' && cfg.gates.plan;
}
