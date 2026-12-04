/**
 * Ende eines Auftrags nach `backstube.md §2.3.3`: fertig, hängt oder läuft. Rein, ohne I/O; Regel
 * 2.11 (§2.9.3) plant daraus Abschluss und Meldung.
 */
import type { Issue } from '../core/schemas.ts';
import { heldAtAllowlist } from './allowlist-hold.ts';
import { attentionOf } from './attention.ts';
import type { LoopConfig } from './config.ts';
import type { MergeJobRow, OrderRow } from './db/tables.ts';
import type { AttentionKind, OrderKind } from './read-model-types.ts';
import { eligible } from './rules/merge-queues.ts';
import { hasSession, roles } from './rules/shared.ts';
import type { LoopSnapshot } from './snapshot.ts';
import { backstubeView, resolveWorkflows } from './workflows.ts';

export type HangKind = Exclude<AttentionKind, 'stalled'> | 'skip' | 'assigned' | 'waiting';

/** Ein hängendes Issue; `reason` ist ein fester englischer Datentext wie bei `attention`. */
/**
 * Ein hängendes Issue: `reason` ist ein fester englischer Datentext (`backstube.md §2.14`), `on`
 * nennt, worauf es wartet (Entscheidung, Assignee, Ziele), damit eine Meldung den Grund in ihrer
 * Sprache sagen kann.
 */
export type Hanging = {
  issue: string;
  title: string;
  kind: HangKind;
  reason: string;
  on: readonly string[];
};

export type OrderEnd =
  | { kind: 'finished' }
  | { kind: 'stuck'; hanging: Hanging[] }
  | { kind: 'running' };

const SETTLED = ['done', 'cancelled', 'rejected'];

const settled = (issue: Issue): boolean => SETTLED.includes(issue.state);

/**
 * Fertig, hängt oder läuft der Auftrag `order`? `touched` sind Issues, für die eine frühere Regel
 * dieses Ticks schon eine Aktion geplant hat: Sie bewegen sich, der Auftrag läuft. Ein Merge-Job
 * zählt nur, solange die Queue ihn starten würde (`eligible`); einer hinter einem angehaltenen
 * Issue wartet auf den Menschen.
 */
export function orderEnd(
  s: LoopSnapshot,
  cfg: LoopConfig,
  touched: ReadonlySet<string>,
  order: number,
): OrderEnd {
  const scope = s.orderIssues.get(order) ?? [];
  const busy = (id: string) =>
    touched.has(id) ||
    hasSession(s, id) ||
    s.mergeJobs.some(
      (j) =>
        j.issue_id === id && (j.status === 'running' || (j.status === 'pending' && eligible(s, j))),
    );
  if (scope.some(busy)) return { kind: 'running' };

  const open = scope.map((id) => s.issues.get(id)).filter((i): i is Issue => !!i && !settled(i));
  if (open.length === 0) return { kind: 'finished' };

  const all = new Map([...s.blockers, ...s.issues]);
  const own = new Set([...roles(cfg), 'backstube']);
  const workflows = resolveWorkflows(cfg);
  const allowlist = (issue: Issue) => heldAtAllowlist(s, issue, { cfg, workflows });
  const hanging = new Map<string, Hanging>();
  // Wer nur wartet: auf Ziele aus `depends_on` und `blocked_by`, auf offene Teile eines Splits
  // oder auf einen angehaltenen Vorfahren.
  const waiting = new Map<string, Issue[]>();
  for (const issue of open) {
    const id = issue.id as string;
    const direct = directReason(issue, all, own, allowlist(issue));
    if (direct !== undefined) {
      hanging.set(id, direct);
      continue;
    }
    const targets = [
      ...waitsOn(issue, all),
      ...(s.parts.get(id) ?? []).filter((p) => !settled(p)),
      ...haltedAncestors(issue, all),
    ];
    if (targets.length > 0) waiting.set(id, targets);
  }

  // Größter Fixpunkt: Erst gilt jeder Wartende als hängend, dann fällt heraus, wer auf etwas
  // wartet, das sich bewegen kann. So hängt auch ein Zyklus, in dem keiner weiterkommt.
  const inScope = new Set(scope);
  const ordered = new Set([...s.orderIssues.values()].flat());
  const stalls = (target: Issue): boolean => {
    const id = target.id as string;
    if (inScope.has(id)) return hanging.has(id) || waiting.has(id);
    if (directReason(target, all, own, allowlist(target)) !== undefined) return true;
    return !ordered.has(id) && !own.has(target.assignee ?? '');
  };
  let changed = true;
  while (changed) {
    changed = false;
    for (const [id, targets] of waiting) {
      if (targets.every(stalls)) continue;
      waiting.delete(id);
      changed = true;
    }
  }
  for (const issue of open) {
    const id = issue.id as string;
    const targets = waiting.get(id);
    if (targets === undefined) continue;
    const ids = [...new Set(targets.map((t) => t.id as string))];
    hanging.set(id, {
      issue: id,
      title: issue.title,
      kind: 'waiting',
      reason: `Waiting for ${ids.join(', ')}`,
      on: ids,
    });
  }

  if (hanging.size < open.length) return { kind: 'running' };
  return { kind: 'stuck', hanging: open.map((i) => hanging.get(i.id as string) as Hanging) };
}

