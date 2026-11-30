/**
 * `backe loop revert <id> [--cascade]` (`backstube.md §2.6.5`, »Rückgängig«): stellt Revert-Jobs in
 * die Merge-Queue. Wie `setPaused` schreibt es nur `state.db` (hier `merge_jobs`) und wirkt ohne
 * laufende Instanz; den Revert selbst und den Reopen-Batch führt der Runner aus (`merge/runner.ts`).
 */
import type { Env, Homes } from '../context/paths.ts';
import type { ResolvedContext } from '../context/resolve.ts';
import { BackeError } from '../core/errors.ts';
import { parseRepoRef } from '../core/names.ts';
import type { Issue } from '../core/schemas.ts';
import { git } from '../git/exec.ts';
import { openSnapshot } from '../services/read.ts';
import { locateRepo } from '../services/repo-local.ts';
import { readLoopConfig } from './config.ts';
import { openStateDb } from './db/open.ts';
import { insertMergeJob, kvSet, listMergeJobs, OPEN_JOB, RECONSTRUCT_KEY } from './db/tables.ts';
import { roleContexts } from './engine.ts';
import { mainRepoRef } from './issue-view.ts';
import { commitParents, findTrailer } from './merge/git.ts';
import { loopPaths } from './paths.ts';
import { m } from './revert.messages.ts';
import { resolveBase } from './worktree.ts';

export type RevertInput = {
  homes: Homes;
  env: Env;
  backlog: string;
  issue: string;
  cascade: boolean;
  /** Kontexte der Rollen; ohne Angabe aufgelöst wie in der Engine (`roleContexts`). */
  as?: (role: string) => Promise<ResolvedContext>;
};

export type RevertResult = { jobs: { id: number; issue: string }[] } | { dependents: string[] };

/** Ein Commit-Name, wie ihn `issue.link` am Ende eines Merge-Jobs schreibt (SHA-1 oder SHA-256). */
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** Was ein Revert-Job braucht: Repo, Squash-Commit und wo er im Ziel steht. */
type Squash = { issue: string; repo: string; sha: string; clone: string };

/**
 * Stellt für `issue` einen Revert-Job ein (`kind: revert`, Ziel `default`, `branch` = der
 * Squash-Commit). Hängen erledigte Issues per `depends_on` daran, auch über Zwischenglieder, liefert
 * es ohne `cascade` nur `{ dependents }` und schreibt nichts; mit `cascade` einen Job je Issue,
 * jüngster Merge zuerst (die Abhängigen vor dem Issue, auf dem sie aufbauen).
 *
 * Abgewiesen mit `validation`, bevor etwas geschrieben wird: `merge.strategy` nicht `squash`, ein
 * Issue, das nicht `done` ist, ohne Repo, in einem Repo ohne `verify` oder `default_ref`, ohne
 * Squash-Commit im Ziel oder mit einem Commit, der nicht genau einen Elternteil hat. Scheitert ein
 * Abhängiger daran, nennt die Meldung ihn. Der
 * Squash-Commit kommt aus `repos` (`<repo>@<sha>`, beim Merge geschrieben), sonst über den Trailer
 * `Backe-Issue` im Ziel-Branch. Ein schon offener Revert-Job eines Issues wird wiederverwendet.
 * Gelesen wird als `backstube`; eine fehlende `state.db` entsteht wie bei `setPaused` samt
 * `RECONSTRUCT_KEY`.
 */
export async function requestRevert(input: RevertInput): Promise<RevertResult> {
  const paths = loopPaths(input.homes, input.backlog);
  const cfg = await readLoopConfig(paths.config);
  if (cfg === undefined) {
    throw new BackeError('not_found', m.noConfig(input.backlog), { hint: m.noConfigHint });
  }
  // Nur ein Squash-Merge ist ein einzelner Commit, den `git revert` ganz zurücknimmt.
  if (cfg.merge.strategy !== 'squash') {
    throw new BackeError('validation', m.notSquash(cfg.merge.strategy), {
      hint: m.notSquashHint,
    });
  }
  const as = input.as ?? roleContexts(input.homes, input.env, input.backlog);
  const ctx = await as('backstube');
  const { snapshot } = await openSnapshot(ctx);
  const all = new Map<string, Issue>();
  for (const [id, stored] of snapshot.issues) all.set(id, stored.data);

  const issue = all.get(input.issue);
  if (issue === undefined) throw new BackeError('not_found', m.issueNotFound(input.issue));
  if (issue.state !== 'done') {
    throw new BackeError('validation', m.notDone(input.issue, issue.state));
  }
  const dependents = doneDependents(all, input.issue);
  if (dependents.length > 0 && !input.cascade) return { dependents };

  const squashes: Squash[] = [];
  for (const id of dependentsFirst([input.issue, ...dependents], all)) {
    try {
      squashes.push(await squashOf(ctx, cfg.repos, all.get(id) as Issue));
    } catch (error) {
      // Ein Abhängiger, der sich nicht rückgängig machen lässt, hält die ganze Kaskade an; die
      // Meldung nennt ihn, damit der Mensch die Abhängigkeit löst oder ihn von Hand revertiert.
      if (id === input.issue || !(error instanceof BackeError) || error.code !== 'validation') {
        throw error;
      }
      throw new BackeError('validation', m.dependentBlocked(id, error.message), {
        hint: m.dependentBlockedHint(id),
        details: { dependent: id },
      });
    }
  }
  const ordered = await newestFirst(squashes);

  const { db, fresh } = openStateDb(paths.stateDb);
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      const jobs = ordered.map((s) => {
        const open = listMergeJobs(db, { issues: [s.issue], status: [...OPEN_JOB] }).find(
          (j) => j.kind === 'revert',
        );
        const job =
          open ??
          insertMergeJob(db, {
            issue_id: s.issue,
            kind: 'revert',
            repo: s.repo,
            target: 'default',
            branch: s.sha,
          });
        return { id: job.id, issue: s.issue };
      });
      if (fresh) kvSet(db, RECONSTRUCT_KEY, '1');
      db.exec('COMMIT');
      return { jobs };
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } finally {
    db.close();
  }
}

