/**
 * Issues anlegen, bearbeiten, verschieben, zuweisen, ranken, verknüpfen und löschen (backe.md §2.4,
 * §2.6, §2.14, §2.17, §2.22, §2.23, §2.24; `issue link` repos.md §2.6, §2.7). Jede Operation wird
 * unter dem Write-Lock gegen den gesperrten Snapshot abgeleitet; Vorbedingungen (`from`) stammen
 * von dort, nicht aus einem früheren Lesen.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { ResolvedContext } from '../context/resolve.ts';
import { m as decisionText } from '../core/decision.messages.ts';
import {
  decisionAnswerOp,
  type IssueDecideInput,
  isLegacyDecision,
  legacyDecisionAnswerOps,
} from '../core/decision.ts';
import { BackeError } from '../core/errors.ts';
import { isGitArg, isGitRef, parseRepoRef } from '../core/names.ts';
import type { Decision, Issue, PropValue } from '../core/schemas.ts';
import { normalizeStateInput } from '../core/state.ts';
import { normalizeRepoUrl } from '../core/url.ts';
import { bodyHash, type Operation, type OpOf } from '../ops/operation.ts';
import { parsePropAssignment } from '../ops/props.ts';
import { translateEdits } from '../ops/translate.ts';
import { canonicalBody } from '../store/frontmatter.ts';
import { issueFile } from '../store/layout.ts';
import type { BacklogSnapshot } from '../store/snapshot.ts';
import { m } from './issues.messages.ts';
import { type WriteOpsOutcome, type WriteOutcome, writeOp } from './outcome.ts';
import { openSnapshot, resolveHandle, resolveIssueRef } from './read.ts';
import { assertNamed, bindContextRepo, registrationOp, withRegistration } from './repo-register.ts';
import type { WriteDeps } from './write.ts';

export type IssueCreateInput = {
  title: string;
  body?: string;
  state?: string;
  projects?: string[];
  sprints?: string[];
  repos?: string[];
  assignee?: string;
  deps?: string[];
  parent?: string;
  props?: string[];
  type?: 'decision';
  decision?: Decision;
};

export type IssueEditInput = {
  title?: string;
  addProjects?: string[];
  rmProjects?: string[];
  addSprints?: string[];
  rmSprints?: string[];
  addDeps?: string[];
  rmDeps?: string[];
  parent?: string | null;
  /** Handle oder `me`; `null` entfernt den Assignee. */
  assignee?: string | null;
  props?: string[];
  unsetProps?: string[];
  body?: string;
  /** Ersetzt `decision` einer Entscheidung ohne Antwort (rueckfragen.md §2.11.3). */
  decision?: Decision;
};

/** `k=v`-/`k:=json`-Ausdrücke zu einem Record; derselbe Key zweimal ist ein Aufruffehler. */
function parseProps(exprs: readonly string[]): Record<string, PropValue> {
  const out: Record<string, PropValue> = {};
  for (const expr of exprs) {
    const [key, value] = parsePropAssignment(expr);
    if (Object.hasOwn(out, key)) {
      throw new BackeError('usage', m.propertyRepeated(key));
    }
    out[key] = value;
  }
  return out;
}

/** Der Nick des Project-Repos aus dem Kontext, wenn `repos` ihn nennt (mit oder ohne `@ref`). */
function contextRepoIn(ctx: ResolvedContext, repos: readonly string[] | undefined) {
  const nick = ctx.repo.value;
  if (typeof nick !== 'string') return undefined;
  return repos?.some((r) => r.split('@', 1)[0] === nick) ? nick : undefined;
}

/** Bindet nach dem Write das genutzte Project-Repo des Kontexts (repos.md §2.6). */
async function withBinding<T extends WriteOutcome | WriteOpsOutcome>(
  ctx: ResolvedContext,
  out: T,
  deps: WriteDeps | undefined,
): Promise<T> {
  const bind = deps?.bindRepo;
  const r = await bindContextRepo(ctx, bind === undefined ? {} : { bind });
  return {
    ...out,
    notices: [...out.notices, ...r.notices],
    warnings: [...out.warnings, ...r.warnings],
  };
}

/**
 * `issue create` (backe.md §2.14). Nennt das Issue das Project-Repo des Kontexts, vorbelegt oder
 * per `repos`, trägt ein Kandidat sich im selben Batch ein und wird danach gebunden (repos.md §2.6).
 */
