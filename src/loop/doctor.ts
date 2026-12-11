/**
 * `backe loop doctor` (backstube.md §2.13): prüft die Einrichtung aus `backstube.md §2.3.2`
 * jederzeit nach, danach den Zustand (`doctor-state.ts`, `backstube.md §2.15`). `--fix` installiert fehlende Skills, ersetzt veraltete nach Bestätigung und legt
 * fehlende oder kaputte Merge-Worktrees neu an (wegwerfbar, `backstube.md §2.6.2`); dafür öffnet es eine
 * vorhandene `state.db` schreibend und vergisst den `prepare`-Hash des Repos.
 */

import { constants } from 'node:fs';
import { access, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { LockOptions } from '../context/lock.ts';
import { type Env, expandPath, findOnPath, type Homes } from '../context/paths.ts';
import type { ResolvedContext } from '../context/resolve.ts';
import { BackeError } from '../core/errors.ts';
import { sameValue } from '../core/same-value.ts';
import { git } from '../git/exec.ts';
import type { DoctorCheck } from '../services/doctor.ts';
import { openSnapshot } from '../services/read.ts';
import { locateRepo } from '../services/repo-local.ts';
import type { BacklogSnapshot } from '../store/snapshot.ts';
import { type LoopConfig, readLoopConfig } from './config.ts';
import { updateLoopConfig } from './config-write.ts';
import { hasKvTable, openStateDbPlain, openStateDbReadOnly } from './db/open.ts';
import { SCHEMA_VERSION } from './db/schema.ts';
import { kvDelete, kvGet, listMergeJobs } from './db/tables.ts';
import { DECISION_FORMAT } from './decision-read.ts';
import { m } from './doctor.messages.ts';
import { checkState } from './doctor-state.ts';
import { targetCheckedOut } from './merge/git.ts';
import { mergeWorktreePath, resetMergeWorktree } from './merge/worktree.ts';
import { type LoopPaths, loopPaths } from './paths.ts';
import { BACKSTUBE_PROPS } from './props.ts';
import { HARNESS_CANDIDATES, type HarnessCandidate, loopRoles } from './setup.ts';
import { LOOP_SKILLS, offerSkills, skillsDirPath } from './skills.ts';
import { matchingRemote, registeredWorktrees, resolveBase } from './worktree.ts';

export type LoopDoctorInput = {
  ctx: ResolvedContext;
  homes: Homes;
  env: Env;
  /** `--fix`: Skills nach Bestätigung über `confirm` installieren; ohne `confirm` bricht der Lauf mit `usage` ab. */
  fix?: boolean;
  /** Ja/Nein-Frage an den Menschen; der Aufrufer reicht sie nur mit Terminal herein. */
  confirm?: (message: string) => Promise<boolean>;
  /** Wie die Instanz-Prüfung der Engine urteilt (Tests). */
  lock?: LockOptions;
};

const message = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const check = (
  id: string,
  status: DoctorCheck['status'],
  detail: string,
  hint?: string,
): DoctorCheck => ({ id, status, detail, ...(hint === undefined ? {} : { hint }) });

async function isFile(path: string, mode: number): Promise<boolean> {
  try {
    await access(path, mode);
    return true;
  } catch {
    return false;
  }
}

/** Absoluter Pfad → die Datei selbst, sonst Suche auf dem `PATH`; `undefined`, wenn nichts ausführbar ist. */
async function resolveProgram(env: Env, bin: string): Promise<string | undefined> {
  if (isAbsolute(bin)) return (await isFile(bin, constants.X_OK)) ? bin : undefined;
  return findOnPath(env, bin);
}

function checkConfig(file: string): DoctorCheck {
  return check('loop.config', 'ok', m.configOk(file));
}

async function checkIdentities(
  ctx: ResolvedContext,
  homes: Homes,
  cfg: LoopConfig,
): Promise<DoctorCheck> {
  const backlog = ctx.backlog.value;
  const known = ctx.userConfig.identities?.[backlog] ?? {};
  const roles = loopRoles(cfg);
  const problems: string[] = [];
  const noIdentity: string[] = [];
  const noKeyFile: string[] = [];
  for (const role of roles) {
    const raw = known[role]?.key;
    if (raw === undefined) {
      problems.push(m.identityMissing(role));
      noIdentity.push(role);
      continue;
    }
    let key: string;
    try {
      key = expandPath(raw, { home: homes.home, base: homes.backeHome });
    } catch (error) {
      problems.push(`${role}: ${message(error)}`);
      continue;
    }
    if (!(await isFile(key, constants.R_OK))) {
      problems.push(m.keyFileMissing(role, key));
      noKeyFile.push(role);
    }
  }
  if (problems.length === 0) return check('loop.identities', 'ok', m.identitiesOk(roles.length));
  // Ein Hinweis für alle Rollen, die etwas brauchen, nicht nur für die erste.
  const hints = [
    ...(noIdentity.length === 0 ? [] : [m.identityMissingHint(backlog, noIdentity)]),
    ...(noKeyFile.length === 0 ? [] : [m.keyFileMissingHint(noKeyFile.join(', '))]),
  ];
  return check(
    'loop.identities',
    'fail',
    problems.join('; '),
    hints.length === 0 ? undefined : hints.join('; '),
  );
}

/** Die Backstube legt Fragen als Entscheidungen an und verlangt Format 2 (rueckfragen.md §2.11.6). */
function checkFormat(snapshot: BacklogSnapshot): DoctorCheck {
  const { version } = snapshot.config;
  return version < DECISION_FORMAT
    ? check('loop.format', 'fail', m.formatOld(version, DECISION_FORMAT), m.migrateHint)
    : check('loop.format', 'ok', m.formatOk(version));
}

function checkProps(snapshot: BacklogSnapshot): DoctorCheck {
  const declared = snapshot.config.props;
  const missing: string[] = [];
  const differ: string[] = [];
  for (const [key, decl] of Object.entries(BACKSTUBE_PROPS)) {
    if (!Object.hasOwn(declared, key)) missing.push(key);
    else if (!sameValue(declared[key], decl)) differ.push(key);
  }
  if (missing.length === 0 && differ.length === 0) {
    return check('loop.props', 'ok', m.propsOk(Object.keys(BACKSTUBE_PROPS).length));
  }
  const parts: string[] = [];
  const hints: string[] = [];
  if (missing.length > 0) {
    parts.push(m.propsMissing(missing.join(', ')));
    hints.push(m.propsHint);
  }
  // Anders deklariert ist ein Hand-Edit (`backe.md §2.24`); `init` ändert vorhandene Keys nicht.
  if (differ.length > 0) {
    parts.push(m.propsDiffer(differ.join(', ')));
    hints.push(m.propsDifferHint(differ.join(', ')));
  }
  return check('loop.props', 'warn', parts.join('; '), hints.join('; '));
}

function checkDb(file: string): DoctorCheck {
  let db: ReturnType<typeof openStateDbReadOnly>;
  try {
    db = openStateDbReadOnly(file);
    if (db === undefined) return check('loop.db', 'ok', m.dbMissing);
    try {
      return schemaCheck(kvGet(db, 'schema_version'));
    } finally {
      db.close();
    }
  } catch (error) {
    return check('loop.db', 'fail', m.dbUnreadable(message(error)));
  }
}

/**
 * Urteil über `schema_version`, wie `openStateDb` es beim Start fällt: kein ganzzahliger Wert
 * bricht ab, eine neuere Version auch. Version 0 (oder kein Eintrag) heißt für `openStateDb`
 * »Schema von vorn aufbauen«; neben vorhandenen Tabellen scheitert das, der Start bricht also ab.
 * Eine ältere Version ab 1 wird beim Start migriert.
 */
function schemaCheck(raw: string | undefined): DoctorCheck {
  const found = Number(raw ?? 0);
  if (!Number.isInteger(found) || found < 0) {
    return check('loop.db', 'fail', m.dbBadVersion(String(raw)), m.dbBrokenHint);
  }
  if (found > SCHEMA_VERSION) {
    return check('loop.db', 'fail', m.dbNewer(found, SCHEMA_VERSION), m.dbNewerHint);
  }
  if (found === 0) return check('loop.db', 'fail', m.dbNoVersion, m.dbBrokenHint);
  return found < SCHEMA_VERSION
    ? check('loop.db', 'ok', m.dbOlder(found, SCHEMA_VERSION))
    : check('loop.db', 'ok', m.dbOk(found));
}

async function checkHarnesses(env: Env, cfg: LoopConfig): Promise<DoctorCheck[]> {
  const out: DoctorCheck[] = [];
  for (const [name, harness] of Object.entries(cfg.harnesses)) {
    const bin = harness.command[0] as string;
    const found = await resolveProgram(env, bin);
    out.push(
      found === undefined
        ? check(`loop.harness.${name}`, 'fail', m.harnessMissing(bin), m.harnessMissingHint(name))
        : check(`loop.harness.${name}`, 'ok', m.harnessOk(found)),
    );
  }
  return out;
}

/** Wo `session_meta` Remote Control für Worker-Sessions von Claude Code abschaltet (§3.23). */
const REMOTE_CONTROL_KEY = [
  'session_meta',
  'claudeCode',
  'options',
  'settings',
  'remoteControlAtStartup',
] as const;

/** Der Wert unter `path` in `value`, falls jede Stufe ein Objekt ist. */
function dig(value: unknown, path: readonly string[]): unknown {
  let at = value;
  for (const key of path) {
    if (typeof at !== 'object' || at === null) return undefined;
    at = (at as Record<string, unknown>)[key];
  }
  return at;
}

/** Ob `command` das Kommando des Kandidaten oder eine seiner früheren Fassungen ist. */
const knownCommand = (c: HarnessCandidate, command: readonly string[]): boolean =>
  [c.command, ...(c.supersedes ?? [])].some((known) => sameValue([...known], [...command]));

/**
 * `loop.command.<harness>` für Harnesses mit einer früheren Fassung eines bekannten Kommandos: Der
 * ACP-Adapter von Claude Code direkt über `npx` vererbt `npm_config_package` an jeden MCP-Server
 * der Session, und ein `npx` darin findet sein Paket nicht (`backstube.md §3.23`). Mit `confirm`
 * (`--fix`) ersetzt der Check das Kommando nach Bestätigung. Aktuelle Kommandos prüft er nicht.
 */
async function checkCommand(
  file: string,
  cfg: LoopConfig,
  confirm: LoopDoctorInput['confirm'],
): Promise<DoctorCheck[]> {
  const out: DoctorCheck[] = [];
  for (const [name, harness] of Object.entries(cfg.harnesses)) {
    const known = HARNESS_CANDIDATES.find((c) =>
      (c.supersedes ?? []).some((old) => sameValue([...old], [...harness.command])),
    );
    if (known === undefined) continue;
    const id = `loop.command.${name}`;
    const key = `harnesses.${name}.command`;
    if (confirm !== undefined && (await confirm(m.commandConfirm(key)))) {
      await updateLoopConfig(file, [
        { path: ['harnesses', name, 'command'], value: [...known.command] },
      ]);
      out.push(check(id, 'ok', m.commandFixed(key)));
      continue;
    }
    out.push(check(id, 'warn', m.commandSuperseded(key), m.commandHint(key)));
  }
  return out;
}

/**
 * `loop.mode.<harness>` für Harnesses mit dem Kommando eines bekannten Kandidaten, der einen Modus
 * mitbringt (der ACP-Adapter von Claude Code, `auto`): In einem anderen Modus stellt die Session
 * Permission-Anfragen, und der Worker scheitert an der Allowlist, sobald er ein Werkzeug des Hosts
 * braucht (`backstube.md §3.32`). Mit `confirm` (`--fix`) setzt der Check `mode` nach Bestätigung.
 */
async function checkMode(
  file: string,
  cfg: LoopConfig,
  confirm: LoopDoctorInput['confirm'],
): Promise<DoctorCheck[]> {
  const out: DoctorCheck[] = [];
  for (const [name, harness] of Object.entries(cfg.harnesses)) {
    const mode = HARNESS_CANDIDATES.find(
      (c) => c.mode !== undefined && knownCommand(c, harness.command),
    )?.mode;
    if (mode === undefined) continue;
    const id = `loop.mode.${name}`;
    const key = `harnesses.${name}.mode`;
    if (harness.mode === mode) {
      out.push(check(id, 'ok', m.modeOk(mode)));
      continue;
    }
    if (confirm !== undefined && (await confirm(m.modeConfirm(key, mode)))) {
      await updateLoopConfig(file, [{ path: ['harnesses', name, 'mode'], value: mode }]);
      out.push(check(id, 'ok', m.modeFixed(key, mode)));
      continue;
    }
    out.push(check(id, 'warn', m.modeOther(key, harness.mode, mode), m.modeHint(key, mode)));
  }
  return out;
}

/**
 * `loop.session_meta.<harness>` für Harnesses mit dem Kommando eines bekannten Kandidaten, der
 * `session_meta` mitbringt (der ACP-Adapter von Claude Code): Fehlt darin
 * `remoteControlAtStartup: false`, erbt jede Worker-Session Remote Control aus den Settings des
 * Hosts und erscheint in der App des Menschen (`backstube.md §2.11.2`). Mit `confirm` (`--fix`)
 * schreibt der Check den Schlüssel nach Bestätigung in `config.jsonc`, ohne den Rest anzufassen.
 */
async function checkSessionMeta(
  file: string,
  cfg: LoopConfig,
  confirm: LoopDoctorInput['confirm'],
): Promise<DoctorCheck[]> {
  const out: DoctorCheck[] = [];
  for (const [name, harness] of Object.entries(cfg.harnesses)) {
    const known = HARNESS_CANDIDATES.find(
      (c) => c.sessionMeta !== undefined && knownCommand(c, harness.command),
    );
    if (known === undefined) continue;
    const id = `loop.session_meta.${name}`;
    const path = ['harnesses', name, ...REMOTE_CONTROL_KEY];
    const key = path.join('.');
    if (dig(harness, REMOTE_CONTROL_KEY) === false) {
      out.push(check(id, 'ok', m.sessionMetaOk));
      continue;
    }
    if (confirm !== undefined && (await confirm(m.sessionMetaConfirm(key)))) {
      await updateLoopConfig(file, [{ path, value: false }]);
      out.push(check(id, 'ok', m.sessionMetaFixed(key)));
      continue;
    }
    out.push(check(id, 'warn', m.sessionMetaMissing(key), m.sessionMetaHint(key)));
  }
  return out;
}

/**
 * `loop.skills.<harness>` je Harness (`backstube.md §2.14`): ob jeder Skill aus `LOOP_SKILLS` in
 * `skills_dir` byte-gleich mit der Paketfassung liegt. Mit `confirm` (`--fix`) kopiert der Check
 * fehlende Skills ohne Frage; gibt es veraltete, fragt er je Harness einmal und kopiert bei Ja alle.
 * Das Ergebnis ist dann `ok`.
 */
async function checkSkills(
  homes: Homes,
  cfg: LoopConfig,
  confirm: LoopDoctorInput['confirm'],
): Promise<DoctorCheck[]> {
  const out: DoctorCheck[] = [];
  for (const [name, harness] of Object.entries(cfg.harnesses)) {
    const id = `loop.skills.${name}`;
    if (harness.skills_dir === undefined) {
      out.push(check(id, 'warn', m.skillsNoDir, m.skillsNoDirHint(name)));
      continue;
    }
    let dir: string;
    try {
      dir = skillsDirPath(harness.skills_dir, homes.home);
    } catch (error) {
      // Ein relativer Pfad oder `~user`: Der Hinweis nennt die zulässigen Formen.
      const hint = error instanceof BackeError ? error.hint : undefined;
      out.push(check(id, 'warn', message(error), hint ?? m.skillsNoDirHint(name)));
      continue;
    }
    const { missing, outdated, installed } = await offerSkills(dir, confirm);
    const stale = [...missing, ...outdated];
    if (stale.length === 0) {
      out.push(check(id, 'ok', m.skillsOk(LOOP_SKILLS.length, dir)));
      continue;
    }
    if (installed) {
      out.push(check(id, 'ok', m.skillsInstalled(stale.join(', '), dir)));
      continue;
    }
    const parts = [
      ...(missing.length === 0 ? [] : [m.skillsMissing(missing.join(', '), dir)]),
      ...(outdated.length === 0 ? [] : [m.skillsOutdated(outdated.join(', '), dir)]),
    ];
    out.push(check(id, 'warn', parts.join('; '), 'backe loop doctor --fix'));
  }
  return out;
}

/**
 * Harnesses, die Kontextdateien nennen und deren Dateien alle im Repo fehlen
 * (`backstube.md §2.5.3`, Punkt 5).
 */
async function missingContext(
  cfg: LoopConfig,
  path: string,
): Promise<{ harness: string; files: string[] }[]> {
  const out: { harness: string; files: string[] }[] = [];
  for (const [harness, def] of Object.entries(cfg.harnesses)) {
    const files = def.context ?? [];
    if (files.length === 0) continue;
    let any = false;
    for (const file of files) any ||= await isFile(join(path, file), constants.F_OK);
    if (!any) out.push({ harness, files });
  }
  return out;
}

/** Was die Merge-Checks eines Repos brauchen. */
type MergeRepo = { name: string; clone: string; canonical?: string; target: string };

const firstLine = (text: string): string => text.split('\n').find((l) => l.trim() !== '') ?? '';

/** Realpath, oder der Pfad selbst, wenn es ihn nicht gibt. */
async function real(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return path;
  }
}

