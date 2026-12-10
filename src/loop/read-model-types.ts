/**
 * Reine Typen des Lesemodells (`backstube.md §2.14`), ohne Imports: `web/` importiert sie unter
 * einer DOM-only-tsconfig, `src/loop/read-model.ts` re-exportiert sie.
 */

export type RunStatus = 'running' | 'done' | 'failed' | 'waiting' | 'parked' | 'stalled' | 'killed';
export type StepStatus = 'started' | 'succeeded' | 'failed' | 'skipped';
export type MergeJobKind = 'issue' | 'docs' | 'sprint' | 'revert';
export type MergeJobStatus =
  | 'pending'
  | 'running'
  | 'merged'
  | 'conflict'
  | 'verify_failed'
  | 'push_rejected';
export type FailureKind = 'conflict' | 'verify_failed';
export type OrderKind = 'sprint' | 'issue' | 'project';
export type OrderState = 'active' | 'stuck' | 'done' | 'stopped';

export type AttentionKind = 'escalated' | 'stalled' | 'decision' | 'on_hold' | 'allowlist';

/**
 * Warum die Backstube ein Repo selbst angehalten hat (`backstube.md §2.6.3`, »Roter Ziel-Branch«):
 * `verify` scheitert auf dem Ziel-Branch `target` beim Commit `sha`, ohne die Arbeit eines Issues;
 * `log` ist die Datei mit der Ausgabe.
 */
export type PausedReason = { kind: 'verify_base'; target: string; sha: string; log: string };

/**
 * Warum die Backstube alles angehalten hat (`backstube.md §2.6.5`, Bremse bei systemischen
 * Harness-Fehlern): die Sessions `runs` des Harness `harness` endeten in Folge ohne abgeschlossenen
 * Turn.
 */
export type HarnessPause = { harness: string; runs: string[] };

