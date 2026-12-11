import type { State } from '../core/state.ts';
import type { LoopConfig, WorkflowDef } from './config.ts';
import type { RunStatus } from './db/tables.ts';
import type { Hanging } from './order-end.ts';
import type { LoopSnapshot } from './snapshot.ts';
import type { PhaseStatus, StartPlan } from './workflows.ts';

/**
 * Aktionen des Planers und die IDs der Regeln aus `backstube.md §2.9.3`, die sie planen. Dieselbe
 * ID steht im Journal (`step_events.rule`); `recovery` und `reaper` stammen von der Engine,
 * `runtime` von den Ereignissen einer Runtime (§2.9.2).
 */
export type RuleId =
  | '2.1'
  | '2.2'
  | '2.3'
  | '2.4'
  | '2.5'
  | '2.6'
  | '2.7'
  | '2.8'
  | '2.9'
  | '2.10'
  | '2.11'
  | '2.12'
  | '2.13'
  | '3.1'
  | '3.2'
  | '3.3'
  | '3.4'
  | '3.5'
  | 'recovery'
  | 'reaper'
  | 'doctor'
  | 'runtime';

/**
 * Gründe einer Eskalation (`backstube.md §2.7.4`): Fehlversuche, Review-Rundengrenze und die drei
 * Mechanismen an einer anstehenden Zeile in `failures`.
 */
export type EscalationReason =
  | 'attempts'
  | 'review_rounds'
  | 'integrate_rounds'
  | 'repeated'
  | 'oscillation';

/**
 * Der Stand des Issues, gegen den eine Aktion geplant wurde (Arbeitskopie von `backstube`, nach
 * den Buchungen früherer Aktionen desselben Ticks). Der Executor schreibt nur, wenn das Issue
 * unter dem Write-Lock noch so dasteht; sonst `conflict`, und der nächste Tick bewertet neu.
 */
export type Expect = { state: State; status?: PhaseStatus; attempts: number; round: number };

/**
 * Eine geplante Aktion. `expect` setzt `planTick` für jede Aktion mit Issue aus dem Snapshot. `slot` ist bei Starts die Identität der Session: der Slot, der das Issue
 * hält, bzw. `cfg.reviewer` für Phasen mit `role: reviewer`. Ein Fehlversuch wird genau einmal je
 * Run gebucht, wenn seine Zeile geschlossen wird: `attempts` an `kill`, `close_run`, `book_crash`
 * und `stall` ist der neue Stand von `backstube.attempts`.
 */