/** Steht der Merge-Worktree als Worktree des Clones da und lässt sich `HEAD` darin lesen? */
async function worktreeHealthy(clone: string, path: string): Promise<boolean> {
  if (!(await isFile(join(path, '.git'), constants.F_OK))) return false;
  const wanted = await real(path);
  const registered = await registeredWorktrees(clone);
  const known = await Promise.all(registered.map((w) => real(w.path)));
  if (!known.includes(wanted)) return false;
  const head = await git(['rev-parse', '--verify', '-q', 'HEAD'], { cwd: path, okExitCodes: [1] });
  return head.exitCode === 0;
}

/**
 * Liest `state.db` nur lesend und gibt `read` die Verbindung, wenn sie brauchbar ist: lesbar, mit
 * `kv`-Tabelle und einer Schema-Version, die nicht neuer ist als die unterstützte. Sonst
 * `undefined`; `loop.db` meldet den Befund.
 */
function withUsableDb<T>(stateDb: string, read: (db: DatabaseSync) => T): T | undefined {
  try {
    const db = openStateDbReadOnly(stateDb);
    if (db === undefined) return undefined;
    try {
      if (!hasKvTable(db)) return undefined;
      const version = Number(kvGet(db, 'schema_version') ?? 0);
      return Number.isInteger(version) && version <= SCHEMA_VERSION ? read(db) : undefined;
    } finally {
      db.close();
    }
  } catch {
    return undefined;
  }
}

