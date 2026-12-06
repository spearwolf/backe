/**
 * Vorschau eines Auftrags (`backstube.md §2.3.1`): die offenen Issues im Umfang des Auftrags mit
 * Workflow, Herkunft, Repo, Abhängigkeiten und jedem Hindernis, das sie anhalten würde. Rein: den
 * Stand liefert der Aufrufer. Ein Hindernis ist kein Fehler; das Issue geht beim Dispatch auf
 * `on_hold`, der Rest läuft.
 */
import type { ResolvedContext } from '../context/resolve.ts';
import { BackeError } from '../core/errors.ts';
import { parseRepoRef } from '../core/names.ts';
import type { Issue } from '../core/schemas.ts';
import { isSettled, type State } from '../core/state.ts';
import { listIssuesIn } from '../services/issue-list.ts';
import { pickNext } from '../services/next.ts';
import type { BacklogSnapshot } from '../store/snapshot.ts';
import type { LoopConfig, WorkflowDef } from './config.ts';
import type { OrderRow } from './db/tables.ts';
import { backstubeView, mainRepoRef } from './issue-view.ts';
import type { OrderTarget } from './orders.ts';
import { repoOf, roles } from './rules/shared.ts';
import { type LoopSnapshot, orderScope } from './snapshot.ts';
import {
  type HoldReason,
  pickWorkflow,
  resolveStart,
  resolveWorkflows,
  type StartPlan,
} from './workflows.ts';

/**
 * Warum der Claim ein offenes Issue heute auslässt (`rules/claim.ts`): es steht auf Phase `close`,
 * oder die Notbremse pausiert sein Repo. Anders als ein Hindernis kein Hold; das Issue bleibt, wie
 * es ist.
 */
export type NotReady = { code: 'phase_close' | 'repo_paused'; detail: Record<string, string> };

export type PreviewItem = {
  id: string;
  title: string;
  state: State;
  /** Würde `backe next` das Issue liefern, wenn es an der Reihe ist (Abhängigkeiten erfüllt)? */
  ready: boolean;
  workflow: string;
  workflow_source: StartPlan['workflowSource'];
  /** Haupt-Repo, roh (`name` oder `name@ref`). */
  repo?: string;
  /** Gesetzt, wenn `repo` nicht am Issue steht, sondern das Repo des Kontexts ist (`contextRepo`). */
  repo_source?: 'context';
  depends_on: string[];
  obstacle?: HoldReason;
  /** Gesetzt, wenn der Claim das Issue heute auslässt; `ready` ist dann `false`. */
  not_ready?: NotReady;
};

/**
 * `paused` ist der Stand der Notbremse (`backstube.md §2.6.5`). Die globale Pause hält jedes Issue
 * an; sie steht einmal hier statt an jedem Issue, und `ready` zeigt, was nach `resume` liefe.
 */
export type Preview = {
  target: OrderTarget;
  items: PreviewItem[];
  obstacles: number;
  paused: LoopSnapshot['paused'];
};

/** Ein Repo mit lokalem Pfad, wie `locateRepo` es liefert; `defaultRef` aus dem Backlog. */
export type LocalRepo = { path: string; defaultRef?: string; canonical?: string };

/**
 * Hindernis, das ein Workflow durch das Repo des Issues hat (`backstube.md §2.5.3`, Punkt 1): ein
 * verlangtes Repo fehlt am Issue, das Repo hat keinen lokalen Pfad, ein Workflow mit
 * `merge`-Phase trifft ein Repo ohne `verify`, oder ein Workflow im Modus `worktree` eines ohne
 * `default_ref` (§3.29), oder das Issue verlangt das noch nicht gebaute Ziel `sprint` (§2.6.1) und
 * landete sonst still im `default_ref`. Die Vorschau und der Dispatch (`workdirs.ts`) rufen dieselbe Funktion,
 * damit beide übereinstimmen. `urlOf` liefert die `url` der Entität: Ein ungebundenes Repo trägt sie
 * im Hindernis, damit der Hinweis wie bei `backe repo where` `repo scan` nennt (repos.md §2.7).
 */
