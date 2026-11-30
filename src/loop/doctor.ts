/**
 * `backe loop doctor` (backstube.md §2.13): prüft die Einrichtung aus `backstube.md §2.3.2`
 * jederzeit nach. `--fix` installiert fehlende oder veraltete Skills nach Bestätigung; Merge-Worktrees
 * repariert es erst mit dem Modul, das sie anlegt.
 */

import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { type Env, expandPath, findOnPath, type Homes } from '../context/paths.ts';
import type { ResolvedContext } from '../context/resolve.ts';
import { BackeError } from '../core/errors.ts';
import { sameValue } from '../core/same-value.ts';
import type { DoctorCheck } from '../services/doctor.ts';
import { openSnapshot } from '../services/read.ts';
import { locateRepo } from '../services/repo-local.ts';
import { type LoopConfig, readLoopConfig } from './config.ts';
import { updateLoopConfig } from './config-write.ts';
import { openStateDbReadOnly } from './db/open.ts';
import { SCHEMA_VERSION } from './db/schema.ts';
import { kvGet } from './db/tables.ts';
import { m } from './doctor.messages.ts';
import { loopPaths } from './paths.ts';
import { BACKSTUBE_PROPS } from './props.ts';
import { HARNESS_CANDIDATES, loopRoles } from './setup.ts';
import { LOOP_SKILLS, offerSkills, skillsDirPath } from './skills.ts';

export type LoopDoctorInput = {
  ctx: ResolvedContext;
  homes: Homes;
  env: Env;
  /** `--fix`: Skills nach Bestätigung über `confirm` installieren; ohne `confirm` bricht der Lauf mit `usage` ab. */
  fix?: boolean;
  /** Ja/Nein-Frage an den Menschen; der Aufrufer reicht sie nur mit Terminal herein. */
  confirm?: (message: string) => Promise<boolean>;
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

async function checkProps(ctx: ResolvedContext): Promise<DoctorCheck> {
  const { snapshot } = await openSnapshot(ctx);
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
      (c) => c.sessionMeta !== undefined && sameValue([...c.command], harness.command),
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
 * `skills_dir` byte-gleich mit der Paketfassung liegt. Mit `confirm` (`--fix`) fragt der Check je
 * Harness einmal und kopiert bei Ja die fehlenden und veralteten Skills; das Ergebnis ist dann `ok`.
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

async function checkRepo(
  ctx: ResolvedContext,
  cfg: LoopConfig,
  name: string,
): Promise<DoctorCheck[]> {
  const repo = cfg.repos[name] as LoopConfig['repos'][string];
  const out: DoctorCheck[] = [];
  const id = (part: string) => `loop.repo.${name}.${part}`;
  let path: string | undefined;
  try {
    path = (await locateRepo(ctx, name)).path;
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
  out.push(
    repo.verify.length === 0
      ? check(id('verify'), 'warn', m.verifyEmpty, m.verifyEmptyHint(name))
      : check(id('verify'), 'ok', m.verifyOk(repo.verify.length)),
  );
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
 * `backe doctor`; die Exit-Code-Regel liefert `doctorFailure` aus `services/doctor.ts`. Die
 * Datenbank liest der Lauf nur: Eine fehlende `state.db` bleibt fehlend.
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
  checks.push(await checkProps(ctx));
  checks.push(checkDb(paths.stateDb));
  if (cfg !== undefined) {
    checks.push(...(await checkHarnesses(env, cfg)));
    checks.push(...(await checkSessionMeta(paths.config, cfg, fix ? input.confirm : undefined)));
    checks.push(...(await checkSkills(homes, cfg, fix ? input.confirm : undefined)));
    for (const name of Object.keys(cfg.repos)) checks.push(...(await checkRepo(ctx, cfg, name)));
    checks.push(await checkNotify(env, cfg));
  }
  if (fix) checks.push(check('loop.fix.worktrees', 'warn', m.fixWorktreesPending));
  return checks;
}
