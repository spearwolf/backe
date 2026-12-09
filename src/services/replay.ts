/**
 * Semantisches Replay (backe.md §2.16.4): Die lokalen Commits werden zu Einheiten und auf einen
 * Remote-Stand neu angewendet — Operationen mit voller Prüfung, `manual`-Commits per Dreiwege-Merge
 * je Pfad. Jede Einheit mit Wirkung wird ein neuer Commit, signiert mit dem Key ihres Akteurs
 * (backe.md §2.16.2), gebaut rein aus Git-Objekten: Arbeitsbaum, Index und Refs bleiben, wie sie
 * sind, und in die Konfliktablage schreibt erst der Aufrufer.
 */
import { BackeError } from '../core/errors.ts';
import { defaultRandomBytes } from '../core/ids.ts';
import type { Comment } from '../core/schemas.ts';
import { commitChanges } from '../git/commit-changes.ts';
import type { GitEnv } from '../git/exec.ts';
import {
  type CommitInfo,
  listCommits,
  objectInfo,
  readBlobs,
  removedHandles,
  treeChanges,
} from '../git/history.ts';
import { parseCommitMessage, TRAILER_ACTOR, TRAILER_OP } from '../git/message.ts';
import { gitTreeSource } from '../git/tree-source.ts';
import { type ApplyContext, applyOperation, commentsNeeded } from '../ops/apply.ts';
import { applyBatch } from '../ops/batch.ts';
import { violation } from '../ops/invariants.ts';
import type { Notice } from '../ops/notice.ts';
import {
  decodeBatchBody,
  type Operation,
  type OpOf,
  parseOpTrailer,
  substituteIds,
} from '../ops/operation.ts';
import { isViolation, rewriteCollisions, taintKeys } from '../ops/replay.ts';
import type { FileChange } from '../store/files.ts';
import { attachmentsDir, GITATTRIBUTES, hasLfsRule, isLfsPath } from '../store/layout.ts';
import {
  type BacklogSnapshot,
  listCommentsFrom,
  loadSnapshotFrom,
  type StoredEntity,
} from '../store/snapshot.ts';
import { overlaySource, type TreeSource } from '../store/source.ts';
import { checkMigration } from './decision-history.ts';
import { isoNow } from './env.ts';
import { type ManualResolver, manualChanges } from './manual-merge.ts';
import { m } from './replay.messages.ts';
import type { ConflictEntry, ConflictUnit } from './sync-state.ts';
import { readWritten } from './verify.ts';
import { builtSignature, loadStates, signatureCache, signatureReasons } from './verify-state.ts';
import { manualMessage, opMessage, touches } from './write.ts';

export type ReplayUnit = {
  sha: string;
  subject: string;
  /** `Backe-Actor` des Ursprungs-Commits; mit seinem Key wird die Einheit neu signiert. */
  actor: string;
  kind: 'op' | 'batch' | 'manual';
  ops: Operation[];
};

export type { ManualConflictPath, ManualResolver } from './manual-merge.ts';

export type ReplayResult = {
  /** Der letzte gebaute Commit; ohne einen ist es `onto`. */
  head: string;
  /** Einheiten, die einen Commit ergaben. */
  replayed: number;
  /** Abgelegte Einheiten samt Folgeeinheiten; geschrieben werden sie erst vom Aufrufer. */
  conflicts: ConflictEntry[];
  /** Die Claim-Einheit scheiterte an einer Verletzung; sie geht nicht in die Konfliktablage. */
  claimLost?: { id: string; error: BackeError };
  /**
   * Der neu signierte Commit der Claim-Einheit; ohne Claim, ohne Wirkung oder bei `claimLost`
   * `undefined`. Eine weitere Runde erkennt den Claim nur an diesem SHA.
   */
  claimSha?: string;
  notices: Notice[];
};

/** Signier-Key und Commit-Autor eines Akteurs. */
export type Signing = { key: string; author: { name: string; email: string } };

export type ReplayInput = {
  onto: string;
  units: readonly ReplayUnit[];
  /** Key und Autor je Akteur der Einheiten. */
  signer: (actor: string) => Signing;
  env: GitEnv;
  now: () => Date;
  randomBytes?: (n: number) => Uint8Array;
  /** Commit der Claim-Einheit (backe.md §2.16.5). */
  claimSha?: string;
  resolveManual?: ManualResolver;
};

const short = (sha: string) => sha.slice(0, 7);

// --- Einheiten lesen ------------------------------------------------------------------------

