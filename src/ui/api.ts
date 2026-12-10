/**
 * Form der JSON-Antworten von `backe ui` (ui.md): reine Typen, die auch das Web-Bundle importiert.
 * Darum nur `import type`, nichts mit Laufzeit.
 */
import type { BacklogConfig, EntityKind, Issue, Project, Repo, Sprint } from '../core/schemas.ts';
import type { State } from '../core/state.ts';
import type { JournalEvent, LoopState } from '../loop/read-model-types.ts';

/** Ein Eintrag der Backlog-Liste. */
export type BacklogEntryJson = {
  name: string;
  current: boolean;
  can_write: boolean;
  user: string | null;
  /** `id_prefix` aus der Backlog-Config; `null` ohne Arbeitskopie oder lesbare Config. */
  prefix: string | null;
};
export type BacklogsJson = { backlogs: BacklogEntryJson[]; lang: 'en' | 'de' };

export type IssueJson = Issue;
export type IssueRefJson = { id: string; state: State; title: string; assignee?: string };
export type CommentJson = {
  file: string;
  author: string;
  created: string;
  kind?: 'transition';
  from?: State;
  to?: State;
  body: string;
};
/** `issue show --comments all --format json`; leere Listen und leerer Body fehlen. */
export type IssueDetailJson = Omit<IssueJson, 'depends_on'> & {
  depends_on?: (IssueRefJson | { id: string; missing: true })[];
  body?: string;
  parents?: IssueRefJson[];
  dependents?: IssueRefJson[];
  children?: IssueRefJson[];
  progress?: { settled: number; total: number };
  comments_count: number;
  last_reason?: CommentJson;
  comments?: CommentJson[];
  notices?: { code: string; message: string; ids: string[] }[];
};
/** `attach list <id> --format json`; `not_loaded` bei LFS-Pointern ohne geladene Bytes. */
export type AttachmentListJson = {
  name: string;
  file?: string;
  url?: string;
  size?: number;
  not_loaded?: true;
}[];
/** Beschreibung (`body`) wie bei `sprint show --format json`: fehlt, wenn leer. */
export type ProjectJson = { path: string; body?: string } & Project;
export type SprintJson = { slug: string; body?: string } & Sprint;
/** `path`: der gebundene Pfad auf diesem Host, nur mit Schreibrecht und wenn es ihn gibt (repos.md §2.10). */
export type RepoJson = { name: string; path?: string; body?: string } & Repo;

/** Wie `user show --json` ohne `body`; leere Listen fehlen. */
export type UserJson = {
  handle: string;
  name: string;
  kind: 'human' | 'agent';
  operator?: string;
  admin: boolean;
  fingerprints?: string[];
  revoked?: { fingerprint: string; revoked: string }[];
};

export type ProblemJson = { path: string; message: string; kind?: EntityKind; key?: string };

/** Gesamtzustand eines Backlogs für `GET /state`. */
export type StateJson = {
  rev: number;
  head: string;
  context: Record<string, unknown>;
  config: Omit<BacklogConfig, '$schema'>;
  issues: IssueJson[];
  projects: ProjectJson[];
  sprints: SprintJson[];
  repos: RepoJson[];
  users: UserJson[];
  problems: ProblemJson[];
  /** JSON von `sync status`; `null` ohne eigene Arbeitskopie. */
  sync: Record<string, unknown> | null;
};

/**
 * Änderung zwischen zwei Ständen (ui.md §2.4.2): Entitäten in derselben Form wie in `StateJson`,
 * `remove` als Keys, `problems` als ganze Liste, wenn sie sich ändert.
 */
export type PatchJson = {
  rev: number;
  head: string;
  upsert: {
    issues?: IssueJson[];
    projects?: ProjectJson[];
    sprints?: SprintJson[];
    repos?: RepoJson[];
    users?: UserJson[];
    config?: StateJson['config'];
  };
  remove: {
    issues?: string[];
    projects?: string[];
    sprints?: string[];
    repos?: string[];
    users?: string[];
  };
  /** Issues mit geänderten Kommentaren oder Anhängen. */
  touched?: string[];
  /** Issue → Handles (`Backe-Actor`) der Commits, die es in diesem Patch geändert haben; fehlt, wenn leer. */
  actors?: Record<string, string[]>;
  problems?: ProblemJson[];
};

export type HelloJson = { rev: number; head: string };

/** Ein Ereignis des Event-Streams (ui.md §2.4.3); `sync` trägt das JSON von `sync status`. */
export type ServerEvent =
  | { event: 'hello'; data: HelloJson }
  | { event: 'patch'; data: PatchJson }
  | { event: 'sync'; data: Record<string, unknown> }
  | { event: 'loop'; data: LoopJson }
  | { event: 'loop_journal'; data: LoopJournalJson }
  | { event: 'reset'; data: Record<string, never> };

/** Fehlerantwort, dieselbe Form wie `errorJson` der CLI. */
export type ErrorJson = {
  error: { code: string; message: string; hint?: string; details?: unknown };
};

export type NoticeJson = { code?: string; message: string; ids?: string[] };
/** `outcomeJson` eines Writes; `commit` ist `null`, wenn sich nichts änderte. */
export type WriteResultJson = {
  commit: string | null;
  op?: string;
  ops?: string[];
  id: string;
  notices?: NoticeJson[];
  warnings?: string[];
};
/** `batchJson`: ein Commit für alle Operationen; `ops` zählt sie, `refs` löst Platzhalter auf. */
export type BatchResultJson = {
  commit: string | null;
  refs: Record<string, string>;
  ops: number;
  notices?: NoticeJson[];
  warnings?: string[];
};
/** `repoLocateJson`: die Bindung eines Project-Repos; `url` und `canonical` nur mit Remote. */
export type RepoLocateJson = {
  name: string;
  url?: string;
  canonical?: string;
  default_ref?: string;
  path: string;
};

