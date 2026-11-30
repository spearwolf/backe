import { BackeError } from '../core/errors.ts';
import type { Issue } from '../core/schemas.ts';
import type { LoopConfig, PhaseDef, WorkflowDef } from './config.ts';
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

/** Eingebaute Workflows nach `backstube.md §2.5.1`; `superpowers` folgt mit Modul 6. */
export const BUILTIN_WORKFLOWS: Record<'direct' | 'task', WorkflowDef> = {
  direct: {
    repo: 'required',
    cwd: 'worktree',
    phases: [
      { name: 'build', role: 'slot', skills: [], state_after: 'review' },
      { name: 'review', role: 'reviewer', skills: [] },
      { name: 'merge', role: 'backstube', skills: [] },
    ],
  },
  task: {
    repo: 'optional',
    cwd: 'repo',
    phases: [{ name: 'run', role: 'slot', skills: [], state_after: 'done' }],
  },
};

const RESERVED_PHASES = ['integrate', 'close'];

/**
 * Die implizite Phase `integrate` (`backstube.md §2.6.4`): eine Session im Slot, der das Issue
 * hält, nach einem Merge-Job mit `conflict` oder `verify_failed`. Sie gehört zu jedem Workflow mit
 * Phase `merge`; Workflows der Host-Config dürfen sie nicht selbst definieren.
 */
export const INTEGRATE_PHASE: PhaseDef = { name: 'integrate', role: 'slot', skills: [] };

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
}

/** Eingebaute Workflows, überschrieben bzw. ergänzt um `cfg.workflows`; ungültige Definitionen werfen `validation`. */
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
};

export type HoldReason = {
  code:
    | 'unknown_workflow'
    | 'unknown_phase'
    | 'unknown_harness'
    | 'repo_missing'
    | 'repo_not_local'
    | 'verify_missing'
    | 'target_missing'
    | 'worktree_failed'
    | 'dir_outside'
    | 'dir_missing'
    | 'local_file_outside'
    | 'prepare_failed';
  detail: Record<string, string>;
};

export type Hold = { hold: HoldReason };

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
 * jedem Workflow mit Phase `merge` auflösbar (`INTEGRATE_PHASE`); `close` ist in diesem Modul
 * keine auflösbare Phase und gilt als unbekannt.
 */
export function resolveStart(
  issue: Issue,
  order: OrderRow | undefined,
  cfg: LoopConfig,
  workflows: Map<string, WorkflowDef>,
): StartPlan | Hold {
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
  const phase = integrate
    ? INTEGRATE_PHASE
    : view.phase === undefined
      ? wf.phases[0]
      : wf.phases.find((p) => p.name === view.phase);
  if (!phase) {
    return { hold: { code: 'unknown_phase', detail: { phase: view.phase ?? '', workflow } } };
  }
  if (phase.role === 'backstube') return { workflow, workflowSource, phase, harness: '' };
  const harness = view.harness ?? phase.harness ?? cfg.harness;
  if (!(harness in cfg.harnesses)) {
    return { hold: { code: 'unknown_harness', detail: { harness } } };
  }
  return { workflow, workflowSource, phase, harness };
}

export function nextPhase(wf: WorkflowDef, name: string): PhaseDef | undefined {
  const i = wf.phases.findIndex((p) => p.name === name);
  return i < 0 ? undefined : wf.phases[i + 1];
}

export function previousPhase(wf: WorkflowDef, name: string): PhaseDef | undefined {
  const i = wf.phases.findIndex((p) => p.name === name);
  return i <= 0 ? undefined : wf.phases[i - 1];
}