function foreign(sha: string): BackeError {
  return new BackeError('verify', m.foreignCommit(short(sha)), {
    hint: m.foreignCommitHint,
  });
}

/** Die Einheit aus der Message; `undefined`, wenn Akteur oder Operation nicht lesbar sind. */
function unitOf(commit: CommitInfo): ReplayUnit | undefined {
  const { subject, body, trailers } = parseCommitMessage(commit.message);
  const actor = trailers.get(TRAILER_ACTOR) ?? [];
  const op = trailers.get(TRAILER_OP) ?? [];
  if (actor.length !== 1 || op.length !== 1) return undefined;
  try {
    const trailer = parseOpTrailer(op[0] as string);
    const base = { sha: commit.sha, subject, actor: actor[0] as string };
    switch (trailer.kind) {
      case 'op':
        return { ...base, kind: 'op', ops: [trailer.op] };
      case 'manual':
        return { ...base, kind: 'manual', ops: [] };
      case 'batch': {
        const ops = decodeBatchBody(body ?? '');
        return ops.length === 0 ? undefined : { ...base, kind: 'batch', ops };
      }
      default:
        return undefined;
    }
  } catch (err) {
    if (err instanceof BackeError) return undefined;
    throw err;
  }
}

function isInitRoot(commit: CommitInfo): boolean {
  if (commit.parents.length > 0) return false;
  return parseCommitMessage(commit.message).trailers.get(TRAILER_OP)?.[0] === 'init';
}

/** Ein lokaler Commit und seine Einheit; ohne gültigen backe-Commit keine. */
export type LocalCommit = { commit: CommitInfo; unit: ReplayUnit | undefined };

/**
 * Die Commits `base..head`, älteste zuerst (ohne `base`: ab der Wurzel; der `init`-Commit an der
 * Wurzel zählt nie), je mit ihrer Einheit, wenn der Commit ein backe-Commit ist: genau ein
 * `Backe-Actor`, gültig signiert mit einem aktiven Key genau dieses Users im Users-Stand seines
 * Parents, `Backe-Op` lesbar. Die Arbeitskopie gehört dem Host, nicht einer Identität (backe.md
 * §2.16.1): Lokale Commits verschiedener Akteure sind gleichermaßen eigene. Ein Merge-Commit ist
 * `verify`. Die Signatur der Commits einer Kette von Writes (`readWritten`), die auf diesem
 * Abschnitt liegen, liest `builtSignature` wie beim Aufzeichnen; nur die übrigen prüft git.
 */
export async function localCommits(
  wc: string,
  range: { base: string | undefined; head: string },
): Promise<LocalCommit[]> {
  const commits = (await listCommits(wc, { from: range.base, to: range.head })).filter(
    (c) => !isInitRoot(c),
  );
  const merge = commits.find((c) => c.parents.length > 1);
  if (merge !== undefined) {
    throw new BackeError('verify', m.mergeCommit(short(merge.sha)));
  }
  // Der Abschnitt ist linear: Die Kette sind die Commits nach `from` bis `head`; liegt `from`
  // nicht auf ihm, ist es ein Vorfahre der Basis, und die Kette reicht bis zum ersten Commit.
  const written = await readWritten(wc);
  const end = commits.findIndex((c) => c.sha === written?.head);
  const start = end < 0 ? -1 : commits.findIndex((c) => c.sha === written?.from);
  const built = new Set(commits.slice(start + 1, end + 1));
  const parents = [...new Set(commits.flatMap((c) => c.parents))];
  const states = await loadStates(wc, parents);
  const stateOf = (c: CommitInfo) =>
    c.parents[0] === undefined ? undefined : states.get(c.parents[0]);
  const sigs = signatureCache(wc);
  await sigs.prefetch(
    commits.flatMap((commit) => {
      const state = stateOf(commit);
      return state === undefined || built.has(commit) ? [] : [{ commit, state }];
    }),
  );
  const out: LocalCommit[] = [];
  for (const commit of commits) {
    const state = stateOf(commit);
    const unit = unitOf(commit);
    if (state === undefined || unit === undefined) {
      out.push({ commit, unit: undefined });
      continue;
    }
    const sig = built.has(commit)
      ? builtSignature(commit.gpgsig, state)
      : await sigs.of(commit, state);
    const reasons = signatureReasons(sig, commit.gpgsig, state.users);
    const valid = reasons.length === 0 && sig?.principal === unit.actor;
    out.push({ commit, unit: valid ? unit : undefined });
  }
  return out;
}

