/**
 * `verify` (backe.md §2.13): prüft jeden Commit seit dem Vertrauensanker — Signatur, `Backe-Actor`,
 * Identitätsschutz — gegen den letzten vertrauenswürdigen Stand und lässt Commits passieren, die
 * ein Admin in `.backe/quarantine.jsonc` eingetragen hat.
 *
 * Ein ungültiger Commit verleiht keine Rechte: Ab dem ersten ungültigen Commit gilt für alle
 * folgenden der Stand vor ihm (eingefroren), bis eine gültige Quarantäne alle bis dahin ungültigen
 * Commits deckt; danach zählt wieder der Stand des jeweiligen Parents. Solange der Stand
 * eingefroren ist, baut eine Änderung an einem Pfad, dessen Inhalt vom eingefrorenen Stand abweicht,
 * auf den ungültigen Commits auf und ist selbst ungültig (`taintReasons`).
 */
import { z } from 'zod';
import type { ResolvedContext } from '../context/resolve.ts';
import { compareCodeUnits } from '../core/compare.ts';
import { BackeError } from '../core/errors.ts';
import { shortSha } from '../core/ids.ts';
import { BacklogConfigSchema, type Quarantine, QuarantineSchema } from '../core/schemas.ts';
import {
  type CommitInfo,
  isAncestor,
  listCommits,
  objectInfo,
  prefetchTreeChanges,
  type RawChange,
  readBlobs,
  removedHandles,
  resolveCommit,
  rootCommits,
  type Signature,
  treeChanges,
} from '../git/history.ts';
import { readLocalState, writeLocalState } from '../git/local-state.ts';
import { parseCommitMessage, TRAILER_ACTOR, TRAILER_OP } from '../git/message.ts';
import { isAdmin } from '../ops/admin.ts';
import { type OpOf, parseOpTrailer } from '../ops/operation.ts';
import { propViolations } from '../ops/props.ts';
import { checkCommitPolicy, type TreeChange } from '../ops/verify-policy.ts';
import { BACKLOG_CONFIG, classifyPath, QUARANTINE } from '../store/layout.ts';
import { loadSnapshot, readableComments, type StoredEntity } from '../store/snapshot.ts';
import { checkMigration, migrateOp, migrationRevert } from './decision-history.ts';
import { requireRoot } from './read.ts';
import { m } from './verify.messages.ts';
import {
  builtSignature,
  loadStates,
  parseJsoncAs,
  REGULAR_FILE,
  type State,
  signatureCache,
  signatureReasons,
} from './verify-state.ts';

export type VerifyFinding = { sha: string; subject: string; reasons: string[] };
export type QuarantinedFinding = VerifyFinding & {
  decision: 'accepted' | 'reverted';
  note: string;
};
export type VerifyReport = {
  anchor: string;
  to: string;
  checked: number;
  invalid: VerifyFinding[];
  quarantined: QuarantinedFinding[];
  notices: string[];
};
/**
 * `ancestor` ersetzt `verified` in der Abstammungsprüfung: Beim Sync ist das `upstream`, weil
 * `verified` auf ungepushte lokale Commits zeigen darf, die dem Remote fehlen.
 */
export type VerifyOptions = { since?: string; to?: string; record?: boolean; ancestor?: string };

export type VerifyMode = z.infer<typeof BacklogConfigSchema.shape.verify>;

/** `basis` ist der Commit, gegen dessen Stand der Commit beurteilt wurde. */
type Checked = VerifyFinding & { notices: string[]; quarantine?: Quarantine; basis: string };

// --- Bereich und Anker ----------------------------------------------------------------------

/** `descent: false` überlässt die Abstammungsprüfung dem Aufrufer, der den Bereich schon geprüft hat. */
async function resolveRange(wc: string, opts: VerifyOptions, descent = true) {
  const anchor = await readLocalState(wc, 'anchor');
  if (anchor === undefined) throw new BackeError('verify', m.noTrustAnchor(wc));
  const toRev = opts.to ?? 'HEAD';
  const to = await resolveCommit(wc, toRev);
  const roots = await rootCommits(wc, to);
  if (roots.length !== 1 || roots[0] !== anchor) {
    throw new BackeError('verify', m.historyMismatch(toRev));
  }
  const verified = await readLocalState(wc, 'verified');
  const ancestor = opts.ancestor ?? verified;
  if (descent && ancestor !== undefined && !(await isAncestor(wc, ancestor, to))) {
    throw new BackeError('verify', m.notDescendantOfVerified(toRev, shortSha(ancestor)));
  }
  const since = opts.since === undefined ? undefined : await resolveCommit(wc, opts.since);
  if (since !== undefined && !(await isAncestor(wc, since, to))) {
    throw new BackeError('validation', m.sinceNotAncestor(shortSha(since), shortSha(to)));
  }
  if (opts.record && since !== undefined) {
    const covered = verified !== undefined && (await isAncestor(wc, since, verified));
    if (!covered) {
      throw new BackeError('validation', m.recordSinceUnverified(opts.since as string), {
        hint: m.recordSinceUnverifiedHint,
      });
    }
  }
  return { anchor, to, since };
}