export function repoObstacle(
  issue: Issue,
  wf: WorkflowDef,
  cfg: LoopConfig,
  local: ReadonlyMap<string, LocalRepo>,
  urlOf: (repo: string) => string | undefined,
): HoldReason | undefined {
  if (wf.repo === 'none') return undefined;
  const ref = mainRepoRef(issue);
  if (ref === undefined) {
    return wf.repo === 'required'
      ? { code: 'repo_missing', detail: { issue: issue.id } }
      : undefined;
  }
  let repo: string;
  try {
    repo = parseRepoRef(ref).name;
  } catch (error) {
    if (!(error instanceof BackeError)) throw error;
    // `backstube.repo` ist ungeprüft; ein ungültiger Verweis hat keinen lokalen Pfad.
    return { code: 'repo_not_local', detail: { repo: ref } };
  }
  const found = local.get(repo);
  if (found === undefined) {
    const url = urlOf(repo);
    return { code: 'repo_not_local', detail: url === undefined ? { repo } : { repo, url } };
  }
  const merges = wf.phases.some((p) => p.name === 'merge');
  if (merges && (cfg.repos[repo]?.verify ?? []).length === 0) {
    return { code: 'verify_missing', detail: { repo } };
  }
  if (merges && issue.props?.['backstube.target'] === 'sprint') {
    return { code: 'target_sprint', detail: { issue: issue.id } };
  }
  if (wf.cwd === 'worktree' && found.defaultRef === undefined) {
    return { code: 'target_missing', detail: { repo } };
  }
  return undefined;
}

/**
 * Offene Issues des Umfangs in `compareIssues`-Reihenfolge, ohne `backstube.skip` und ohne
 * Issues, die jemandem außerhalb der Rollen gehören, etwa Entscheidungen an den Menschen: Die
 * Backstube bearbeitet sie nicht, also sind sie weder bereit noch ein Hindernis.
 */
function openInScope(
  ctx: ResolvedContext,
  order: OrderRow,
  snapshot: BacklogSnapshot,
  cfg: LoopConfig,
): Issue[] {
  const ours = new Set([...roles(cfg), 'backstube']);
  const all = new Map<string, Issue>();
  for (const [id, stored] of snapshot.issues) all.set(id, stored.data);
  const scope = new Set(orderScope(ctx, order, snapshot, all));
  return listIssuesIn(ctx, snapshot, { states: ['all'], all: true })
    .items.map((i) => i.issue)
    .filter(
      (i) =>
        scope.has(i.id) &&
        !isSettled(i.state) &&
        !backstubeView(i).skip &&
        (i.assignee === undefined || ours.has(i.assignee)),
    );
}

/**
 * Welche Issues `backe next` liefern würde: `pickNext` wiederholt, mit den schon gelieferten,
 * den vom Claim ausgelassenen (`held`) und allen Issues außerhalb der Vorschau als `exclude`, bis
 * es nichts mehr findet. Actor ist der erste Slot aus `cfg.slots`: Die Vorschau zeigt, was die
 * Backstube ziehen wird, und deren Claim fragt `backe next` als Slot, nicht als Mensch; ein
 * `in_progress`-Issue dieses Slots liefert `backe next` ihm zuerst (`backe.md §2.22`).
 */
function readyIds(
  ctx: ResolvedContext,
  snapshot: BacklogSnapshot,
  order: OrderRow,
  actor: string,
  listed: ReadonlySet<string>,
  held: ReadonlySet<string>,
): string[] {
  const exclude = [...snapshot.issues.keys()].filter((id) => !listed.has(id) || held.has(id));
  const ready: string[] = [];
  // Wie `claimIn` der Engine: der Umfang des Auftrags ausdrücklich, nie der Kontext.
  const scope =
    order.kind === 'sprint'
      ? { sprint: order.ref }
      : order.kind === 'project'
        ? { project: order.ref }
        : {};
  for (;;) {
    try {
      const { issue } = pickNext(ctx, snapshot, actor, {
        level: order.level === 'top' ? 'top' : 'leaf',
        all: true,
        ...scope,
        exclude,
      });
      ready.push(issue.id);
      exclude.push(issue.id);
    } catch (err) {
      if ((err as { code?: string }).code === 'not_found') return ready;
      throw err;
    }
  }
}

/** Der Kontext ohne Sprint-, Projekt- und Repo-Filter, auch ohne die per Flag gesetzten. */
function withoutFilters(ctx: ResolvedContext): ResolvedContext {
  return {
    ...ctx,
    sprint: { ...ctx.sprint, value: undefined },
    project: { ...ctx.project, value: undefined },
    repo: { ...ctx.repo, value: undefined },
  };
}

/**
 * Was der Claim heute auslässt, mit denselben Bedingungen wie `rules/claim.ts`: Phase `close` und,
 * über `repoOf`, ein pausiertes Repo. Die globale Pause zählt hier nicht, sie steht auf `paused`.
 */
function notReady(
  issue: Issue,
  order: OrderRow,
  cfg: LoopConfig,
  workflows: Map<string, WorkflowDef>,
  paused: LoopSnapshot['paused'],
): NotReady | undefined {
  if (backstubeView(issue).phase === 'close') return { code: 'phase_close', detail: {} };
  const repo = paused.repos.length === 0 ? undefined : repoOf(issue, order, cfg, workflows);
  if (repo !== undefined && paused.repos.includes(repo)) {
    return { code: 'repo_paused', detail: { repo } };
  }
  return undefined;
}

