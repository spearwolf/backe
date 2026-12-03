import type { Issue } from '../../core/schemas.ts';
import type { Action, Rule } from '../actions.ts';
import { mergeHeldText } from '../backlog-texts.ts';
import type { MergeJobRow } from '../db/tables.ts';
import { approvalOf } from '../merge/gates.ts';
import type { LoopSnapshot } from '../snapshot.ts';
import { backstubeView, mergeDue } from '../workflows.ts';
import { orderOf } from './shared.ts';

/** States, in denen die Queue die Jobs eines Issues weder startet noch fragt (Regel 2.1 gilt). */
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

/**
 * Hat der vorige Job des Issues in derselben Queue (Repo und Ziel) schon veröffentlicht? Das ist
 * sein jüngster älterer Job, ein Issue-Job auf `merged` mit `new_sha`; ein Revert oder ein Job
 * ohne Commit dazwischen zählt dagegen. So steht es nach einem Abschluss, den der Mensch durch
 * einen Hold oder Block vor `done` angehalten hat: Der neue Job findet den Commit in Schritt 1 über
 * den Trailer und schreibt nur den Abschluss (`backstube.md §2.6.3`, Wiederaufnahme). Findet er ihn
 * nicht, fragt der Runner in Schritt 3.
 */
function published(s: LoopSnapshot, head: MergeJobRow): boolean {
  let previous: MergeJobRow | undefined;
  for (const j of s.mergeJobs) {
    if (j.issue_id !== head.issue_id || j.id >= head.id) continue;
    if (previous === undefined || previous.id < j.id) previous = j;
  }
  return (
    previous?.kind === 'issue' &&
    previous.status === 'merged' &&
    previous.new_sha !== null &&
    previous.repo === head.repo &&
    previous.target === head.target
  );
}

/** Darf die Queue diesen Job starten oder für ihn fragen? Sonst wird er übergangen. */
export function eligible(s: LoopSnapshot, j: MergeJobRow): boolean {
  const issue = s.issues.get(j.issue_id);
  if (issue === undefined || backstubeView(issue).skip) return false;
  return !(j.kind === 'revert' ? REVERT_HALTED : HALTED).includes(issue.state);
}

/**
 * Regel 3.3 aus `backstube.md §2.9.3`: Merge-Queues. Eine Queue ist das Paar aus Repo und Ziel,
 * ihre Reihenfolge die der Job-IDs (§2.6.3). Eine Queue mit laufendem Job oder unter der Notbremse
 * (alles oder ihr Repo, §2.6.5) bleibt in diesem Tick unberührt. Sonst:
 *
 * - Ein Job auf `gated` mit freigegebener Entscheidung geht zurück auf `pending` (`ungate_job`),
 *   mit abgelehnter wird er fallen gelassen und das Issue angehalten (`drop_job`). Ohne sichtbare
 *   Entscheidung geht er ebenfalls zurück; die Queue fragt dann erneut. Eine offene Frage hält
 *   die Queue nicht auf.
 * - Der älteste `pending` Job, dessen Issue weder blockiert, angehalten, abgebrochen, abgelehnt,
 *   per `backstube.skip` ausgenommen noch weg ist, ist der Kopf; die übrigen überspringt die Queue.
 *   Für Revert-Jobs zählen nur abgebrochen, abgelehnt, `skip` und weg (`REVERT_HALTED`).
 *   Bei `backstube.merge: manual` ohne Freigabe für genau diesen Job folgt die Frage (`gate_job`),
 *   außer bei einem Revert- oder Doku-Job, bei einem Issue, das `done` ist oder nicht mehr auf der
 *   Phase mit `role: backstube` seines Workflows steht (`mergeDue`; der Runner beendet den Job dann
 *   in Schritt 1, ohne zu veröffentlichen), und bei einem Job, dessen voriger Job schon
 *   veröffentlicht hat (`published`; Schritt 1 findet den Commit, sonst fragt Schritt 3),
 *   sonst der Start, solange laufende Jobs aller Queues plus Starts dieses Ticks unter
 *   `limits.verify_concurrency` bleiben. Plant eine frühere Regel schon etwas für sein Issue,
 *   wartet die Queue bis zum nächsten Tick, statt ihn zu überholen; ebenso, wenn dieser Tick einen
 *   älteren Job zurück auf `pending` stellt.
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
    const free = (issue: string) => !p.touched.has(issue) && !mine.has(issue);
    /** Der älteste Job, den dieser Tick zurück auf `pending` stellt. */
    let ungated: number | undefined;

    for (const j of jobs) {
      if (j.status !== 'gated' || !s.issues.has(j.issue_id) || !free(j.issue_id)) continue;
      const decision = s.gates.get(j.id);
      const approval = approvalOf(decision);
      if (approval === 'pending') continue;
      const base = { rule: '3.3', job: j.id, issue: j.issue_id } as const;
      if (approval === 'declined') {
        const reason = mergeHeldText(j.issue_id, decision?.id as string);
        out.push({ ...base, kind: 'drop_job', reason });
      } else {
        out.push({ ...base, kind: 'ungate_job' });
        ungated ??= j.id;
      }
      mine.add(j.issue_id);
    }

    const head = jobs.find((j) => j.status === 'pending' && eligible(s, j));
    if (head === undefined || !free(head.issue_id)) continue;
    // Ein älterer Job kehrt gerade zurück in die Queue: Er ist im nächsten Durchlauf der Kopf
    // (`ungate_job` lässt gleich weiterticken), ein jüngerer überholt ihn nicht.
    if (ungated !== undefined && ungated < head.id) continue;
    const base = { rule: '3.3', job: head.id, issue: head.issue_id } as const;
    // Nur ein Issue-Job fragt. Ein Revert-Job nie: `backe loop revert` ist schon die Entscheidung
    // des Menschen, und ein erledigtes Issue kann nicht nach `blocked` (§2.6.5). Ein Doku-Job auch
    // nicht: Die Freigabe gilt dem Code der Teile, die das Feld erben; für ihn gilt nur
    // `gates.paths`, und das prüft der Runner (§2.5.5, Schritt 2).
    // Ist das Issue `done` oder steht es nicht mehr auf seiner Merge-Phase, fragt sie auch nicht:
    // Der Job endet beim Start, ohne etwas zu veröffentlichen (Schritt 1, §2.6.3). Ebenso wenig
    // für Code, den der vorige Job schon veröffentlicht hat (`published`).
    const issue = s.issues.get(head.issue_id) as Issue;
    const manual =
      head.kind === 'issue' &&
      backstubeView(issue).merge === 'manual' &&
      mergeDue(issue, orderOf(s, head.issue_id), p.cfg, p.workflows) &&
      !published(s, head);
    if (manual && approvalOf(s.gates.get(head.id)) !== 'approved') {
      // Die Frage belegt den Semaphor nicht.
      out.push({ ...base, kind: 'gate_job', paths: [] });
      mine.add(head.issue_id);
      continue;
    }
    if (occupied >= p.cfg.limits.verify_concurrency) continue;
    out.push({ ...base, kind: 'start_job' });
    occupied += 1;
    mine.add(head.issue_id);
  }
  return out;
};