/** Vorfahren auf `on_hold` oder `blocked`: Unter ihnen ist nichts bereit (`backe.md §2.22`). */
function haltedAncestors(issue: Issue, all: Map<string, Issue>): Issue[] {
  const out: Issue[] = [];
  const seen = new Set<string>();
  let parent = issue.parent === undefined ? undefined : all.get(issue.parent);
  while (parent !== undefined && !seen.has(parent.id as string)) {
    seen.add(parent.id as string);
    if (parent.state === 'on_hold' || parent.state === 'blocked') out.push(parent);
    parent = parent.parent === undefined ? undefined : all.get(parent.parent);
  }
  return out;
}

/** Der erste Grund, aus dem ein Issue selbst auf den Menschen wartet oder ihm gehört. */
function directReason(
  issue: Issue,
  all: Map<string, Issue>,
  own: ReadonlySet<string>,
  allowlist: readonly string[] | undefined,
): Hanging | undefined {
  const id = issue.id as string;
  const title = issue.title;
  // `stalled` mit Restbudget startet Regel 3.1 neu; ohne Restbudget ist das Issue eskaliert.
  const attention = attentionOf(issue, all, allowlist);
  const first = attention.find((a) => a.kind !== 'stalled');
  if (first?.kind === 'allowlist') {
    return { issue: id, title, kind: 'allowlist', reason: first.reason, on: first.commands ?? [] };
  }
  if (first !== undefined) {
    // Alle offenen Entscheidungen derselben Art: Keine soll in `stuck` nur als »zugewiesen« stehen.
    const same = attention.filter((a) => a.kind === first.kind && a.decision !== undefined);
    const on = same.map((a) => a.decision as string);
    const reason = same.length === 0 ? first.reason : same.map((a) => a.reason).join('; ');
    return { issue: id, title, kind: first.kind as HangKind, reason, on };
  }
  if (backstubeView(issue).skip) {
    return { issue: id, title, kind: 'skip', reason: 'Skipped by backstube.skip', on: [] };
  }
  if (issue.assignee !== undefined && !own.has(issue.assignee)) {
    const reason = `Assigned to ${issue.assignee}`;
    return { issue: id, title, kind: 'assigned', reason, on: [issue.assignee] };
  }
  return undefined;
}

/** Offene Ziele aus `depends_on` und `blocked_by` (ohne Entscheidungen), soweit bekannt. */
function waitsOn(issue: Issue, all: Map<string, Issue>): Issue[] {
  const ids = [...(issue.depends_on ?? []), ...(issue.blocked_by ?? [])];
  return [...new Set(ids)]
    .map((id) => all.get(id))
    .filter((t): t is Issue => !!t && !settled(t) && t.props?.kind !== 'decision');
}

/** Die zuletzt gesehene hängende Menge (`kv` `stuck_seen:<order>`): die sortierten IDs. */
export function hangingIds(hanging: readonly Hanging[]): string[] {
  return [...new Set(hanging.map((h) => h.issue))].sort();
}

/**
 * Gründe, die schon eine eigene Meldung hatten (`question`, `escalated`, `backstube.md §2.3.4`):
 * Ein Issue, das nur darauf wartet, macht `stuck` nicht neu meldenswert.
 */
const ANNOUNCED: readonly HangKind[] = ['decision', 'escalated'];

/**
 * Die Entscheidungen, auf die ein hängendes Issue wartet: Sie stehen in dessen Grund, nicht als
 * eigene Zeile, und machen `stuck` nicht neu meldenswert (`backstube.md §2.3.3`).
 */
export function namedDecisions(hanging: readonly Hanging[]): Set<string> {
  return new Set(hanging.filter((h) => ANNOUNCED.includes(h.kind)).flatMap((h) => h.on));
}