/** Erledigte Issues, die per `depends_on` an `id` hängen, auch über Zwischenglieder; sortiert. */
function doneDependents(all: Map<string, Issue>, id: string): string[] {
  const found = new Set<string>();
  const queue = [id];
  for (let cur = queue.shift(); cur !== undefined; cur = queue.shift()) {
    for (const [other, issue] of all) {
      if (other === id || found.has(other) || issue.state !== 'done') continue;
      if (!(issue.depends_on ?? []).includes(cur)) continue;
      found.add(other);
      queue.push(other);
    }
  }
  return [...found].sort();
}

/**
 * Abhängige vor dem, wovon sie abhängen: Ein Issue folgt auf alle Issues aus `ids`, die von ihm
 * abhängen (Tiefensuche, Gleichrangige nach ID). Zyklen weist der Backlog ab; die Suche endete
 * auch mit einem.
 */
function dependentsFirst(ids: string[], all: Map<string, Issue>): string[] {
  const sorted = [...ids].sort();
  const out: string[] = [];
  const seen = new Set<string>();
  const visit = (x: string): void => {
    if (seen.has(x)) return;
    seen.add(x);
    for (const y of sorted) if ((all.get(y)?.depends_on ?? []).includes(x)) visit(y);
    out.push(x);
  };
  for (const x of sorted) visit(x);
  return out;
}

/** Steht `sha` in der Historie von `ref`? Ein unbekanntes Objekt ist es nicht. */
async function contains(clone: string, ref: string, sha: string): Promise<boolean> {
  const r = await git(['merge-base', '--is-ancestor', sha, ref], {
    cwd: clone,
    okExitCodes: [1, 128],
  });
  return r.exitCode === 0;
}

/** Repo und Squash-Commit eines erledigten Issues; der Ziel-Branch wird dafür frisch geholt. */
async function squashOf(
  ctx: ResolvedContext,
  repos: Record<string, { verify: string[] }>,
  issue: Issue,
): Promise<Squash> {
  const id = issue.id as string;
  const main = mainRepoRef(issue);
  if (main === undefined) throw new BackeError('validation', m.noRepo(id));
  const name = parseRepoRef(main).name;
  if ((repos[name]?.verify ?? []).length === 0) {
    throw new BackeError('validation', m.noVerify(name));
  }
  const repo = await locateRepo(ctx, name);
  if (repo.defaultRef === undefined) throw new BackeError('validation', m.noTarget(name));
  const base = await resolveBase(repo.path, {
    canonical: repo.canonical,
    defaultRef: repo.defaultRef,
  });
  const linked = (issue.repos ?? [])
    .map((entry) => parseRepoRef(entry))
    .filter((r) => r.name === name && r.ref !== undefined && COMMIT.test(r.ref))
    .map((r) => r.ref as string);
  let sha: string | undefined;
  for (const candidate of linked) {
    if (await contains(repo.path, base.ref, candidate)) {
      sha = candidate;
      break;
    }
  }
  sha ??= await findTrailer(repo.path, base.ref, 'Backe-Issue', id);
  if (sha === undefined) {
    throw new BackeError('validation', m.noSquash(id, name, repo.defaultRef));
  }
  const parents = await commitParents(repo.path, sha);
  const count = 'parents' in parents ? parents.parents.length : 0;
  if (count !== 1) {
    const detail = 'error' in parents ? parents.error : `${count} parents`;
    throw new BackeError('validation', m.notSingleCommit(id, sha, detail), {
      hint: m.notSingleCommitHint,
    });
  }
  return { issue: id, repo: name, sha, clone: repo.path };
}

/**
 * Umgekehrte Merge-Reihenfolge: Innerhalb eines Repos kommt zuerst, wessen Squash-Commit die
 * meisten anderen in seiner Historie hat, also der jüngste; die Plätze der Repos in der Folge
 * bleiben, wie `dependentsFirst` sie gesetzt hat.
 */
async function newestFirst(squashes: Squash[]): Promise<Squash[]> {
  const out = [...squashes];
  const repos = new Set(squashes.map((s) => s.repo));
  for (const repo of repos) {
    const slots = out.flatMap((s, i) => (s.repo === repo ? [i] : []));
    if (slots.length < 2) continue;
    const group = slots.map((i) => out[i] as Squash);
    const older = new Map<Squash, number>();
    for (const s of group) {
      let n = 0;
      for (const o of group) if (o !== s && (await contains(s.clone, s.sha, o.sha))) n += 1;
      older.set(s, n);
    }
    const sorted = [...group].sort((a, b) => (older.get(b) ?? 0) - (older.get(a) ?? 0));
    slots.forEach((slot, k) => {
      out[slot] = sorted[k] as Squash;
    });
  }
  return out;
}