// --- Einzelner Commit -----------------------------------------------------------------------

function actorReasons(actors: readonly string[], sig: Signature | undefined): string[] {
  if (actors.length === 0) return [m.actorMissing];
  if (actors.length > 1) return [m.actorRepeated];
  if (sig?.status === 'G' && sig.principal !== actors[0]) {
    return [m.signerIsNotActor(sig.principal, actors[0] as string)];
  }
  return [];
}

function opNotice(sha: string, ops: readonly string[]): string[] {
  if (ops.length === 0) return [m.opMissing(shortSha(sha))];
  try {
    if (ops.length > 1) throw new Error('multiple op trailers');
    parseOpTrailer(ops[0] as string);
    return [];
  } catch {
    return [m.opUndecodable(shortSha(sha))];
  }
}

function anchorReasons(state: State, actor: string | undefined, ops: readonly string[]): string[] {
  const reasons: string[] = [];
  if (ops.length !== 1 || ops[0] !== 'init') reasons.push(m.anchorWithoutInit);
  if (typeof state.config === 'string') {
    reasons.push(m.notVerifiable(BACKLOG_CONFIG, state.config));
  } else if (actor !== undefined && !isAdmin(state.config, actor, state.users.get(actor))) {
    reasons.push(m.actorNotAdminInAnchor(actor));
  }
  return reasons;
}

const policyRelevant = (path: string) =>
  path === BACKLOG_CONFIG || ['user', 'issue', 'comment'].includes(classifyPath(path).kind);

/** Liest Blobs je Pfad (fehlend → `null`); eine Seite einer Änderung, vor oder nach dem Commit. */
export type BlobSide = (paths: readonly string[]) => Promise<Map<string, Buffer | null>>;

/** Blob-Seite einer Revision. */
export const blobsAt =
  (wc: string, rev: string): BlobSide =>
  async (paths) => {
    const blobs = await readBlobs(
      wc,
      paths.map((p) => `${rev}:${p}`),
    );
    return new Map(paths.map((p) => [p, blobs.get(`${rev}:${p}`) ?? null]));
  };

/**
 * Tree-Änderungen mit Inhalt davor/danach für Users, Issues, Kommentare und die Config. Gemeinsam
 * für `verify` und die Vorabprüfung einer Quarantäne-Umkehr, damit beide dasselbe beurteilen.
 */
export async function treeChangesWithContent(
  raw: readonly RawChange[],
  before: BlobSide,
  after: BlobSide,
): Promise<TreeChange[]> {
  const relevant = raw.filter((c) => policyRelevant(c.path));
  const side = (mode: (c: RawChange) => string) =>
    relevant.filter((c) => REGULAR_FILE.test(mode(c))).map((c) => c.path);
  const [was, now] = await Promise.all([
    before(side((c) => c.oldMode)),
    after(side((c) => c.newMode)),
  ]);
  const text = (blobs: Map<string, Buffer | null>, path: string) =>
    blobs.get(path)?.toString('utf8') ?? null;
  return raw.map((c) => ({ ...c, before: text(was, c.path), after: text(now, c.path) }));
}

/** So viele Commits holt `prefetchChanges` auf einmal; begrenzt Ausgabe und Cache je Aufruf. */
const PREFETCH_COMMITS = 200;

/**
 * Was `changesOf` für `commits` liest — Diffs und Inhalte davor/danach —, vorab mit je einem
 * Aufruf statt je Commit. Was der Cache dann doch nicht hält, liest `changesOf` selbst nach.
 */
async function prefetchChanges(wc: string, commits: readonly CommitInfo[]): Promise<void> {
  const pairs = commits
    .filter((c) => c.parents.length === 1)
    .map((c) => ({ parent: c.parents[0] as string, sha: c.sha }));
  await prefetchTreeChanges(wc, pairs);
  const specs: string[] = [];
  for (const { parent, sha } of pairs) {
    for (const c of await treeChanges(wc, parent, sha)) {
      if (!policyRelevant(c.path)) continue;
      if (REGULAR_FILE.test(c.oldMode)) specs.push(`${parent}:${c.path}`);
      if (REGULAR_FILE.test(c.newMode)) specs.push(`${sha}:${c.path}`);
    }
  }
  await readBlobs(wc, specs);
}

