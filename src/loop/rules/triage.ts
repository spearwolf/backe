import type { Issue } from '../../core/schemas.ts';
import { isSettled } from '../../core/state.ts';
import type { Action, Rule } from '../actions.ts';
import type { LoopConfig } from '../config.ts';
import type { RunRow } from '../db/tables.ts';
import { isDecision } from '../decision-read.ts';
import type { LoopSnapshot } from '../snapshot.ts';
import { dispatchPaused } from './shared.ts';

/**
 * Die Triage im Planer (`backstube.md §2.10.3`): Bündel offener Fragen starten (Regel 3.5), ihre
 * Runs beenden (2.1, 2.7, 2.8, 2.13), nach `limits.attempts` Fehlversuchen an den Menschen geben
 * (2.13) und Vetos buchen (2.10). Ein Triage-Run trägt die erste Frage seines Bündels als Issue,
 * die Phase `triage` und die Triage-Identität als Slot; die Regeln der Phasen lassen ihn aus.
 */

/** Phase der Triage-Runs; sie gehört zu keinem Workflow. */
export const TRIAGE_PHASE = 'triage';

const MINUTE_MS = 60_000;

/** Routen, mit denen die Triage eine Frage selbst erledigt hat. */
const DECIDED = ['answered', 'invalid'];

/** Ein Run der Triage-Identität. Ohne Triage (`triage: null`) gibt es keinen. */
export function isTriageRun(r: RunRow, cfg: LoopConfig): boolean {
  return cfg.triage !== null && r.slot === cfg.triage;
}

/**
 * Offen an der Triage: eine Entscheidung mit der Triage-Identität als Assignee, weder `done` noch
 * `cancelled` oder `rejected` (rueckfragen.md §2.11.4). Eine Frage mit Route `answered` oder
 * `invalid` hat die Triage schon entschieden; steht sie wieder offen, ist das ein Veto (Regel 2.10)
 * und keine neue Frage.
 */
export function openAtTriage(issue: Issue, cfg: Pick<LoopConfig, 'triage'>): boolean {
  const props = issue.props ?? {};
  return (
    cfg.triage !== null &&
    issue.assignee === cfg.triage &&
    isDecision(issue) &&
    !isSettled(issue.state) &&
    !DECIDED.includes(String(props['backstube.route']))
  );
}

export function askedBy(issue: Issue): string | undefined {
  const v = issue.props?.['backstube.asked_by'];
  return typeof v === 'string' ? v : undefined;
}

/** Älteste zuerst: nach `created`, bei Gleichstand nach ID. */
function byAge(a: Issue, b: Issue): number {
  if (a.created !== b.created) return a.created < b.created ? -1 : 1;
  return (a.id as string) < (b.id as string) ? -1 : 1;
}

type Bundle = { askedBy: string | undefined; questions: Issue[] };

/** Offene Fragen je `backstube.asked_by`, das Bündel mit der ältesten Frage zuerst. */
function bundles(s: LoopSnapshot, cfg: LoopConfig): Bundle[] {
  const out = new Map<string, Bundle>();
  for (const q of [...s.issues.values()].filter((i) => openAtTriage(i, cfg)).sort(byAge)) {
    const by = askedBy(q);
    // Eine Frage ohne `backstube.asked_by` ist ihr eigenes Bündel.
    const key = by ?? `\0${q.id}`;
    const bundle = out.get(key) ?? { askedBy: by, questions: [] };
    bundle.questions.push(q);
    out.set(key, bundle);
  }
  return [...out.values()];
}

/** Hat das Bündel des Runs noch eine offene Frage an der Triage? Seine erste Frage nennt es. */
function bundleOpen(s: LoopSnapshot, cfg: LoopConfig, r: RunRow): boolean {
  const first = s.issues.get(r.issue_id);
  if (first === undefined) return false;
  const by = askedBy(first);
  if (by === undefined) return openAtTriage(first, cfg);
  return [...s.issues.values()].some((q) => askedBy(q) === by && openAtTriage(q, cfg));
}

