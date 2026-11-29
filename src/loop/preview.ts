/**
 * Vorschau eines Auftrags (`backstube.md §2.3.1`): die offenen Issues im Umfang des Auftrags mit
 * Workflow, Herkunft, Repo, Abhängigkeiten und jedem Hindernis, das sie anhalten würde. Rein: den
 * Stand liefert der Aufrufer. Ein Hindernis ist kein Fehler; das Issue geht beim Dispatch auf
 * `on_hold`, der Rest läuft.
 */
import type { ResolvedContext } from '../context/resolve.ts';
import type { Issue } from '../core/schemas.ts';
import { isSettled, type State } from '../core/state.ts';
import { listIssuesIn } from '../services/issue-list.ts';
import { pickNext } from '../services/next.ts';
import type { BacklogSnapshot } from '../store/snapshot.ts';
import type { LoopConfig, WorkflowDef } from './config.ts';
import type { OrderRow } from './db/tables.ts';
import { backstubeView, mainRepoRef } from './issue-view.ts';
import type { OrderTarget } from './orders.ts';
import { orderScope } from './snapshot.ts';
import {
  type HoldReason,
  pickWorkflow,
  resolveStart,
  resolveWorkflows,
  type StartPlan,
} from './workflows.ts';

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
  depends_on: string[];
  obstacle?: HoldReason;
};

export type Preview = { target: OrderTarget; items: PreviewItem[]; obstacles: number };

/**
 * Hindernis, das ein Workflow durch das Repo des Issues hat (`backstube.md §2.5.3`, Punkt 1): ein
 * verlangtes Repo fehlt am Issue, das Repo hat keinen lokalen Pfad, oder ein Workflow mit
 * `merge`-Phase trifft ein Repo ohne `verify`. Die Vorschau und (mit Modul 3) der Dispatch rufen
 * dieselbe Funktion, damit beide übereinstimmen.
 */
export function repoObstacle(
  issue: Issue,
  wf: WorkflowDef,
  cfg: LoopConfig,
  local: ReadonlyMap<string, string>,
): HoldReason | undefined {
  if (wf.repo === 'none') return undefined;
  const ref = mainRepoRef(issue);
  if (ref === undefined) {
    return wf.repo === 'required'
      ? { code: 'repo_missing', detail: { issue: issue.id } }
      : undefined;
  }
  const at = ref.indexOf('@');
  const repo = at < 0 ? ref : ref.slice(0, at);
  if (!local.has(repo)) return { code: 'repo_not_local', detail: { repo } };
  if (wf.phases.some((p) => p.name === 'merge') && (cfg.repos[repo]?.verify ?? []).length === 0) {
    return { code: 'verify_missing', detail: { repo } };
  }
  return undefined;
}

/** Offene Issues des Umfangs in `compareIssues`-Reihenfolge, ohne `backstube.skip`. */
function openInScope(ctx: ResolvedContext, order: OrderRow, snapshot: BacklogSnapshot): Issue[] {
  const all = new Map<string, Issue>();
  for (const [id, stored] of snapshot.issues) all.set(id, stored.data);
  const scope = new Set(orderScope(ctx, order, snapshot, all));
  return listIssuesIn(ctx, snapshot, { states: ['all'], all: true })
    .items.map((i) => i.issue)
    .filter((i) => scope.has(i.id) && !isSettled(i.state) && !backstubeView(i).skip);
}

/**
 * Welche Issues `backe next` liefern würde: `pickNext` wiederholt, mit den schon gelieferten und
 * allen Issues außerhalb der Vorschau als `exclude`, bis es nichts mehr findet.
 */
function readyIds(
  ctx: ResolvedContext,
  snapshot: BacklogSnapshot,
  order: OrderRow,
  listed: ReadonlySet<string>,
): string[] {
  const exclude = [...snapshot.issues.keys()].filter((id) => !listed.has(id));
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
      const { issue } = pickNext(ctx, snapshot, ctx.user.value ?? '', {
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

export function buildPreview(input: {
  ctx: ResolvedContext;
  snapshot: BacklogSnapshot;
  cfg: LoopConfig;
  order: OrderRow;
  local: ReadonlyMap<string, string>;
}): Preview {
  const { snapshot, cfg, order, local } = input;
  const ctx = withoutFilters(input.ctx);
  const workflows = resolveWorkflows(cfg);
  const open = openInScope(ctx, order, snapshot);
  const picked = readyIds(ctx, snapshot, order, new Set(open.map((i) => i.id)));
  const ready = new Set(picked);
  // Reihenfolge von `backe next`: zuerst die gelieferten in Lieferreihenfolge, dann der Rest.
  const byId = new Map(open.map((i) => [i.id, i]));
  const issues = [
    ...picked.map((id) => byId.get(id) as Issue),
    ...open.filter((i) => !ready.has(i.id)),
  ];

  const items = issues.map((issue): PreviewItem => {
    const { workflow, workflowSource } = pickWorkflow(backstubeView(issue), order, cfg);
    const plan = resolveStart(issue, order, cfg, workflows);
    const wf = workflows.get(workflow);
    const obstacle =
      'hold' in plan
        ? plan.hold
        : wf === undefined
          ? undefined
          : repoObstacle(issue, wf, cfg, local);
    const repo = mainRepoRef(issue);
    return {
      id: issue.id,
      title: issue.title,
      state: issue.state,
      ready: ready.has(issue.id),
      workflow,
      workflow_source: workflowSource,
      ...(repo === undefined ? {} : { repo }),
      depends_on: issue.depends_on ?? [],
      ...(obstacle === undefined ? {} : { obstacle }),
    };
  });
  return {
    target: { kind: order.kind, ref: order.ref },
    items,
    obstacles: items.filter((i) => i.obstacle !== undefined).length,
  };
}