/** Ein Befund von `repo check`. */
export type RepoFindingJson = {
  level: 'error' | 'warning' | 'info';
  kind: 'local' | 'ref' | 'network' | 'github';
  message: string;
};
/** `repoCheckJson`: je Repo Befunde und GitHub-Stand; `notices` nur, wenn es welche gibt. */
export type RepoCheckJson = {
  repos: {
    name: string;
    url: string;
    canonical?: string;
    findings: RepoFindingJson[];
    github?: { visibility: string; archived: boolean };
    cached?: string;
  }[];
  notices?: NoticeJson[];
};
/**
 * `syncResult` (`sync_now`, `src/tools/sync.ts`): `conflicts` sind die IDs der neu abgelegten
 * Konflikt-Einträge, `pushed` ist der Hash des gepushten Commits oder `null` ohne Push, `skipped`
 * kommt nur ohne Git-Remote. `notices` fehlt, wenn es keine gibt (`nonEmpty`).
 */
export type SyncResultJson = {
  fetched: number;
  replayed: number;
  conflicts: string[];
  pushed: string | null;
  rounds: number;
  skipped?: 'no_remote';
  notices?: NoticeJson[];
};
/** Ergebnis von `user_create_agent`. */
export type CreateAgentJson = { handle: string; key_path: string; commit: string | null };

/** Argumente der Tools, die das Frontend aufruft; jeder Key ist ein Parameter des Katalogs (`src/ui/tool-args.test.ts`). */
export type ToolArgs = {
  issue_create: {
    title: string;
    body?: string;
    state?: string;
    projects?: string[];
    sprints?: string[];
    repos?: string[];
    assignee?: string;
    depends_on?: string[];
    parent?: string;
    props?: Record<string, unknown>;
  };
  issue_update: {
    id: string;
    title?: string;
    body?: string;
    add_projects?: string[];
    rm_projects?: string[];
    add_sprints?: string[];
    rm_sprints?: string[];
    add_deps?: string[];
    rm_deps?: string[];
    parent?: string | null;
    assignee?: string | null;
    props?: Record<string, unknown>;
  };
  issue_move: { id: string; to: string; reason?: string; blocked_by?: string[]; force?: boolean };
  issue_resume: { id: string; reason?: string };
  issue_reopen: { id: string; to?: string; reason?: string };
  issue_decide: { id: string; chosen?: string | string[]; own?: string; reason?: string };
  issue_rank: {
    id: string;
    top?: boolean;
    bottom?: boolean;
    before?: string;
    after?: string;
    value?: number;
  };
  issue_claim: { id: string };
  issue_delete: { id: string; force?: boolean; children?: 'orphan' | 'recursive' };
  comment_add: { id: string; body: string };
  comment_edit: { id: string; comment: string; body: string };
  comment_delete: { id: string; comment: string };
  attachment_rm: { id: string; name: string };
  repo_locate: { name: string };
  project_create: { path: string; title?: string; lead?: string; body?: string };
  project_mv: { from: string; to: string };
  project_rm: { path: string; reassign?: string; detach?: boolean };
  sprint_create: { slug: string; title?: string; start?: string; end?: string; body?: string };
  sprint_update: {
    slug: string;
    title?: string;
    start?: string | null;
    end?: string | null;
    body?: string;
  };
  sprint_close: { slug: string; carry_over?: string };
  repo_add: {
    path?: string;
    name?: string;
    url?: string;
    ref?: string;
    description?: string;
    force?: boolean;
  };
  repo_rm: { name: string };
  repo_check: { names?: string[]; remote?: boolean; fresh?: boolean };
  user_add: { handle: string; key: string; name?: string; agent?: boolean; operator?: string };
  user_create_agent: { handle: string; name?: string };
  user_revoke_key: { handle: string; fingerprint: string };
  user_rm: { handle: string };
  loop_pause: { repo?: string };
  loop_resume: { repo?: string };
  sync_now: Record<string, never>;
  /** Operationen im Format von backe.md §2.16.6, etwa `{ op: 'issue.rank', id, from, bottom: true }`. */
  batch: { ops: Record<string, unknown>[] };
};
export type UiToolName = keyof ToolArgs;
/** Tools mit eigener Antwort; alle übrigen antworten mit `WriteResultJson`. */
type SpecialToolResults = {
  repo_locate: RepoLocateJson;
  batch: BatchResultJson;
  repo_check: RepoCheckJson;
  sync_now: SyncResultJson;
  user_create_agent: CreateAgentJson;
  loop_pause: LoopPausedJson;
  loop_resume: LoopPausedJson;
};
export type ToolResults = {
  [K in UiToolName]: K extends keyof SpecialToolResults ? SpecialToolResults[K] : WriteResultJson;
};

/** `backe loop status --format json` (backstube.md §2.14). */
export type LoopJson = LoopState;
/**
 * Ereignis `loop_journal` (ui.md §2.4.3): neue Journal-Einträge seit dem letzten, älteste zuerst.
 * `restart` nach einer ersetzten `state.db`: `entries` stammen aus der neuen Datei, die alten gelten
 * nicht mehr.
 */
export type LoopJournalJson = { entries: JournalEvent[]; restart?: true };
/** `backe loop log --format json`: neueste zuerst; `next_before` nur, wenn es ältere Einträge gibt. */
export type LoopJournalPageJson = { events: JournalEvent[]; next_before?: number };
/** Ergebnis von `loop_pause` und `loop_resume`, ohne `commit` (ui.md §2.3.2). */
export type LoopPausedJson = { paused: { all: boolean; repos: string[] } };