/**
 * Die Commits `base..head` als Einheiten (`localCommits`). Jeder Commit muss ein backe-Commit
 * sein, sonst `verify` mit dem Hinweis auf `backe commit --resign`.
 */
export async function readUnits(
  wc: string,
  range: { base: string | undefined; head: string },
): Promise<ReplayUnit[]> {
  const units: ReplayUnit[] = [];
  for (const { commit, unit } of await localCommits(wc, range)) {
    if (unit === undefined) throw foreign(commit.sha);
    units.push(unit);
  }
  return units;
}

// --- Bausteine des Replays ------------------------------------------------------------------

/** Erster Parent von `sha`; beim Wurzel-Commit `undefined`. */
async function parentOf(wc: string, sha: string): Promise<string | undefined> {
  const spec = `${sha}^`;
  return (await objectInfo(wc, [spec])).get(spec)?.oid;
}

/** `<sha>:<pfad>` des Anhangs einer `attach.add` im Ursprungs-Commit, aus ihrer ursprünglichen ID. */
const attachmentSource = (sha: string, op: Extract<Operation, { op: 'attach.add' }>) =>
  `${sha}:${attachmentsDir(op.id)}/${op.file}`;

/**
 * `attach.add` ist ohne Inhalt aufgezeichnet (backe.md §2.8); er kommt als Blob unverändert aus dem
 * Ursprungs-Commit, unter dem Pfad aus der ursprünglichen ID — auch ein LFS-Pointer. Fehlt die
 * Datei dort, hat eine spätere Operation derselben Einheit sie wieder entfernt; dann zählt ihr
 * Inhalt nicht, und ein leerer steht für ihn.
 */
async function withAttachmentContent(wc: string, unit: ReplayUnit): Promise<Operation[]> {
  const spec = (op: Extract<Operation, { op: 'attach.add' }>) => attachmentSource(unit.sha, op);
  const wanted = unit.ops.flatMap((op) =>
    op.op === 'attach.add' && op.file !== undefined && op.content === undefined ? [spec(op)] : [],
  );
  if (wanted.length === 0) return [...unit.ops];
  const blobs = await readBlobs(wc, wanted);
  return unit.ops.map((op) =>
    op.op === 'attach.add' && op.file !== undefined && op.content === undefined
      ? { ...op, content: new Uint8Array(blobs.get(spec(op)) ?? []) }
      : op,
  );
}

/**
 * Führt die Einheit die LFS-Regel ein (backe.md §2.8), übernimmt der neue Commit jeden Anhang,
 * den der Ursprungs-Commit über seine Operationen hinaus als Pointer neu abgelegt hat — aber nur,
 * wenn der Blob im aktuellen Stand noch der aus dem Parent des Ursprungs-Commits ist.
 */
async function renormalized(
  wc: string,
  unit: ReplayUnit,
  head: string,
  before: BacklogSnapshot,
  changes: readonly FileChange[],
): Promise<FileChange[]> {
  const attributes = changes.findLast((c) => c.path === GITATTRIBUTES);
  if (attributes === undefined || hasLfsRule(before.attributes)) return [];
  if (attributes.content === null) return [];
  if (!hasLfsRule(Buffer.from(attributes.content).toString('utf8'))) return [];
  const parent = await parentOf(wc, unit.sha);
  if (parent === undefined) return [];
  const own = (await treeChanges(wc, parent, unit.sha))
    .map((c) => c.path)
    .filter((p) => isLfsPath(p) && !changes.some((c) => touches(c, p)));
  const info = await objectInfo(
    wc,
    own.flatMap((p) => [`${head}:${p}`, `${parent}:${p}`]),
  );
  const keep = own.filter((p) => {
    const current = info.get(`${head}:${p}`);
    return current !== undefined && current.oid === info.get(`${parent}:${p}`)?.oid;
  });
  const blobs = await readBlobs(
    wc,
    keep.map((p) => `${unit.sha}:${p}`),
  );
  return keep.flatMap((p) => {
    const content = blobs.get(`${unit.sha}:${p}`);
    return content == null ? [] : [{ path: p, content }];
  });
}

/** Kommentare, die die Operationen brauchen, aus dem aktuellen Stand. */
async function commentsFor(
  src: () => TreeSource,
  ops: readonly Operation[],
): Promise<Map<string, StoredEntity<Comment>[]>> {
  const comments = new Map<string, StoredEntity<Comment>[]>();
  for (const id of new Set(ops.flatMap(commentsNeeded))) {
    comments.set(id, await listCommentsFrom(src(), id));
  }
  return comments;
}

