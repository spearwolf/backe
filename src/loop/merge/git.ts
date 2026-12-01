import { BackeError } from '../../core/errors.ts';
import { git } from '../../git/exec.ts';
import { PUSH_TIMEOUT_MS } from '../../services/sync.ts';
import { noConflictPathsText } from '../backlog-texts.ts';
import { type Base, registeredWorktrees } from '../worktree.ts';
import { m } from './git.messages.ts';

/**
 * Ein unerwarteter Fehler (`unexpected`), der außer seiner Meldung im Katalog (folgt dem Locale)
 * eine feste englische Zeile fürs Backlog trägt, denn Texte im Backlog sind locale-unabhängig.
 * `errorLine` nimmt diese Zeile für den Kommentar am Issue.
 */
export class BacklogLineError extends BackeError {
  readonly backlogLine: string;
  constructor(message: string, backlogLine: string) {
    super('unexpected', message);
    this.backlogLine = backlogLine;
  }
}

export type { Base };

/** Identität von Autor und Committer der Queue (backstube.md §2.6.3). */
export type GitAuthor = { name: string; email: string };

/**
 * Ergebnis von `applyIssue`/`applyRevert`: der neue Commit, ein Konflikt oder `empty`, wenn der
 * Branch nichts mitbringt, was die Spitze des Worktrees nicht schon hat (etwa schon gemergt oder
 * per Cherry-Pick übernommen). Bei `empty` und bei einem Konflikt steht der Worktree sauber auf
 * seiner alten Spitze, und es entsteht kein Commit.
 */
export type Applied =
  | { ok: true; sha: string }
  | { ok: false; conflicts: string[] }
  | { ok: false; empty: true };

/**
 * Ergebnis von `publish`: veröffentlicht, abgelehnt (der CAS schlug fehl, eine neue Runde ab
 * Schritt 1 kann gelingen) oder verweigert (`denied`, mit der Zeile von Git): Hook, Branch-Protection
 * oder fehlende Rechte des Remotes, die keine Wiederholung behebt.
 */
export type CasResult = 'published' | 'rejected' | { denied: string };

/**
 * Identität per `-c` am Aufruf, nie über die Git-Config des Menschen; Signieren aus, weil die
 * Queue-Commits keinen Schlüssel haben.
 */
function identity(author: GitAuthor): string[] {
  return [
    '-c',
    `user.name=${author.name}`,
    '-c',
    `user.email=${author.email}`,
    '-c',
    'commit.gpgsign=false',
  ];
}

async function headSha(worktree: string): Promise<string> {
  return (await git(['rev-parse', 'HEAD'], { cwd: worktree })).stdout.trim();
}

/** Dateien mit ungelöstem Konflikt im Index, sortiert. */
async function conflictedPaths(worktree: string): Promise<string[]> {
  const { stdout } = await git(['diff', '--name-only', '--diff-filter=U', '-z'], {
    cwd: worktree,
  });
  return stdout
    .split('\0')
    .filter((p) => p !== '')
    .sort();
}

/** Konfliktdateien nach einem gescheiterten Schritt; ohne sie war es kein Konflikt, sondern ein Fehler. */
async function conflictsOf(worktree: string, command: string): Promise<string[]> {
  const conflicts = await conflictedPaths(worktree);
  if (conflicts.length === 0) {
    throw new BacklogLineError(m.noConflictPaths(command), noConflictPathsText(command));
  }
  return conflicts;
}

/** Wirft jeden Rest eines abgebrochenen Schritts weg: Merge-Worktree wieder sauber auf `sha`. */
async function resetClean(worktree: string, sha: string): Promise<void> {
  await git(['reset', '-q', '--hard', sha], { cwd: worktree });
}

/** Steht im Index nichts, was sich von `HEAD` unterscheidet? */
async function nothingStaged(worktree: string): Promise<boolean> {
  const r = await git(['diff', '--cached', '--quiet', 'HEAD'], { cwd: worktree, okExitCodes: [1] });
  return r.exitCode === 0;
}

