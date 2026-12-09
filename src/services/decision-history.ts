/**
 * Die Historie einer Entscheidung ohne Typ für die Umstellung (rueckfragen.md §2.11.6): welcher
 * Commit sie zuletzt nach `done` brachte, wer ihn signiert hat und wann. `checkMigration` rechnet
 * damit einen Commit mit `backlog.migrate` nach — gemeinsam für `verify` und die Vorabprüfung im
 * Schreibpfad, damit beide dasselbe beurteilen.
 */
import { dirname } from 'node:path';
import { m as decisionText } from '../core/decision.messages.ts';
import { type DecisionOption, legacyDecisionView } from '../core/decision.ts';
import { BackeError } from '../core/errors.ts';
import { shortSha } from '../core/ids.ts';
import { sameValue } from '../core/same-value.ts';
import { type Issue, type PropValue, validateEntity } from '../core/schemas.ts';
import {
  isAncestor,
  listCommits,
  pathCommits,
  readBlobs,
  resolveCommit,
  treeChanges,
} from '../git/history.ts';
import { parseCommitMessage, TRAILER_OP } from '../git/message.ts';
import { gitTreeSource } from '../git/tree-source.ts';
import { CATALOG_TEXTS } from '../i18n/catalog.ts';
import { isAdmin } from '../ops/admin.ts';
import {
  type DoneInfo,
  isMigrationCandidate,
  type MigrationEntry,
  migratedIssue,
  planMigration,
} from '../ops/migrate-op.ts';
import { type OpOf, parseOpTrailer } from '../ops/operation.ts';
import { entriesInFileOrder, parseEntityFile } from '../store/frontmatter.ts';
import { readJsonc } from '../store/jsonc.ts';
import { BACKLOG_CONFIG, classifyPath, issueFile, parseCommentFileName } from '../store/layout.ts';
import { type BacklogSnapshot, loadSnapshotFrom } from '../store/snapshot.ts';
import { m } from './decision-history.messages.ts';
import { isoNow } from './env.ts';
import { loadStates, signatureCache, signatureReasons } from './verify-state.ts';

/** Eine Dateiänderung eines Commits mit dem Text danach (`null`: gelöscht oder nicht gelesen). */
export type FileText = { path: string; after: string | null };

/** Die Operation `backlog.migrate`, wenn sie der einzige lesbare `Backe-Op` eines Commits ist. */
export function migrateOp(ops: readonly string[]): OpOf<'backlog.migrate'> | undefined {
  if (ops.length !== 1) return undefined;
  try {
    const trailer = parseOpTrailer(ops[0] as string);
    return trailer.kind === 'op' && trailer.op.op === 'backlog.migrate' ? trailer.op : undefined;
  } catch {
    return undefined;
  }
}

/** Inhalte je Pfad nach einem (geplanten) Commit; fehlend → `null`. */
export type BlobReader = (paths: readonly string[]) => Promise<Map<string, Buffer | null>>;

/**
 * Die Umkehr eines Commits mit `backlog.migrate` durch eine Quarantäne (rueckfragen.md §2.11.6):
 * `sha` muss ein Vorfahre von `base` sein (dem Parent der Umkehr) und `backlog.migrate` tragen,
 * und `after` muss jede Datei, die `sha` änderte, Byte für Byte auf ihren Inhalt in seinem Parent
 * zurücksetzen, Dateien ohne Entität eingeschlossen. Dann sind das die IDs seiner Issues; für sie
 * entfällt nur die Unveränderlichkeit von `type` (`typeRestore`). Sonst eine leere Menge.
 * Gemeinsam für die Vorabprüfung der Quarantäne und `verify`.
 */
export async function migrationRevert(
  wc: string,
  sha: string,
  base: string,
  after: BlobReader,
): Promise<Set<string>> {
  const none = new Set<string>();
  if (!(await isAncestor(wc, sha, base).catch(() => false))) return none;
  const parent = await resolveCommit(wc, `${sha}^`).catch((err: unknown) => {
    if (err instanceof BackeError) return undefined;
    throw err;
  });
  if (parent === undefined) return none;
  const [commit] = await listCommits(wc, { from: parent, to: sha });
  const ops =
    commit === undefined ? [] : (parseCommitMessage(commit.message).trailers.get(TRAILER_OP) ?? []);
  if (migrateOp(ops) === undefined) return none;
  const paths = (await treeChanges(wc, parent, sha)).map((c) => c.path);
  const [was, now] = await Promise.all([
    readBlobs(
      wc,
      paths.map((p) => `${parent}:${p}`),
    ),
    after(paths),
  ]);
  for (const p of paths) {
    const before = was.get(`${parent}:${p}`) ?? null;
    const restored = now.get(p) ?? null;
    const same = before === null ? restored === null : restored?.equals(before) === true;
    if (!same) return none;
  }
  const ids = paths.flatMap((p) => {
    const cls = classifyPath(p);
    return cls.kind === 'issue' ? [cls.id] : [];
  });
  return new Set(ids);
}

