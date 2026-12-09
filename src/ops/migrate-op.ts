/**
 * Umstellung auf Formatversion 2 (rueckfragen.md §2.11.6): `planMigration` leitet aus einem
 * Snapshot und den Commits, die Entscheidungen zuletzt nach `done` brachten, die Operation
 * `backlog.migrate` ab; `backlogMigrate` wendet sie an. Rein, ohne git — die Historie kommt als
 * `DoneInfo` aus `services/decision-history.ts`, und `verify` rechnet sie dort nach.
 */

import { compareCodeUnits } from '../core/compare.ts';
import { type DecisionOption, legacyDecisionView, legacyTakesContinue } from '../core/decision.ts';
import { sameValue } from '../core/same-value.ts';
import {
  type Answer,
  BACKLOG_FORMAT_VERSION,
  type Decision,
  DecisionOptionsSchema,
  type Issue,
  type PropValue,
} from '../core/schemas.ts';
import type { State } from '../core/state.ts';
import type { BacklogSnapshot } from '../store/snapshot.ts';
import { isAdmin } from './admin.ts';
import type { Draft } from './draft.ts';
import { violation } from './invariants.ts';
import { m } from './migrate-op.messages.ts';
import type { OpOf } from './operation.ts';

/** Der Commit, der ein Issue zuletzt nach `done` brachte: Signierer, Zeit, Wahl, Kommentar. */
export type DoneInfo = {
  commit: string;
  actor: string;
  at: string;
  /** `decision.chosen` in diesem Commit. */
  chosen: PropValue | undefined;
  /**
   * Die Optionen, die in diesem Commit galten: aus `decision.options`, sonst aus dem Body
   * (`legacyDecisionView`). Ändert ein späterer Body-Edit sie, gehört die Wahl nicht mehr ihm.
   */
  options: DecisionOption[];
  /** `decision.multi` in diesem Commit. */
  multi: PropValue | undefined;
  reason?: string;
};

export type MigrationEntry = OpOf<'backlog.migrate'>['issues'][number];

export type MigrationSkipReason =
  | 'no_options'
  | 'done_without_answer'
  | 'has_children'
  /** Die Wahl passt nicht zu den Optionen und eine eigene Antwort nimmt die Entscheidung nicht. */
  | 'invalid_answer'
  /** Kein gültig signierter Commit belegt, wer die Entscheidung wann nach `done` brachte. */
  | 'no_done_commit'
  /**
   * Wahl, Optionen oder `multi` stehen heute anders da als im Commit, der die Entscheidung nach
   * `done` brachte: Die heutige Wahl gehört nicht seinem Signierer.
   */
  | 'answer_changed_after_done';

export type MigrationSkip = { id: string; reason: MigrationSkipReason };

export type MigrationPlan = {
  op: OpOf<'backlog.migrate'>;
  skipped: MigrationSkip[];
  /** Umgestellte Entscheidungen, die nicht `done` sind und deren `decision.chosen` entfällt. */
  dropped: string[];
};

/** Properties, die die Umstellung entfernt. */
const CLEANED_PROPS: readonly string[] = [
  'kind',
  'decision.options',
  'decision.recommended',
  'decision.multi',
  'decision.chosen',
];

/**
 * Optionen einer Eskalation der Backstube, die ohne Optionen entstand (backstube.md §2.7.4). Die
 * Texte werden Daten des Backlogs, die `verify` auf jedem Host nachrechnet; sie stehen darum fest
 * auf Englisch wie die übrigen Texte der Backstube im Backlog, nicht in der Sprache der Locale.
 */
const ESCALATION = [
  {
    key: 'continue',
    title: 'Continue with reset counters',
    consequence: 'The Backstube resumes the escalated issue in its slot and worktree.',
  },
  {
    key: 'hold',
    title: 'Put it on hold',
    consequence:
      'The escalated issue goes on_hold with reset counters; resume it to continue later.',
  },
];

