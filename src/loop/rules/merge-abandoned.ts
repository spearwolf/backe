import type { Action, Rule } from '../actions.ts';

/**
 * Regel 2.9 aus `backstube.md §2.9.3`: Merge-Job abgebrochen. Ein Job auf `running` ohne lebenden
 * Ausführungsstrang geht zurück auf `pending` (§2.6.3, Wiederaufnahme).
 */
export const mergeAbandoned: Rule = (s) =>
  s.mergeJobs
    .filter((j) => j.status === 'running' && !s.activeJobs.has(j.id))
    .map((j): Action => ({ rule: '2.9', kind: 'requeue_job', job: j.id }));
