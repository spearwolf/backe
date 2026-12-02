/**
 * Eine Arbeitskopie je Backlog und Host (backe.md §2.16.1): die per `backlog add` gebundene, sonst
 * eine verwaltete unter `<BACKE_HOME>/backlogs/<backlog>/clone/`, die `backe` selbst klont, mit
 * Vertrauensanker und Verify. Jede Identität des Hosts liest und schreibt dort. Geklont und geprüft
 * wird in `<BACKE_HOME>/tmp` ohne Lock; erst der Abschluss läuft unter dem Config-Lock und
 * verschiebt den fertigen Clone per `rename` an sein Ziel.
 */
import { randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, sep } from 'node:path';
import { z } from 'zod';
import { withFileLock } from '../context/lock.ts';
import { type Env, type Homes, physicalPath, samePath } from '../context/paths.ts';
import {
  type BacklogEntry,
  boundPath,
  listBacklogs,
  managedClonePath,
  managedDir,
  registerBacklogTracked,
  unregisterBacklog,
  workingCopyPath,
} from '../context/registry.ts';
import { managedClones, type ResolvedContext, readBacklogName } from '../context/resolve.ts';
import { configLockPath, readUserConfig, userConfigPath } from '../context/user-config.ts';
import { BackeError, schemaError } from '../core/errors.ts';
import { shortSha } from '../core/ids.ts';
import { BACKLOG_FORMAT_VERSION, BacklogConfigSchema, type UserConfig } from '../core/schemas.ts';
import { git, transportEnv } from '../git/exec.ts';
import { isAncestor, mergeBase, readBlobs, resolveCommit, rootCommits } from '../git/history.ts';
import { clearLocalState, readLocalState, writeLocalState } from '../git/local-state.ts';
import { branchesWithUnpushed, gitRemotes, gitToplevel } from '../git/query.ts';
import { headState } from '../git/repo.ts';
import { exists, isMissing } from '../store/files.ts';
import { readJsonc } from '../store/jsonc.ts';
import { BACKLOG_CONFIG } from '../store/layout.ts';
import { firstStderrLine } from './init.ts';
import { lfsPull, SKIP_SMUDGE } from './lfs.ts';
import { hubPath, mergeOlderClones } from './migrate.ts';
import { assertVerified, trustedVerifyMode, type VerifyReport, verifyRange } from './verify.ts';
import { parseJsoncAs } from './verify-state.ts';
import { m } from './working-copy.messages.ts';

/** Nur für Tests: läuft zwischen Clone und Abschluss. */
export type CloneHooks = { beforeFinish?: () => Promise<void> };

export type CloneResult = { name: string; root: string; notices: string[] };

/** Nur was der Clone braucht; unbekannte Felder einer neueren Formatversion stören nicht. */
const CloneConfigSchema = z.object({
  version: BacklogConfigSchema.shape.version,
  sync: BacklogConfigSchema.shape.sync,
  verify: BacklogConfigSchema.shape.verify,
  attachments: BacklogConfigSchema.shape.attachments,
});
type CloneConfig = z.infer<typeof CloneConfigSchema>;

