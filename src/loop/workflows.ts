import { BackeError } from '../core/errors.ts';
import type { Issue } from '../core/schemas.ts';
import { type ChoiceState, phaseSkills, resolveChoices } from './choices.ts';
import {
  type ChoiceDef,
  type LoopConfig,
  type PhaseDef,
  PhaseDefSchema,
  type WorkflowDef,
  WorkflowDefSchema,
} from './config.ts';
import type { OrderRow } from './db/tables.ts';
import { type BackstubeView, backstubeView } from './issue-view.ts';
import { m } from './workflows.messages.ts';

export type { PhaseDef, WorkflowDef } from './config.ts';
export {
  type BackstubeView,
  backstubeView,
  mainRepoRef,
  type PhaseStatus,
} from './issue-view.ts';

/** Eingebaute Workflows nach `backstube.md §2.5.1`, `superpowers` nach §2.5.2 und §2.5.6. */
export const BUILTIN_WORKFLOWS: Record<'superpowers' | 'direct' | 'task', WorkflowDef> = {
  superpowers: WorkflowDefSchema.parse({
    repo: 'required',
    cwd: 'worktree',
    phases: [
      { name: 'spec', skills: ['brainstorming', 'backstube-clarify'] },
      { name: 'plan', skills: ['writing-plans'], gate: 'plan' },
      {
        name: 'build',
        skills: [
          'test-driven-development',
          'systematic-debugging',
          'verification-before-completion',
        ],
        skills_from: 'execution',
        proposal_skills: ['project-harness-dev-docs'],
        fresh_base: true,
        state_after: 'review',
      },
      {
        name: 'review',
        role: 'reviewer',
        skills: ['requesting-code-review', 'verification-before-completion'],
      },
      { name: 'merge', role: 'backstube' },
    ],
    choices: {
      execution: {
        asked_by: 'writing-plans',
        policy: 'recommended',
        default: 'subagent',
        values: {
          subagent: { skills: ['subagent-driven-development'] },
          inline: { skills: ['executing-plans'] },
        },
      },
      worktree: {
        asked_by: 'using-git-worktrees',
        policy: 'fixed',
        default: 'existing',
        values: {
          existing: { note: 'The worktree exists already; do not create another one.' },
        },
      },
      finish: {
        asked_by: 'finishing-a-development-branch',
        policy: 'fixed',
        default: 'keep',
        values: {
          keep: { note: 'Keep the branch; merging happens only through the merge queue.' },
        },
      },
    },
  }),
  direct: WorkflowDefSchema.parse({
    repo: 'required',
    cwd: 'worktree',
    phases: [
      { name: 'build', state_after: 'review' },
      { name: 'review', role: 'reviewer' },
      { name: 'merge', role: 'backstube' },
    ],
  }),
  task: WorkflowDefSchema.parse({
    repo: 'optional',
    cwd: 'repo',
    phases: [{ name: 'run', state_after: 'done' }],
  }),
};

const RESERVED_PHASES = ['integrate', 'close'];

/**
 * Die implizite Phase `integrate` (`backstube.md §2.6.4`): eine Session im Slot, der das Issue
 * hält, nach einem Merge-Job mit `conflict` oder `verify_failed`. Sie gehört zu jedem Workflow mit
 * Phase `merge`; Workflows der Host-Config dürfen sie nicht selbst definieren.
 */
export const INTEGRATE_PHASE: PhaseDef = PhaseDefSchema.parse({ name: 'integrate' });

/**
 * Die implizite Phase `close` (`backstube.md §2.5.1`, `§2.5.5`): Abschluss eines aufgeteilten
 * Issues, eine Session im Slot mit dem Skill `project-harness-dev-docs`. Ihre Übergänge (nach
 * `merge` mit State `review`) legt die Engine fest, nicht diese Definition.
 */
export const CLOSE_PHASE: PhaseDef = PhaseDefSchema.parse({
  name: 'close',
  skills: ['project-harness-dev-docs'],
});

/**
 * Wohin `integrate` führt: zur Phase mit `role: reviewer` vor `merge`, ohne eine solche direkt zu
 * `merge`. Ohne Phase `merge` gibt es keine `integrate`-Runde (`undefined`).
 */
export function integrateTarget(wf: WorkflowDef): PhaseDef | undefined {
  const merge = wf.phases.findIndex((p) => p.name === 'merge');
  if (merge < 0) return undefined;
  const before = wf.phases.slice(0, merge);
  return before.findLast((p) => p.role === 'reviewer') ?? wf.phases[merge];
}