export type Action = { rule: RuleId; expect?: Expect } & (
  | {
      kind: 'kill';
      issue: string;
      run: string;
      handle: string;
      runStatus: RunStatus;
      /** Neuer Stand von `backstube.attempts`, wenn der Run gescheitert ist. */
      attempts?: number;
      /** Regel 2.2: `waiting` auf einem Issue, das nicht `blocked` ist; schreibt `backstube.status: failed`. */
      failWaiting?: true;
    }
  | {
      kind: 'close_run';
      issue: string;
      run: string;
      runStatus: RunStatus;
      attempts?: number;
      /** Wie bei `kill`. */
      failWaiting?: true;
    }
  | { kind: 'book_crash'; issue: string; run?: string; attempts: number }
  | {
      kind: 'escalate';
      issue: string;
      reason: EscalationReason;
      /** `attempts`: Fehlversuche; sonst die Runde, die erreicht wäre bzw. gescheitert ist. */
      count: number;
      /** Bei `integrate_rounds`, `repeated` und `oscillation`: Fingerprint der anstehenden Zeile. */
      fingerprint?: string;
      /** Die anstehende Zeile in `failures`, die als eskaliert markiert wird (`backstube.md §2.7.4`). */
      failure?: number;
      /** Auftrag der Meldung `escalated` (`backstube.md §2.3.4`), falls das Issue in einem Umfang liegt. */
      order?: number;
    }
  | {
      kind: 'resume';
      issue: string;
      resetAttempts: boolean;
      resetRound: boolean;
      /** `backstube.status` stand auf `waiting`: derselbe Batch entfernt es (`backstube.md §2.9.3` Punkt 2.5). */
      clearWaiting: boolean;
      /** Die Eskalation mit dieser ID wurde mit `hold` beantwortet: `on_hold` statt fortsetzen (`backstube.md §2.7.4`). */
      hold?: string;
      /**
       * Die Session `handle` des Runs `run` wartet noch live auf die Antwort: Sie bekommt sie, statt
       * neu zu starten (`rueckfragen.md §2.4`).
       */
      answer?: { run: string; handle: string };
    }
  | {
      kind: 'stall';
      issue: string;
      run: string;
      handle: string;
      attempts: number;
      /** Auftrag der Meldung `stalled` (`backstube.md §2.3.4`), falls das Issue in einem Umfang liegt. */
      order?: number;
    }
  | { kind: 'restart'; issue: string; run: string; slot: string; plan: StartPlan }
  /**
   * Regeln 2.1 (`human`: der Mensch hält oder bricht ab), 2.7 (`window`: Live-Fenster abgelaufen)
   * und 2.8 (`restart`: Run einer früheren Instanz, `lost`: Session dieser Instanz tot): Run einer
   * offenen Rückfrage parken (`rueckfragen.md §2.5`), eine lebende Session (`handle`) vorher
   * beenden; `backstube.status` geht auf `waiting`. Kein Fehlversuch.
   */
  | {
      kind: 'park';
      issue: string;
      run: string;
      handle?: string;
      reason: 'human' | 'window' | 'restart' | 'lost';
    }
  | { kind: 'requeue_job'; job: number }
  /** Regel 3.3: Merge-Job im Hintergrund starten (`backstube.md §2.6.3`). */
  | { kind: 'start_job'; job: number; issue: string }
  /** Regel 2.1: laufenden Job eines angehaltenen Issues vor dem Veröffentlichen abbrechen. */
  | { kind: 'abort_job'; job: number; issue: string }
  | {
      kind: 'start_phase';
      issue: string;
      slot: string;
      plan: StartPlan;
      resetAttempts: boolean;
      bumpRound: boolean;
    }
  /**
   * Regel 3.1: `integrate`-Runde für die anstehende Zeile `failure` (`backstube.md §2.6.4`) im Slot
   * des Assignees; `plan` ist der Plan der Phase `integrate`.
   */
  | { kind: 'start_integrate'; issue: string; slot: string; plan: StartPlan; failure: number }
  | { kind: 'enqueue_merge'; issue: string }
  /**
   * Regel 3.1: `split.json` hängt an einem Issue mit `backstube.status: done` (`backstube.md
   * §2.5.5`): Manifest prüfen, Freigabe, dann Phase `merge` bzw. Split-Batch. `workflow` ist der
   * Workflow des Issues; aus ihm liest der Handler das Plan-Gate der teilenden Phase.
   */
  | { kind: 'split'; issue: string; workflow: string }
  /**
   * Regel 3.1/3.2/2.8: die Phase `from` gibt es im Workflow nicht (`backstube.md §2.5.1`); das Issue
   * geht auf die erste Phase `to` zurück, ohne Fehlversuch. Bei Regel 2.8 wird der alte Run `killed`.
   */
  | { kind: 'reset_phase'; issue: string; from: string; to: string; workflow: string; run?: string }
  | {
      kind: 'hold';
      issue: string;
      reason: string;
      /** Bei Regel 2.8 der alte Run; er wird `killed`, sobald der Hold steht. */
      run?: string;
    }
  /**
   * Regel 2.12 (`backstube.md §2.9.3`): ein neues Bündel offener Entscheidungen. `decisions` sind
   * alle offenen, sortiert (der neue Stand von `ask_seen:<issue>`); `notify`: unter den neuen ist
   * eine mit `backstube.asked_by`, die Meldung `question` geht hinaus.
   */
  | {
      kind: 'announce_questions';
      issue: string;
      decisions: string[];
      notify: boolean;
      /** Auftrag der Meldung `question` (`backstube.md §2.3.4`), falls das Issue in einem Umfang liegt. */
      order?: number;
    }
  /** Regel 2.12: das Issue ist nicht mehr `blocked`; `ask_seen:<issue>` fällt weg. */
  | { kind: 'forget_questions'; issue: string }
  | { kind: 'claim'; slot: string; orders: number[]; exclude: string[] }
  /** Regel 2.6 ohne Proposal-Bezug: Abschluss als `backstube`, ohne Session (`backstube.md §2.5.5`). */
  | { kind: 'close_issue'; issue: string }
  /** Regel 2.6 mit Proposal-Bezug: `slot` claimt das Issue und startet die Phase `close` (`plan`). */
  | { kind: 'claim_close'; issue: string; slot: string; plan: StartPlan }
  /**
   * Regel 2.11 (`backstube.md §2.3.3`): Der Auftrag ist fertig; `sprint close`, Bericht über
   * `scope` (alle Issues des Umfangs), Auftrag `done`, Meldung `done`.
   */
  | { kind: 'finish_order'; order: number; scope: string[] }
  /**
   * Regel 2.11: Der Auftrag hängt; er geht auf `stuck`, `stuck_seen:<order>` auf `seen` (die IDs
   * der hängenden Menge), und bei `notify` geht die Meldung `stuck` hinaus (etwas hängt neu).
   */
  | { kind: 'order_stuck'; order: number; hanging: Hanging[]; seen: string[]; notify: boolean }
  /** Regel 2.11: Ein Auftrag auf `stuck` hängt nicht mehr und geht auf `active` zurück. */
  | { kind: 'order_active'; order: number }
  /**
   * Regel 3.5 (`backstube.md §2.10.3`): Triage-Session für ein Bündel offener Fragen. `issue` ist
   * die älteste, `questions` sind alle, älteste zuerst; `askedBy` fehlt bei einer Frage ohne
   * `backstube.asked_by`.
   */
  | { kind: 'start_triage'; issue: string; questions: string[]; askedBy?: string }
  /**
   * Regeln 2.1, 2.7, 2.8 und 2.13: Triage-Run schließen, eine lebende Session (`handle`) vorher
   * beenden. `issue` ist die erste Frage des Runs, `attempts` der neue Stand von
   * `triage_attempts:<issue>`; 0 entfernt den Schlüssel.
   */
  | {
      kind: 'end_triage';
      issue: string;
      run: string;
      handle?: string;
      runStatus: RunStatus;
      attempts: number;
    }
  /**
   * Regel 2.13: nach `attempts` Fehlversuchen gehen die offenen Fragen des Bündels unverändert an
   * den Menschen (Assignee `human`, `backstube.route: escalated`, Kommentar; der Typ bleibt).
   */
  | { kind: 'escalate_triage'; issue: string; questions: string[]; attempts: number }
  /**
   * Regel 2.13: Eine offene Frage eines Workers, die keine Triage nimmt: Ihr Arbeits-Issue ist
   * erledigt (`cancelled`), oder sie steht bei einer Identität, die nicht die Triage ist (`human`).
   */
  | { kind: 'orphan_question'; issue: string; to: 'human' | 'cancelled' }
  /** Regel 2.13: Die Frage steht nicht mehr offen an der Triage; `triage_attempts:<issue>` fällt weg. */
  | { kind: 'forget_triage'; issue: string }
  /** Regel 2.10: Der Mensch hat eine Antwort der Triage wieder geöffnet (`backstube.md §2.10.3`). */
  | { kind: 'veto'; issue: string; askedBy?: string }
);

export type PlanContext = {
  now: Date;
  cfg: LoopConfig;
  workflows: Map<string, WorkflowDef>;
  /** Was frühere Regeln dieses Ticks geplant haben, in Reihenfolge. */
  planned: readonly Action[];
  /** Issues, für die eine frühere Regel schon eine Aktion geplant hat. */
  touched: ReadonlySet<string>;
};

/** Eine Regel: rein, synchron, ohne I/O. Sie überspringt Issues aus `touched`. */
export type Rule = (s: LoopSnapshot, p: PlanContext) => Action[];