async function commitStaged(
  worktree: string,
  message: string,
  author: GitAuthor,
): Promise<Applied> {
  await git([...identity(author), 'commit', '-q', '-F', '-'], { cwd: worktree, input: message });
  return { ok: true, sha: await headSha(worktree) };
}

/**
 * Wendet den Issue-Branch im Merge-Worktree an (backstube.md §2.6.3 Schritt 2). `squash` und
 * `merge` committen mit `message`; `rebase` legt die Commits des Issues einzeln auf die Spitze des
 * Worktrees, ohne den Issue-Branch selbst zu bewegen; ihre Spitze bekommt den Trailer
 * `Backe-Issue: <issue>` (Committer `backstube`, Autor bleibt), damit die Wiederaufnahme sie
 * findet. Ein Konflikt hinterlässt den Worktree sauber auf seiner alten Spitze. Bringt der Branch
 * nichts Neues mit, ist das Ergebnis `empty`: kein leerer Squash, kein leerer Merge-Commit und
 * unter `rebase` kein `--amend` der alten Spitze.
 *
 * `rebase` ist ein Baustein ohne Nutzer in der Queue: Das Laden der Config weist
 * `merge.strategy: rebase` ab (`backstube.md §4.2`, »Strategie `rebase`«), solange `integrate` den
 * Ziel-Branch in den Issue-Branch merged, statt ihn umzusetzen.
 */
export async function applyIssue(i: {
  worktree: string;
  branch: string;
  /** ID des Issues; bei `rebase` der Wert des Trailers `Backe-Issue` an der Spitze. */
  issue: string;
  strategy: 'squash' | 'rebase' | 'merge';
  message: string;
  author: GitAuthor;
}): Promise<Applied> {
  const { worktree, branch, author } = i;
  const base = await headSha(worktree);
  const id = identity(author);

  if (i.strategy === 'rebase') {
    // Detached auf die Branch-Spitze, dann die Commits auf `base` umsetzen: der Branch-Ref bleibt.
    await git(['checkout', '-q', '--detach', branch, '--'], { cwd: worktree });
    const r = await git([...id, 'rebase', '-q', base], { cwd: worktree, okExitCodes: [1] });
    if (r.exitCode === 0) {
      // Alle Commits schon enthalten: HEAD ist die alte Spitze, die ein `--amend` umschriebe.
      if ((await headSha(worktree)) === base) return { ok: false, empty: true };
      const tip = (await git(['log', '-1', '--format=%B'], { cwd: worktree })).stdout;
      const trailered = await git(['interpret-trailers', '--trailer', `Backe-Issue: ${i.issue}`], {
        cwd: worktree,
        input: tip,
      });
      await git([...id, 'commit', '--amend', '-q', '-F', '-'], {
        cwd: worktree,
        input: trailered.stdout,
      });
      return { ok: true, sha: await headSha(worktree) };
    }
    const conflicts = await conflictsOf(worktree, 'git rebase');
    await git(['rebase', '--abort'], { cwd: worktree });
    await resetClean(worktree, base);
    return { ok: false, conflicts };
  }

  const args =
    i.strategy === 'squash'
      ? ['merge', '--squash', branch]
      : ['merge', '--no-ff', '--no-commit', branch];
  const r = await git([...id, ...args], { cwd: worktree, okExitCodes: [1] });
  if (r.exitCode === 0) {
    if (!(await nothingStaged(worktree))) return commitStaged(worktree, i.message, author);
    // Auch ein angefangener Merge ohne Änderung fällt weg (`MERGE_HEAD`).
    await resetClean(worktree, base);
    return { ok: false, empty: true };
  }
  const conflicts = await conflictsOf(worktree, 'git merge');
  await resetClean(worktree, base);
  return { ok: false, conflicts };
}

