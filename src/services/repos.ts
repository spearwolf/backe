/** Project-Repos (repos.md §2.7): registrieren, binden, listen, entfernen. */
import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { physicalPath } from '../context/paths.ts';
import { bindingOf, bindRepo, planBinding, unbindRepo } from '../context/repo-bindings.ts';
import { candidateFor, type ResolvedContext } from '../context/resolve.ts';
import { compareCodeUnits } from '../core/compare.ts';
import { BackeError } from '../core/errors.ts';
import { parseRepoRef } from '../core/names.ts';
import { deriveRepoName, normalizeRepoUrl } from '../core/url.ts';
import { cloneRoot } from '../git/query.ts';
import { canonicalOf } from '../ops/issue-ops.ts';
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
};

/**
 * `repo add` (repos.md §2.7): Entität und Bindung für den Clone unter `path` (Default das aktuelle
 * Verzeichnis). `added`: Entität angelegt (die Bindung steht danach auch); `bound`: Entität
 * vorhanden, Bindung neu; `rebound`: Bindung mit `force` verschoben (hat Vorrang vor `added`);
 * sonst `unchanged`. Ohne Clone braucht es eine `url` und es entsteht nur die Entität. Konflikte
 * der Bindung werden vor dem Commit geprüft, damit kein halber Zustand bleibt.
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
  const path = resolve(input.path ?? '.');
  try {
    await stat(path);
  } catch {
    throw new BackeError('not_found', m.pathMissing(path));
  }
  const clone = await cloneRoot(path);
  if (clone === undefined) {
    if (input.url === undefined) {
      throw new BackeError('usage', m.noCloneNoUrl(path), { hint: m.noCloneNoUrlHint });
    }
    const out = await addRepo(ctx, { ...input, url: input.url }, deps);
    const name = (out.op as OpOf<'repo.add'>).name as string;
    return {
      status: out.commit === undefined ? 'unchanged' : 'added',
      name,
      commit: out.commit ?? null,
    };
  }

  const { root } = clone;
  const registry = (await openSnapshot(ctx)).snapshot.repos;
  const backlog = ctx.backlog.value;
  let nick = input.name;
  if (nick === undefined) {
    const candidate = await candidateFor(
      root,
      registry,
      ctx.userConfig,
      ctx.homes,
      backlog,
      clone.bare,
    );
    if (candidate.nick === undefined) {
      throw new BackeError('conflict', registerMessages.unnamed, {
        hint: registerMessages.unnamedHint,
      });
    }
    nick = candidate.nick;
  }
  const planned = planBinding(
    ctx.userConfig,
    ctx.homes,
    backlog,
    nick,
    await physicalPath(root),
    input.force === true,
  );

  const explicit =
    input.url !== undefined || input.defaultRef !== undefined || input.body !== undefined;
  let commit: string | null = null;
  if (input.name !== undefined || explicit || !registry.has(nick)) {
    const fields = await repoAddFields(root);
    const op: OpOf<'repo.add'> = { op: 'repo.add', name: nick };
    const url = input.url ?? fields.url;
    const ref = input.defaultRef ?? fields.default_ref;
    if (url !== undefined) op.url = url;
    if (ref !== undefined) op.default_ref = ref;
    if (input.body !== undefined) op.body = input.body;
    commit = (await writeOp(ctx, () => op, deps)).commit ?? null;
  }
  await (deps?.bindRepo ?? bindRepo)(ctx.homes, backlog, nick, root, {
    ...(input.force === true ? { force: true } : {}),
  });
  const status =
    planned === 'rebound'
      ? 'rebound'
      : commit !== null
        ? 'added'
        : planned === 'bound'
          ? 'bound'
          : 'unchanged';
  return { status, name: nick, path: root, commit };
}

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