/** IDs, die die `issue.create`s der Operationen vergeben. */
const createdIds = (ops: readonly Operation[]) =>
  ops.flatMap((op) => (op.op === 'issue.create' && op.id !== undefined ? [op.id] : []));

/** Die Operation, wie sie in der Ablage steht: ohne den Inhalt eines Anhangs. */
function withoutContent(op: Operation): Operation {
  if (op.op !== 'attach.add') return op;
  const { content: _, ...rest } = op;
  return rest;
}

/**
 * Eine Einheit für die Ablage: `ops` mit den umgeschriebenen IDs, `sources` je `attach.add` mit
 * Datei die Herkunft ihres Inhalts aus den ursprünglichen Operationen (Index → `<sha>:<pfad>`).
 */
function conflictUnit(unit: ReplayUnit, ops: readonly Operation[]): ConflictUnit {
  const sources: Record<number, string> = {};
  for (const [i, op] of unit.ops.entries()) {
    if (op.op === 'attach.add' && op.file !== undefined)
      sources[i] = attachmentSource(unit.sha, op);
  }
  return {
    sha: unit.sha,
    subject: unit.subject,
    kind: unit.kind,
    ops: ops.map(withoutContent),
    ...(Object.keys(sources).length === 0 ? {} : { sources }),
  };
}

function reasonOf(err: BackeError): ConflictEntry['reason'] {
  const details = err.details as { reason: string; ids?: unknown };
  const ids = Array.isArray(details.ids) ? (details.ids as string[]) : undefined;
  return {
    code: err.code,
    message: err.message,
    reason: details.reason,
    ...(ids === undefined ? {} : { ids }),
  };
}

// --- Replay ---------------------------------------------------------------------------------

/**
 * Eine Umstellung, die auf `head` neu angewendet wird, muss dort auch nach der Historie stimmen
 * (rueckfragen.md §2.11.6): Das Apply sieht keine Historie, `checkMigration` schon. Passt sie nicht
 * mehr — etwa weil der Remote eine Entscheidung inzwischen neu beantwortet hat —, ist das eine
 * verletzte Vorbedingung, und die Einheit geht in die Konfliktablage statt in einen Commit, den
 * `verify` ablehnt.
 */
async function assertMigrationFits(
  wc: string,
  head: string,
  op: OpOf<'backlog.migrate'>,
  changes: readonly FileChange[],
  actor: string,
): Promise<void> {
  const texts = changes.map((c) => ({
    path: c.path,
    after: c.content === null ? null : Buffer.from(c.content).toString('utf8'),
  }));
  const { reasons } = await checkMigration(wc, head, op, texts, actor);
  if (reasons.length > 0) {
    throw violation('precondition', reasons.join('; '), { hint: m.migrateAgainHint });
  }
}

/**
 * Wendet `units` der Reihe nach auf `onto` an (backe.md §2.16.4) und baut je Einheit mit Wirkung
 * einen neuen signierten Commit. `op`/`batch`: Kollisionen umschreiben, dann voll geprüft
 * anwenden; eine Verletzung legt die Einheit samt ihrer Folgeeinheiten ab. Claims nie: Die
 * Claim-Einheit (`claimSha`) endet als `claimLost`, jede andere Einheit nur aus `issue.claim` fällt
 * mit dem Hinweis `Claim <id> verloren: <grund>` weg; beide werden ohne Folgeprüfung versucht und
 * belasten nichts. `manual`: Dreiwege je
 * Pfad. Jeder andere Fehler bricht ab; dann ist nichts geschehen außer losen Git-Objekten.
 */