export type LoopState = {
  instance: { running: boolean; host: string | null; pid: number | null; last_tick: string | null };
  /** `harness` nur, solange die Bremse bei systemischen Harness-Fehlern alles angehalten hat. */
  paused: { all: boolean; repos: string[]; harness?: HarnessPause };
  orders: {
    id: number;
    kind: OrderKind;
    ref: string;
    state: OrderState;
    open: number;
    done: number;
    /** Umfang des Auftrags: alle seine Issues, auch erledigte, sortiert. */
    issues: string[];
  }[];
  /**
   * Die offene Schicht, sonst die jüngste (oder die per ID gewählte); ohne jede Schicht fehlt das
   * Feld (`backstube.md §2.9.1`, §2.14). `issues` sind ihre Mitglieder nach `seen_at`.
   */
  shift?: {
    id: string;
    started_at: string;
    ended_at?: string;
    issues: { id: string; seen_at: string; settled_at?: string }[];
  };
  /**
   * Die 50 neuesten Schichten, neueste zuerst, dazu hinten die per ID gewählte, wenn sie älter ist;
   * `orders` sind die Aufträge, deren Laufzeit die Schicht schneidet.
   */
  shifts: {
    id: string;
    started_at: string;
    ended_at?: string;
    issues: number;
    orders: number[];
  }[];
  /** Phasennamen je aufgelöstem Workflow (eingebaut und konfiguriert), in Reihenfolge. */
  workflows: Record<string, string[]>;
  /**
   * Je Workflow mit Phase `merge` die Phase, zu der `integrate` führt (`integrateTarget` in
   * `workflows.ts`); ein Workflow ohne `merge` fehlt.
   */
  integrate_targets: Record<string, string>;
  /**
   * Je Issue in `scope` und Mitglied von `shift`, dessen `integrate` ein Konflikt beim frischen
   * Stand auslöste, die Phase, in die es zurückführt (`kv` `integrate_return:<issue>`,
   * `backstube.md §2.6.1`); sie gilt für dieses Issue vor `integrate_targets`.
   */
  integrate_returns: Record<string, string>;
  /**
   * Workflow je Issue in `scope`, aufgelöst wie in der Engine (Issue, Proposal-Bezug, Auftrag,
   * Host-Config); ein Issue, dessen Workflow nicht in `workflows` steht, fehlt.
   */
  issue_workflows: Record<string, string>;
  /** Rundengrenzen aus der Host-Config (`limits`). */
  limits: { review_rounds: number; integrate_rounds: number };
  scope: string[];
  slots: {
    handle: string;
    role: 'slot' | 'reviewer' | 'triage';
    issue?: string;
    phase?: string;
    run?: string;
  }[];
  runs: {
    id: string;
    issue: string;
    phase: string;
    slot: string;
    harness: string | null;
    status: RunStatus;
    started_at: string;
    heartbeat_at: string;
    ended_at?: string;
    /**
     * Ende des Live-Fensters einer offenen Rückfrage (`rueckfragen.md §2.4`): `asking_since` plus
     * `questions.live_wait_min`; nur, solange der Run fragt.
     */
    asking_until?: string;
    /** Der geparkte Run, den dieser fortsetzt (`rueckfragen.md §2.5`). */
    resumed_from?: string;
  }[];
  /**
   * Alle Merge-Jobs der Issues in `scope` und der Mitglieder von `shift`, auch beendete, nach ID
   * (`backstube.md §2.14`).
   */
  merges: {
    id: number;
    issue: string;
    kind: MergeJobKind;
    repo: string;
    target: string;
    status: MergeJobStatus;
    step?: string;
    started_at?: string;
    new_sha?: string;
    created_at: string;
    updated_at: string;
  }[];
  rounds: {
    issue: string;
    round: number;
    kind: FailureKind;
    fingerprint: string;
    feedback?: string;
    /** Der Merge-Job, dessen gescheiterter Versuch die Runde auslöste; fehlt beim frischen Stand. */
    merge_job?: number;
    created_at: string;
  }[];
  queues: {
    repo: string;
    target: string;
    paused: boolean;
    /** Nur bei einer Pause, die die Backstube selbst gesetzt hat. */
    paused_reason?: PausedReason;
    running?: {
      issue: string;
      kind: MergeJobKind;
      step: string | null;
      base_sha: string | null;
      started_at: string | null;
      verify_started_at?: string;
    };
    pending: { id: number; issue: string; kind: MergeJobKind }[];
    last_merge?: { issue: string; new_sha: string; updated_at: string };
  }[];
  /**
   * `decision`: die offene Entscheidung aus `blocked_by`, auf die das Issue wartet; `commands`: bei
   * `allowlist` die abgelehnten Anfragen (`backstube.md §2.11.2`).
   */
  attention: {
    issue: string;
    kind: AttentionKind;
    reason: string;
    decision?: string;
    /** Titel der Entscheidung aus `decision`, damit CLI und UI die Frage ohne Nachschlagen nennen. */
    decision_title?: string;
    commands?: string[];
  }[];
  /**
   * »Von der Triage entschieden« (`ui.md §2.18`), aus `triagedQuestions` in `src/core/decision.ts`:
   * `chosen` ist die Option der Antwort (bei `decision.multi` die Liste), `chosen_title` ihr Titel
   * bzw. ihre Titel, `asked_by` das fragende Arbeits-Issue.
   */
  triaged: {
    id: string;
    title: string;
    route: 'answered' | 'invalid';
    chosen?: string | string[];
    chosen_title?: string | string[];
    /** Die eigene Antwort der Triage statt einer Option. */
    own?: string;
    asked_by?: string;
    created: string;
  }[];
};

/** Ein Journal-Eintrag für `loop log`: `payload` geparst, alle Keys snake_case. */
export type JournalEvent = {
  id: number;
  tick: number;
  issue: string | null;
  run: string | null;
  action: string;
  rule: string;
  status: StepStatus;
  payload: unknown;
  created_at: string;
};