/** Ein Issue ohne Typ mit `props.kind` `decision` oder `question`. */
export function isMigrationCandidate(issue: Pick<Issue, 'type' | 'props'>): boolean {
  const kind = issue.props?.kind;
  return issue.type === undefined && (kind === 'decision' || kind === 'question');
}

/** `backlog`, `in_progress`, `review`, `blocked` werden `todo`; die übrigen States bleiben. */
function stateAfter(state: State): MigrationEntry['state'] {
  switch (state) {
    case 'on_hold':
    case 'done':
    case 'rejected':
    case 'cancelled':
      return state;
    default:
      return 'todo';
  }
}

/** `decision` aus Properties, ersatzweise aus dem Body; ohne gültige Optionen `undefined`. */
function decisionOf(issue: Issue, body: string): Decision | undefined {
  const view = legacyDecisionView(issue.props, body);
  const escalation = legacyTakesContinue(issue, view);
  const parsed = DecisionOptionsSchema.safeParse(escalation ? ESCALATION : view.options);
  if (!parsed.success) return undefined;
  const options = parsed.data;
  const recommended = escalation ? 'continue' : view.recommended;
  return {
    options,
    ...(recommended !== undefined && options.some((o) => o.key === recommended)
      ? { recommended }
      : {}),
    ...(issue.props?.['decision.multi'] === true ? { multi: true as const } : {}),
    ...(issue.creator === 'backstube' ? {} : { own: true as const }),
  };
}

/**
 * Die Antwort aus `decision.chosen`: Keys (bei `multi` in Options-Reihenfolge) als `chosen`, sonst
 * Text als `own`, wenn die Entscheidung ihn nimmt; `undefined`, wenn beides nicht geht.
 */
function answerOf(
  decision: Decision,
  chosen: PropValue,
  info: DoneInfo,
): MigrationEntry['answer'] | undefined {
  const keys = decision.options.map((o) => o.key);
  const isKey = (v: unknown): v is string => typeof v === 'string' && keys.includes(v);
  let picked: Pick<Answer, 'chosen' | 'own'> | undefined;
  if (decision.multi === true) {
    const list = Array.isArray(chosen) ? chosen : [chosen];
    if (list.length > 0 && list.every(isKey))
      picked = { chosen: keys.filter((k) => list.includes(k)) };
  } else if (isKey(chosen)) {
    picked = { chosen };
  }
  if (picked === undefined && decision.own === true && typeof chosen === 'string') {
    if (chosen.trim() !== '') picked = { own: chosen };
  }
  if (picked === undefined) return undefined;
  return {
    ...picked,
    by: info.actor,
    ...(info.reason === undefined ? {} : { reason: info.reason }),
    at: info.at,
    from_commit: info.commit,
  };
}

/**
 * Die Umstellung von `s` nach rueckfragen.md §2.11.6, Issues nach ID. `done` hält je Entscheidung
 * im State `done` den Commit, der sie zuletzt dorthin brachte; fehlt er, bleibt sie eine Aufgabe.
 */
export function planMigration(
  s: BacklogSnapshot,
  done: ReadonlyMap<string, DoneInfo>,
): MigrationPlan {
  const parents = new Set<string>();
  for (const { data } of s.issues.values()) if (data.parent !== undefined) parents.add(data.parent);
  const issues: MigrationEntry[] = [];
  const skipped: MigrationSkip[] = [];
  const dropped: string[] = [];
  for (const id of [...s.issues.keys()].sort(compareCodeUnits)) {
    const { data: issue, body } = s.issues.get(id) as { data: Issue; body: string };
    if (!isMigrationCandidate(issue)) continue;
    const reason = ((): MigrationSkipReason | undefined => {
      if (parents.has(id)) return 'has_children';
      const decision = decisionOf(issue, body);
      if (decision === undefined) return 'no_options';
      const entry: MigrationEntry = {
        id,
        type: 'decision',
        decision,
        state: stateAfter(issue.state),
      };
      if (entry.state === 'done') {
        const chosen = issue.props?.['decision.chosen'];
        if (chosen === undefined) return 'done_without_answer';
        const info = done.get(id);
        if (info === undefined) return 'no_done_commit';
        const props = issue.props ?? {};
        const same =
          sameValue(info.chosen, chosen) &&
          sameValue(info.options, legacyDecisionView(issue.props, body).options) &&
          sameValue(info.multi, props['decision.multi']);
        if (!same) return 'answer_changed_after_done';
        entry.answer = answerOf(decision, chosen, info);
        if (entry.answer === undefined) return 'invalid_answer';
      }
      issues.push(entry);
      if (entry.state !== 'done' && issue.props?.['decision.chosen'] !== undefined)
        dropped.push(id);
      return undefined;
    })();
    if (reason !== undefined) skipped.push({ id, reason });
  }
  return { op: { op: 'backlog.migrate', issues }, skipped, dropped };
}