async function changesOf(wc: string, parent: string, sha: string): Promise<TreeChange[]> {
  return treeChangesWithContent(
    await treeChanges(wc, parent, sha),
    blobsAt(wc, parent),
    blobsAt(wc, sha),
  );
}

/**
 * Issues, deren Umstellung der Commit `sha` als Quarantäne mit `reverted` umkehrt: je Eintrag, den
 * er in `.backe/quarantine.jsonc` neu setzt, die IDs aus `migrationRevert`.
 */
async function revertedMigrations(
  wc: string,
  parent: string,
  sha: string,
  changes: readonly TreeChange[],
): Promise<Set<string>> {
  if (!changes.some((c) => c.path === QUARANTINE && c.status !== 'D')) return new Set();
  const [was, now] = await Promise.all([quarantineAt(wc, parent), quarantineAt(wc, sha)]);
  if (typeof now !== 'object') return new Set();
  const known = new Set(typeof was === 'object' ? was.entries.map((e) => e.sha) : []);
  const ids: string[] = [];
  for (const e of now.entries) {
    if (e.decision !== 'reverted' || known.has(e.sha)) continue;
    ids.push(...(await migrationRevert(wc, e.sha, parent, blobsAt(wc, sha))));
  }
  return new Set(ids);
}

/**
 * Identitätsschutz und Quarantäne-Datei eines Nicht-Anker-Commits. `before` ist der Stand, gegen
 * den er beurteilt wird; die Änderungen sind seine eigenen gegenüber seinem Parent.
 */
async function contentReasons(
  wc: string,
  commit: CommitInfo,
  actor: string,
  { before, after }: { before: State; after: State },
  migrate: OpOf<'backlog.migrate'> | undefined,
): Promise<{ reasons: string[]; quarantine?: Quarantine }> {
  const parent = commit.parents[0] as string;
  const changes = await changesOf(wc, parent, commit.sha);
  const reasons: string[] = [];
  // Nur der Commit mit `backlog.migrate` bekommt die Ausnahme, und nur für nachgerechnete IDs.
  const check =
    migrate === undefined ? undefined : await checkMigration(wc, parent, migrate, changes, actor);
  reasons.push(...(check?.reasons ?? []));
  const typeRestore = await revertedMigrations(wc, parent, commit.sha, changes);
  if (typeof before.config === 'string' || typeof after.config === 'string') {
    const message = typeof after.config === 'string' ? after.config : before.config;
    reasons.push(m.notVerifiable(BACKLOG_CONFIG, message as string));
  } else {
    const addsUser = changes.some((c) => c.status === 'A' && classifyPath(c.path).kind === 'user');
    reasons.push(
      ...checkCommitPolicy({
        actor,
        parent: { config: before.config, users: before.users },
        after: { config: after.config, users: after.users },
        changes,
        removedHandles: addsUser ? await removedHandles(wc, parent) : new Set(),
        ...(check === undefined ? {} : { migration: check.migration }),
        ...(typeRestore.size === 0 ? {} : { typeRestore }),
      }),
    );
  }
  const change = changes.find((c) => c.path === QUARANTINE);
  if (change === undefined) return { reasons };
  if (change.status === 'D') return { reasons, quarantine: { entries: [] } };
  const quarantine = await quarantineAt(wc, commit.sha);
  if (typeof quarantine === 'string') {
    return { reasons: [...reasons, m.quarantineInvalid(quarantine)] };
  }
  return { reasons, quarantine };
}

/**
 * Prüft `commit` gegen den Stand `before` (der von `basis`); `after` ist der Stand seines eigenen
 * Baums.
 */
async function checkCommit(
  wc: string,
  commit: CommitInfo,
  anchor: string,
  states: { before: State; after: State; basis: string },
  sig: Signature | undefined,
): Promise<Checked> {
  const { subject, trailers } = parseCommitMessage(commit.message);
  const base = { sha: commit.sha, subject, notices: [] as string[], basis: states.basis };
  if (commit.parents.length > 1) return { ...base, reasons: ['Merge-Commit'] };
  const actors = trailers.get(TRAILER_ACTOR) ?? [];
  const ops = trailers.get(TRAILER_OP) ?? [];
  const actor = actors.length === 1 ? actors[0] : undefined;
  const reasons = [
    ...signatureReasons(sig, commit.gpgsig, states.before.users),
    ...actorReasons(actors, sig),
  ];
  if (commit.sha === anchor) {
    reasons.push(...anchorReasons(states.before, actor, ops));
    return { ...base, reasons };
  }
  const notices = opNotice(commit.sha, ops);
  if (actor === undefined) return { ...base, reasons, notices };
  const content = await contentReasons(wc, commit, actor, states, migrateOp(ops));
  return {
    ...base,
    reasons: [...reasons, ...content.reasons],
    notices,
    ...(content.quarantine && { quarantine: content.quarantine }),
  };
}