export function buildPreview(input: {
  ctx: ResolvedContext;
  snapshot: BacklogSnapshot;
  cfg: LoopConfig;
  order: OrderRow;
  local: ReadonlyMap<string, LocalRepo>;
  /** Proposal-Hindernisse je Issue-ID (`checkProposal`, `backstube.md §2.5.7`); ohne Eintrag keins. */
  proposals?: ReadonlyMap<string, HoldReason>;
  /** Stand der Notbremse; ohne Angabe ist nichts pausiert. */
  paused?: LoopSnapshot['paused'];
  /**
   * Repo des Kontexts (`backstube.md §2.3.1`): Die Vorschau rechnet ein Issue ohne Haupt-Repo,
   * dessen Workflow eines verlangt, als damit verknüpft; `start` verknüpft es danach.
   */
  contextRepo?: string;
}): Preview {
  const { snapshot, cfg, order, local, contextRepo } = input;
  const paused = input.paused ?? { all: false, repos: [] };
  const ctx = withoutFilters(input.ctx);
  const workflows = resolveWorkflows(cfg);
  const fromContext = new Set<string>();
  const open = openInScope(ctx, order, snapshot, cfg).map((issue) => {
    const { workflow } = pickWorkflow(backstubeView(issue), order, cfg);
    const needs = workflows.get(workflow)?.repo === 'required' && mainRepoRef(issue) === undefined;
    if (contextRepo === undefined || !needs) return issue;
    fromContext.add(issue.id);
    return { ...issue, repos: [contextRepo] };
  });
  const held = new Map<string, NotReady>();
  for (const issue of open) {
    const reason = notReady(issue, order, cfg, workflows, paused);
    if (reason !== undefined) held.set(issue.id, reason);
  }
  // `slots` hat laut Schema mindestens einen Eintrag.
  const actor = cfg.slots[0] as string;
  const listed = new Set(open.map((i) => i.id));
  const picked = readyIds(ctx, snapshot, order, actor, listed, new Set(held.keys()));
  const ready = new Set(picked);
  // Reihenfolge von `backe next`: zuerst die gelieferten in Lieferreihenfolge, dann der Rest.
  const byId = new Map(open.map((i) => [i.id, i]));
  const issues = [
    ...picked.map((id) => byId.get(id) as Issue),
    ...open.filter((i) => !ready.has(i.id)),
  ];

  const items = issues.map((issue): PreviewItem => {
    const { workflow, workflowSource } = pickWorkflow(backstubeView(issue), order, cfg);
    const reason = held.get(issue.id);
    // Phase `close` übernimmt die Backstube selbst; ohne `merge` im Workflow löste `resolveStart`
    // sie zurück, obwohl kein Start ansteht. Eine unbekannte Phase ist kein Hindernis: Der
    // Dispatch setzt sie auf die erste zurück.
    const plan =
      reason?.code === 'phase_close' ? undefined : resolveStart(issue, order, cfg, workflows);
    const obstacle =
      plan === undefined
        ? undefined
        : 'hold' in plan
          ? plan.hold
          : 'reset' in plan
            ? undefined
            : (startObstacle(issue, plan, cfg, workflows, local, snapshot) ??
              input.proposals?.get(issue.id));
    const repo = mainRepoRef(issue);
    return {
      id: issue.id,
      title: issue.title,
      state: issue.state,
      ready: ready.has(issue.id),
      workflow,
      workflow_source: workflowSource,
      ...(repo === undefined ? {} : { repo }),
      ...(fromContext.has(issue.id) ? { repo_source: 'context' } : {}),
      depends_on: issue.depends_on ?? [],
      ...(obstacle === undefined ? {} : { obstacle }),
      ...(reason === undefined ? {} : { not_ready: reason }),
    };
  });
  return {
    target: { kind: order.kind, ref: order.ref },
    items,
    obstacles: items.filter((i) => i.obstacle !== undefined).length,
    paused,
  };
}

/**
 * Hindernis eines auflösbaren Starts durch sein Repo (`repoObstacle`). Was erst das Anlegen des
 * Arbeitsverzeichnisses zeigt (`worktree_failed`, `backstube.dir`), sieht die Vorschau nicht. `resolveStart` hat den Workflow gefunden, `workflows` kennt ihn also.
 */
function startObstacle(
  issue: Issue,
  plan: StartPlan,
  cfg: LoopConfig,
  workflows: Map<string, WorkflowDef>,
  local: ReadonlyMap<string, LocalRepo>,
  snapshot: BacklogSnapshot,
): HoldReason | undefined {
  const wf = workflows.get(plan.workflow) as WorkflowDef;
  return repoObstacle(issue, wf, cfg, local, (r) => snapshot.repos.get(r)?.data.url);
}
