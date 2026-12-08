import { BackeError } from './errors.ts';
import { m } from './state.messages.ts';

export type State =
  | 'backlog'
  | 'todo'
  | 'in_progress'
  | 'review'
  | 'done'
  | 'blocked'
  | 'on_hold'
  | 'cancelled'
  | 'rejected';

export const MAIN_LINE: readonly State[] = ['backlog', 'todo', 'in_progress', 'review', 'done'];
export const PAUSED: readonly State[] = ['blocked', 'on_hold'];

/** Alle States, Hauptlinie zuerst. */
export const ALL_STATES: readonly State[] = [...MAIN_LINE, ...PAUSED, 'cancelled', 'rejected'];

export interface StateFields {
  state: State;
  paused_from?: State;
  blocked_by?: string[];
  /** Nur `decision` verändert den Lebenszyklus (rueckfragen.md §2.11.2). */
  type?: 'decision';
}

export type TransitionKind = 'move' | 'resume' | 'reopen' | 'claim';

export interface TransitionOpts {
  to?: State;
  strict: boolean;
  blockedBy?: string[];
}

/** »Erledigt« im Sinn von backe.md §2.6/§2.22: done, cancelled oder rejected. */
export function isSettled(s: State): boolean {
  return s === 'done' || s === 'cancelled' || s === 'rejected';
}

export function normalizeStateInput(s: string): State {
  const snake = s.trim().replaceAll('-', '_');
  const found = ALL_STATES.find((st) => st === snake);
  if (found === undefined) {
    throw new BackeError('validation', m.unknownState(s), {
      hint: m.unknownStateHint(ALL_STATES.join(', ')),
    });
  }
  return found;
}

const isMain = (s: State): boolean => MAIN_LINE.includes(s);

/**
 * Die Moves von `from` nach `to`: im strikten Modus (`workflow.strict`) Schritt für Schritt über die
 * Nachbarn der Hauptlinie, etwa `backlog → todo → … → done` (`backe.md §2.6`), sonst einer. Abseits
 * der Hauptlinie bleibt es einer, über den `planTransition` entscheidet.
 */
export function moveSteps(from: State, to: State, strict: boolean): [State, State][] {
  const a = MAIN_LINE.indexOf(from);
  const b = MAIN_LINE.indexOf(to);
  if (!strict || a < 0 || b < 0) return [[from, to]];
  const step = a < b ? 1 : -1;
  const steps: [State, State][] = [];
  for (let i = a; i !== b; i += step) {
    steps.push([MAIN_LINE[i] as State, MAIN_LINE[i + step] as State]);
  }
  return steps;
}
const isPaused = (s: State): boolean => PAUSED.includes(s);

function isNeighbour(a: State, b: State): boolean {
  return Math.abs(MAIN_LINE.indexOf(a) - MAIN_LINE.indexOf(b)) === 1;
}

function invalid(cur: State, to: State, why: string): BackeError {
  return new BackeError('validation', m.transitionNotAllowed(cur, to, why));
}

function plan(cur: StateFields, opts: TransitionOpts): StateFields | null {
  const { to } = opts;
  if (to === undefined) throw new BackeError('usage', m.targetStateMissing);
  if (to === cur.state) return null;

  const from = cur.state;
  if (opts.blockedBy !== undefined && to !== 'blocked') {
    throw invalid(from, to, m.blockedByNeedsBlocked);
  }
  if (isSettled(from)) {
    throw invalid(from, to, m.leaveOnlyViaReopen(from));
  }

  if (to === 'cancelled' || to === 'rejected') return { state: to };

  if (to === 'blocked') {
    if (opts.blockedBy === undefined || opts.blockedBy.length === 0) {
      throw invalid(from, to, m.blockedNeedsId);
    }
    const origin = isPaused(from) ? cur.paused_from : from;
    return {
      state: 'blocked',
      ...(origin !== undefined ? { paused_from: origin } : {}),
      blocked_by: [...opts.blockedBy],
    };
  }

  if (to === 'on_hold') {
    const origin = isPaused(from) ? cur.paused_from : from;
    return { state: 'on_hold', ...(origin !== undefined ? { paused_from: origin } : {}) };
  }

  // Ziel ist ein Hauptlinien-Zustand.
  if (opts.strict) {
    if (isMain(from)) {
      if (!isNeighbour(from, to)) throw invalid(from, to, m.strictNeighbourOnly);
    } else {
      const anchor = cur.paused_from;
      if (anchor === undefined) throw invalid(from, to, m.pausedFromMissing);
      if (to !== anchor && !isNeighbour(anchor, to)) {
        throw invalid(from, to, m.strictPausedFromOrNeighbour(anchor));
      }
    }
  }
  return { state: to };
}

/** Lebenszyklus einer Entscheidung (rueckfragen.md §2.11.2); `workflow.strict` spielt keine Rolle. */
function planDecision(
  cur: StateFields,
  kind: TransitionKind,
  opts: TransitionOpts,
): StateFields | null {
  const from = cur.state;
  switch (kind) {
    case 'move': {
      const { to } = opts;
      if (to === undefined) throw new BackeError('usage', m.targetStateMissing);
      if (to === from) return null;
      if (opts.blockedBy !== undefined && to !== 'blocked') {
        throw invalid(from, to, m.blockedByNeedsBlocked);
      }
      if (isSettled(from)) throw invalid(from, to, m.leaveOnlyViaReopen(from));
      if (to === 'rejected' || to === 'cancelled') return { state: to };
      if (to === 'on_hold') return { state: 'on_hold', paused_from: 'todo' };
      if (to === 'todo') return { state: 'todo' };
      throw invalid(from, to, m.decisionUseDecide);
    }
    case 'resume':
      if (from !== 'on_hold') throw new BackeError('validation', m.decisionResumeOnlyOnHold(from));
      return { state: 'todo' };
    case 'claim':
      throw new BackeError('validation', m.decisionNoClaim);
    case 'reopen': {
      if (!isSettled(from)) throw new BackeError('validation', m.reopenOnlyFromSettled(from));
      const to = opts.to ?? 'todo';
      if (to !== 'todo') throw new BackeError('validation', m.decisionReopenTarget(to));
      return { state: 'todo' };
    }
  }
}

export function planTransition(
  cur: StateFields,
  kind: TransitionKind,
  opts: TransitionOpts,
): StateFields | null {
  if (cur.type === 'decision') return planDecision(cur, kind, opts);
  switch (kind) {
    case 'move':
      return plan(cur, opts);
    case 'claim':
      if (cur.state === 'in_progress') return null;
      if (cur.state === 'backlog' || cur.state === 'todo') return { state: 'in_progress' };
      throw new BackeError('validation', m.claimImpossible(cur.state));
    case 'resume':
      if (!isPaused(cur.state))
        throw new BackeError('validation', m.resumeOnlyFromPaused(cur.state));
      if (cur.paused_from === undefined)
        throw new BackeError('validation', m.resumeWithoutPausedFrom);
      return { state: cur.paused_from };
    case 'reopen': {
      if (!isSettled(cur.state))
        throw new BackeError('validation', m.reopenOnlyFromSettled(cur.state));
      const to = opts.to ?? 'backlog';
      if (!isMain(to) || to === 'done') {
        throw new BackeError('validation', m.reopenTargetInvalid(to));
      }
      return { state: to };
    }
  }
}
