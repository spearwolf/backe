import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Issue } from '../core/schemas.ts';
import type { WorkflowDef } from './config.ts';
import type { LoopPaths } from './paths.ts';
import { backstubeView, type Hold } from './workflows.ts';

/** Arbeitsverzeichnis einer Session; Modul 3 ergänzt die Modi `worktree` und `repo`. */
export interface Workdirs {
  prepare(input: {
    issue: Issue;
    workflow: WorkflowDef;
  }): Promise<{ cwd: string; addDirs: string[] } | Hold>;
  cleanup(issueId: string): Promise<void>;
}

/**
 * Nur der Modus `scratch` (`<scratch>/<id>`, idempotent). Ein Workflow, der `worktree` oder `repo`
 * verlangt und ein Repo hat, wird bis Modul 3 zum Hold; ohne Repo fällt er auf `scratch`
 * (`backstube.md §2.5.3` Punkt 2).
 */
export function scratchWorkdirs(paths: LoopPaths): Workdirs {
  return {
    async prepare({ issue, workflow }) {
      if (workflow.cwd !== 'scratch') {
        const hasRepo = backstubeView(issue).repo !== undefined || (issue.repos ?? []).length > 0;
        if (workflow.repo === 'required' || hasRepo) {
          return { hold: { code: 'unsupported_mode', detail: { mode: workflow.cwd } } };
        }
      }
      const cwd = join(paths.scratch, issue.id);
      await mkdir(cwd, { recursive: true });
      return { cwd, addDirs: [] };
    },
    async cleanup(issueId) {
      await rm(join(paths.scratch, issueId), { recursive: true, force: true });
    },
  };
}