// --- Verseuchte Pfade -----------------------------------------------------------------------

/** Der eingefrorene Stand: sein Commit und die offenen ungültigen Commits, ältester zuerst. */
export type FrozenAt = { at: string; open: readonly string[] };

/** Ob `entries` alle offenen ungültigen Commits decken; ein gültiger Commit, der sie setzt, taut auf. */
export const coversOpen = (entries: Quarantine['entries'], open: readonly string[]): boolean =>
  open.every((sha) => entries.some((e) => e.sha === sha));

/**
 * Ein Commit auf einem eingefrorenen Stand baut auf den offenen ungültigen Commits auf, sobald er
 * einen Pfad ändert, dessen Blob im Parent von dem im eingefrorenen Stand `frozen.at` abweicht:
 * Sonst trüge ein gültiger Commit den Inhalt eines ungültigen weiter. Gemeinsam für `verify` und
 * die Vorabprüfung im Schreibpfad, damit beide dasselbe beurteilen.
 *
 * `changes` sind die geänderten Dateien mit ihrer Blob-ID im Parent (fehlt → `undefined`),
 * `after` liefert die Blob-ID danach; gefragt wird sie nur bei einem Commit, der die
 * Quarantäne-Datei ändert. `entries` ist die Quarantäne, die der Commit setzt, wenn er die Datei
 * ändert und sonst gültig ist.
 *
 * Die Quarantäne-Datei selbst wird nie verglichen: Sie ist das Mittel, den Stand aufzutauen, wird
 * als Ganzes gegen den eingefrorenen Stand beurteilt (nur Admins) und nennt Commits nur über ihren
 * Hash; hätte ein ungültiger Commit sie geändert, könnte sonst keine Quarantäne ihn je decken. Ein
 * Commit, dessen Quarantäne alle offenen Commits deckt und damit auftaut, ist ganz ausgenommen.
 * Ändert er sie, ohne aufzutauen, darf er Pfade nur zurücksetzen: auf den Blob im eingefrorenen
 * Stand, auf den Blob eines offenen ungültigen Commits, über den ohnehin noch entschieden werden
 * muss, oder auf den Blob im Parent eines solchen Commits — den schreibt eine echte Umkehr, und er
 * kann aus einem gültigen Commit nach dem Einfrieren stammen. So kehrt eine Quarantäne mit
 * `reverted` einen Commit um, während andere noch offen sind. Jede andere Änderung trüge Neues auf
 * dem ungültigen Stand weiter.
 */
export async function pathTaintReasons(
  wc: string,
  changes: readonly { path: string; parent: string | undefined }[],
  after: (path: string) => Promise<string | undefined>,
  frozen: FrozenAt,
  entries: Quarantine['entries'] | undefined,
): Promise<string[]> {
  if (entries !== undefined && coversOpen(entries, frozen.open)) return [];
  const decides = changes.some((c) => c.path === QUARANTINE);
  const paths = changes.filter((c) => c.path !== QUARANTINE);
  const back = decides ? [frozen.at, ...frozen.open.flatMap((o) => [o, `${o}^`])] : [];
  const info = await objectInfo(
    wc,
    paths.flatMap((c) => [frozen.at, ...back].map((rev) => `${rev}:${c.path}`)),
  );
  const oid = (rev: string, path: string) => info.get(`${rev}:${path}`)?.oid;
  for (const c of paths) {
    if (c.parent === oid(frozen.at, c.path)) continue;
    const now = decides ? await after(c.path) : undefined;
    if (!decides || !back.some((rev) => oid(rev, c.path) === now)) {
      return [m.buildsOnInvalid(shortSha(frozen.open[0] as string))];
    }
  }
  return [];
}

