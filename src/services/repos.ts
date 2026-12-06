/** Project-Repos (repos.md §2.7): registrieren, binden, listen, entfernen. */
import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { physicalPath } from '../context/paths.ts';
import {
  bindingOf,
  bindRepo,
  boundNick,
  planBinding,
  unbindRepo,
} from '../context/repo-bindings.ts';
import { byRemoteOf, candidateFor, detectClone, type ResolvedContext } from '../context/resolve.ts';
import { compareCodeUnits } from '../core/compare.ts';
import { BackeError } from '../core/errors.ts';
import { parseRepoRef } from '../core/names.ts';
import { deriveRepoName, normalizeRepoUrl } from '../core/url.ts';
import { canonicalOf } from '../ops/issue-ops.ts';
import type { Notice } from '../ops/notice.ts';
import type { OpOf } from '../ops/operation.ts';
import { type WriteOutcome, writeOp } from './outcome.ts';
import { openSnapshot } from './read.ts';
import { m as registerMessages } from './repo-register.messages.ts';
import { repoAddFields } from './repo-register.ts';
import { m } from './repos.messages.ts';
import type { WriteDeps } from './write.ts';

export function addRepo(
  ctx: ResolvedContext,
  input: { url?: string; name?: string; defaultRef?: string; body?: string },
  deps?: WriteDeps,
): Promise<WriteOutcome> {
  return writeOp(
    ctx,
    (snapshot) => {
      const canonical = input.url === undefined ? undefined : normalizeRepoUrl(input.url);
      // Ein Nick, der schon diese URL trägt, ist kein Kollisionsgrund: erneutes Anlegen ist erfüllt.
      const taken = new Set(
        [...snapshot.repos]
          .filter(([, r]) => canonicalOf(r.data.url) !== canonical)
          .map(([n]) => n),
      );
      for (const p of snapshot.problems)
        if (p.kind === 'repo' && p.key !== undefined) taken.add(p.key);
      const name =
        input.name ?? (canonical === undefined ? undefined : deriveRepoName(canonical, taken));
      const op: OpOf<'repo.add'> = { op: 'repo.add' };
      if (name !== undefined) op.name = name;
      if (input.url !== undefined) op.url = input.url;
      if (input.defaultRef !== undefined) op.default_ref = input.defaultRef;
      if (input.body !== undefined) op.body = input.body;
      return op;
    },
    deps,
  );
}

export type RepoAddResult = {
  status: 'added' | 'bound' | 'unchanged' | 'rebound';
  name: string;
  path?: string;
  /** `null`, wenn der Befehl keinen Commit gemacht hat. */
  commit: string | null;
  notices?: Notice[];
  warnings?: string[];
};

/**
 * `repo add` (repos.md §2.7): Entität und Bindung für den Clone unter `path`. Ohne `path`, ohne
 * Clone oder in einem Backlog-Repo gibt es keinen Clone: Dann braucht es eine `url`, und es entsteht
 * nur die Entität. Der Nick ist `name`, sonst die Bindung der Wurzel, dann der Eintrag mit einem
 * Remote des Clones, zuletzt der abgeleitete Kandidat. Die Entität entsteht nur, wenn sie fehlt;
 * eine vorhandene bleibt, wie sie ist, und abweichende ausdrückliche Angaben melden einen Hinweis.
 * `added`: Entität angelegt; `bound`: Bindung neu; `rebound`: Bindung mit `force` verschoben (hat
 * Vorrang vor `added`); sonst `unchanged`. Konflikte der Bindung werden vor dem Commit geprüft;
 * scheitert das Binden danach doch, steht der Commit, und es bleibt eine Warnung.
 */