/** Hat `state.db` je einen Merge-Job für `repo` gesehen? Ohne brauchbare Datenbank: nein. */
function hasMergeJobs(stateDb: string, repo: string): boolean {
  return withUsableDb(stateDb, (db) => listMergeJobs(db).some((j) => j.repo === repo)) === true;
}

/**
 * Vergisst `prepare_hash:<repo>`: Im neuen Worktree liegt nichts mehr von einem früheren `prepare`.
 * Schreibt nur in eine unversehrt lesbare `state.db` und ohne Migration oder Quarantäne
 * (`openStateDbPlain`): Ein Diagnosekommando legt keine Datenbank beiseite.
 */
function forgetPrepareHash(stateDb: string, repo: string): void {
  if (withUsableDb(stateDb, () => true) !== true) return;
  try {
    const db = openStateDbPlain(stateDb);
    try {
      if (db !== undefined) kvDelete(db, `prepare_hash:${repo}`);
    } finally {
      db?.close();
    }
  } catch {
    // Gesperrt oder gerade ersetzt: Der nächste Merge-Job holt den Hash selbst ein.
  }
}

/**
 * `loop.merge.worktree.<repo>`: Fehlt der Merge-Worktree oder ist er kaputt, warnt der Check; mit
 * `--fix` legt er ihn über `resetMergeWorktree` auf dem frisch geholten Ziel neu an. Wegwerfbar
 * (`backstube.md §2.6.2`), deshalb ohne Rückfrage.
 */
