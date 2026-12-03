import type { Action, Rule } from '../actions.ts';
import type { MergeJobRow } from '../db/tables.ts';
import type { LoopSnapshot } from '../snapshot.ts';
import { backstubeView } from '../workflows.ts';

/** States, in denen die Queue die Jobs eines Issues nicht startet (Regel 2.1 gilt). */
const HALTED = ['blocked', 'on_hold', 'cancelled', 'rejected'];

/** Ein Job belegt Queue und Semaphor vom Start bis zum Ende seines Strangs (`backstube.md §2.12`). */
function occupies(s: LoopSnapshot, j: MergeJobRow): boolean {
  return j.status === 'running' || s.activeJobs.has(j.id);
}

/**
 * Ein Revert-Job (`backstube.md §2.6.5`, »Rückgängig«) gilt einem erledigten Issue; er wartet nur,
 * wenn es abgebrochen oder abgelehnt ist (`cancelled`/`rejected`, erreichbar nur über ein Reopen
 * des Menschen). `on_hold` hält ihn nicht an: Dorthin setzt ihn sein eigener Reopen-Batch, und ein
 * danach abgebrochener Job muss in der Wiederaufnahme noch abschließen.
 */
const REVERT_HALTED = ['cancelled', 'rejected'];

/** Darf die Queue diesen Job starten? Sonst wird er übergangen. */
export function eligible(s: LoopSnapshot, j: MergeJobRow): boolean {
  const issue = s.issues.get(j.issue_id);
  if (issue === undefined || backstubeView(issue).skip) return false;
  return !(j.kind === 'revert' ? REVERT_HALTED : HALTED).includes(issue.state);
}

/**
 * Regel 3.3 aus `backstube.md §2.9.3`: Merge-Queues. Eine Queue ist das Paar aus Repo und Ziel,
 * ihre Reihenfolge die der Job-IDs (§2.6.3). Eine Queue mit laufendem Job oder unter der Notbremse
 * (alles oder ihr Repo, §2.6.5) bleibt in diesem Tick unberührt. Sonst ist der älteste `pending`
 * Job, dessen Issue weder blockiert, angehalten, abgebrochen, abgelehnt, per `backstube.skip`
 * ausgenommen noch weg ist, der Kopf; die übrigen überspringt die Queue. Für Revert-Jobs zählen nur
 * abgebrochen, abgelehnt, `skip` und weg (`REVERT_HALTED`). Der Kopf startet ohne Rückfrage
 * (§3.30), solange laufende Jobs aller Queues plus Starts dieses Ticks unter
 * `limits.verify_concurrency` bleiben. Plant eine frühere Regel schon etwas für sein Issue, wartet
 * die Queue bis zum nächsten Tick, statt ihn zu überholen.
 */
export const mergeQueues: Rule = (s, p) => {
  const out: Action[] = [];
  const mine = new Set<string>();
  const queues = new Map<string, MergeJobRow[]>();
  for (const j of [...s.mergeJobs].sort((a, b) => a.id - b.id)) {
    const key = `${j.repo}\u0000${j.target}`;
    queues.set(key, [...(queues.get(key) ?? []), j]);
  }
  let occupied = s.mergeJobs.filter((j) => occupies(s, j)).length;
  for (const jobs of queues.values()) {
    const repo = (jobs[0] as MergeJobRow).repo;
    if (s.paused.all || s.paused.repos.includes(repo)) continue;
    if (jobs.some((j) => occupies(s, j))) continue;
    const head = jobs.find((j) => j.status === 'pending' && eligible(s, j));
    if (head === undefined || p.touched.has(head.issue_id) || mine.has(head.issue_id)) continue;
    if (occupied >= p.cfg.limits.verify_concurrency) continue;
    out.push({ rule: '3.3', kind: 'start_job', job: head.id, issue: head.issue_id });
    occupied += 1;
    mine.add(head.issue_id);
  }
  return out;
};