/** `pathTaintReasons` für einen Commit der Historie. */
async function taintReasons(
  wc: string,
  commit: CommitInfo,
  frozen: FrozenAt,
  entries: Quarantine['entries'] | undefined,
): Promise<string[]> {
  const parent = commit.parents[0] as string;
  if (parent === frozen.at) return [];
  const raw = await treeChanges(wc, parent, commit.sha);
  const info = await objectInfo(
    wc,
    raw.flatMap((c) => [`${parent}:${c.path}`, `${commit.sha}:${c.path}`]),
  );
  const oid = (rev: string, path: string) => info.get(`${rev}:${path}`)?.oid;
  return pathTaintReasons(
    wc,
    raw.map((c) => ({ path: c.path, parent: oid(parent, c.path) })),
    async (path) => oid(commit.sha, path),
    frozen,
    entries,
  );
}

// --- Quarantäne -----------------------------------------------------------------------------

async function quarantineAt(wc: string, rev: string): Promise<Quarantine | string | undefined> {
  const spec = `${rev}:${QUARANTINE}`;
  const blob = (await readBlobs(wc, [spec])).get(spec);
  if (blob === null || blob === undefined) return undefined;
  return parseJsoncAs(QuarantineSchema, blob.toString('utf8'), QUARANTINE);
}

/** Ein gültiger Commit, der die Quarantäne-Datei ändert, setzt die maßgebliche Quarantäne. */
const governs = (c: Checked): c is Checked & { quarantine: Quarantine } =>
  c.quarantine !== undefined && c.reasons.length === 0;

/** `c` setzt eine Quarantäne, die alle offenen ungültigen Commits deckt, und taut den Stand auf. */
const thaws = (c: Checked, open: readonly string[]): boolean =>
  governs(c) && coversOpen(c.quarantine.entries, open);

// --- Der Gang durch die Historie ------------------------------------------------------------

type Walk = {
  anchor: string;
  to: string;
  checked: Checked[];
  /** Die maßgebliche Quarantäne: der Commit, der sie zuletzt gültig geändert hat, und ihre Einträge. */
  governing: { sha: string | undefined; entries: Quarantine['entries'] };
  /** Der Stand, gegen den `verify` einen Commit auf `to` beurteilen würde. */
  next: State;
  /** Die offenen ungültigen Commits, ältester zuerst; ohne eingefrorenen Stand leer. */
  open: string[];
  /** Der Commit, dessen Stand eingefroren ist; ohne eingefrorenen Stand `undefined`. */
  frozenAt: string | undefined;
};

/**
 * Ein Gang über den Bereich, älteste zuerst. Jeder Commit wird gegen den eingefrorenen Stand
 * beurteilt, sonst gegen den seines Parents (der Anker gegen sich selbst). Der erste ungültige
 * Commit friert den Stand ein, gegen den er beurteilt wurde; eine gültige Quarantäne, die alle bis
 * dahin ungültigen Commits deckt, taut ihn wieder auf. Solange er eingefroren ist, gilt zusätzlich
 * `taintReasons`. Maßgeblich ist die Quarantäne des letzten gültigen Commits im Bereich, der sie
 * ändert, sonst keine. Die Datei bei `since` kann keinen Commit danach nennen: Er stammt von
 * `since` ab, sein Hash hinge an ihrem Inhalt. Mit `built` hat dieser Prozess alle Commits des
 * Bereichs eben selbst signiert; ihre Signaturen beurteilt dann `builtSignature` statt git.
 */
async function walk(wc: string, opts: VerifyOptions, descent = true, built = false): Promise<Walk> {
  const { anchor, to, since } = await resolveRange(wc, opts, descent);
  const commits = await listCommits(wc, { from: since, to });
  const parents = commits.flatMap((c) => c.parents.slice(0, 1));
  const states = await loadStates(wc, [...new Set([...commits.map((c) => c.sha), ...parents, to])]);
  const stateOf = (sha: string) => states.get(sha) as State;
  const ownBasis = (c: CommitInfo) => (c.sha === anchor ? c.sha : (c.parents[0] as string));
  const own = (c: CommitInfo) => stateOf(ownBasis(c));
  const sigs = signatureCache(wc);
  if (!built) await sigs.prefetch(commits.map((commit) => ({ commit, state: own(commit) })));

  let governing: Walk['governing'] = { sha: undefined, entries: [] };
  let frozenAt: string | undefined;
  let open: string[] = [];
  const checked: Checked[] = [];
  for (const [i, commit] of commits.entries()) {
    if (i % PREFETCH_COMMITS === 0)
      await prefetchChanges(wc, commits.slice(i, i + PREFETCH_COMMITS));
    const basis = frozenAt ?? ownBasis(commit);
    const before = stateOf(basis);
    const sig = built ? builtSignature(commit.gpgsig, before) : await sigs.of(commit, before);
    const states = { before, after: stateOf(commit.sha), basis };
    const c = await checkCommit(wc, commit, anchor, states, sig);
    if (frozenAt !== undefined && commit.parents.length === 1) {
      const entries = governs(c) ? c.quarantine.entries : undefined;
      c.reasons.push(...(await taintReasons(wc, commit, { at: frozenAt, open }, entries)));
    }
    checked.push(c);
    if (c.reasons.length > 0) {
      open.push(c.sha);
      frozenAt ??= basis;
    }
    if (governs(c)) {
      governing = { sha: c.sha, entries: c.quarantine.entries };
      if (thaws(c, open)) {
        open = [];
        frozenAt = undefined;
      }
    }
  }
  return {
    anchor,
    to,
    checked,
    governing,
    next: stateOf(frozenAt ?? to),
    open,
    frozenAt,
  };
}