/**
 * Ergebnis von `applyRevert`: wie `Applied`, dazu `unrevertable`, wenn `sha` kein Commit mit genau
 * einem Elternteil ist (ein Merge-Commit, ein unbekanntes Objekt) oder Git den Revert verweigert
 * (Exit 128); dann bleibt der Worktree auf seiner Spitze. Der Wert ist die erste Zeile von Git bzw.
 * die Zahl der Eltern.
 */
export type RevertApplied = Applied | { ok: false; unrevertable: string };

/** Erste nicht leere Zeile einer Meldung von Git, ohne sie `exit <code>`. */
function firstLineOf(stderr: string, exitCode: number): string {
  return stderr.split('\n').find((l) => l.trim() !== '') ?? `exit ${exitCode}`;
}

/** Eltern von `sha` (`git rev-list --parents -n1`); ein unbekanntes Objekt: die Meldung von Git. */
export async function commitParents(
  clone: string,
  sha: string,
): Promise<{ parents: string[] } | { error: string }> {
  const r = await git(['rev-list', '--parents', '-n1', sha, '--'], {
    cwd: clone,
    okExitCodes: [128],
  });
  if (r.exitCode !== 0) return { error: firstLineOf(r.stderr, r.exitCode) };
  const [, ...parents] = r.stdout.trim().split(' ');
  return { parents };
}

/**
 * Macht `sha` im Merge-Worktree rückgängig (backstube.md §2.6.5, »Rückgängig«): `revert
 * --no-commit` und ein Commit mit `message`. Konflikt: Worktree danach sauber. Fehlen die
 * Änderungen von `sha` in der Spitze schon, ist das Ergebnis `empty`, ohne leeren Commit. Nur ein
 * Commit mit genau einem Elternteil lässt sich so rückgängig machen; sonst `unrevertable`.
 */
export async function applyRevert(i: {
  worktree: string;
  sha: string;
  message: string;
  author: GitAuthor;
}): Promise<RevertApplied> {
  const { worktree, author } = i;
  const parents = await commitParents(worktree, i.sha);
  if ('error' in parents) return { ok: false, unrevertable: parents.error };
  if (parents.parents.length !== 1) {
    return { ok: false, unrevertable: `${parents.parents.length} parents` };
  }
  const base = await headSha(worktree);
  const r = await git([...identity(author), 'revert', '--no-commit', i.sha], {
    cwd: worktree,
    okExitCodes: [1, 128],
  });
  if (r.exitCode === 128) {
    // Git verweigert den Revert, ohne etwas anzuwenden (etwa eine unversionierte Datei aus `keep`,
    // die er überschriebe): wie ein Konflikt ein Ende des Jobs (`backstube.md §2.6.5`).
    await git(['revert', '--quit'], { cwd: worktree, okExitCodes: [0, 128] });
    await resetClean(worktree, base);
    return { ok: false, unrevertable: firstLineOf(r.stderr, r.exitCode) };
  }
  if (r.exitCode === 0) {
    if (!(await nothingStaged(worktree))) return commitStaged(worktree, i.message, author);
    await git(['revert', '--quit'], { cwd: worktree, okExitCodes: [0, 128] });
    await resetClean(worktree, base);
    return { ok: false, empty: true };
  }
  const conflicts = await conflictsOf(worktree, 'git revert');
  await git(['revert', '--abort'], { cwd: worktree, okExitCodes: [0, 128] });
  await resetClean(worktree, base);
  return { ok: false, conflicts };
}

/** Pfade, die zwischen `base` und `head` geändert sind, in Git-Reihenfolge. */
export async function changedPaths(
  worktree: string,
  base: string,
  head: string,
): Promise<string[]> {
  const { stdout } = await git(['diff', '--name-only', '-z', base, head], { cwd: worktree });
  return stdout.split('\0').filter((p) => p !== '');
}