/**
 * Regeln 2.1, 2.7, 2.8 und 2.13 für Triage-Runs auf `running`. Hat das Bündel keine offene Frage
 * mehr, endet der Run als `done`, eine lebende Session per `kill` (2.1), und der Zähler fällt weg.
 * Sonst läuft eine lebende Session bis `phase_timeout_min` (2.7, ein Fehlversuch); ein toter Run
 * einer früheren Instanz oder ohne Handle schließt ohne Fehlversuch (2.8), jeder andere tote Run
 * ist ein Fehlversuch (2.13). Erreicht der Zähler eines Bündels ohne laufenden Run
 * `limits.attempts`, gehen seine offenen Fragen an den Menschen; das wiederholt sich je Tick, bis
 * es gelingt. Zähler, deren Frage nicht mehr offen an der Triage steht, fallen weg.
 */
export const triageRuns: Rule = (s, p) => {
  const out: Action[] = [];
  const counters = new Map(s.triageAttempts);
  const timeout = p.cfg.limits.phase_timeout_min * MINUTE_MS;
  let running = false;
  for (const r of s.runs) {
    if (r.status !== 'running' || !isTriageRun(r, p.cfg) || p.touched.has(r.issue_id)) continue;
    const count = counters.get(r.issue_id) ?? 0;
    const live = r.handle !== null && s.live.has(r.id);
    const handle = live ? { handle: r.handle as string } : {};
    const base = { kind: 'end_triage', issue: r.issue_id, run: r.id } as const;
    let end: Extract<Action, { kind: 'end_triage' }>;
    if (!bundleOpen(s, p.cfg, r)) {
      end = { ...base, rule: live ? '2.1' : '2.13', ...handle, runStatus: 'done', attempts: 0 };
    } else if (live) {
      if (Date.parse(r.started_at) + timeout > p.now.getTime()) {
        running = true;
        continue;
      }
      end = { ...base, rule: '2.7', ...handle, runStatus: 'stalled', attempts: count + 1 };
    } else if (r.handle === null || Date.parse(r.started_at) < Date.parse(s.instanceStartedAt)) {
      end = { ...base, rule: '2.8', runStatus: 'killed', attempts: count };
    } else {
      end = { ...base, rule: '2.13', runStatus: 'failed', attempts: count + 1 };
    }
    out.push(end);
    counters.set(r.issue_id, end.attempts);
  }
  if (!running) {
    for (const b of bundles(s, p.cfg)) {
      const first = b.questions[0]?.id as string;
      const attempts = counters.get(first) ?? 0;
      if (attempts < p.cfg.limits.attempts || p.touched.has(first)) continue;
      const questions = b.questions.map((q) => q.id as string);
      out.push({ rule: '2.13', kind: 'escalate_triage', issue: first, questions, attempts });
    }
  }
  const ended = new Set(out.map((a) => ('issue' in a ? a.issue : '')));
  for (const id of [...s.triageAttempts.keys()].sort()) {
    const q = s.issues.get(id);
    if (ended.has(id) || p.touched.has(id) || (q !== undefined && openAtTriage(q, p.cfg))) continue;
    out.push({ rule: '2.13', kind: 'forget_triage', issue: id });
  }
  return out;
};

/**
 * Eine offene Frage eines Workers an die Triage, über die noch niemand entschieden hat: eine
 * Entscheidung mit `backstube.asked_by`, nicht von der Backstube angelegt (Freigaben des Plansatzes
 * tragen `backstube.asked_by` auch) und nicht schon beim Menschen `human` (ohne Triage fragt der
 * Worker ihn direkt).
 */
export function isWorkerQuestion(q: Issue, human: string): boolean {
  const props = q.props ?? {};
  return (
    isDecision(q) &&
    q.creator !== 'backstube' &&
    q.assignee !== human &&
    askedBy(q) !== undefined &&
    props['backstube.route'] === undefined &&
    !isSettled(q.state)
  );
}

/**
 * Regel 2.13 für Fragen, die keine Triage nimmt: Ist das Arbeits-Issue einer offenen Frage eines
 * Workers erledigt, geht sie auf `cancelled`; steht sie sonst nicht offen an der Triage (Triage
 * aus, eine andere Identität, von Hand übernommen), geht sie unverändert an den Menschen. Fragen
 * eines laufenden Triage-Runs warten auf dessen Ende.
 */