function validate(name: string, wf: WorkflowDef): void {
  const seen = new Set<string>();
  for (const { name: phase } of wf.phases) {
    if (RESERVED_PHASES.includes(phase)) {
      throw new BackeError('validation', m.reservedPhase(name, phase));
    }
    if (seen.has(phase)) throw new BackeError('validation', m.duplicatePhase(name, phase));
    seen.add(phase);
  }
  if (wf.cwd === 'worktree' && !seen.has('merge')) {
    throw new BackeError('validation', m.worktreeWithoutMerge(name));
  }
  for (const [choice, def] of Object.entries(wf.choices)) {
    if (!(def.default in def.values)) {
      throw new BackeError('validation', m.choiceDefaultUnknown(name, choice, def.default));
    }
  }
  for (const p of wf.phases) {
    if (p.skills_from !== undefined && !(p.skills_from in wf.choices)) {
      throw new BackeError('validation', m.skillsFromUnknown(name, p.name, p.skills_from));
    }
  }
}

/** Eingebaute Workflows, überschrieben bzw. ergänzt um `cfg.workflows`; ungültige Definitionen werfen `validation`. */
/** Ein Workflow, wie `backe loop workflows` ihn zeigt (`backstube.md §2.13`). */
export type WorkflowListing = {
  name: string;
  source: 'builtin' | 'config';
  repo: WorkflowDef['repo'];
  cwd: WorkflowDef['cwd'];
  phases: {
    name: string;
    role: PhaseDef['role'];
    harness: string;
    skills: string[];
    skills_from?: string;
    proposal_skills: string[];
    gate?: string;
    fresh_base: boolean;
  }[];
  choices: {
    name: string;
    asked_by: string;
    policy: ChoiceDef['policy'];
    default: string;
    values: { key: string; skills: string[] }[];
  }[];
};

/** Eingebaute und konfigurierte Workflows nach Namen, Harness je Phase aufgelöst. */
export function listWorkflows(cfg: LoopConfig): WorkflowListing[] {
  return [...resolveWorkflows(cfg)]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, wf]) => ({
      name,
      source: Object.hasOwn(cfg.workflows, name) ? 'config' : 'builtin',
      repo: wf.repo,
      cwd: wf.cwd,
      phases: wf.phases.map((p) => ({
        name: p.name,
        role: p.role,
        harness: p.harness ?? cfg.harness,
        skills: p.skills,
        ...(p.skills_from === undefined ? {} : { skills_from: p.skills_from }),
        proposal_skills: p.proposal_skills,
        ...(p.gate === undefined ? {} : { gate: p.gate }),
        fresh_base: p.fresh_base,
      })),
      choices: Object.entries(wf.choices).map(([choice, c]) => ({
        name: choice,
        asked_by: c.asked_by,
        policy: c.policy,
        default: c.default,
        values: Object.entries(c.values).map(([key, v]) => ({ key, skills: v.skills })),
      })),
    }));
}

export function resolveWorkflows(cfg: LoopConfig): Map<string, WorkflowDef> {
  const all = new Map<string, WorkflowDef>(Object.entries(BUILTIN_WORKFLOWS));
  for (const [name, wf] of Object.entries(cfg.workflows)) all.set(name, wf);
  for (const [name, wf] of all) validate(name, wf);
  return all;
}

export type StartPlan = {
  workflow: string;
  workflowSource: 'issue' | 'proposal' | 'order' | 'config';
  phase: PhaseDef;
  harness: string;
  /**
   * `model` der Phase, solange `harness` der Harness der Phase ist, sonst `harnesses.<h>.model`
   * (`backstube.md §2.3.5`).
   */
  model?: string;
  /** Skills der Phase samt gewähltem `skills_from`-Wert und `proposal_skills` (`backstube.md §2.5.6`). */
  skills: string[];
  /** Alle Prozessfragen des Workflows, aufgelöst (`backstube.md §2.5.6`). */
  choices: ChoiceState[];
};

export type HoldReason = {
  code:
    | 'unknown_workflow'
    | 'unknown_choice'
    | 'unknown_harness'
    | 'repo_missing'
    | 'repo_not_local'
    | 'verify_missing'
    | 'target_missing'
    | 'target_sprint'
    | 'worktree_failed'
    | 'dir_outside'
    | 'dir_missing'
    | 'local_file_outside'
    | 'prepare_failed'
    | 'proposal_not_specified'
    | 'proposal_declined'
    | 'proposal_built'
    | 'proposal_rejected'
    | 'proposal_missing'
    | 'proposal_unreadable';
  detail: Record<string, string>;
};

export type Hold = { hold: HoldReason };

/**
 * Die Phase des Issues gibt es im Workflow nicht: Die Backstube setzt es auf die erste Phase zurück
 * (`backstube.md §2.5.1`, »Workflow wechseln«); der Rücksetzer bucht keinen Fehlversuch.
 */
export type Reset = { reset: { from: string; to: string; workflow: string } };

/** Name und Herkunft des Workflows eines Issues: Issue, Proposal-Bezug, Auftrag, Host-Config. */
export function pickWorkflow(
  view: BackstubeView,
  order: OrderRow | undefined,
  cfg: LoopConfig,
): Pick<StartPlan, 'workflow' | 'workflowSource'> {
  if (view.workflow) return { workflow: view.workflow, workflowSource: 'issue' };
  if (view.proposal) return { workflow: 'superpowers', workflowSource: 'proposal' };
  if (order?.workflow) return { workflow: order.workflow, workflowSource: 'order' };
  return { workflow: cfg.workflow, workflowSource: 'config' };
}