/** Führt `fn` mit einem frischen Temp-Pfad aus und räumt ihn danach immer weg. */
async function withTempClone<T>(homes: Homes, fn: (temp: string) => Promise<T>): Promise<T> {
  const dir = join(homes.backeHome, 'tmp');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const temp = join(dir, `clone-${randomBytes(6).toString('hex')}`);
  try {
    return await fn(temp);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

export async function readCloneConfig(wc: string, source: string): Promise<CloneConfig> {
  let text: string;
  try {
    text = await readFile(join(wc, BACKLOG_CONFIG), 'utf8');
  } catch (error) {
    if (!isMissing(error)) throw error;
    throw new BackeError('validation', m.notABacklog(source, BACKLOG_CONFIG));
  }
  const result = CloneConfigSchema.safeParse(readJsonc(text, BACKLOG_CONFIG));
  if (!result.success) throw schemaError(BACKLOG_CONFIG, result.error);
  return result.data;
}

/** Der Vertrauensanker eines Clones ohne Referenz: die einzige Wurzel von `HEAD`. */
async function singleRoot(wc: string, source: string): Promise<string> {
  const roots = await rootCommits(wc, 'HEAD');
  if (roots.length !== 1) {
    throw new BackeError('verify', m.rootCount(source, roots.length));
  }
  return roots[0] as string;
}

/**
 * Urteil über einen Bericht von `verifyRange` bis `to` (Default `HEAD`): Gibt es ungültige Commits,
 * entscheidet der Modus des letzten vertrauenswürdigen Stands (`trustedVerifyMode`): `strict`
 * wirft, `warn` meldet die Gründe, `off` behält still. Clone, `backlog add` und Sync teilen sich das.
 */
export async function judgeReport(
  wc: string,
  report: VerifyReport,
  to?: string,
): Promise<string[]> {
  return (await judgeReportOnce(wc, report, to, new Set())).notices;
}

/**
 * Wie `judgeReport`, aber im Modus `warn` nur mit den Gründen der ungültigen Commits, die nicht in
 * `warned` stehen; `warned` im Ergebnis sind dann alle ungültigen Commits des Berichts — gemeldet
 * sind sie ja jetzt. Gemerkt wird also nie mehr, als der Bericht an ungültigen Commits trägt.
 * `strict` wirft wie dort, gleich was in `warned` steht; `off` meldet und merkt nichts.
 */
export async function judgeReportOnce(
  wc: string,
  report: VerifyReport,
  to: string | undefined,
  warned: ReadonlySet<string>,
): Promise<{ notices: string[]; warned: string[] }> {
  if (report.invalid.length === 0) return { notices: report.notices, warned: [] };
  const mode = await trustedVerifyMode(wc, to);
  if (mode === 'strict') assertVerified(report);
  if (mode === 'off') return { notices: [], warned: [] };
  const reasons = report.invalid
    .filter((f) => !warned.has(f.sha))
    .flatMap((f) => f.reasons.map((r) => `${shortSha(f.sha)}: ${r}`));
  return { notices: [...reasons, ...report.notices], warned: report.invalid.map((f) => f.sha) };
}

/** Prüft `HEAD` des Clones, zeichnet den verifizierten Stand auf und urteilt (`judgeReport`). */
async function verifyClone(wc: string): Promise<string[]> {
  return judgeReport(wc, await verifyRange(wc, { record: true }));
}

/** `sync` der Config in `rev` von `wc`; fehlt sie oder ist sie unlesbar, `undefined`. */
async function syncAt(wc: string, rev: string): Promise<CloneConfig['sync'] | undefined> {
  const spec = `${rev}:${BACKLOG_CONFIG}`;
  const blob = (await readBlobs(wc, [spec])).get(spec);
  if (blob === null || blob === undefined) return undefined;
  const config = parseJsoncAs(CloneConfigSchema, blob.toString('utf8'), BACKLOG_CONFIG);
  return typeof config === 'string' ? undefined : config.sync;
}

/**
 * Der Stand der vertrauten Arbeitskopie, von dem ein frischer Clone abstammen muss: ihr `upstream`
 * (zuletzt verifizierter Remote-Stand), sonst der gemeinsame Vorfahre von `verified` und ihrem
 * Remote-Tracking-Branch, sonst `verified`. `verified` allein darf auf einen ungepushten lokalen
 * Commit zeigen, den kein Remote kennt. Remote und Branch kommen aus der Config im `HEAD` der
 * vertrauten Arbeitskopie, nicht aus dem noch ungeprüften Clone. Der Sync fragt vor dem Fetch
 * dasselbe für Eingehendes, solange der Tracking-Ref noch den vorigen Remote-Stand trägt.
 */
export async function descentBase(trusted: string): Promise<string | undefined> {
  const upstream = await readLocalState(trusted, 'upstream');
  if (upstream !== undefined) return upstream;
  const verified = await readLocalState(trusted, 'verified');
  if (verified === undefined) return undefined;
  const sync = await syncAt(trusted, 'HEAD');
  const tracking = sync && `refs/remotes/${sync.remote}/${sync.branch}`;
  return (tracking && (await mergeBase(trusted, verified, tracking))) ?? verified;
}

/**
 * `HEAD` von `wc` enthält `sha`; fehlt das Objekt in `wc`, ist es kein Vorfahre. HEAD zählt als
 * ID: Dann geht der Store von HEAD aus, und ein Commit, den der prozessweite Objekt-Cache aus einer
 * anderen Arbeitskopie kennt, ist eben nicht erreichbar — git fände ihn in `wc` gar nicht.
 */
export async function descendsFrom(wc: string, sha: string): Promise<boolean> {
  try {
    await resolveCommit(wc, sha);
  } catch (error) {
    if (error instanceof BackeError && error.code === 'not_found') return false;
    throw error;
  }
  return isAncestor(wc, sha, await resolveCommit(wc, 'HEAD'));
}

/** Klont per git; scheitert git selbst (Netz, Auth, fehlende Quelle), ist das ein `sync`-Fehler. */
async function gitClone(env: Env, source: string, temp: string): Promise<void> {
  try {
    await git(['clone', '-q', '--', source, temp], {
      cwd: dirname(temp),
      env: { ...transportEnv(env), ...SKIP_SMUDGE },
    });
  } catch (error) {
    const ran =
      error instanceof BackeError &&
      (error.details as { exitCode?: number } | undefined)?.exitCode !== undefined;
    if (!ran) throw error;
    throw new BackeError('sync', m.cloneFailed(source, firstStderrLine(error)));
  }
}

/**
 * Klont das Remote `source` nach `temp`, steht danach auf dem Sync-Branch und hat Anker und den
 * verifizierten Stand; `HEAD` ist nach bestandener Prüfung sein `upstream`. `trust` prüft den
 * Backlog-Namen und nennt eine vorhandene Arbeitskopie desselben Backlogs: Von ihr kommt der
 * Anker, und der Clone muss von ihrem `descentBase` abstammen, der sein erster verifizierter Stand
 * wird. Ohne sie gilt die einzige Wurzel als Anker.
 */
async function cloneInto(input: {
  env: Env;
  source: string;
  temp: string;
  trust: (name: string) => Promise<string | undefined>;
}): Promise<{ name: string; notices: string[] }> {
  const { env, source, temp } = input;
  await gitClone(env, source, temp);
  const { sync, version, attachments } = await readCloneConfig(temp, source);
  if ((await headState(temp)).branch !== sync.branch) {
    await git(['switch', '-q', sync.branch], { cwd: temp, env: SKIP_SMUDGE });
  }
  const name = (await readBacklogName(temp)) as string;
  const trusted = await input.trust(name);
  const anchor =
    (trusted === undefined ? undefined : await readLocalState(trusted, 'anchor')) ??
    (await singleRoot(temp, source));
  await writeLocalState(temp, 'anchor', anchor);
  const base = trusted === undefined ? undefined : await descentBase(trusted);
  if (base !== undefined) {
    if (!(await descendsFrom(temp, base))) {
      throw new BackeError('verify', m.notDescendantOfVerified(source, shortSha(base)));
    }
    await writeLocalState(temp, 'verified', base);
  }
  const notices = await verifyClone(temp);
  // Ein Clone hat bei `attachments.lfs` zunächst nur Pointer statt der Anhänge (`SKIP_SMUDGE`).
  if (attachments.lfs) notices.push(...(await lfsPull(temp, 'origin', env)));
  await writeLocalState(temp, 'upstream', await resolveCommit(temp, 'HEAD'));
  if (version > BACKLOG_FORMAT_VERSION) {
    notices.unshift(m.formatTooNew(version, BACKLOG_FORMAT_VERSION));
  }
  return { name, notices };
}

async function isWorkingCopyOf(dir: string, name: string): Promise<boolean> {
  try {
    return (await readBacklogName(dir)) === name;
  } catch (error) {
    if (error instanceof BackeError) return false;
    throw error;
  }
}

/**
 * Abschluss unter dem Config-Lock: Backlog noch registriert, Ziel (die Arbeitskopie des Hosts laut
 * der frisch gelesenen Config) noch frei, dann `rename`. Hat ein anderer Prozess das Ziel schon als
 * gültige Arbeitskopie angelegt, gilt dessen Clone.
 */
async function finish(homes: Homes, name: string, temp: string): Promise<string> {
  return withFileLock(configLockPath(homes.backeHome), async () => {
    const cfg = await readUserConfig(homes.backeHome);
    if (cfg.backlogs?.[name] === undefined) {
      throw new BackeError('conflict', m.removedWhileCloning(name));
    }
    const target = workingCopyPath(cfg, homes, name);
    if (await exists(target)) {
      if (await isWorkingCopyOf(target, name)) return target;
      throw new BackeError('conflict', m.targetNotAWorkingCopy(target, name), {
        hint: m.targetNotAWorkingCopyHint(target),
      });
    }
    await mkdir(dirname(target), { recursive: true });
    await rename(temp, target);
    return target;
  });
}

/**
 * `backe backlog clone` (backe.md §2.14): registriert die Remote und klont die Arbeitskopie des
 * Hosts. Lokale Aliasnamen gibt es in v1 nicht: `name` muss dem Namen im Backlog entsprechen. Gibt
 * es schon eine Arbeitskopie, bleibt sie; der frische Clone muss dann von ihr abstammen.
 */
export async function cloneBacklog(
  input: { homes: Homes; env: Env; url: string; name?: string },
  hooks: CloneHooks = {},
): Promise<CloneResult> {
  const { homes, env, url } = input;
  return withTempClone(homes, async (temp) => {
    const { name, notices } = await cloneInto({
      env,
      source: url,
      temp,
      trust: async (actual) => {
        if (input.name !== undefined && input.name !== actual) {
          throw new BackeError('validation', m.backlogNameMismatch(actual, input.name), {
            hint: m.backlogNameMismatchHint,
          });
        }
        const own = workingCopyPath(await readUserConfig(homes.backeHome), homes, actual);
        for (const copy of [own, ...(await managedClones(homes, actual))]) {
          if (await isWorkingCopyOf(copy, actual)) return copy;
        }
        return undefined;
      },
    });
    const { before } = await registerBacklogTracked(homes, { name, remote: url });
    const wasRegistered = before.backlogs?.[name] !== undefined;
    try {
      await hooks.beforeFinish?.();
      return { name, root: await finish(homes, name, temp), notices };
    } catch (error) {
      if (!wasRegistered) await unregisterBacklog(homes, name).catch(() => undefined);
      throw error;
    }
  });
}

/**
 * Die Arbeitskopie des Backlogs auf diesem Host (backe.md §2.16.1); jeder Write, Claim und Sync
 * holt sie hierüber. Liegen unter `<BACKE_HOME>/backlogs/<backlog>/` noch Clones einer älteren
 * Installation, führt `mergeOlderClones` sie zuerst verlustfrei zusammen. Fehlt die verwaltete
 * Arbeitskopie danach, wird sie von der registrierten Remote geklont. Eine vorhandene kommt ohne
 * Netzzugriff zurück; `notices` hat nur ein Clone: im Modus `warn` die Gründe ungültiger Commits.
 * Eine direkt gebundene Arbeitskopie (`--backlog <pfad>`, das aktuelle Verzeichnis) bleibt, was
 * sie ist.
 */
export async function ensureWorkingCopy(
  ctx: ResolvedContext,
): Promise<{ root: string; notices: string[] }> {
  const name = ctx.backlog.value;
  const wc = ctx.backlog.workingCopy;
  const own = workingCopyPath(ctx.userConfig, ctx.homes, name);
  const present = await exists(join(wc, BACKLOG_CONFIG));
  if (wc === own || (present && (await exists(own)) && (await samePath(wc, own)))) {
    await mergeOlderClones(ctx, own);
  }
  if (present || (await exists(join(wc, BACKLOG_CONFIG)))) return { root: wc, notices: [] };
  if (wc !== managedClonePath(ctx.homes, name)) {
    throw new BackeError('not_found', m.workingCopyMissing(wc), {
      hint: m.workingCopyMissingHint(name, userConfigPath(ctx.homes.backeHome)),
    });
  }
  const remote = ctx.userConfig.backlogs?.[name]?.remote;
  if (remote === undefined) {
    throw new BackeError('not_found', m.noCloneSource(name), { hint: m.noCloneSourceHint });
  }
  return withTempClone(ctx.homes, async (temp) => {
    const cloned = await cloneInto({
      env: ctx.env,
      source: remote,
      temp,
      trust: async (actual) => {
        if (actual !== name) {
          throw new BackeError('validation', m.urlBelongsToOtherBacklog(remote, actual, name));
        }
        return undefined;
      },
    });
    return { root: await finish(ctx.homes, name, temp), notices: cloned.notices };
  });
}

/**
 * `backe backlog add` (backe.md §2.14): bindet einen vorhandenen Clone als Arbeitskopie des
 * Backlogs auf diesem Host. Der Clone gehört dem Nutzer und wird nie angefasst außer um Anker,
 * verifizierten Stand und `upstream` in seinem lokalen Zustand. Eine bis dahin verwaltete
 * Arbeitskopie führt der nächste Write oder Sync in ihn über (`mergeOlderClones`).
 */
export async function addBacklog(input: {
  homes: Homes;
  env: Env;
  name: string;
  path: string;
}): Promise<{ root: string; notices: string[] }> {
  const { homes, name } = input;
  if (!isAbsolute(input.path)) {
    throw new BackeError('usage', m.pathMustBeAbsolute(input.path));
  }
  const wanted = await physicalPath(input.path);
  const top = await gitToplevel(wanted).catch(() => undefined);
  const actual = top === wanted ? await readBacklogName(wanted) : undefined;
  if (top !== wanted || actual !== name) {
    throw new BackeError('validation', m.notAWorkingCopyOf(input.path, name, top, actual, wanted));
  }
  const { sync } = await readCloneConfig(wanted, wanted);
  // Der Anker muss vor dem Verify stehen; scheitert es, nimmt `add` ihn wieder weg. Die
  // Registrierung folgt erst nach dem Verify.
  let wroteAnchor = false;
  if ((await readLocalState(wanted, 'anchor')) === undefined) {
    const sibling = (await managedClones(homes, name))[0];
    const known =
      sibling !== undefined && !(await samePath(sibling, wanted))
        ? await readLocalState(sibling, 'anchor')
        : undefined;
    await writeLocalState(wanted, 'anchor', known ?? (await singleRoot(wanted, wanted)));
    wroteAnchor = true;
  }
  let wroteUpstream = false;
  const undoLocalState = async () => {
    if (wroteAnchor) await clearLocalState(wanted, 'anchor').catch(() => undefined);
    if (wroteUpstream) await clearLocalState(wanted, 'upstream').catch(() => undefined);
  };
  let notices: string[];
  try {
    notices = await verifyClone(wanted);
    // `upstream` ist der geprüfte Teil des Remote-Tracking-Branches: sein gemeinsamer Vorfahre mit
    // `HEAD`. Was der Branch darüber hinaus trägt, hat das Verify nicht gesehen; ein schon
    // vorhandenes `upstream` bleibt.
    if ((await readLocalState(wanted, 'upstream')) === undefined) {
      const tracking = `refs/remotes/${sync.remote}/${sync.branch}`;
      const upstream = await mergeBase(wanted, 'HEAD', tracking);
      if (upstream !== undefined) {
        await writeLocalState(wanted, 'upstream', upstream);
        wroteUpstream = true;
      }
    }
    const remote = (await gitRemotes(wanted)).find((r) => r.name === sync.remote)?.url;
    await registerBacklogTracked(homes, {
      name,
      ...(remote === undefined ? {} : { remote }),
      path: wanted,
    });
  } catch (error) {
    await undoLocalState();
    throw error;
  }
  return { root: wanted, notices };
}

/** `--purge` löscht nur verwaltete Clones: ein gebundener Pfad im verwalteten Verzeichnis blockiert es. */
async function assertNoBoundInManaged(homes: Homes, name: string): Promise<void> {
  const bound = boundPath(await readUserConfig(homes.backeHome), homes, name);
  if (bound === undefined) return;
  const dir = await physicalPath(managedDir(homes, name));
  const path = await physicalPath(bound);
  if (path === (await physicalPath(managedClonePath(homes, name)))) return;
  if (path === dir || path.startsWith(dir + sep)) {
    throw new BackeError('conflict', m.boundInManagedDir(path), {
      hint: m.boundInManagedDirHint(name, userConfigPath(homes.backeHome)),
    });
  }
}

/**
 * `--purge` ohne `--force` löscht keine Arbeit, die nur hier liegt: Jeder verwaltete Clone unter
 * `<BACKE_HOME>/backlogs/<name>` braucht eine Remote außer einem lokalen Hub älterer Installationen
 * — der wird mitgelöscht —, und kein lokaler Branch darf Commits tragen, die in keinem
 * Remote-Tracking-Ref stehen. Ein Verzeichnis, das kein Clone ist, und der Hub selbst zählen nicht.
 */
async function assertNothingOnlyHere(homes: Homes, name: string): Promise<void> {
  const dir = managedDir(homes, name);
  const hub = hubPath(homes, name);
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const clone = join(dir, entry.name);
    if (clone === hub) continue;
    if ((await gitToplevel(clone)) !== (await physicalPath(clone))) continue;
    const refuse = (what: string) =>
      new BackeError('conflict', m.managedCloneRefused(clone, what), {
        hint: m.purgeForceHint(name),
      });
    const remotes = (await gitRemotes(clone)).filter((r) => r.url !== hub);
    if (remotes.length === 0) throw refuse(m.cloneHasNoRemote);
    const unpushed = await branchesWithUnpushed(clone);
    if (unpushed.length > 0) {
      throw refuse(m.cloneHasUnpushed(unpushed));
    }
  }
}

/** Nur für Tests: läuft zwischen Deregistrieren und Löschen. */
export type RemoveHooks = { beforePurge?: () => Promise<void> };

/**
 * `backe backlog remove` (backe.md §2.14): deregistriert; `purge` löscht danach das verwaltete
 * Verzeichnis `<BACKE_HOME>/backlogs/<name>`, nie einen gebundenen Pfad. Ohne `force` verweigert
 * `purge` einen Clone ohne Remote oder mit ungepushten Commits, bevor irgendetwas deregistriert
 * ist. Wurde der Backlog inzwischen neu registriert, bleibt alles stehen.
 */
export async function removeBacklog(
  input: { homes: Homes; name: string; purge?: boolean; force?: boolean },
  hooks: RemoveHooks = {},
): Promise<{ purged: string | undefined }> {
  const { homes, name } = input;
  if (input.purge === true) {
    await assertNoBoundInManaged(homes, name);
    if (input.force !== true) await assertNothingOnlyHere(homes, name);
  }
  const { managedDir: dir } = await unregisterBacklog(homes, name);
  if (input.purge !== true) return { purged: undefined };
  await hooks.beforePurge?.();
  return withFileLock(configLockPath(homes.backeHome), async () => {
    const cfg = await readUserConfig(homes.backeHome);
    if (cfg.backlogs?.[name] !== undefined) {
      throw new BackeError('conflict', m.reregisteredMeanwhile(name), {
        hint: m.rerunPurgeHint,
      });
    }
    if (!(await exists(dir))) return { purged: undefined };
    await rm(dir, { recursive: true, force: true });
    return { purged: dir };
  });
}

export type WorkingCopyInfo = {
  path: string;
  managed: boolean;
  exists: boolean;
  anchor?: string;
};

/** `backe backlog show` (backe.md §2.14): Eintrag samt der Arbeitskopie des Hosts. */
export async function showBacklog(
  homes: Homes,
  cfg: UserConfig,
  name: string,
): Promise<{ entry: BacklogEntry; workingCopy: WorkingCopyInfo }> {
  const entry = listBacklogs(cfg).find((e) => e.name === name);
  if (entry === undefined) {
    throw new BackeError('not_found', m.backlogNotRegistered(name), {
      hint: 'backe backlog list',
    });
  }
  const path = workingCopyPath(cfg, homes, name);
  const present = await exists(join(path, BACKLOG_CONFIG));
  const anchor = present ? await readLocalState(path, 'anchor') : undefined;
  return {
    entry,
    workingCopy: {
      path,
      managed: path === managedClonePath(homes, name),
      exists: present,
      ...(anchor === undefined ? {} : { anchor }),
    },
  };
}