async function checkMergeWorktree(
  r: MergeRepo,
  paths: LoopPaths,
  homes: Homes,
  cfg: LoopConfig,
  fix: boolean,
): Promise<DoctorCheck> {
  const id = `loop.merge.worktree.${r.name}`;
  const path = mergeWorktreePath(cfg, paths, homes, r.name);
  if (await worktreeHealthy(r.clone, path)) return check(id, 'ok', m.worktreeOk(path));
  if (!fix) {
    const exists = await isFile(path, constants.F_OK);
    // Der erste Merge-Job legt den Worktree an; vorher fehlt er zu Recht.
    if (!exists && !hasMergeJobs(paths.stateDb, r.name)) {
      return check(id, 'ok', m.worktreeLazy(path));
    }
    return check(
      id,
      'warn',
      exists ? m.worktreeBroken(path) : m.worktreeMissing(path),
      m.worktreeHint,
    );
  }
  try {
    const base = await resolveBase(r.clone, { canonical: r.canonical, defaultRef: r.target });
    const baseSha = (
      await git(['rev-parse', `${base.ref}^{commit}`], { cwd: r.clone })
    ).stdout.trim();
    await resetMergeWorktree({
      clone: r.clone,
      path,
      baseSha,
      keep: cfg.repos[r.name]?.keep ?? [],
    });
  } catch (error) {
    return check(id, 'fail', m.worktreeFixFailed(path, firstLine(message(error))));
  }
  forgetPrepareHash(paths.stateDb, r.name);
  return check(id, 'ok', m.worktreeFixed(path));
}

