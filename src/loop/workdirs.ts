import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Issue } from '../core/schemas.ts';
import type { WorkflowDef } from './config.ts';
import type { LoopPaths } from './paths.ts';
import { type Hold, type HoldReason, mainRepoRef } from './workflows.ts';

/** Arbeitsverzeichnis einer Session; Modul 3 ergänzt die Modi `worktree` und `repo`. */
export interface Workdirs {
  prepare(input: {
    issue: Issue;
    workflow: WorkflowDef;
  }): Promise<{ cwd: string; addDirs: string[] } | Hold>;
  cleanup(issueId: string): Promise<void>;
}

/**
 * Hindernis `unsupported_mode` bis Modul 3: Ein Workflow, der `worktree` oder `repo` verlangt und
 * ein Repo hat oder verlangt, hat noch kein Arbeitsverzeichnis; ohne Repo fällt er auf `scratch`
 * (`backstube.md §2.5.3` Punkt 2). Dispatch und Vorschau rufen dieselbe Prüfung.
 */
export function unsupportedMode(issue: Issue, workflow: WorkflowDef): HoldReason | undefined {
  if (workflow.cwd === 'scratch') return undefined;
  if (workflow.repo !== 'required' && mainRepoRef(issue) === undefined) return undefined;
  return { code: 'unsupported_mode', detail: { mode: workflow.cwd } };
}

/** Nur der Modus `scratch` (`<scratch>/<id>`, idempotent); die übrigen hält `unsupportedMode` an. */
export function scratchWorkdirs(paths: LoopPaths): Workdirs {
  return {
    async prepare({ issue, workflow }) {
      const hold = unsupportedMode(issue, workflow);
      if (hold !== undefined) return { hold };
      const cwd = join(paths.scratch, issue.id);
      await mkdir(cwd, { recursive: true });
      return { cwd, addDirs: [] };
    },
    async cleanup(issueId) {
      await rm(join(paths.scratch, issueId), { recursive: true, force: true });
    },
  };
}