export async function addRepoAt(
  ctx: ResolvedContext,
  input: {
    path?: string;
    name?: string;
    url?: string;
    defaultRef?: string;
    body?: string;
    force?: boolean;
  },
  deps?: WriteDeps,
): Promise<RepoAddResult> {
  let clone: Awaited<ReturnType<typeof detectClone>>;
  if (input.path !== undefined) {
    const path = resolve(input.path);
    try {
      await stat(path);
    } catch {
      throw new BackeError('not_found', m.pathMissing(path));
    }
    clone = await detectClone(path, ctx.homes);
  }
  const root = clone?.root;
  if (root === undefined) {
    if (input.url === undefined) {
      throw new BackeError('usage', m.noCloneNoUrl(input.path ?? ''), { hint: m.noCloneNoUrlHint });
    }
    const out = await addRepo(ctx, { ...input, url: input.url }, deps);
    const name = (out.op as OpOf<'repo.add'>).name as string;
    return {
      status: out.commit === undefined ? 'unchanged' : 'added',
      name,
      commit: out.commit ?? null,
    };
  }

  const registry = (await openSnapshot(ctx)).snapshot.repos;
  const backlog = ctx.backlog.value;
  const nick =
    input.name ??
    boundNick(ctx.userConfig, ctx.homes, backlog, root) ??
    (await byRemoteOf(root, registry))?.value ??
    (await candidateFor(root, registry, ctx.userConfig, ctx.homes, backlog, clone?.bare === true))
      .nick;
  if (nick === undefined) {
    throw new BackeError('conflict', registerMessages.unnamed, {
      hint: registerMessages.unnamedHint,
    });
  }
  const force = input.force === true;
  planBinding(ctx.userConfig, ctx.homes, backlog, nick, await physicalPath(root), force);

  let commit: string | null = null;
  const notices: Notice[] = [];
  const existing = registry.get(nick);
  if (existing === undefined) {
    const fields = await repoAddFields(root);
    const op: OpOf<'repo.add'> = { op: 'repo.add', name: nick };
    const url = input.url ?? fields.url;
    const ref = input.defaultRef ?? fields.default_ref;
    if (url !== undefined) op.url = url;
    if (ref !== undefined) op.default_ref = ref;
    if (input.body !== undefined) op.body = input.body;
    commit = (await writeOp(ctx, () => op, deps)).commit ?? null;
  } else {
    const differs = [
      ...(input.url !== undefined && canonicalOf(input.url) !== canonicalOf(existing.data.url)
        ? ['url']
        : []),
      ...(input.defaultRef !== undefined && input.defaultRef !== existing.data.default_ref
        ? ['default_ref']
        : []),
      ...(input.body !== undefined && input.body !== existing.body ? ['description'] : []),
    ];
    if (differs.length > 0) {
      notices.push({
        code: 'repo_entry_kept',
        message: m.entryKept(nick, differs.join(', ')),
        ids: [],
        repo: nick,
      });
    }
  }

  let bound: 'bound' | 'unchanged' | 'rebound';
  const warnings: string[] = [];
  try {
    bound = await (deps?.bindRepo ?? bindRepo)(ctx.homes, backlog, nick, root, { force });
  } catch (error) {
    // Nur ein Fehler der Sache wird zur Warnung, und nur, wenn der Commit schon steht.
    const system = typeof (error as NodeJS.ErrnoException).code === 'string';
    if (commit === null || !(error instanceof BackeError || (error instanceof Error && system))) {
      throw error;
    }
    warnings.push(m.bindFailed(nick, root, error.message));
    return { status: 'added', name: nick, path: root, commit, ...extras(notices, warnings) };
  }
  const status =
    bound === 'rebound'
      ? 'rebound'
      : commit !== null
        ? 'added'
        : bound === 'bound'
          ? 'bound'
          : 'unchanged';
  return { status, name: nick, path: root, commit, ...extras(notices, warnings) };
}

const extras = (notices: Notice[], warnings: string[]) => ({
  ...(notices.length === 0 ? {} : { notices }),
  ...(warnings.length === 0 ? {} : { warnings }),
});

export async function listRepos(ctx: ResolvedContext): Promise<
  {
    name: string;
    url?: string;
    canonical?: string;
    defaultRef?: string;
    path?: string;
    issues: number;
  }[]
> {
  const { snapshot: s } = await openSnapshot(ctx);
  const linked = new Map<string, number>();
  for (const { data } of s.issues.values()) {
    const names = new Set((data.repos ?? []).map((r) => parseRepoRef(r).name));
    for (const name of names) linked.set(name, (linked.get(name) ?? 0) + 1);
  }
  const entries = [...s.repos.entries()].sort(([a], [b]) => compareCodeUnits(a, b));
  return Promise.all(
    entries.map(async ([name, { data }]) => {
      const path = await bindingOf(ctx.userConfig, ctx.homes, ctx.backlog.value, name);
      return {
        name,
        ...(data.url === undefined ? {} : { url: data.url, canonical: normalizeRepoUrl(data.url) }),
        ...(data.default_ref === undefined ? {} : { defaultRef: data.default_ref }),
        ...(path === undefined ? {} : { path }),
        issues: linked.get(name) ?? 0,
      };
    }),
  );
}

/** Entfernt Entität und, nach dem Commit, die Bindung. */
export async function removeRepo(
  ctx: ResolvedContext,
  name: string,
  deps?: WriteDeps,
): Promise<WriteOutcome> {
  const out = await writeOp(ctx, () => ({ op: 'repo.rm', name }), deps);
  await unbindRepo(ctx.homes, ctx.backlog.value, name);
  return out;
}
