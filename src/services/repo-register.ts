/**
 * Automatische Registrierung des Project-Repos aus dem Kontext (repos.md §2.6): `repo.add` im
 * Batch mit dem Write, der den Kandidaten an ein Issue schreibt, und danach die Bindung der Wurzel.
 */
import { bindingOf, bindRepo, boundNick } from '../context/repo-bindings.ts';
import type { ResolvedContext } from '../context/resolve.ts';
import { BackeError, isSystemError } from '../core/errors.ts';
import { defaultBranch, gitRemotes } from '../git/query.ts';
import { repoAddSatisfied } from '../ops/entity-ops.ts';
import { canonicalOf } from '../ops/issue-ops.ts';
import type { Notice } from '../ops/notice.ts';
import type { Operation, OpOf } from '../ops/operation.ts';
import { type BacklogSnapshot, loadRepoRegistry } from '../store/snapshot.ts';
import { m } from './repo-register.messages.ts';

/**
 * Inhalt eines `repo.add` für den Clone mit der Wurzel `root`: `url` des ersten Remotes mit
 * kanonischer Form (`origin` zuerst), `default_ref` der Branch, auf den dessen `HEAD` zeigt, sonst
 * der ausgecheckte Branch.
 */
export async function repoAddFields(root: string): Promise<{ url?: string; default_ref?: string }> {
  const remote = (await gitRemotes(root)).find((r) => canonicalOf(r.url) !== undefined);
  const ref = await defaultBranch(root, remote?.name);
  return {
    ...(remote === undefined ? {} : { url: remote.url }),
    ...(ref === undefined ? {} : { default_ref: ref }),
  };
}

/** Das `repo.add` für `nick`, wenn er der noch nicht eingetragene Kandidat des Kontexts ist. */
export async function registrationOp(
  ctx: ResolvedContext,
  nick: string,
): Promise<OpOf<'repo.add'> | undefined> {
  const { root } = ctx.repo;
  if (ctx.repo.isNew !== true || ctx.repo.value !== nick || root === undefined) return undefined;
  return { op: 'repo.add', name: nick, ...(await repoAddFields(root)) };
}

/**
 * `op` (eine Operation oder schon ein Batch) mit `reg` davor als Batch. Ist `repo.add` im Snapshot
 * schon erfüllt (`repoAddSatisfied`), entfällt es, etwa beim zweiten Write mit demselben Kontext;
 * jeder andere Stand bleibt der Ops-Schicht (`exists`).
 */
export function withRegistration(
  s: BacklogSnapshot,
  reg: OpOf<'repo.add'> | undefined,
  op: Operation | Operation[],
): Operation | Operation[] {
  if (reg === undefined) return op;
  if (repoAddSatisfied(s.repos.get(reg.name as string)?.data, reg)) return op;
  return Array.isArray(op) ? [reg, ...op] : [reg, op];
}

/** Ein Write, der das Project-Repo des Kontexts braucht, scheitert an einem Kandidaten ohne Nick. */
export function assertNamed(ctx: ResolvedContext): void {
  if (ctx.repo.unnamed === true) {
    throw new BackeError('conflict', m.unnamed, { hint: m.unnamedHint });
  }
}

/**
 * Hat `nick` eine Entität in der Arbeitskopie? Lässt sie sich nicht lesen (`BackeError`,
 * Systemfehler), gilt nein: Der Write steht schon, und die Warnung nennt dann `--unset`. Jeder
 * andere Fehler geht weiter.
 */
async function hasEntity(workingCopy: string, nick: string): Promise<boolean> {
  try {
    return (await loadRepoRegistry(workingCopy)).has(nick);
  } catch (err) {
    if (err instanceof BackeError || isSystemError(err)) return false;
    throw err;
  }
}

/**
 * Bindet nach dem Write die Wurzel des Clones an den Nick des Kontexts, wenn er als Kandidat
 * (`new`) oder über einen Remote gefunden wurde und hier ungebunden ist. Bindet die Wurzel schon
 * einen anderen Nick, nennt eine Warnung ihn, wie der Pfad frei wird und dass danach `repo add`
 * bindet. Scheitert das Binden mit einem `BackeError` oder einem Systemfehler (`code` wie
 * `EACCES`), ist das eine Warnung: Der Write steht, und der nächste im Clone bindet. Jeder andere
 * Fehler geht weiter. `deps.bind` ersetzt `bindRepo` in Tests.
 */
export async function bindContextRepo(
  ctx: ResolvedContext,
  deps: { bind?: typeof bindRepo } = {},
): Promise<{ notices: Notice[]; warnings: string[] }> {
  const none = { notices: [], warnings: [] };
  const { value: nick, root, source } = ctx.repo;
  if (typeof nick !== 'string' || root === undefined) return none;
  if (source.kind !== 'new' && source.kind !== 'remote') return none;
  const backlog = ctx.backlog.value;
  if ((await bindingOf(ctx.userConfig, ctx.homes, backlog, nick)) !== undefined) return none;
  // Ein Pfad hat höchstens einen Nick (repos.md §2.4). Bindet die Wurzel schon einen anderen,
  // bindet auch kein späterer Write: Der Nick ist dann bekannt (Stufe 1). Frei wird der Pfad mit
  // `repo rm`, solange der andere Nick eine Entität hat, sonst mit `--unset`; danach `repo add`.
  const other = boundNick(ctx.userConfig, ctx.homes, backlog, root);
  if (other !== undefined && other !== nick) {
    const free = (await hasEntity(ctx.backlog.workingCopy, other))
      ? `backe repo rm ${other}`
      : `backe config set backlogs.${backlog}.repos.${other} --unset`;
    return { notices: [], warnings: [m.rootBoundToOther(nick, root, other, free)] };
  }
  try {
    const result = await (deps.bind ?? bindRepo)(ctx.homes, backlog, nick, root);
    if (result === 'unchanged') return none;
    const notice: Notice = {
      code: 'repo_registered',
      message: m.registered(nick, root),
      ids: [],
      repo: nick,
      path: root,
    };
    return { notices: [notice], warnings: [] };
  } catch (err) {
    // Nur ein Fehler der Sache (Config, Lock, Dateisystem) wird zur Warnung; ein Programmfehler nicht.
    if (err instanceof BackeError || isSystemError(err)) {
      return { notices: [], warnings: [m.bindFailed(nick, root, err.message)] };
    }
    throw err;
  }
}
