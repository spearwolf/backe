import type { Action, Rule } from '../actions.ts';
import { holdText } from '../backlog-texts.ts';
import type { LoopSnapshot } from '../snapshot.ts';
import { backstubeView, resolveStart } from '../workflows.ts';
import {
  busyIdentities,
  dispatchPaused,
  hasOpenMergeJob,
  hasSession,
  heldCandidates,
  identityOf,
  orderOf,
  repoModeBusy,
  restartableRun,
  settledInView,
} from './shared.ts';

/**
 * Wie viele der jüngsten Runs des Issues in Folge nie gespawnt sind: ohne Handle, auf `running`
 * oder `killed`, in der Phase des jüngsten Runs und von dieser Instanz gestartet. Runs früherer
 * Instanzen (echte Neustarts, Rekonstruktion) zählen nicht.
 */
function unspawnedStreak(s: LoopSnapshot, issueId: string): number {
  const runs = s.runs
    .filter((r) => r.issue_id === issueId)
    .sort((a, b) =>
      a.started_at === b.started_at
        ? b.id.localeCompare(a.id)
        : b.started_at.localeCompare(a.started_at),
    );
  const phase = runs[0]?.phase;
  const since = Date.parse(s.instanceStartedAt);
  let n = 0;
  for (const r of runs) {
    const unspawned = r.handle === null && (r.status === 'running' || r.status === 'killed');
    if (!unspawned || r.phase !== phase || Date.parse(r.started_at) < since) break;
    n += 1;
  }
  return n;
}

/**
 * Regel 2.8 aus `backstube.md §2.9.3`: Neustart der Backstube, vor Regel 2.3. Steht der jüngste
 * Run eines gehaltenen Issues auf `running` und stammt von einer früheren Instanz, ist seine
 * Session mit ihr geendet; hat er keinen Handle, ist sie nie gestartet. In beiden Fällen startet
 * die aktuelle Phase neu, `attempts` bleibt. Ebenso nach einem Run, den Regel 2.1 beendet hat,
 * sobald das Issue wieder bei einem Slot ist (`overruledRun`). Scheitert der Start dieser Instanz
 * so oft in Folge, wie `limits.attempts` erlaubt (etwa weil der Push der Start-Props dauerhaft
 * scheitert), bucht die Regel statt des Neustarts einen Fehlversuch; Regel 2.4 und 3.1 übernehmen,
 * und am Ende erfährt es der Mensch. Ein `hold` schließt den alten Run. Ist die Identität belegt
 * oder im Modus `repo` das Repo (`repoModeBusy`), wartet der Neustart auf einen späteren Tick;
 * einen Absturz bucht Regel 2.3 dafür nie. Eine Merge-Phase hat keine Session, dort heißt Neustart: den
 * Job wieder einstellen. Zeigt die Arbeitskopie der Identität schon einen Abschluss, fehlt nur
 * dessen Sync: Das erledigt 2.3. Ein Neustart ist neue Arbeit: Hält die Notbremse den Dispatch für
 * das Issue an (`backstube.md §2.6.5`), wartet er wie bei belegter Identität, ohne Absturz.
 */
export const restart: Rule = (s, p) => {
  const out: Action[] = [];
  const busy = busyIdentities(s, p.planned);
  for (const [id, issue] of heldCandidates(s, p)) {
    if (backstubeView(issue).status !== 'running' || hasSession(s, id)) continue;
    if (settledInView(s, id)) continue;
    const stale = restartableRun(s, id);
    if (stale === undefined) continue;
    if (unspawnedStreak(s, id) >= p.cfg.limits.attempts) {
      const attempts = backstubeView(issue).attempts + 1;
      out.push({ rule: '2.8', kind: 'book_crash', issue: id, run: stale.id, attempts });
      continue;
    }
    const plan = resolveStart(issue, orderOf(s, id), p.cfg, p.workflows);
    if ('hold' in plan) {
      out.push({
        rule: '2.8',
        kind: 'hold',
        issue: id,
        run: stale.id,
        reason: holdText(plan.hold),
      });
      continue;
    }
    if ('reset' in plan) {
      out.push({ rule: '2.8', kind: 'reset_phase', issue: id, run: stale.id, ...plan.reset });
      continue;
    }
    if (dispatchPaused(s, issue, p)) continue;
    if (plan.phase.role === 'backstube') {
      if (!hasOpenMergeJob(s, id)) out.push({ rule: '2.8', kind: 'enqueue_merge', issue: id });
      continue;
    }
    const slot = identityOf(plan, issue, p.cfg);
    if (busy.has(slot) || repoModeBusy(s, issue, { ...p, planned: [...p.planned, ...out] })) {
      continue;
    }
    busy.add(slot);
    out.push({ rule: '2.8', kind: 'restart', issue: id, run: stale.id, slot, plan });
  }
  return out;
};
