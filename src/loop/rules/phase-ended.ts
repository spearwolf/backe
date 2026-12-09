import type { Action, Rule } from '../actions.ts';
import { hitAllowlist } from '../allowlist-hold.ts';
import { backstubeView } from '../workflows.ts';
import { isAsking, lastRun } from './shared.ts';
import { isTriageRun } from './triage.ts';

/**
 * Regel 2.2 aus `backstube.md §2.9.3`: Phase beendet. Steht `backstube.status` auf `done`,
 * `failed` oder `waiting`, wird jeder Run auf `running` mit diesem Status geschlossen: eine noch
 * lebende Session per `kill`, ein toter Run per `close_run`. Geht 2.8 voraus, damit ein Run einer
 * früheren Instanz, dessen Phase schon abgeschlossen ist, nicht neu startet. `waiting` auf einem
 * Issue, das nicht `blocked` ist, ist ein Fehlversuch (`failWaiting`, Status `failed`). Bei `failed` bucht
 * die Aktion für den jüngsten Run den Fehlversuch (`attempts + 1`); Regel 2.4 sieht ihn im selben
 * Tick. Ein Run ohne Handle ist nie gestartet (Absturz zwischen Run-Zeile und Backlog-Write): Sein
 * `failed` stammt vom vorigen Run, der schon gebucht ist, darum schließt er ohne Fehlversuch.
 */
export const phaseEnded: Rule = (s, p) => {
  const out: Action[] = [];
  for (const r of s.runs) {
    if (r.status !== 'running' || p.touched.has(r.issue_id) || isTriageRun(r, p.cfg)) continue;
    // Eine offene Rückfrage endet nur mit Antwort oder Parken (`rueckfragen.md §2.4`).
    if (isAsking(r)) continue;
    const issue = s.issues.get(r.issue_id);
    if (issue === undefined) continue;
    const view = backstubeView(issue);
    const status = view.status;
    if (status !== 'done' && status !== 'failed' && status !== 'waiting') continue;
    // `waiting` gilt nur auf `blocked`; sonst fehlt die Antwort, die es auflöst: Fehlversuch.
    const failWaiting = status === 'waiting' && issue.state !== 'blocked';
    const runStatus = failWaiting ? 'failed' : status;
    // Gescheitert an der Allowlist ist kein Fehlversuch (`backstube.md §2.11.2`).
    const booked =
      (status === 'failed' || failWaiting) &&
      r.handle !== null &&
      !hitAllowlist(s, r.id) &&
      lastRun(s, r.issue_id)?.id === r.id
        ? { attempts: view.attempts + 1 }
        : {};
    const base = {
      rule: '2.2',
      issue: r.issue_id,
      run: r.id,
      runStatus,
      ...(failWaiting ? { failWaiting: true as const } : {}),
    } as const;
    out.push(
      r.handle !== null && s.live.has(r.id)
        ? { ...base, kind: 'kill', handle: r.handle, ...booked }
        : { ...base, kind: 'close_run', ...booked },
    );
  }
  return out;
};