/** Meldet `stuck`, wenn ein Issue neu hängt, dessen Grund keine andere Meldung schon nannte. */
export function stuckNews(hanging: readonly Hanging[], seen: readonly string[]): boolean {
  const known = new Set(seen);
  const named = namedDecisions(hanging);
  return hanging.some(
    (h) => !known.has(h.issue) && !named.has(h.issue) && !ANNOUNCED.includes(h.kind),
  );
}

/** Bericht zum Abschluss eines Auftrags (`backstube.md §2.3.3`); JSON-Keys in snake_case. */
export type OrderReport = {
  order: number;
  kind: OrderKind;
  ref: string;
  repos: { repo: string; issues: { issue: string; title: string; commit: string }[] }[];
  without_commit: { issue: string; title: string }[];
  dropped: { issue: string; title: string; state: 'cancelled' | 'rejected' }[];
  questions: number;
  /** Davon von der Triage entschieden (`answered`, `invalid`) und ohne Veto: Sie erreichten den Menschen nicht. */
  triaged: number;
  predecided: number;
  duration_s: number;
  sprint_closed: boolean;
};

/** Entscheidung oder Frage an die Triage (`backstube.md §2.10.3`): keine Arbeit, sondern Rückfrage. */
export function isAsked(issue: Issue): boolean {
  return issue.props?.kind === 'decision' || issue.props?.kind === 'question';
}

/**
 * Der Bericht aus dem Umfang: je Repo die erledigten Issues mit dem `new_sha` ihres jüngsten
 * gemergten Jobs, erledigte ohne Commit und abgebrochene gesondert. Entscheidungen und Fragen an
 * die Triage erscheinen nicht als Issues; `questions` zählt die Rückfragen (`backstube.asked_by`
 * auf ein Issue im Umfang).
 */
export function buildOrderReport(i: {
  order: OrderRow;
  scope: readonly Issue[];
  questions: readonly Issue[];
  jobs: readonly MergeJobRow[];
  sprintClosed: boolean;
  now: Date;
}): OrderReport {
  const byId = (a: { issue: string }, b: { issue: string }) => a.issue.localeCompare(b.issue);
  const work = i.scope.filter((x) => !isAsked(x));
  const ids = new Set(i.scope.map((x) => x.id as string));
  const asked = i.questions.filter((q) => ids.has(String(q.props?.['backstube.asked_by'])));
  const repos = new Map<string, { issue: string; title: string; commit: string }[]>();
  const without: OrderReport['without_commit'] = [];
  const dropped: OrderReport['dropped'] = [];
  for (const issue of work) {
    const id = issue.id as string;
    if (issue.state === 'cancelled' || issue.state === 'rejected') {
      dropped.push({ issue: id, title: issue.title, state: issue.state });
      continue;
    }
    if (issue.state !== 'done') continue;
    const job = i.jobs
      .filter(
        (j) =>
          j.issue_id === id &&
          (j.kind === 'issue' || j.kind === 'docs') &&
          j.status === 'merged' &&
          j.new_sha,
      )
      .sort((a, b) => a.id - b.id)
      .at(-1);
    if (job === undefined) {
      without.push({ issue: id, title: issue.title });
      continue;
    }
    const list = repos.get(job.repo) ?? [];
    list.push({ issue: id, title: issue.title, commit: job.new_sha as string });
    repos.set(job.repo, list);
  }
  return {
    order: i.order.id,
    kind: i.order.kind,
    ref: i.order.ref,
    repos: [...repos]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([repo, issues]) => ({ repo, issues: issues.sort(byId) })),
    without_commit: without.sort(byId),
    dropped: dropped.sort(byId),
    questions: asked.length,
    triaged: asked.filter(settledByTriage).length,
    predecided: work.reduce((n, x) => n + predecidedOf(x), 0),
    duration_s: Math.max(0, Math.floor((i.now.getTime() - Date.parse(i.order.created_at)) / 1000)),
    sprint_closed: i.sprintClosed,
  };
}

/** `backstube.predecided` als ganze Zahl ≥ 0; fehlt es oder ist es keine, zählt es 0. */
/** Eine Frage, die die Triage beantwortet oder verworfen hat, ohne Veto (`backstube.md §2.10.3`). */
function settledByTriage(q: Issue): boolean {
  const route = q.props?.['backstube.route'];
  return (route === 'answered' || route === 'invalid') && q.props?.['backstube.vetoed'] !== true;
}

function predecidedOf(issue: Issue): number {
  const v = issue.props?.['backstube.predecided'];
  return typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : 0;
}