/** Frontmatter und Body einer Issue-Datei, ohne Schema; unlesbar → `undefined`. */
function issueText(
  blob: Buffer | null | undefined,
  path: string,
): { data: Record<string, unknown>; body: string } | undefined {
  if (blob === null || blob === undefined) return undefined;
  try {
    return parseEntityFile(blob.toString('utf8'), path);
  } catch (err) {
    if (err instanceof BackeError) return undefined;
    throw err;
  }
}

/** Die Zeile `Answer: …`/`Antwort: …` eines Antwortkommentars, in jeder Sprache. */
const ANSWER_PREFIXES = Object.values(decisionText[CATALOG_TEXTS]).map((t) => t.answerComment(''));

/** Text eines Antwortkommentars ohne die Zeile mit der Antwort; leer → `undefined`. */
function reasonOf(body: string): string | undefined {
  const [first = '', ...rest] = body.split('\n');
  const text = (ANSWER_PREFIXES.some((p) => first.startsWith(p)) ? rest.join('\n') : body).trim();
  return text === '' ? undefined : text;
}

/** Der Kommentar, den `actor` im Commit `sha` an dem Issue von `path` anlegte, als Begründung. */
async function commentReason(
  wc: string,
  parent: string,
  sha: string,
  path: string,
  actor: string,
): Promise<string | undefined> {
  const dir = `${dirname(path)}/comments/`;
  const added = (await treeChanges(wc, parent, sha))
    .filter((c) => c.status === 'A' && c.path.startsWith(dir))
    .filter((c) => parseCommentFileName(c.path.slice(dir.length))?.author === actor)
    .map((c) => c.path)
    .sort();
  const [first] = added;
  if (first === undefined) return undefined;
  const blob = (await readBlobs(wc, [`${sha}:${first}`])).get(`${sha}:${first}`);
  if (blob === null || blob === undefined) return undefined;
  return reasonOf(parseEntityFile(blob.toString('utf8'), first).body);
}

/** Der Commit auf der Kette von `path`, der das Issue zuletzt nach `done` brachte, noch ohne Signierer. */
type Located = {
  path: string;
  sha: string;
  parent: string;
  time: number;
  props: Record<string, PropValue> | undefined;
  options: DecisionOption[];
};

/**
 * Der jüngste Commit auf der Kette von `path` ab `head`, in dessen Parent das Issue nicht `done`
 * war: ein `git log` und ein `cat-file` für alle Fassungen. `undefined`, wenn das Issue bei `head`
 * nicht `done` ist oder schon im Wurzel-Commit so dastand.
 */
async function locateDone(wc: string, head: string, path: string): Promise<Located | undefined> {
  const chain = await pathCommits(wc, head, path);
  const blobs = await readBlobs(
    wc,
    chain.flatMap((c) => [
      `${c.sha}:${path}`,
      ...(c.parent === undefined ? [] : [`${c.parent}:${path}`]),
    ]),
  );
  const doneAt = (rev: string | undefined) =>
    rev !== undefined && issueText(blobs.get(`${rev}:${path}`), path)?.data.state === 'done';
  if (chain[0] === undefined || !doneAt(chain[0].sha)) return undefined;
  const found = chain.find((c) => !doneAt(c.parent));
  if (found?.parent === undefined) return undefined;
  const text = issueText(blobs.get(`${found.sha}:${path}`), path);
  const props = text?.data.props as Record<string, PropValue> | undefined;
  // Dieselbe Ansicht wie beim Planen, damit Optionen aus dem Body mit verglichen werden.
  const options = legacyDecisionView(props, text?.body ?? '').options;
  return { path, sha: found.sha, parent: found.parent, time: found.time, props, options };
}

/**
 * Signierer, Zeit, Wahl und Begründung der gefundenen Done-Commits. Die Users-Stände der Parents
 * kommen mit einem `loadStates`, die Signaturen über einen gemeinsamen `signatureCache`, je
 * Users-Stand ein git-Aufruf. Ohne gültigen Signierer `undefined`.
 */