/**
 * Ablehnungen des Remotes bei einem Push ohne Force: Non-Fast-Forward, veraltete Spitze und ein
 * Wettlauf zweier Pushes auf dem Remote (`cannot lock ref`), den eine neue Runde löst.
 */
const PUSH_REJECTED = /non-fast-forward|fetch first|stale info|\[rejected\]|cannot lock ref/;

/** Verweigerungen: ein Hook oder eine Branch-Protection des Remotes, fehlende Rechte. */
const PUSH_DENIED = /\[remote rejected\]|permission (?:to \S+ )?denied|returned error: 403/i;

/**
 * Die Zeile, mit der der Remote einen Push verweigert (`PUSH_DENIED`), sonst `undefined`. Ein
 * Wettlauf auf dem Remote meldet sich ebenfalls als `[remote rejected]`, ist aber eine Ablehnung.
 */
export function pushDenial(stderr: string): string | undefined {
  if (PUSH_REJECTED.test(stderr)) return undefined;
  return stderr
    .split('\n')
    .map((l) => l.trim())
    .find((l) => PUSH_DENIED.test(l));
}

/** `update-ref` mit altem Wert, der nicht mehr stimmt: der CAS-Fehlschlag. */
const REF_MISMATCH = /is at \S+ but expected/;

/**
 * Veröffentlicht `newSha` als Compare-and-Swap (backstube.md §2.6.3 Schritt 5). Mit Remote ein Push
 * ohne Force, ohne Remote `update-ref` mit erwartetem alten Stand `baseSha`. Eine Ablehnung ist
 * `rejected`, eine Verweigerung `denied`; jeder andere Fehler eines Pushes wirft `unexpected`.
 */
export async function publish(i: {
  clone: string;
  base: Base;
  target: string;
  baseSha: string;
  newSha: string;
}): Promise<CasResult> {
  const ref = `refs/heads/${i.target}`;
  const remote = i.base.remote;
  if (remote === undefined) {
    const r = await git(['update-ref', ref, i.newSha, i.baseSha], {
      cwd: i.clone,
      okExitCodes: [128],
    });
    if (r.exitCode === 0) return 'published';
    if (REF_MISMATCH.test(r.stderr)) return 'rejected';
    const firstLine = r.stderr.split('\n').find((l) => l.trim() !== '') ?? '';
    throw new BackeError('unexpected', m.updateRefFailed(i.target, firstLine), {
      details: { exitCode: r.exitCode, stderr: r.stderr },
    });
  }
  // Mit Frist wie der Sync; ein Push, der trotz Timeout ankam, findet die Wiederaufnahme über den
  // Trailer (Schritt 1).
  const r = await git(['push', '-q', remote, `${i.newSha}:${ref}`], {
    cwd: i.clone,
    okExitCodes: [1, 128],
    timeoutMs: PUSH_TIMEOUT_MS,
  });
  if (r.exitCode === 0) return 'published';
  const denied = pushDenial(r.stderr);
  if (denied !== undefined) return { denied };
  if (PUSH_REJECTED.test(r.stderr)) return 'rejected';
  const firstLine = r.stderr.split('\n').find((l) => l.trim() !== '') ?? '';
  throw new BackeError('unexpected', m.pushFailed(remote, i.target, firstLine), {
    details: { exitCode: r.exitCode, stderr: r.stderr },
  });
}

/** Pfad des Worktrees, der `refs/heads/<target>` ausgecheckt hat (backstube.md §2.6.3 Schritt 5). */
export async function targetCheckedOut(clone: string, target: string): Promise<string | undefined> {
  const wanted = `refs/heads/${target}`;
  return (await registeredWorktrees(clone)).find((w) => w.branch === wanted)?.path;
}