/** Fehlermeldungen von git, die ein Problem der Verbindung beschreiben, nicht der Rechte. */
const UNREACHABLE =
  /could not resolve host|name or service not known|temporary failure in name resolution|network is unreachable|connection (refused|timed out|reset)|operation timed out|no route to host|unable to access|could not connect/i;
/** Fehlermeldungen von git oder der Plattform, die fehlende Rechte beschreiben. */
const DENIED =
  /permission|denied|forbidden|not granted|authentication failed|publickey|\b40[13]\b|read[- ]only|could not read username/i;

/**
 * `loop.merge.push.<repo>`: ein Push ohne Wirkung (`--dry-run`, die Spitze des Remotes als Quelle)
 * auf `refs/heads/<ziel>`. Ein echter Push geschieht hier nie. Fehlende Rechte und ein
 * unerreichbarer Remote warnen mit je eigener Meldung; `ls-remote` und Push teilen sich die Einordnung.
 */
async function checkMergePush(r: MergeRepo, remote: string): Promise<DoctorCheck> {
  const id = `loop.merge.push.${r.name}`;
  const ref = `refs/heads/${r.target}`;
  const options = { cwd: r.clone, okExitCodes: [1, 128], timeoutMs: 30_000 } as const;
  const verdict = (stderr: string): DoctorCheck => {
    const line = firstLine(stderr);
    if (UNREACHABLE.test(stderr) && !DENIED.test(stderr)) {
      return check(id, 'warn', m.pushUnreachable(remote, line), m.pushUnreachableHint);
    }
    return DENIED.test(stderr)
      ? check(id, 'warn', m.pushDenied(remote, r.target, line), m.pushDeniedHint(remote))
      : check(id, 'warn', m.pushFailed(remote, r.target, line), m.pushFailedHint(remote));
  };
  try {
    const ls = await git(['ls-remote', remote, ref], options);
    if (ls.exitCode !== 0) return verdict(ls.stderr);
    const sha = ls.stdout.split('\t')[0]?.trim();
    if (sha === undefined || sha === '') {
      return check(id, 'warn', m.pushNoTarget(remote, r.target), m.pushNoTargetHint(r.name));
    }
    // Der Push braucht das Objekt lokal; ein Fetch ohne Ref-Update holt es, falls es fehlt.
    const known = await git(['cat-file', '-e', `${sha}^{commit}`], {
      cwd: r.clone,
      okExitCodes: [1, 128],
    });
    if (known.exitCode !== 0) {
      const fetched = await git(['fetch', '-q', remote, ref], options);
      if (fetched.exitCode !== 0) return verdict(fetched.stderr);
    }
    const dry = await git(['push', '--dry-run', '-q', remote, `${sha}:${ref}`], options);
    return dry.exitCode === 0 ? check(id, 'ok', m.pushOk(remote, r.target)) : verdict(dry.stderr);
  } catch (error) {
    return verdict(message(error));
  }
}