// --- Einstieg -------------------------------------------------------------------------------

/** Der eingefrorene Stand für den nächsten Commit; `firstOpen` steht im Grund `baut auf …`. */
export type FrozenBasis = { at: string; firstOpen: string; open: string[] };

function frozenOf(w: Walk): { frozen?: FrozenBasis } {
  if (w.frozenAt === undefined) return {};
  return { frozen: { at: w.frozenAt, firstOpen: w.open[0] as string, open: w.open } };
}

/**
 * Grundlage des nächsten Commits auf `HEAD`: der Stand, gegen den `verifyRange` ihn für Rechte,
 * Signatur und Identitätsschutz beurteilen wird (eingefroren, solange ungültige Commits ungedeckt
 * sind, sonst `HEAD`), und der Text der maßgeblichen Quarantäne-Datei (ohne eine solche
 * `undefined`). Ob er verseuchte Pfade ändert, prüft das nicht; dafür nennt `frozen` den
 * eingefrorenen Commit und die offenen ungültigen Commits (`pathTaintReasons`).
 */
export async function nextCommitBasis(wc: string): Promise<{
  state: State;
  quarantineText: string | undefined;
  frozen?: FrozenBasis;
}> {
  const w = await walk(wc, {});
  const { governing, next } = w;
  const frozen = frozenOf(w);
  if (governing.sha === undefined) return { state: next, quarantineText: undefined, ...frozen };
  const spec = `${governing.sha}:${QUARANTINE}`;
  const text = (await readBlobs(wc, [spec])).get(spec)?.toString('utf8');
  return { state: next, quarantineText: text, ...frozen };
}

/**
 * Grundlage für den Schreibpfad: Stand und eingefrorener Stand wie bei `nextCommitBasis`, ohne
 * Quarantäne-Text. Die Bereichsprüfung gegen `verified` gehört zu `verify`, nicht zum Schreiben:
 * Liegt HEAD nach einem lokalen Reset unter `verified`, wird trotzdem geschrieben; nur ein
 * fehlender Anker bleibt ein Fehler.
 *
 * Der Gang beginnt beim jüngeren von `clean` und `written`, der ein Vorfahre von HEAD ist, sonst
 * beim Anker (`fromClean`). `clean` schreiben nur `initBacklog` (der Init-Commit), `verifyRange`
 * beim Aufzeichnen und die Eingangsprüfung des Sync ohne ungültigen Commit, nach einem Gang vom
 * Anker, von `clean` oder (nur der Sync) von `written` aus. Ohne ungedeckten ungültigen Commit hat
 * die maßgebliche Quarantäne alle offenen gedeckt und den Stand aufgetaut — eingefroren ist er bei
 * `clean` also nie, und ein Gang ab dort findet dieselben offenen Commits wie der volle. Dasselbe
 * gilt für `written` (`recordWritten`). `verified` taugt
 * dafür nicht: Ein Clone belegt es ungeprüft mit seiner Abstammungsbasis vor, und im Modus
 * `warn`/`off` bleibt diese stehen, auch wenn der Stand dort eingefroren ist.
 */
export async function writeCommitBasis(
  wc: string,
  rev = 'HEAD',
): Promise<{ state: State; frozen?: FrozenBasis }> {
  const w = await walk(wc, await fromClean(wc, rev), false);
  return { state: w.next, ...frozenOf(w) };
}

/**
 * Bereich bis `to` ab dem jüngeren von `clean` und `written`, der ein Vorfahre von `to` ist, sonst
 * ab dem Anker. Beide sind nie eingefroren, ebenso jeder Commit der Kette von `written`
 * (`readWritten`): Liegt `to` selbst auf ihr, ist der Bereich leer. `written` liegt meist auf
 * ungepushten oder eben gepushten eigenen Commits, `clean` auf dem zuletzt geprüften Remote-Stand.
 * Unter den Commits danach findet ein Gang ab dort dieselben ungültigen wie einer ab dem Anker.
 */