export async function createIssue(
  ctx: ResolvedContext,
  input: IssueCreateInput,
  deps?: WriteDeps,
): Promise<WriteOutcome | WriteOpsOutcome> {
  // Mit Parent erbt die Ops-Schicht, was die Eingabe nicht setzt; kein Kontext-Default.
  const prefill = input.parent === undefined && input.repos === undefined;
  if (prefill) assertNamed(ctx);
  const own = typeof ctx.repo.value === 'string' ? [ctx.repo.value] : undefined;
  const repos = prefill ? own : input.repos;
  const nick = contextRepoIn(ctx, repos);
  const reg = nick === undefined ? undefined : await registrationOp(ctx, nick);
  const out = await writeOp(
    ctx,
    (s) => {
      const op: OpOf<'issue.create'> = { op: 'issue.create', title: input.title };
      if (input.body !== undefined) op.body = input.body;
      if (input.state !== undefined) op.state = normalizeStateInput(input.state);
      if (input.type !== undefined) op.type = input.type;
      if (input.decision !== undefined) op.decision = input.decision;
      if (input.assignee !== undefined) op.assignee = resolveHandle(ctx, input.assignee);
      if (input.deps !== undefined && input.deps.length > 0) {
        op.depends_on = input.deps.map((d) => resolveIssueRef(s, d));
      }
      if (input.props !== undefined && input.props.length > 0) op.props = parseProps(input.props);

      if (input.parent !== undefined) {
        op.parent = resolveIssueRef(s, input.parent);
        if (input.projects !== undefined) op.projects = input.projects;
        if (input.sprints !== undefined) op.sprints = input.sprints;
      } else {
        const project = input.projects ?? (ctx.project.value ? [ctx.project.value] : undefined);
        const sprint = input.sprints ?? (ctx.sprint.value ? [ctx.sprint.value] : undefined);
        if (project !== undefined) op.projects = project;
        if (sprint !== undefined) op.sprints = sprint;
      }
      if (repos !== undefined) op.repos = repos;
      return withRegistration(s, reg, op);
    },
    deps,
  );
  return nick === undefined ? out : withBinding(ctx, out, deps);
}

const unique = <T>(list: readonly T[]): T[] => [...new Set(list)];

export async function editIssue(
  ctx: ResolvedContext,
  ref: string,
  input: IssueEditInput,
  deps?: WriteDeps,
): Promise<WriteOutcome> {
  if (Object.values(input).every((v) => v === undefined || (Array.isArray(v) && v.length === 0))) {
    throw new BackeError('usage', m.nothingToChange);
  }
  const props = parseProps(input.props ?? []);
  const unset = unique(input.unsetProps ?? []);
  for (const key of unset) {
    if (Object.hasOwn(props, key)) {
      throw new BackeError('usage', m.propertySetAndUnset(key));
    }
  }
  return writeOp(
    ctx,
    (s) => {
      const current = storedIssue(s, ref);
      const issue = current.data;
      const { id } = issue;
      const op: OpOf<'issue.edit'> = { op: 'issue.edit', id };

      const set: NonNullable<OpOf<'issue.edit'>['set']> = {};
      if (input.title !== undefined && input.title !== issue.title) {
        set.title = { from: issue.title, to: input.title };
      }
      if (input.parent !== undefined) {
        const to = input.parent === null ? null : resolveIssueRef(s, input.parent);
        const from = issue.parent ?? null;
        if (to !== from) set.parent = { from, to };
      }
      if (input.assignee !== undefined) {
        const to = input.assignee === null ? null : resolveHandle(ctx, input.assignee);
        const from = issue.assignee ?? null;
        if (to !== from) set.assignee = { from, to };
      }
      if (input.decision !== undefined) {
        if (issue.decision === undefined) {
          throw new BackeError('validation', m.decisionOnlyOnDecision(id));
        }
        if (!isDeepStrictEqual(issue.decision, input.decision)) {
          set.decision = { from: issue.decision, to: input.decision };
        }
      }
      if (Object.keys(set).length > 0) op.set = set;

      const lists = [
        ['projects', input.addProjects, input.rmProjects, issue.projects],
        ['sprints', input.addSprints, input.rmSprints, issue.sprints],
        [
          'depends_on',
          input.addDeps?.map((d) => resolveIssueRef(s, d)),
          input.rmDeps?.map((d) => resolveIssueRef(s, d)),
          issue.depends_on,
        ],
      ] as const;
      const add: NonNullable<OpOf<'issue.edit'>['add']> = {};
      const remove: NonNullable<OpOf<'issue.edit'>['remove']> = {};
      for (const [field, adds, removes, have = []] of lists) {
        const toAdd = unique(adds ?? []);
        for (const v of toAdd) {
          if ((removes ?? []).includes(v)) {
            throw new BackeError('usage', m.valueInAddAndRemove(v, field));
          }
        }
        const toRemove = unique(removes ?? []).filter((v) => have.includes(v));
        const missing = toAdd.filter((v) => !have.includes(v));
        if (missing.length > 0) add[field] = missing;
        if (toRemove.length > 0) remove[field] = toRemove;
      }
      if (Object.keys(add).length > 0) op.add = add;
      if (Object.keys(remove).length > 0) op.remove = remove;

      const changes: NonNullable<OpOf<'issue.edit'>['props']> = {};
      for (const [key, to] of Object.entries(props)) {
        const from = currentProp(issue, key);
        if (!isDeepStrictEqual(from, to)) changes[key] = { from, to };
      }
      for (const key of unset) {
        if (issue.props !== undefined && Object.hasOwn(issue.props, key)) {
          changes[key] = { from: currentProp(issue, key), to: null };
        }
      }
      if (Object.keys(changes).length > 0) op.props = changes;

      if (input.body !== undefined && canonicalBody(input.body) !== current.body) {
        op.body = bodyEdit(current.body, input.body);
      }

      // Ohne wirksame Änderung bleibt `op` die bloße `{op, id}`: `executeWrite` schreibt nichts, und
      // `writeOp` meldet sie als abgeleitete Operation (die CLI druckt `unverändert: issue edit <id>`).
      return op;
    },
    deps,
  );
}