/**
 * Merge-Checks eines Repos mit `verify` und bekanntem Ziel (`backstube.md §2.6`): Merge-Worktree,
 * bei einem Repo ohne passenden Remote der Ausgecheckt-Test des Ziels (§2.6.3, Schritt 4), bei einem
 * mit Remote die Push-Rechte.
 */
async function checkMerge(
  r: MergeRepo,
  paths: LoopPaths,
  homes: Homes,
  cfg: LoopConfig,
  fix: boolean,
): Promise<DoctorCheck[]> {
  const out = [await checkMergeWorktree(r, paths, homes, cfg, fix)];
  const remote = await matchingRemote(r.clone, r.canonical);
  if (remote !== undefined) {
    out.push(await checkMergePush(r, remote));
    return out;
  }
  const at = await targetCheckedOut(r.clone, r.target);
  const id = `loop.merge.checked_out.${r.name}`;
  out.push(
    at === undefined
      ? check(id, 'ok', m.checkedOutOk(r.target))
      : check(id, 'fail', m.checkedOutFail(r.target, at), m.checkedOutHint(at, r.name)),
  );
  return out;
}

/**
 * Erkennbar feste Ports in `verify` (`backstube.md §2.12`): eine Portnummer nach `--port`, `PORT=`
 * oder einem lokalen Host. Was ein Skript des Repos intern bindet, sieht der Doctor nicht.
 */