async function attribute(
  wc: string,
  located: readonly Located[],
): Promise<(DoneInfo | undefined)[]> {
  const states = await loadStates(wc, [...new Set(located.map((l) => l.parent))]);
  const entries = [];
  for (const l of located) {
    const [commit] = await listCommits(wc, { from: l.parent, to: l.sha });
    entries.push({ l, commit, state: states.get(l.parent) });
  }
  const sigs = signatureCache(wc);
  await sigs.prefetch(
    entries.flatMap(({ commit, state }) =>
      commit === undefined || state === undefined ? [] : [{ commit, state }],
    ),
  );
  const out: (DoneInfo | undefined)[] = [];
  for (const { l, commit, state } of entries) {
    const sig = commit && state && (await sigs.of(commit, state));
    if (
      commit === undefined ||
      state === undefined ||
      sig?.status !== 'G' ||
      signatureReasons(sig, commit.gpgsig, state.users).length > 0
    ) {
      out.push(undefined);
      continue;
    }
    const actor = sig.principal;
    const reason = await commentReason(wc, l.parent, l.sha, l.path, actor);
    out.push({
      commit: l.sha,
      actor,
      at: isoNow(new Date(l.time * 1000)),
      chosen: l.props?.['decision.chosen'],
      options: l.options,
      multi: l.props?.['decision.multi'],
      ...(reason === undefined ? {} : { reason }),
    });
  }
  return out;
}

/**
 * Der Commit, der das Issue von `path` zuletzt nach `done` brachte, von `head` aus: der jüngste
 * Commit auf der Kette von `path`, in dessen Parent das Issue nicht `done` war. Akteur ist, wer ihn
 * gültig signiert hat (Signatur gegen die Users seines Parents); `at` seine Commit-Zeit;
 * `chosen`, `multi` die Properties `decision.*` darin, `options` die dort geltenden Optionen; `reason` der Text des Kommentars,
 * den der Akteur im selben Commit anlegte, ohne die Zeile der Antwort. `undefined`, wenn das Issue
 * bei `head` nicht `done` ist oder der Commit keinen gültigen Signierer hat.
 */
export async function findDoneCommit(
  wc: string,
  head: string,
  path: string,
): Promise<DoneInfo | undefined> {
  const located = await locateDone(wc, head, path);
  return located === undefined ? undefined : (await attribute(wc, [located]))[0];
}

/** `findDoneCommit` für jede Entscheidung ohne Typ in `s`, die `done` mit `decision.chosen` ist. */
export async function doneInfos(
  wc: string,
  head: string,
  s: BacklogSnapshot,
): Promise<Map<string, DoneInfo>> {
  const located: { id: string; l: Located }[] = [];
  for (const [id, { data }] of s.issues) {
    if (!isMigrationCandidate(data) || data.state !== 'done') continue;
    if (data.props?.['decision.chosen'] === undefined) continue;
    const l = await locateDone(wc, head, issueFile(id));
    if (l !== undefined) located.push({ id, l });
  }
  const infos = await attribute(
    wc,
    located.map((x) => x.l),
  );
  const done = new Map<string, DoneInfo>();
  located.forEach(({ id }, i) => {
    const info = infos[i];
    if (info !== undefined) done.set(id, info);
  });
  return done;
}

/** Felder, in denen `actual` von `expected` abweicht; bei `answer` die einzelnen Unterfelder. */
function differingFields(expected: Issue, actual: Issue): string[] {
  const fields: string[] = [];
  const e = expected as Record<string, unknown>;
  const a = actual as Record<string, unknown>;
  for (const key of new Set([...Object.keys(e), ...Object.keys(a)])) {
    if (sameValue(e[key], a[key])) continue;
    if (key === 'answer' && e.answer !== undefined && a.answer !== undefined) {
      const ea = e.answer as Record<string, unknown>;
      const aa = a.answer as Record<string, unknown>;
      for (const sub of new Set([...Object.keys(ea), ...Object.keys(aa)])) {
        if (!sameValue(ea[sub], aa[sub])) fields.push(`answer.${sub}`);
      }
    } else {
      fields.push(key);
    }
  }
  return fields;
}