/** Neuer Body für `issue.edit`; Vorbedingung ist der Hash des Bodys, von dem die Änderung ausgeht. */
export function bodyEdit(current: string, to: string): NonNullable<OpOf<'issue.edit'>['body']> {
  return { from_hash: bodyHash(current), to };
}

/** Die Issue-Datei so, wie sie in der Arbeitskopie liegt: Ausgangstext für `issue edit` per Editor. */
export async function readIssueFile(
  ctx: ResolvedContext,
  ref: string,
): Promise<{ id: string; path: string; text: string }> {
  const { root, snapshot } = await openSnapshot(ctx);
  const id = resolveIssueRef(snapshot, ref);
  const path = issueFile(id);
  return { id, path, text: await readFile(join(root, path), 'utf8') };
}

/**
 * `issue edit` per Editor (backe.md §2.17): übersetzt den Unterschied zwischen `before` (der Text,
 * von dem der User ausging) und `after` unter dem Lock in Operationen. Ist `before` nicht mehr der
 * Stand des Backlogs, scheitern die `from`-Vorbedingungen (`conflict`). Ohne Änderung oder ohne
 * wirksame Änderung (etwa nur umsortiert) wird nichts geschrieben; das Ergebnis trägt dann die bloße
 * `issue.edit`-Operation ohne Commit, wie bei `editIssue` ohne wirksame Flags. Mehrere Operationen
 * (etwa `issue.edit` und `issue.move`) ergeben einen Batch-Commit und `ops` statt `op`.
 */
export async function editIssueText(
  ctx: ResolvedContext,
  ref: string,
  before: string,
  after: string,
  deps?: WriteDeps,
): Promise<WriteOutcome | WriteOpsOutcome> {
  const derive = (s: BacklogSnapshot, actor: string): Operation | readonly Operation[] => {
    const id = resolveIssueRef(s, ref);
    const noEffect: OpOf<'issue.edit'> = { op: 'issue.edit', id };
    if (after === before) return noEffect;
    const r = translateEdits(s, [{ path: issueFile(id), before, after }], { actor });
    if (r.manual.length > 0) {
      throw new BackeError('validation', m.notExpressibleAsOperation, {
        hint: m.editFileDirectly,
      });
    }
    return r.ops.length === 0 ? noEffect : r.ops;
  };
  return writeOp(ctx, derive, deps);
}

/** Wert der Property oder `null`, wenn sie nicht gesetzt ist (nur eigene Keys zählen). */
function currentProp(issue: Issue, key: string) {
  return (
    (issue.props !== undefined && Object.hasOwn(issue.props, key) ? issue.props[key] : null) ?? null
  );
}

function storedIssue(s: BacklogSnapshot, ref: string) {
  const id = resolveIssueRef(s, ref);
  const current = s.issues.get(id);
  if (current === undefined) throw new BackeError('not_found', m.issueNotFound(id));
  return current;
}

function currentIssue(s: BacklogSnapshot, ref: string) {
  return storedIssue(s, ref).data;
}

/** Leerer oder nur aus Whitespace bestehender Grund ist ein Wertfehler; `undefined` ist erlaubt. */
function checkedReason(reason: string | undefined): string | undefined {
  if (reason !== undefined && reason.trim() === '') {
    throw new BackeError('validation', m.reasonEmpty);
  }
  return reason;
}