const FIXED_PORT = /(?:--port[= ]|\bPORT=|\b(?:localhost|127\.0\.0\.1|0\.0\.0\.0):)\d{2,5}\b/;

function checkVerify(name: string, verify: string[]): DoctorCheck {
  const id = `loop.repo.${name}.verify`;
  if (verify.length === 0) return check(id, 'warn', m.verifyEmpty, m.verifyEmptyHint(name));
  const fixed = verify.filter((cmd) => FIXED_PORT.test(cmd));
  return fixed.length === 0
    ? check(id, 'ok', m.verifyOk(verify.length))
    : check(id, 'warn', m.verifyFixedPorts(fixed), m.verifyFixedPortsHint);
}

async function checkRepo(
  ctx: ResolvedContext,
  cfg: LoopConfig,
  name: string,
  paths: LoopPaths,
  fix: boolean,
): Promise<DoctorCheck[]> {
  const repo = cfg.repos[name] as LoopConfig['repos'][string];
  const out: DoctorCheck[] = [];
  const id = (part: string) => `loop.repo.${name}.${part}`;
  let path: string | undefined;
  let located: Awaited<ReturnType<typeof locateRepo>> | undefined;
  try {
    located = await locateRepo(ctx, name);
    path = located.path;
    out.push(check(id('path'), 'ok', m.repoPathOk(path)));
  } catch (error) {
    out.push(check(id('path'), 'fail', message(error), m.repoPathHint(name)));
  }
  if (path !== undefined) {
    const lost: string[] = [];
    for (const file of repo.local_files) {
      if (!(await isFile(join(path, file), constants.F_OK))) lost.push(m.localFileMissing(file));
    }
    out.push(
      lost.length === 0
        ? check(id('local_files'), 'ok', m.localFilesOk(repo.local_files.length))
        : check(id('local_files'), 'warn', lost.join('; '), m.localFileHint(name)),
    );
  }
  out.push(checkVerify(name, repo.verify));
  if (path !== undefined) {
    const lacking = await missingContext(cfg, path);
    out.push(
      lacking.length === 0
        ? check(id('context'), 'ok', m.contextOk)
        : check(
            id('context'),
            'warn',
            lacking.map((l) => m.contextMissing(l.harness, l.files.join(', '))).join('; '),
            m.contextHint,
          ),
    );
  }
  // Ohne `verify` gibt es keinen Auto-Merge und keinen Merge-Worktree (`loop.repo.<name>.verify` warnt).
  if (located?.defaultRef !== undefined && repo.verify.length > 0) {
    const merge = {
      name,
      clone: located.path,
      canonical: located.canonical,
      target: located.defaultRef,
    };
    out.push(...(await checkMerge(merge, paths, ctx.homes, cfg, fix)));
  }
  return out;
}