/** Abweichungen der Issue-Datei nach dem Commit von der nachgerechneten Umstellung. */
function issueReasons(s: BacklogSnapshot, entry: MigrationEntry, after: string | null): string[] {
  const { id } = entry;
  const before = s.issues.get(id);
  if (before === undefined || after === null) return [m.notMigrated(id)];
  const path = issueFile(id);
  let parsed: ReturnType<typeof parseEntityFile>;
  let actual: { data: object; unknownKeys: string[] };
  try {
    parsed = parseEntityFile(after, path);
    actual = validateEntity('issue', parsed.data, path);
  } catch (err) {
    if (err instanceof BackeError) return [m.unverifiable(path, err.message)];
    throw err;
  }
  const fields = differingFields(migratedIssue(before.data, entry), actual.data as Issue);
  if (parsed.body !== before.body) fields.push('body');
  const extra = entriesInFileOrder(parsed, actual.unknownKeys);
  if (!sameValue(Object.fromEntries(extra), Object.fromEntries(before.extra))) {
    fields.push(...new Set([...extra, ...before.extra].map(([k]) => k)));
  }
  return fields.length === 0 ? [] : [m.differsFromHistory(id, fields.join(', '))];
}

/** Die Config darf sich nur in `version` ändern, und nur auf 2. */
function configReasons(s: BacklogSnapshot, after: string | null): string[] {
  try {
    const before = readJsonc(s.configText ?? '', BACKLOG_CONFIG) as Record<string, unknown>;
    const now = after === null ? undefined : readJsonc(after, BACKLOG_CONFIG);
    return sameValue({ ...before, version: 2 }, now) ? [] : [m.configDiffers];
  } catch (err) {
    if (err instanceof BackeError) return [m.unverifiable(BACKLOG_CONFIG, err.message)];
    throw err;
  }
}

export type MigrationCheck = {
  /** IDs, die die Umstellung nach der Historie umstellt; für sie gilt die Ausnahme der Policy. */
  migration: Set<string>;
  /** Was der Commit anders macht, als die Historie es hergibt; leer heißt nachgerechnet. */
  reasons: string[];
};

/**
 * Rechnet einen Commit mit `backlog.migrate` auf `parent` nach (rueckfragen.md §2.11.6, backe.md §2.13):
 * Die Umstellung wird aus dem Stand von `parent` und der Historie neu geplant; jede Antwort muss
 * dem Commit gleichen, der das Issue zuletzt nach `done` brachte (`from_commit`, `by`, `at`,
 * `chosen`/`own`, `reason`), jedes `type` einem `props.kind` davor, der Akteur muss Admin im Stand
 * von `parent` sein, und der Commit darf nichts
 * ändern als diese Issues und `version` in der Config. Was sich nicht nachrechnen lässt, ist ein
 * Grund.
 */
export async function checkMigration(
  wc: string,
  parent: string,
  op: OpOf<'backlog.migrate'>,
  changes: readonly FileText[],
  actor: string,
): Promise<MigrationCheck> {
  let s: BacklogSnapshot;
  let done: Map<string, DoneInfo>;
  try {
    s = await loadSnapshotFrom(await gitTreeSource(wc, parent), `Commit ${shortSha(parent)}`);
    done = await doneInfos(wc, parent, s);
  } catch (err) {
    if (err instanceof BackeError)
      return { migration: new Set(), reasons: [m.notRecomputable(err.message)] };
    throw err;
  }
  const plan = planMigration(s, done).op;
  const planned = new Map(plan.issues.map((e) => [e.id, e]));
  const reasons: string[] = [];
  // Auch ohne Änderung an `.backe/` (Version schon 2) stellt nur ein Admin um.
  if (!isAdmin(s.config, actor, s.users.get(actor)?.data)) reasons.push(m.adminsOnly(actor));
  for (const { id, answer } of op.issues) {
    if (answer === undefined || answer.from_commit === done.get(id)?.commit) continue;
    reasons.push(m.fromCommitMismatch(id, shortSha(answer.from_commit)));
  }
  if (reasons.length === 0 && !sameValue(plan, op)) reasons.push(m.recordedDiffers);
  const seen = new Set<string>();
  for (const c of changes) {
    const cls = classifyPath(c.path);
    const entry =
      cls.kind === 'issue' && c.path === issueFile(cls.id) ? planned.get(cls.id) : undefined;
    if (c.path === BACKLOG_CONFIG) {
      reasons.push(...configReasons(s, c.after));
    } else if (entry !== undefined) {
      seen.add(entry.id);
      reasons.push(...issueReasons(s, entry, c.after));
    } else {
      reasons.push(m.unexpectedChange(c.path));
    }
  }
  for (const id of planned.keys()) if (!seen.has(id)) reasons.push(m.notMigrated(id));
  if (s.config.version < 2 && !changes.some((c) => c.path === BACKLOG_CONFIG)) {
    reasons.push(m.configDiffers);
  }
  return { migration: new Set(planned.keys()), reasons: [...new Set(reasons)] };
}