export async function fromClean(wc: string, to: string): Promise<VerifyOptions> {
  const has = (a: string, b: string) => isAncestor(wc, a, b).catch(() => false);
  const written = await readWritten(wc);
  if (written !== undefined && (await has(written.from, to)) && (await has(to, written.head))) {
    return { since: to, to };
  }
  let since: string | undefined;
  for (const sha of [await readLocalState(wc, 'clean'), written?.head]) {
    if (sha === undefined || !(await has(sha, to))) continue;
    if (since === undefined || (await has(since, sha))) since = sha;
  }
  return since === undefined ? { to } : { since, to };
}

/**
 * Nach einem Write: `base` ist der Commit, auf den er geschrieben hat, und dort ist der Stand nicht
 * eingefroren (`writeCommitBasis` fand keinen offenen ungültigen Commit); `head` ist sein letzter
 * Commit. Nimmt `verify` alle Commits nach `base` bis `head` an, ist der Stand auch bei `head`
 * nicht eingefroren, und `head` wird `written`, wo der nächste Write seinen Gang beginnt. Geprüft
 * wird mit demselben Gang wie bei `verify`, nur die Signaturen dieser Commits ohne git: backe hat
 * sie eben selbst erzeugt (`builtSignature`). Aufrufer halten den Write-Lock.
 *
 * Neben `head` steht `from`, wo die Kette der Writes begann: Schrieb der vorige aufgezeichnete
 * Write genau `base`, setzt dieser seine Kette fort, sonst beginnt sie bei `base`. Alle Commits
 * nach `from` bis `head` hat so ein Write gebaut und `verify` ohne Grund angenommen (`readWritten`).
 */
export async function recordWritten(
  wc: string,
  range: { base: string; head: string },
): Promise<void> {
  const { checked } = await walk(wc, { since: range.base, to: range.head }, false, true);
  if (checked.every((c) => c.reasons.length === 0)) {
    const prev = await readWritten(wc);
    const from = prev?.head === range.base ? prev.from : range.base;
    await writeLocalState(wc, 'written', `${range.head} ${from}`);
  }
}

/**
 * `written` als letzter Commit der Kette (`head`) und ihr Beginn (`from`): Jeder Commit nach `from`
 * bis `head` ist ein Write-Commit, den `verify` ohne Grund annimmt, die Signatur eingeschlossen.
 * Ein Eintrag ohne `from` belegt keinen Commit.
 */
export async function readWritten(wc: string): Promise<{ head: string; from: string } | undefined> {
  const value = await readLocalState(wc, 'written');
  if (value === undefined) return undefined;
  const [head = '', from = head] = value.split(' ');
  return { head, from };
}

/**
 * Die Gründe, aus denen `verify` die Commits `base..head` ablehnen würde — Commits, die Replay oder
 * `commit --resign` eben erst gebaut haben und die noch nicht auf HEAD stehen. Der Gang beginnt
 * wie beim Schreibpfad bei `clean` oder `written` (`fromClean`, sonst beim Anker), damit ein
 * eingefrorener Stand, der vor `base` begann, mitzählt: Signier-Key und Policy gegen ihn, dazu
 * verseuchte Pfade. Abstammung prüft der Aufrufer; aufgezeichnet wird nichts.
 */
export async function builtCommitReasons(
  wc: string,
  range: { base: string; head: string },
): Promise<string[]> {
  const built = new Set(
    (await listCommits(wc, { from: range.base, to: range.head })).map((c) => c.sha),
  );
  if (built.size === 0) return [];
  const from = await fromClean(wc, range.base);
  const { checked, governing } = await walk(wc, { ...from, to: range.head }, false);
  const reasons = checked
    .filter((c) => built.has(c.sha) && !governing.entries.some((e) => e.sha === c.sha))
    .flatMap((c) => c.reasons);
  return [...new Set(reasons)];
}