/**
 * Löst Workflow, Phase und Harness eines Issues auf (`backstube.md §2.3.5`). `integrate` ist in
 * jedem Workflow mit Phase `merge` auflösbar (`INTEGRATE_PHASE`), ebenso `close` (`CLOSE_PHASE`);
 * ohne `merge` bleiben beide unbekannt und setzen auf die erste Phase zurück (`Reset`).
 */
export function resolveStart(
  issue: Issue,
  order: OrderRow | undefined,
  cfg: LoopConfig,
  workflows: Map<string, WorkflowDef>,
): StartPlan | Hold | Reset {
  const view = backstubeView(issue);
  const { workflow, workflowSource } = pickWorkflow(view, order, cfg);
  const wf = workflows.get(workflow);
  if (!wf) {
    return {
      hold: {
        code: 'unknown_workflow',
        detail: { workflow, known: [...workflows.keys()].join(', ') },
      },
    };
  }
  const integrate = view.phase === INTEGRATE_PHASE.name && integrateTarget(wf) !== undefined;
  const close = view.phase === CLOSE_PHASE.name && integrateTarget(wf) !== undefined;
  const phase = integrate
    ? INTEGRATE_PHASE
    : close
      ? CLOSE_PHASE
      : view.phase === undefined
        ? wf.phases[0]
        : wf.phases.find((p) => p.name === view.phase);
  if (!phase) {
    return { reset: { from: view.phase ?? '', to: wf.phases[0]?.name ?? '', workflow } };
  }
  const choices = resolveChoices(wf, view);
  if ('hold' in choices) return choices;
  if (phase.role === 'backstube') {
    return { workflow, workflowSource, phase, harness: '', skills: [], choices };
  }
  const harness = view.harness ?? phase.harness ?? cfg.harness;
  if (!(harness in cfg.harnesses)) {
    return { hold: { code: 'unknown_harness', detail: { harness } } };
  }
  const skills = phaseSkills(wf, phase, view, choices);
  // `model` der Phase gehört zu ihrem Harness; sonst gilt das Modell des Harness, mit dem die
  // Session läuft, auch nach einem anderen Harness am Issue (`backstube.md §2.3.5`).
  const model =
    (harness === (phase.harness ?? cfg.harness) ? phase.model : undefined) ??
    cfg.harnesses[harness]?.model;
  return {
    workflow,
    workflowSource,
    phase,
    harness,
    ...(model === undefined ? {} : { model }),
    skills,
    choices,
  };
}

/**
 * Steht das Issue auf der Phase mit `role: backstube` seines Workflows (`backstube.md §2.6.3`)?
 * Die Phase löst auf wie `resolveStart`: `backstube.phase`, ohne sie die erste des Workflows; ein
 * unbekannter Workflow oder eine unbekannte Phase zählen nicht. Dort stellt Regel 3.1 Merge-Jobs
 * ein, und nur dort startet und schließt ein Issue- oder Doku-Job ab.
 */
export function onBackstubePhase(
  issue: Issue,
  order: OrderRow | undefined,
  cfg: LoopConfig,
  workflows: Map<string, WorkflowDef>,
): boolean {
  const view = backstubeView(issue);
  const wf = workflows.get(pickWorkflow(view, order, cfg).workflow);
  if (wf === undefined) return false;
  const phase =
    view.phase === undefined ? wf.phases[0] : wf.phases.find((p) => p.name === view.phase);
  return phase?.role === 'backstube';
}

/**
 * Steht der Merge eines Issue- oder Doku-Jobs noch aus (`backstube.md §2.6.3`, Wiederaufnahme)?
 * Nur, solange sein Issue nicht `done` ist und auf der Phase mit `role: backstube` seines Workflows
 * steht (`onBackstubePhase`). Sonst schreibt sein Abschluss nichts, und Regel 3.3 fragt für ihn
 * nicht nach der Freigabe.
 */
export function mergeDue(
  issue: Issue,
  order: OrderRow | undefined,
  cfg: LoopConfig,
  workflows: Map<string, WorkflowDef>,
): boolean {
  return issue.state !== 'done' && onBackstubePhase(issue, order, cfg, workflows);
}

export function nextPhase(wf: WorkflowDef, name: string): PhaseDef | undefined {
  const i = wf.phases.findIndex((p) => p.name === name);
  return i < 0 ? undefined : wf.phases[i + 1];
}

export function previousPhase(wf: WorkflowDef, name: string): PhaseDef | undefined {
  const i = wf.phases.findIndex((p) => p.name === name);
  return i <= 0 ? undefined : wf.phases[i - 1];
}