/**
 * Das Issue nach der Umstellung: Felder des Typs, State, `paused_from: todo` nur bei `on_hold`,
 * ohne `blocked_by` und ohne die aufgeräumten Properties. Gemeinsam für das Anwenden und `verify`.
 */
export function migratedIssue(issue: Issue, entry: MigrationEntry): Issue {
  const { blocked_by: _b, paused_from: _p, props, ...rest } = issue;
  const kept = Object.entries(props ?? {}).filter(([k]) => !CLEANED_PROPS.includes(k));
  let answer: Answer | undefined;
  if (entry.answer !== undefined) {
    const { from_commit: _, ...given } = entry.answer;
    answer = given;
  }
  return {
    ...rest,
    state: entry.state,
    ...(entry.state === 'on_hold' ? { paused_from: 'todo' as const } : {}),
    type: 'decision',
    decision: entry.decision,
    ...(answer === undefined ? {} : { answer }),
    ...(kept.length === 0 ? {} : { props: Object.fromEntries(kept) }),
  };
}

/**
 * Was `op` je Antwort über ihren Done-Commit sagt, als `DoneInfo`; Wahl, Optionen und `multi`
 * nimmt sie aus `s`. Ob sie zur Historie passen, prüft das Apply nicht (es kennt keine), sondern
 * `checkMigration` in `services/decision-history.ts`.
 */
function doneOf(s: BacklogSnapshot, op: OpOf<'backlog.migrate'>): Map<string, DoneInfo> {
  const done = new Map<string, DoneInfo>();
  for (const { id, answer } of op.issues) {
    if (answer === undefined) continue;
    const { from_commit: commit, by: actor, at, reason } = answer;
    const entity = s.issues.get(id);
    const props = entity?.data.props ?? {};
    done.set(id, {
      commit,
      actor,
      at,
      chosen: props['decision.chosen'],
      options: legacyDecisionView(props, entity?.body ?? '').options,
      multi: props['decision.multi'],
      ...(reason === undefined ? {} : { reason }),
    });
  }
  return done;
}

/**
 * `backlog.migrate`, nur für Admins. Die Operation muss genau die Umstellung des Stands sein, mit
 * den Done-Commits, die sie selbst nennt; sonst ist sie veraltet (`precondition`), etwa beim
 * Replay auf einen Stand mit neuen oder inzwischen beantworteten Entscheidungen. Hebt die
 * Formatversion auf 2.
 */
export function backlogMigrate(d: Draft, op: OpOf<'backlog.migrate'>): OpOf<'backlog.migrate'> {
  const { actor } = d.ctx;
  if (!isAdmin(d.config, actor, d.findEntity('user', actor)?.data)) {
    throw violation('policy', m.adminsOnly(actor));
  }
  if (!sameValue(planMigration(d.snapshot, doneOf(d.snapshot, op)).op, op)) {
    throw violation('precondition', m.migrationStale, { hint: m.migrationStaleHint });
  }
  for (const entry of op.issues) d.putIssue(entry.id, migratedIssue(d.issue(entry.id).data, entry));
  if (d.config.version < BACKLOG_FORMAT_VERSION) d.setFormatVersion(BACKLOG_FORMAT_VERSION);
  return op;
}