/** Prüft die Commits nach `since` (ohne: ab dem Anker) bis `to` (Default `HEAD`). */
export async function verifyRange(wc: string, opts: VerifyOptions = {}): Promise<VerifyReport> {
  const { anchor, to, checked, governing } = await walk(wc, opts);
  const report: VerifyReport = {
    anchor,
    to,
    checked: checked.length,
    invalid: [],
    quarantined: [],
    notices: [],
  };
  for (const { notices, quarantine: _, basis: __, ...finding } of checked) {
    report.notices.push(...notices);
    if (finding.reasons.length === 0) continue;
    const entry = governing.entries.find((e) => e.sha === finding.sha);
    if (entry === undefined) report.invalid.push(finding);
    else report.quarantined.push({ ...finding, decision: entry.decision, note: entry.reason });
  }
  if (opts.record && report.invalid.length === 0) {
    await writeLocalState(wc, 'verified', to);
    // Nur ein Gang, der selbst auf nicht eingefrorenem Grund beginnt, belegt, dass `to` es auch ist.
    const since = opts.since === undefined ? undefined : await resolveCommit(wc, opts.since);
    if (since === undefined || since === (await readLocalState(wc, 'clean'))) {
      await writeLocalState(wc, 'clean', to);
    }
  }
  return report;
}

/** Nur der Modus; unbekannte Felder einer neueren Formatversion stören nicht. */
const VerifyModeSchema = z.object({ verify: BacklogConfigSchema.shape.verify });

/**
 * `verify`-Modus des letzten vertrauenswürdigen Stands bis `to` (Default `HEAD`): der Config im
 * Stand, gegen den der erste verbliebene ungültige Commit beurteilt wurde — der eingefrorene Stand,
 * nicht der Parent dieses Commits, denn ein ungültiger Commit darf den Modus, nach dem er beurteilt
 * wird, nicht selbst setzen. Ohne verbliebene ungültige Commits gilt der Stand von `to`; ohne
 * lesbare Config `strict`. Die Abstammung prüft der Aufrufer, der den Bereich schon geprüft hat.
 */
export async function trustedVerifyMode(wc: string, to?: string): Promise<VerifyMode> {
  const range = await walk(wc, to === undefined ? {} : { to }, false);
  const first = range.checked.find(
    (c) => c.reasons.length > 0 && !range.governing.entries.some((e) => e.sha === c.sha),
  );
  const spec = `${first?.basis ?? range.to}:${BACKLOG_CONFIG}`;
  const blob = (await readBlobs(wc, [spec])).get(spec);
  if (blob === null || blob === undefined) return 'strict';
  const config = parseJsoncAs(VerifyModeSchema, blob.toString('utf8'), BACKLOG_CONFIG);
  return typeof config === 'string' ? 'strict' : config.verify;
}

/** Eine Datei mit Top-Level-Keys, die das Schema nicht kennt (backe.md §2.3), in Dateireihenfolge. */
export type UnknownKeys = { path: string; keys: string[] };

export type BacklogVerifyReport = VerifyReport & {
  propNotices: string[];
  unknownKeys: UnknownKeys[];
};

/**
 * `backe verify` für die Arbeitskopie des Kontexts: der Bericht von `verifyRange`, dazu je
 * Property, deren Wert eine (inzwischen verschärfte) Deklaration verletzt, ein Hinweis
 * `<id> <key>: <meldung>` — ein Hinweis, kein Fehler (backe.md §2.24) — und je Datei mit unbekannten
 * Keys ein Eintrag in `unknownKeys` (backe.md §2.3), nach Pfad sortiert. Kommentare zählen wie
 * jede andere Entität; ein unlesbarer Kommentar fehlt dort nur.
 */
export async function verifyBacklog(
  ctx: ResolvedContext,
  opts: VerifyOptions = {},
): Promise<BacklogVerifyReport> {
  const root = requireRoot(ctx);
  const report = await verifyRange(root, opts);
  const snapshot = await loadSnapshot(root);
  const propNotices = propViolations(snapshot).map((v) => `${v.id} ${v.key}: ${v.message}`);
  const comments: StoredEntity<unknown>[] = [];
  for (const id of snapshot.issues.keys()) comments.push(...(await readableComments(root, id)));
  const unknownKeys = [
    snapshot.users,
    snapshot.projects,
    snapshot.sprints,
    snapshot.repos,
    snapshot.issues,
  ]
    .flatMap((entities) => [...entities.values()] as StoredEntity<unknown>[])
    .concat(comments)
    .filter((e) => e.extra.length > 0)
    .map((e) => ({ path: e.path, keys: e.extra.map(([k]) => k) }))
    .sort((a, b) => compareCodeUnits(a.path, b.path));
  return { ...report, propNotices, unknownKeys };
}

/**
 * Wirft `verify`, wenn ungültige Commits übrig sind; die Details sind der Bericht oder, für eine
 * Ausgabe mit anderen Feldnamen, `details`.
 */
export function assertVerified(report: VerifyReport, details: unknown = report): void {
  if (report.invalid.length === 0) return;
  throw new BackeError('verify', m.invalidCommits(report.invalid.length, shortSha(report.anchor)), {
    details,
  });
}