export type IssueMoveInput = {
  to: string;
  reason?: string;
  blockedBy?: string[];
  force?: boolean;
};

export async function moveIssue(
  ctx: ResolvedContext,
  ref: string,
  input: IssueMoveInput,
  deps?: WriteDeps,
): Promise<WriteOutcome> {
  const reason = checkedReason(input.reason);
  const to = normalizeStateInput(input.to);
  return writeOp(
    ctx,
    (s) => {
      const issue = currentIssue(s, ref);
      const op: OpOf<'issue.move'> = { op: 'issue.move', id: issue.id, from: issue.state, to };
      if (input.blockedBy !== undefined && input.blockedBy.length > 0) {
        op.blocked_by = input.blockedBy.map((b) => resolveIssueRef(s, b));
      }
      if (input.force === true) op.force = true;
      if (reason !== undefined) op.reason = reason;
      return op;
    },
    deps,
  );
}

/**
 * Beantwortet eine Entscheidung als ein Commit (`backe issue decide`, rueckfragen.md §2.11.3): mit
 * `type: decision` als `issue.decide`, dessen `at` der Write aus seiner Uhr setzt; ohne Typ
 * (`props.kind: decision`, nur Formatversion 1) mit demselben Batch wie die UI
 * (`legacyDecisionAnswerOps`).
 */
export async function decideIssue(
  ctx: ResolvedContext,
  ref: string,
  input: IssueDecideInput,
  deps?: WriteDeps,
): Promise<WriteOutcome | WriteOpsOutcome> {
  return writeOp(
    ctx,
    (s) => {
      const stored = storedIssue(s, ref);
      if (!isLegacyDecision(stored.data, s.config.version)) {
        return decisionAnswerOp(stored.data, input);
      }
      const { choice: choices = [], ...rest } = input;
      const [choice, ...more] = choices;
      const repeated = choices.find((key, n) => choices.indexOf(key) !== n);
      if (repeated !== undefined) {
        throw new BackeError('validation', decisionText.decisionRepeatedOption(repeated));
      }
      if (more.length > 0) {
        throw new BackeError('validation', decisionText.decisionSingleChoice(stored.data.id));
      }
      return legacyDecisionAnswerOps(
        stored.data,
        stored.body,
        choice === undefined ? rest : { ...rest, choice },
        s.config.workflow.strict,
      );
    },
    deps,
  );
}

export async function resumeIssue(
  ctx: ResolvedContext,
  ref: string,
  input: { reason?: string } = {},
  deps?: WriteDeps,
): Promise<WriteOutcome> {
  const reason = checkedReason(input.reason);
  return writeOp(
    ctx,
    (s) => {
      const issue = currentIssue(s, ref);
      // Ein falscher State wird von der Ops-Schicht als ungültiger Übergang gemeldet.
      const op = {
        op: 'issue.resume',
        id: issue.id,
        from: issue.state,
      } as OpOf<'issue.resume'>;
      if (reason !== undefined) op.reason = reason;
      return op;
    },
    deps,
  );
}

export async function reopenIssue(
  ctx: ResolvedContext,
  ref: string,
  input: { to?: string; reason?: string } = {},
  deps?: WriteDeps,
): Promise<WriteOutcome> {
  const reason = checkedReason(input.reason);
  const to = input.to === undefined ? undefined : normalizeStateInput(input.to);
  return writeOp(
    ctx,
    (s) => {
      const issue = currentIssue(s, ref);
      const op = {
        op: 'issue.reopen',
        id: issue.id,
        from: issue.state,
      } as OpOf<'issue.reopen'>;
      if (to !== undefined) op.to = to as NonNullable<OpOf<'issue.reopen'>['to']>;
      if (reason !== undefined) op.reason = reason;
      return op;
    },
    deps,
  );
}

/** `me`, `none` (entfernt die Zuweisung) oder ein Handle. */
export async function assignIssue(
  ctx: ResolvedContext,
  ref: string,
  who: string,
  deps?: WriteDeps,
): Promise<WriteOutcome> {
  return writeOp(
    ctx,
    (s) => {
      const issue = currentIssue(s, ref);
      const to = who === 'none' ? null : resolveHandle(ctx, who);
      return {
        op: 'issue.edit',
        id: issue.id,
        set: { assignee: { from: issue.assignee ?? null, to } },
      };
    },
    deps,
  );
}

export type RankPositionInput =
  | { top: true }
  | { bottom: true }
  | { before: string }
  | { after: string }
  | { value: number };