async function checkNotify(env: Env, cfg: LoopConfig): Promise<DoctorCheck> {
  if (cfg.notify === undefined) {
    return check('loop.notify', 'warn', m.notifyMissing, m.notifyMissingHint);
  }
  const bin = cfg.notify.command[0] as string;
  const found = await resolveProgram(env, bin);
  return found === undefined
    ? check('loop.notify', 'fail', m.notifyNotFound(bin), m.notifyNotFoundHint)
    : check('loop.notify', 'ok', m.notifyOk(found));
}

/**
 * Prüft Config, Identitäten, Properties, Datenbank, Harnesses samt Skills, Repos und
 * Meldungskommando der Backstube dieses Backlogs. Ohne gültige Config bleiben Properties und Datenbank, die nicht von
 * ihr abhängen, und eine Warnung nennt, was ausgelassen ist. Das Ergebnis trägt dieselbe Form wie
 * `backe doctor`; die Exit-Code-Regel liefert `doctorFailure` aus `services/doctor.ts`. Eine
 * fehlende `state.db` bleibt fehlend. Zuletzt folgen die Befunde am Zustand (`checkState`), stets
 * als Warnung; mit `--fix` schließt der Lauf dort, was ohne Instanz nicht mehr laufen kann.
 */
export async function runLoopDoctor(input: LoopDoctorInput): Promise<DoctorCheck[]> {
  const fix = input.fix === true;
  if (fix && input.confirm === undefined) {
    throw new BackeError('usage', m.fixNoTerminal, { hint: m.fixNoTerminalHint });
  }
  const { ctx, homes, env } = input;
  const paths = loopPaths(homes, ctx.backlog.value);
  const checks: DoctorCheck[] = [];

  let cfg: LoopConfig | undefined;
  try {
    cfg = await readLoopConfig(paths.config);
    checks.push(
      cfg === undefined
        ? check('loop.config', 'fail', m.configMissing(paths.config), m.configMissingHint)
        : checkConfig(paths.config),
    );
  } catch (error) {
    checks.push(check('loop.config', 'fail', message(error), m.configMissingHint));
  }

  if (cfg !== undefined) checks.push(await checkIdentities(ctx, homes, cfg));
  else checks.push(check('loop.skipped', 'warn', m.skippedWithoutConfig));
  const { snapshot } = await openSnapshot(ctx);
  checks.push(checkFormat(snapshot), checkProps(snapshot));
  checks.push(checkDb(paths.stateDb));
  if (cfg !== undefined) {
    checks.push(...(await checkHarnesses(env, cfg)));
    checks.push(...(await checkCommand(paths.config, cfg, fix ? input.confirm : undefined)));
    checks.push(...(await checkMode(paths.config, cfg, fix ? input.confirm : undefined)));
    checks.push(...(await checkSessionMeta(paths.config, cfg, fix ? input.confirm : undefined)));
    checks.push(...(await checkSkills(homes, cfg, fix ? input.confirm : undefined)));
    for (const name of Object.keys(cfg.repos))
      checks.push(...(await checkRepo(ctx, cfg, name, paths, fix)));
    checks.push(await checkNotify(env, cfg));
  }
  if (cfg !== undefined) {
    checks.push(
      ...(await checkState({
        ctx,
        homes,
        cfg,
        snapshot,
        fix,
        ...(input.lock === undefined ? {} : { lock: input.lock }),
      })),
    );
  }
  return checks;
}
