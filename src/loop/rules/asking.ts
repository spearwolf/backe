import type { Action, Rule } from '../actions.ts';
import { isAsking } from './shared.ts';
import { isTriageRun } from './triage.ts';

const MINUTE_MS = 60_000;

/**
 * Live-Fenster und Neustart für Runs mit offener Rückfrage (`rueckfragen.md §2.4`, §2.5), direkt
 * nach Regel 2.1. Eine tote Session parkt ohne Fehlversuch (Regel 2.8): `restart`, wenn der Run
 * von einer früheren Instanz stammt, sonst `lost`. Eine lebende Session parkt, sobald
 * `questions.live_wait_min` seit dem Eingang um ist (Regel 2.7, `window`); ist ihr Issue genau
 * dann entsperrt, antwortet Regel 2.5 im selben Tick. Im Fenster plant die Regel nichts; die
 * Regeln 2.2, 2.3 und 2.7 lassen solche Runs aus, Triage und Meldung laufen weiter.
 */
export const asking: Rule = (s, p) => {
  const out: Action[] = [];
  const window = p.cfg.questions.live_wait_min * MINUTE_MS;
  for (const r of s.runs) {
    if (!isAsking(r) || p.touched.has(r.issue_id) || isTriageRun(r, p.cfg)) continue;
    const base = { kind: 'park', issue: r.issue_id, run: r.id } as const;
    if (r.handle === null || !s.live.has(r.id)) {
      const earlier = Date.parse(r.started_at) < Date.parse(s.instanceStartedAt);
      out.push({ ...base, rule: '2.8', reason: earlier ? 'restart' : 'lost' });
      continue;
    }
    const end = Date.parse(r.asking_since as string) + window;
    // Entsperrt antwortet Regel 2.5, bis zum Ende des Fensters einschließlich; danach parkt diese
    // Regel auch ein entsperrtes Issue, dessen Antwort ausblieb (`no_open_call`).
    if (s.unblockable.has(r.issue_id) ? end >= p.now.getTime() : end > p.now.getTime()) continue;
    out.push({ ...base, rule: '2.7', handle: r.handle, reason: 'window' });
  }
  return out;
};