export async function rankIssue(
  ctx: ResolvedContext,
  ref: string,
  pos: RankPositionInput,
  deps?: WriteDeps,
): Promise<WriteOutcome> {
  return writeOp(
    ctx,
    (s) => {
      const issue = currentIssue(s, ref);
      const op: OpOf<'issue.rank'> = { op: 'issue.rank', id: issue.id, from: issue.rank ?? null };
      if ('top' in pos) op.top = true;
      else if ('bottom' in pos) op.bottom = true;
      else if ('before' in pos) op.before = resolveIssueRef(s, pos.before);
      else if ('after' in pos) op.after = resolveIssueRef(s, pos.after);
      else op.value = pos.value;
      return op;
    },
    deps,
  );
}

/**
 * Zerlegt das Ziel von `issue link` (repos.md §2.7): ein bekannter Nick oder der Nick des
 * Kandidaten `candidate` (repos.md §2.6) mit optionalem `@ref`, sonst eine URL, deren Ref nach dem
 * letzten `@` steht, wenn dahinter kein `:` folgt und der Teil davor eine normalisierbare URL
 * ungleich `git` ist (`git@host:pfad` bleibt ganz).
 */
function parseLinkTarget(
  s: BacklogSnapshot,
  target: string,
  candidate: string | undefined,
): { repo: string; ref?: string } | { url: string; ref?: string } {
  const first = target.split('@', 1)[0] ?? '';
  const at = target.lastIndexOf('@');
  // Ein `:` hinter dem letzten `@` macht aus dem Ziel nie Repo plus Ref (`git@host:pfad`).
  if ((s.repos.has(first) || first === candidate) && !target.slice(at + 1).includes(':')) {
    const { name, ref } = parseRepoRef(target);
    return ref === undefined ? { repo: name } : { repo: name, ref };
  }
  if (at > 0) {
    const head = target.slice(0, at);
    const tail = target.slice(at + 1);
    if (head !== 'git' && !tail.includes(':') && normalizable(head)) {
      if (!isGitArg(tail) || !isGitRef(tail)) {
        throw new BackeError('validation', m.invalidRef(tail));
      }
      return { url: head, ref: tail };
    }
  }
  normalizeRepoUrl(target);
  return { url: target };
}

function normalizable(url: string): boolean {
  try {
    normalizeRepoUrl(url);
    return true;
  } catch {
    return false;
  }
}

/**
 * `issue link` (repos.md §2.7), ohne `target` mit dem Project-Repo des Kontexts. Ist das Ziel
 * dieses Repo, trägt ein Kandidat sich im selben Batch ein und wird danach gebunden (repos.md §2.6).
 */
export async function linkIssue(
  ctx: ResolvedContext,
  ref: string,
  target?: string,
  deps?: WriteDeps,
): Promise<WriteOutcome | WriteOpsOutcome> {
  if (target === undefined) {
    assertNamed(ctx);
    if (typeof ctx.repo.value !== 'string') {
      throw new BackeError('usage', m.noRepoContext, { hint: m.noRepoContextHint });
    }
  }
  const goal = target ?? (ctx.repo.value as string);
  const nick = contextRepoIn(ctx, [goal]);
  const candidate = ctx.repo.isNew === true ? nick : undefined;
  const reg = nick === undefined ? undefined : await registrationOp(ctx, nick);
  let used = false;
  const out = await writeOp(
    ctx,
    (s) => {
      const link = parseLinkTarget(s, goal, candidate);
      // `git@host:pfad` beginnt mit einem Nick `git`, nennt aber eine URL.
      used = 'repo' in link && link.repo === nick;
      const op: Operation = { op: 'issue.link', id: resolveIssueRef(s, ref), ...link };
      return used ? withRegistration(s, reg, op) : op;
    },
    deps,
  );
  return used ? withBinding(ctx, out, deps) : out;
}

export async function unlinkIssue(
  ctx: ResolvedContext,
  ref: string,
  repo: string,
  deps?: WriteDeps,
): Promise<WriteOutcome> {
  return writeOp(
    ctx,
    (s) => ({ op: 'issue.unlink', id: resolveIssueRef(s, ref), repo: parseRepoRef(repo).name }),
    deps,
  );
}

export async function deleteIssue(
  ctx: ResolvedContext,
  ref: string,
  input: { force?: boolean; children?: 'orphan' | 'recursive' } = {},
  deps?: WriteDeps,
): Promise<WriteOutcome> {
  return writeOp(
    ctx,
    (s) => {
      const op: OpOf<'issue.delete'> = { op: 'issue.delete', id: resolveIssueRef(s, ref) };
      if (input.force === true) op.force = true;
      if (input.children !== undefined) op.children = input.children;
      return op;
    },
    deps,
  );
}