export const orphanQuestions: Rule = (s, p) => {
  const busy = new Set<string>();
  for (const r of s.runs) {
    if (r.status !== 'running' || !isTriageRun(r, p.cfg)) continue;
    const first = s.issues.get(r.issue_id);
    busy.add((first === undefined ? undefined : askedBy(first)) ?? r.issue_id);
  }
  const out: Action[] = [];
  for (const [id, q] of s.issues) {
    const by = askedBy(q);
    if (by === undefined || p.touched.has(id) || busy.has(by) || !isWorkerQuestion(q, p.cfg.human))
      continue;
    const work = s.issues.get(by);
    if (work !== undefined && isSettled(work.state)) {
      out.push({ rule: '2.13', kind: 'orphan_question', issue: id, to: 'cancelled' });
    } else if (!openAtTriage(q, p.cfg)) {
      out.push({ rule: '2.13', kind: 'orphan_question', issue: id, to: 'human' });
    }
  }
  return out;
};

/** Vom Menschen wieder geöffnet, nachdem die Triage sie mit `answered` oder `invalid` erledigt hat. */
export function isReopened(q: Issue): boolean {
  const route = q.props?.['backstube.route'];
  return (
    (route === 'answered' && q.state !== 'done') || (route === 'invalid' && q.state !== 'rejected')
  );
}

/**
 * Das fragende Issue muss noch auf die offene Veto-Entscheidung `id` warten: Es ist weder erledigt
 * noch vom Menschen zurückgestellt (`on_hold` gewinnt, bis er es fortsetzt) und hat sie nicht in
 * `blocked_by`.
 */
export function mustWaitOn(work: Issue, id: string): boolean {
  if (isSettled(work.state) || work.state === 'on_hold') return false;
  return !(work.state === 'blocked' && work.blocked_by?.includes(id));
}

/** Eine gebuchte Veto-Entscheidung, die der Mensch noch nicht beantwortet hat. */
export const isOpenVeto = (q: Issue): boolean =>
  q.props?.['backstube.vetoed'] === true && isDecision(q) && !isSettled(q.state);

/**
 * Regel 2.10: Eine Frage mit Route `answered` steht nicht mehr auf `done`, eine mit `invalid`
 * nicht mehr auf `rejected` → Veto buchen. Eine solche Frage ist nie offen an der Triage und
 * bekommt darum keine Triage-Session. Dieselbe Regel lässt das fragende Issue auf eine offene
 * Veto-Entscheidung warten, sobald der Mensch es aus `on_hold` fortsetzt (`mustWaitOn`).
 */
export const veto: Rule = (s, p) => {
  const out: Action[] = [];
  for (const [id, q] of s.issues) {
    if (p.touched.has(id)) continue;
    const by = askedBy(q);
    const work = by === undefined ? undefined : s.issues.get(by);
    const due = isReopened(q) || (isOpenVeto(q) && work !== undefined && mustWaitOn(work, id));
    if (!due) continue;
    out.push({
      rule: '2.10',
      kind: 'veto',
      issue: id,
      ...(by === undefined ? {} : { askedBy: by }),
    });
  }
  return out;
};

/**
 * Regel 3.5: Die Triage-Identität hat keinen Run auf `running`, es gibt offene Fragen an sie →
 * Triage-Session für das Bündel mit der ältesten offenen Frage. Die Notbremse hält den Start an:
 * alles, oder das Repo des fragenden Issues (ohne es im Snapshot das der ersten Frage). Ein
 * Bündel, das Regel 2.13 in diesem Tick eskaliert oder dessen Zähler die Grenze erreicht hat,
 * startet nicht.
 */
export const triageDispatch: Rule = (s, p) => {
  if (s.runs.some((r) => r.status === 'running' && isTriageRun(r, p.cfg))) return [];
  for (const b of bundles(s, p.cfg)) {
    const first = b.questions[0] as Issue;
    const id = first.id as string;
    if (p.touched.has(id) || (s.triageAttempts.get(id) ?? 0) >= p.cfg.limits.attempts) continue;
    const asker = b.askedBy === undefined ? undefined : s.issues.get(b.askedBy);
    if (dispatchPaused(s, asker ?? first, p)) continue;
    const questions = b.questions.map((q) => q.id as string);
    const by = b.askedBy === undefined ? {} : { askedBy: b.askedBy };
    return [{ rule: '3.5', kind: 'start_triage', issue: id, questions, ...by }];
  }
  return [];
};