/** Trailer-Werte je Commit aus `git log`, Reihenfolge der Ausgabe. */
async function trailerLog(
  clone: string,
  range: string,
  trailer: string,
  extra: string[] = [],
): Promise<{ sha: string; values: string[] }[]> {
  const { stdout } = await git(
    [
      'log',
      ...extra,
      `--format=%x01%H%x00%(trailers:key=${trailer},valueonly,separator=%x00)`,
      range,
      '--',
    ],
    { cwd: clone },
  );
  return stdout
    .split('\x01')
    .filter((chunk) => chunk !== '')
    .map((chunk) => {
      const [sha = '', ...values] = chunk.split('\0');
      return { sha, values: values.map((v) => v.trim()).filter((v) => v !== '') };
    });
}

/**
 * Neuester Commit auf `ref` (ohne `since` und dessen Vorfahren), der `trailer: id` trägt; dient der
 * Wiederaufnahme nach einem schon veröffentlichten Job (backstube.md §2.6.3).
 */
export async function findTrailer(
  clone: string,
  ref: string,
  trailer: 'Backe-Issue' | 'Backe-Revert',
  id: string,
  since?: string,
): Promise<string | undefined> {
  const log = await trailerLog(clone, since === undefined ? ref : `${since}..${ref}`, trailer);
  return log.find((c) => c.values.includes(id))?.sha;
}

/** IDs aus den `Backe-Issue`-Trailern in `from..to`, älteste zuerst (backstube.md §2.6.4 Punkt 2). */
export async function issuesSince(clone: string, from: string, to: string): Promise<string[]> {
  const log = await trailerLog(clone, `${from}..${to}`, 'Backe-Issue', ['--reverse']);
  return log.flatMap((c) => c.values);
}

/**
 * Führt `ref` (Ziel-Branch) in den Worktree des Issues zusammen (backstube.md §2.6.4 Punkt 1).
 * Anders als bei `applyIssue` bleiben Konfliktmarker im Arbeitsverzeichnis stehen: die Session
 * der Phase `integrate` löst sie. Stehen Dateien im Weg, die der Merge überschriebe, bricht Git
 * ohne Änderung ab, und das Ergebnis nennt sie (`overwritten`).
 */
export async function mergeTargetInto(i: {
  worktree: string;
  ref: string;
  author: GitAuthor;
}): Promise<
  { ok: true } | { ok: false; conflicts: string[] } | { ok: false; overwritten: string[] }
> {
  const r = await git([...identity(i.author), 'merge', '--no-edit', i.ref], {
    cwd: i.worktree,
    okExitCodes: [1, 2],
  });
  if (r.exitCode === 0) return { ok: true };
  const overwritten = overwrittenPaths(r.stderr);
  if (overwritten.length > 0) return { ok: false, overwritten };
  return { ok: false, conflicts: await conflictsOf(i.worktree, 'git merge') };
}

/**
 * Pfade, die Git nicht überschreiben will (»would be overwritten by merge«: unversionierte oder
 * lokal geänderte Dateien), sortiert; Git bricht dann ab, ohne etwas zu ändern. Die Pfade stehen
 * eingerückt unter der Meldung.
 */
function overwrittenPaths(stderr: string): string[] {
  const out: string[] = [];
  let listing = false;
  for (const line of stderr.split('\n')) {
    if (/would be overwritten by merge:$/.test(line)) listing = true;
    else if (listing && line.startsWith('\t')) out.push(line.trim());
    else listing = false;
  }
  return out.sort();
}

/**
 * Konfliktdateien eines Merges, den ein früherer Versuch im Worktree begonnen hat (`MERGE_HEAD`
 * steht); ohne laufenden Merge `undefined`. So setzt eine abgebrochene `integrate`-Vorbereitung
 * auf ihren Konfliktmarkern auf, statt an `git merge` zu scheitern.
 */
export async function pendingMerge(worktree: string): Promise<string[] | undefined> {
  const r = await git(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], {
    cwd: worktree,
    okExitCodes: [1],
  });
  return r.exitCode === 0 ? conflictedPaths(worktree) : undefined;
}