export async function replayOnto(wc: string, input: ReplayInput): Promise<ReplayResult> {
  const now = isoNow(input.now());
  const random = input.randomBytes ?? defaultRandomBytes;
  let head = input.onto;
  let base = await gitTreeSource(wc, head);
  let pending: FileChange[] = [];
  let snapshot = await loadSnapshotFrom(base, `Commit ${short(head)}`);
  const ids = new Map<string, string>();
  const tainted = new Map<string, ConflictEntry>();
  const conflicts: ConflictEntry[] = [];
  const notices: Notice[] = [];
  let replayed = 0;
  let claimLost: ReplayResult['claimLost'];
  let claimSha: string | undefined;

  const commit = async (actor: string, changes: readonly FileChange[], message: string) => {
    const { key, author } = input.signer(actor);
    head = await commitChanges(wc, { parent: head, changes, message, key, author, env: input.env });
    replayed++;
  };
  const taint = (entry: ConflictEntry, ops: readonly Operation[]) => {
    for (const k of taintKeys(ops, createdIds(ops))) if (!tainted.has(k)) tainted.set(k, entry);
  };
  /** `<YYYYMMDDTHHMMSSZ>-<6 hex>`; ist die ID in dieser Runde schon vergeben, zählt sie weiter. */
  const entryId = () => {
    const stamp = now.replace(/[-:]/g, '');
    let n = Buffer.from(random(3)).readUIntBE(0, 3);
    const idOf = () => `${stamp}-${n.toString(16).padStart(6, '0')}`;
    while (conflicts.some((e) => e.id === idOf())) n = (n + 1) % 0x1000000;
    return idOf();
  };

  for (const unit of input.units) {
    if (unit.kind === 'manual') {
      const parent = await parentOf(wc, unit.sha);
      const changes = await manualChanges(wc, { ...unit, parent }, head, input.resolveManual);
      if (changes.length === 0) continue;
      await commit(unit.actor, changes, manualMessage(unit.subject, unit.actor));
      base = await gitTreeSource(wc, head);
      pending = [];
      snapshot = await loadSnapshotFrom(base, `Commit ${short(head)}`);
      continue;
    }
    const isClaim = unit.sha === input.claimSha;
    // Ein Claim landet nie in der Konfliktablage, auch ohne `claimSha` (backe.md §2.16.5).
    const claimOnly = unit.ops.length > 0 && unit.ops.every((op) => op.op === 'issue.claim');
    if (!isClaim && !claimOnly) {
      const named = unit.ops.map((op) => substituteIds(op, ids));
      const followed = taintKeys(named, createdIds(named))
        .map((k) => tainted.get(k))
        .find((e) => e !== undefined);
      if (followed !== undefined) {
        followed.units.push(conflictUnit(unit, named));
        taint(followed, named);
        continue;
      }
    }
    const rewrite = rewriteCollisions(snapshot, await withAttachmentContent(wc, unit), ids, {
      randomBytes: random,
    });
    const { ops } = rewrite;
    const ctx: ApplyContext = {
      actor: unit.actor,
      now,
      randomBytes: random,
      comments: await commentsFor(() => overlaySource(base, pending), ops),
      removedHandles: ops.some((op) => op.op === 'user.add')
        ? await removedHandles(wc, head)
        : undefined,
    };
    let applied: { snapshot: BacklogSnapshot; changes: FileChange[]; recorded: Operation[] };
    try {
      if (unit.kind === 'batch') {
        applied = applyBatch(snapshot, ops, ctx);
      } else {
        const r = applyOperation(snapshot, ops[0] as Operation, ctx);
        applied = { ...r, recorded: [r.recorded] };
        if (r.recorded.op === 'backlog.migrate') {
          await assertMigrationFits(wc, head, r.recorded, r.changes, unit.actor);
        }
      }
    } catch (err) {
      if (!isViolation(err)) throw err;
      if (isClaim) {
        const claim = ops.find((op) => op.op === 'issue.claim');
        if (claim === undefined) {
          throw new BackeError('unexpected', m.claimUnitWithoutClaim(short(unit.sha)));
        }
        claimLost = { id: claim.id, error: err };
        continue;
      }
      if (claimOnly) {
        const ids = ops.map((op) => (op as { id: string }).id);
        notices.push({
          code: 'claim_lost',
          message: m.claimLost(ids.join(', '), err.message),
          ids,
        });
        continue;
      }
      const entry: ConflictEntry = {
        version: 1,
        id: entryId(),
        created: now,
        onto: input.onto,
        reason: reasonOf(err),
        units: [conflictUnit(unit, ops)],
      };
      conflicts.push(entry);
      taint(entry, ops);
      continue;
    }
    // Umbenennungen einer abgelegten Einheit stehen in ihren Ops, nicht in den Hinweisen.
    notices.push(...rewrite.notices);
    if (applied.changes.length === 0) continue;
    const extra = await renormalized(wc, unit, head, snapshot, applied.changes);
    const changes = [...applied.changes, ...extra];
    await commit(unit.actor, changes, opMessage(unit.kind, applied.recorded, unit.actor));
    if (isClaim) claimSha = head;
    pending = [...pending, ...changes];
    snapshot = applied.snapshot;
  }
  return {
    head,
    replayed,
    conflicts,
    ...(claimLost === undefined ? {} : { claimLost }),
    ...(claimSha === undefined ? {} : { claimSha }),
    notices,
  };
}
