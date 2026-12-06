/**
 * Einrichtung der Backstube nach `backstube.md §2.3.2`: erst Rollen prüfen und Repos,
 * Harness-Kommando und Meldungs-Kommando erfragen, dann Identitäten der Rollen und Properties aus
 * `backstube.md §2.4` schreiben und pushen, zuletzt `config.jsonc` in einem Zug.
 * Was sich nicht erkennen lässt, fragt die injizierte `SetupAsk`; ob ein Terminal da ist,
 * entscheidet der Aufrufer. Die Skills aus `backstube.md §2.14` installiert sie nach Bestätigung;
 * Rückfrage-Sessions über Remote Control sind späterer Ausbau (`backstube.md §4.2`).
 */
import { type Env, findOnPath, type Homes } from '../context/paths.ts';
import { type ResolvedContext, requireWriter, resolveContext } from '../context/resolve.ts';
import { updateUserConfig } from '../context/user-config.ts';
import { BackeError } from '../core/errors.ts';
import { sameValue } from '../core/same-value.ts';
import type { PropDeclaration } from '../core/schemas.ts';
import { createAgent } from '../services/agent.ts';
import { declareProps, mayDeclareProps } from '../services/props-declare.ts';
import { openSnapshot } from '../services/read.ts';
import { locateRepo, noLocalPath } from '../services/repo-local.ts';
import { addRepo } from '../services/repos.ts';
import type { BacklogSnapshot } from '../store/snapshot.ts';
import { type LoopConfig, LoopConfigSchema, readLoopConfig } from './config.ts';
import { type ConfigSet, updateLoopConfig } from './config-write.ts';
import type { ContextRepo } from './context-repo.ts';
import { loopPaths } from './paths.ts';
import { BACKSTUBE_PROPS } from './props.ts';
import { detectRepo, type RepoDetection } from './repo-detect.ts';
import { m } from './setup.messages.ts';
import { installSkill, offerSkills, skillsDirPath, staleSkills } from './skills.ts';

export type SetupAsk = {
  verify(repo: string, detected: RepoDetection): Promise<string[]>;
  harnessCommand(): Promise<string[]>;
  confirm(message: string): Promise<boolean>;
};

export type SetupStep = {
  step: 'identities' | 'props' | 'repos' | 'harness' | 'skills' | 'triage' | 'notify' | 'config';
  status: 'done' | 'skipped' | 'warn';
  detail: string;
};

export type SetupInput = {
  ctx: ResolvedContext;
  homes: Homes;
  repos: readonly string[];
  /**
   * Das Repo des Kontexts, wenn `repos` es enthält und ihm Registrierung oder lokaler Pfad fehlt
   * (`findContextRepo`): Die Einrichtung erkennt seine Werte aus `path` und trägt das Fehlende ein.
   */
  contextRepo?: ContextRepo;
  ask: SetupAsk;
  report?: (s: SetupStep) => void;
};

/**
 * Ein bekannter Harness: sein Kommando und was die Einrichtung dazu in die Config schreibt
 * (`mode`, `session_meta`, `skills_dir`, `backstube.md §2.3.5`).
 */
export type HarnessCandidate = {
  command: readonly string[];
  /** Frühere Fassungen des Kommandos, die `backe loop doctor` erkennt und mit `--fix` ersetzt. */
  supersedes?: readonly (readonly string[])[];
  /** Permission-Modus, in dem der Harness als Worker läuft (`backstube.md §3.32`). */
  mode?: string;
  sessionMeta?: Record<string, unknown>;
  skillsDir?: string;
};

/**
 * Geprüfte Kommandos des ACP-Adapters von Claude Code, in Vorrangreihenfolge (`backstube.md §3.23`).
 * Die Version steht fest, damit ein neues Release des Adapters erst nach erneuter Prüfung greift.
 * `mode` ist `auto`: Der Worker nutzt die Werkzeuge des Hosts, ohne an der Allowlist zu scheitern.
 * `session_meta` schaltet Remote Control in Worker-Sessions ab (`backstube.md §2.11.2`);
 * `skills_dir` bleibt mit `~` stehen und wird erst beim Gebrauch aufgelöst.
 */
export const HARNESS_CANDIDATES: readonly HarnessCandidate[] = [
  {
    // `npx` vererbt `npm_config_package` an den Adapter und damit an jeden MCP-Server der Session;
    // ein `npx -y <paket>` darin hielte sein Paket dann für ein Kommando (`backstube.md §3.23`).
    command: [
      'npx',
      '--yes',
      '--package',
      '@agentclientprotocol/claude-agent-acp@0.113.0',
      '--',
      'env',
      '-u',
      'npm_config_package',
      'claude-agent-acp',
    ],
    supersedes: [['npx', '--yes', '@agentclientprotocol/claude-agent-acp@0.113.0']],
    // Ohne Permission-Anfragen; die feste Sperrliste kommt als Hook (`backstube.md §3.32`).
    mode: 'auto',
    sessionMeta: { claudeCode: { options: { settings: { remoteControlAtStartup: false } } } },
    skillsDir: '~/.claude/skills',
  },
];

/**
 * Harness der Triage, wenn `opencode` auf dem `PATH` liegt (`backstube.md §2.3.2`, §3.33). Die
 * Permission-Config sperrt alles außer Lesen, Suchen, Skills, dem Code-Tool, über das OpenCode
 * MCP-Tools aufruft, und `backe`; Shell-Kommandos fragen die Allowlist. Ohne `skill: allow` nähme
 * `"*": "deny"` das Skill-Tool weg. Die Skills lädt OpenCode aus `~/.claude/skills` (geprüft mit
 * `scripts/loop-probes/acp-opencode.ts`). Das Modell steht als feste Version, nicht als Alias.
 */
export const TRIAGE_HARNESS = {
  name: 'opencode-triage',
  bin: 'opencode',
  value: {
    runtime: 'acp',
    command: [
      'env',
      `OPENCODE_CONFIG_CONTENT=${JSON.stringify({
        permission: {
          '*': 'deny',
          read: 'allow',
          glob: 'allow',
          grep: 'allow',
          list: 'allow',
          skill: 'allow',
          execute: 'allow',
          'backe_*': 'allow',
          bash: 'ask',
        },
      })}`,
      'opencode',
      'acp',
    ],
    mode: 'plan',
    model: 'openrouter/moonshotai/kimi-k3.1-pro',
    skills_dir: '~/.claude/skills',
  },
} as const;

type Emit = (step: SetupStep['step'], status: SetupStep['status'], detail: string) => void;

/** Rollen der Backstube nach `backstube.md §2.2`: `triage` außer bei `triage: null` (§2.10.3). */
export function loopRoles(cfg: LoopConfig): string[] {
  const roles = ['backstube', ...cfg.slots, cfg.reviewer, cfg.questions.as];
  if (cfg.triage !== null) roles.push(cfg.triage);
  return roles;
}

/** Rollen aus `cfg` ohne Identität hier; jeder Write unter ihnen scheitert, etwa die Fragen an die Triage. */
export function missingIdentities(ctx: ResolvedContext, cfg: LoopConfig): string[] {
  const known = ctx.userConfig.identities?.[ctx.backlog.value] ?? {};
  return loopRoles(cfg).filter((role) => known[role] === undefined);
}

/** `skills_dir` des Harness aus `cfg` als Pfad; ohne Eintrag oder mit einem ungültigen keiner. */
function configuredSkillsDir(cfg: LoopConfig, homes: Homes): string | undefined {
  const raw = cfg.harnesses[cfg.harness]?.skills_dir;
  if (raw === undefined) return undefined;
  try {
    return skillsDirPath(raw, homes.home);
  } catch (error) {
    if (error instanceof BackeError) return undefined;
    throw error;
  }
}

/**
 * Ob `start` bei vorhandener Config die Einrichtung braucht (`backstube.md §2.3.2`): ein Repo, das
 * sie nicht kennt; eine Rolle ohne Identität, etwa die Triage nach einem Update; ein Skill, der im
 * Skill-Verzeichnis fehlt; eine fehlende Property in einem Backlog mit `props_strict`, in dem ein
 * Write der Backstube sonst scheitert. Veraltete Skills und die übrigen Properties meldet
 * `backe loop doctor`.
 */
export async function setupPending(
  ctx: ResolvedContext,
  homes: Homes,
  cfg: LoopConfig,
  repos: readonly string[],
  snapshot: BacklogSnapshot,
): Promise<boolean> {
  if (missingRepos(cfg, repos).length > 0 || missingIdentities(ctx, cfg).length > 0) return true;
  const dir = configuredSkillsDir(cfg, homes);
  if (dir !== undefined && (await staleSkills(dir)).missing.length > 0) return true;
  const declared = snapshot.config.props;
  return (
    snapshot.config.props_strict &&
    Object.keys(BACKSTUBE_PROPS).some((key) => !Object.hasOwn(declared, key))
  );
}

/** Repos aus `repos`, die `cfg` noch nicht kennt, ohne Doppelte und in ihrer Reihenfolge. */
export function missingRepos(cfg: LoopConfig, repos: readonly string[]): string[] {
  return [...new Set(repos)].filter((name) => !Object.hasOwn(cfg.repos, name));
}

/** Erster Kandidat, dessen Programm auf dem `PATH` liegt. */
export async function findHarness(
  env: Env,
  candidates: readonly HarnessCandidate[] = HARNESS_CANDIDATES,
): Promise<HarnessCandidate | undefined> {
  for (const candidate of candidates) {
    const [bin] = candidate.command;
    if (bin !== undefined && (await findOnPath(env, bin)) !== undefined) return candidate;
  }
  return undefined;
}

/**
 * Der Kontext neu aufgelöst, wie `roleContexts` in `engine.ts` es für die Rollen tut: derselbe
 * Backlog und derselbe Handle, alles Übrige (User-Config samt Identitäten, Key, Arbeitskopie) liest
 * `resolveContext` von der Platte. Liegt der Backlog in der eigenen oder einer gebundenen
 * Arbeitskopie, geht sie als Pfad mit, damit die Writes dort bleiben; sonst geht der Name mit.
 */
function reresolve(ctx: ResolvedContext): Promise<ResolvedContext> {
  const { root, workingCopy, value } = ctx.backlog;
  const backlog = root !== undefined && root === workingCopy ? root : value;
  return resolveContext({
    cwd: ctx.homes.backeHome,
    env: ctx.env,
    flags: { backlog, ...(ctx.user.value === undefined ? {} : { as: ctx.user.value }) },
  });
}

/**
 * Die Rollen ohne Identität auf diesem Host. Passen Identität und User einer Rolle nicht
 * zusammen, bricht die Einrichtung mit `conflict` ab, bevor sie fragt oder schreibt: Eine Rolle,
 * die User des Backlogs ist, aber hier keine Identität hat (zweiter Host, gelöschte User-Config),
 * und eine mit Identität hier, die kein User des Backlogs ist (etwa weil die Sync-Runde ihren
 * Commit in die Konfliktablage gelegt hat).
 */
async function checkRoles(
  ctx: ResolvedContext,
  roles: readonly string[],
  human: string,
): Promise<string[]> {
  const backlog = ctx.backlog.value;
  const known = ctx.userConfig.identities?.[backlog] ?? {};
  const { snapshot } = await openSnapshot(ctx);
  const missing = roles.filter((role) => known[role] === undefined);
  const foreign = missing.find((role) => snapshot.users.has(role));
  if (foreign !== undefined) {
    throw new BackeError('conflict', m.roleWithoutIdentity(foreign), {
      hint: m.roleWithoutIdentityHint(backlog, foreign),
    });
  }
  const orphan = roles.find((role) => known[role] !== undefined && !snapshot.users.has(role));
  if (orphan !== undefined) {
    throw new BackeError('conflict', m.identityWithoutUser(orphan), {
      hint: m.identityWithoutUserHint(backlog, orphan, human),
    });
  }
  return missing;
}

/** Legt die Rollen aus `missing` als Agents an; `checkRoles` hat sie vorher geprüft. */
async function setupIdentities(
  ctx: ResolvedContext,
  roles: readonly string[],
  missing: readonly string[],
  emit: Emit,
): Promise<ResolvedContext> {
  const { handle: operator } = requireWriter(ctx);
  for (const role of roles) {
    if (!missing.includes(role)) {
      emit('identities', 'skipped', m.identityExists(role));
      continue;
    }
    await createAgent(ctx, { handle: role });
    emit('identities', 'done', m.identityCreated(role, operator));
  }
  return missing.length === 0 ? ctx : reresolve(ctx);
}

/**
 * Deklariert die fehlenden Keys aus `BACKSTUBE_PROPS`; liefert, ob ein Commit entstand. Ein anders
 * deklarierter Key ist ein Hand-Edit (`backe.md §2.24`) und bleibt eine Warnung mit seinem Namen,
 * wie in `backe loop doctor`. Fehlende Admin-Rechte prüft die Einrichtung selbst, statt sie an
 * der `policy`-Verletzung zu erkennen, die auch andere Ursachen hat; sie bleiben eine Warnung,
 * denn nicht deklarierte Properties bleiben frei. Jeder Fehler des Writes bricht ab.
 */
async function setupProps(ctx: ResolvedContext, human: string, emit: Emit): Promise<boolean> {
  const { snapshot } = await openSnapshot(ctx);
  const declared = snapshot.config.props;
  const missing: Record<string, PropDeclaration> = {};
  const differ: string[] = [];
  for (const [key, decl] of Object.entries(BACKSTUBE_PROPS)) {
    if (!Object.hasOwn(declared, key)) missing[key] = decl;
    else if (!sameValue(declared[key], decl)) differ.push(key);
  }
  const count = Object.keys(missing).length;
  if (differ.length > 0) emit('props', 'warn', m.propsDiffer(differ.join(', ')));
  if (count === 0) {
    if (differ.length === 0) emit('props', 'skipped', m.propsPresent);
    return false;
  }
  if (!mayDeclareProps(snapshot, human)) {
    emit('props', 'warn', m.propsNotAdmin(human, count, snapshot.config.admins.join(', ')));
    return false;
  }
  const { added } = await declareProps(ctx, missing);
  emit('props', 'done', m.propsDeclared(added.length));
  return true;
}

/**
 * Eintrag für ein Repo: lokaler Pfad über `locateRepo` oder, für das Repo des Kontexts, `known`;
 * Werte aus `detectRepo`, `verify` nur gefragt, wenn nichts erkannt wurde. Ohne lokalen Pfad
 * bleibt das Repo ohne Eintrag.
 */
async function setupRepo(
  ctx: ResolvedContext,
  name: string,
  ask: SetupAsk,
  emit: Emit,
  known: string | undefined,
): Promise<ConfigSet | undefined> {
  let path: string;
  try {
    path = known ?? (await locateRepo(ctx, name)).path;
  } catch (error) {
    if (!noLocalPath(error)) throw error;
    emit('repos', 'warn', m.repoNotLocal(name, (error as BackeError).message));
    return undefined;
  }
  const detected = await detectRepo(path);
  const verify = detected.verify.length > 0 ? detected.verify : await ask.verify(name, detected);
  if (verify.length > 0) emit('repos', 'done', m.repoDetected(name, verify.join(', ')));
  else emit('repos', 'warn', m.repoNoVerify(name));
  return { path: ['repos', name], value: { ...detected, verify } };
}

/**
 * Trägt ein, was dem Repo des Kontexts fehlt (`backstube.md §2.3.2`, Punkt 3): die Registrierung
 * im Backlog und den lokalen Pfad in der User-Config. Läuft nach den Fragen, wie jeder Write.
 */
async function adoptContextRepo(
  ctx: ResolvedContext,
  repo: ContextRepo,
  emit: Emit,
): Promise<void> {
  const { name, register, defaultRef, path } = repo;
  if (register !== undefined) {
    await addRepo(ctx, {
      url: register,
      name,
      ...(defaultRef === undefined ? {} : { defaultRef }),
    });
    emit('repos', 'done', m.repoRegistered(name, register, defaultRef));
  }
  if (repo.locate && path !== undefined) {
    await updateUserConfig(ctx.homes.backeHome, () => [
      { path: ['repos', repo.canonical], value: path },
    ]);
    emit('repos', 'done', m.repoLocated(name, path));
  }
}

/**
 * Harness-Eintrag: ein Kandidat vom `PATH`, sonst das erfragte Kommando. Gleicht es einem
 * Kandidaten, bekommt es dessen `mode`, `session_meta` und `skills_dir`; ein unbekanntes Kommando bleibt
 * ohne, und der Schritt `skills` warnt. Liefert neben dem Config-Write das `skills_dir`.
 */
async function setupHarness(
  ctx: ResolvedContext,
  harness: string,
  ask: SetupAsk,
  emit: Emit,
): Promise<{ set: ConfigSet; skillsDir: string | undefined }> {
  const found = await findHarness(ctx.env);
  const command = found ? [...found.command] : await ask.harnessCommand();
  if (command.length === 0) {
    throw new BackeError('validation', m.harnessEmpty, { hint: m.harnessEmptyHint });
  }
  emit('harness', 'done', (found ? m.harnessFound : m.harnessGiven)(command.join(' ')));
  const known = found ?? HARNESS_CANDIDATES.find((c) => sameValue([...c.command], command));
  const value = {
    runtime: 'acp',
    command,
    ...(known?.mode === undefined ? {} : { mode: known.mode }),
    ...(known?.sessionMeta === undefined ? {} : { session_meta: known.sessionMeta }),
    ...(known?.skillsDir === undefined ? {} : { skills_dir: known.skillsDir }),
  };
  return { set: { path: ['harnesses', harness], value }, skillsDir: known?.skillsDir };
}

/**
 * Schritt `skills` (`backstube.md §2.3.2`, Punkt 4): fehlende oder veraltete Skills aus
 * `LOOP_SKILLS` nach `skillsDir` kopieren, wenn `confirm` zustimmt. Abgelehnt bleibt es eine
 * Warnung mit dem Hinweis auf `backe loop doctor --fix`; ohne `skillsDir` ebenso eine Warnung.
 * Das Skill-Verzeichnis ist Konfiguration des Menschen, nicht des Backlogs: Ein späterer Abbruch
 * der Einrichtung lässt kopierte Skills liegen, ein neuer Lauf findet sie aktuell vor.
 */
async function setupSkills(
  homes: Homes,
  harness: string,
  skillsDir: string | undefined,
  ask: SetupAsk,
  emit: Emit,
): Promise<void> {
  if (skillsDir === undefined) {
    emit('skills', 'warn', m.skillsNoDir(harness));
    return;
  }
  let dir: string;
  try {
    dir = skillsDirPath(skillsDir, homes.home);
  } catch (error) {
    if (!(error instanceof BackeError)) throw error;
    emit(
      'skills',
      'warn',
      error.hint === undefined ? error.message : `${error.message}; ${error.hint}`,
    );
    return;
  }
  const offer = await offerSkills(dir, (question) => ask.confirm(question));
  const names = [...offer.missing, ...offer.outdated].join(', ');
  if (names === '') emit('skills', 'skipped', m.skillsCurrent(dir));
  else if (offer.installed) emit('skills', 'done', m.skillsInstalled(names, dir));
  else emit('skills', 'warn', m.skillsDeclined(names));
}

/** Mit Config: Skills, die im Skill-Verzeichnis ganz fehlen, ohne Frage; sie überschreiben nichts. */
async function setupMissingSkills(homes: Homes, cfg: LoopConfig, emit: Emit): Promise<void> {
  const dir = configuredSkillsDir(cfg, homes);
  if (dir === undefined) return;
  const { missing } = await staleSkills(dir);
  if (missing.length === 0) return;
  for (const name of missing) await installSkill(dir, name);
  emit('skills', 'done', m.skillsInstalled(missing.join(', '), dir));
}

/** Triage über OpenCode, wenn es auf dem `PATH` liegt; gefragt wird nie (`backstube.md §2.3.2`). */
async function setupTriage(env: Env, harness: string, emit: Emit): Promise<ConfigSet[]> {
  const { name, bin, value } = TRIAGE_HARNESS;
  if ((await findOnPath(env, bin)) === undefined) {
    emit('triage', 'skipped', m.triageNone(harness));
    return [];
  }
  emit('triage', 'done', m.triageFound(name, value.model));
  return [
    { path: ['harnesses', name], value: structuredClone(value) },
    { path: ['triage_harness'], value: name },
  ];
}

/**
 * Desktop-Notifier, die die Einrichtung auf dem `PATH` erkennt (`backstube.md §2.3.4`). Die
 * Backstube gibt den Text auf stdin; `notify-send` nimmt ihn als Argument, `terminal-notifier`
 * liest stdin selbst.
 */
const NOTIFIERS: readonly { bin: string; command: readonly string[] }[] = [
  { bin: 'notify-send', command: ['sh', '-c', 'notify-send Backstube "$(cat)"'] },
  { bin: 'terminal-notifier', command: ['terminal-notifier', '-title', 'Backstube'] },
];

/** Meldungen über den ersten erkannten Notifier; ohne einen bleibt `notify` weg, gefragt wird nie. */
async function setupNotify(env: Env, emit: Emit): Promise<ConfigSet | undefined> {
  for (const n of NOTIFIERS) {
    if ((await findOnPath(env, n.bin)) === undefined) continue;
    emit('notify', 'done', m.notifyFound(n.bin));
    return { path: ['notify'], value: { command: [...n.command] } };
  }
  emit('notify', 'skipped', m.notifyNone);
  return undefined;
}

/**
 * Richtet die Backstube eines Backlogs ein. Ohne `config.jsonc` laufen alle Schritte; mit Config
 * nur die Repos, die sie noch nicht kennt (»fragt `start` nur dessen Werte nach«), was dem Repo
 * des Kontexts fehlt (`contextRepo`), Identitäten für
 * Rollen, die neu dazukamen, Skills, die ganz fehlen, und die Properties, die noch fehlen; veraltete
 * Skills holt dann `backe loop doctor --fix` nach. Erst
 * prüft und fragt sie alles (Rollen, Repos, Harness samt Skills), dann schreibt sie
 * Identitäten und Properties: Ein Abbruch bei einer Frage hinterlässt nichts im Backlog. Jeder Schritt
 * überspringt, was schon da ist, sodass ein abgebrochener Lauf ohne doppelte Commits fortsetzt;
 * was noch ungepusht ist, pusht sie vor der Config (`pushSetup`). Geschrieben wird die Config
 * zuletzt in einem `updateLoopConfig`-Aufruf.
 */
export async function runSetup(
  input: SetupInput,
): Promise<{ config: LoopConfig; steps: SetupStep[] }> {
  const { homes, ask, contextRepo } = input;
  const knownPath = (name: string) => (contextRepo?.name === name ? contextRepo.path : undefined);
  const steps: SetupStep[] = [];
  const emit: Emit = (step, status, detail) => {
    const s: SetupStep = { step, status, detail };
    steps.push(s);
    input.report?.(s);
  };
  // Frisch aufgelöst: Ein abgebrochener Lauf kann schon Identitäten eingetragen haben.
  let ctx = await reresolve(input.ctx);
  const file = loopPaths(homes, ctx.backlog.value).config;
  const existing = await readLoopConfig(file);
  const sets: ConfigSet[] = [];

  if (existing === undefined) {
    const { handle: human } = requireWriter(ctx);
    const base = LoopConfigSchema.parse({ human });
    const roles = loopRoles(base);
    const missing = await checkRoles(ctx, roles, human);
    sets.push({ path: ['human'], value: human });
    const repos = missingRepos(base, input.repos);
    if (repos.length === 0) emit('repos', 'skipped', m.noRepos);
    for (const name of repos) {
      const set = await setupRepo(ctx, name, ask, emit, knownPath(name));
      if (set) sets.push(set);
    }
    const harness = await setupHarness(ctx, base.harness, ask, emit);
    sets.push(harness.set);
    await setupSkills(homes, base.harness, harness.skillsDir, ask, emit);
    sets.push(...(await setupTriage(ctx.env, base.harness, emit)));
    const notify = await setupNotify(ctx.env, emit);
    if (notify) sets.push(notify);
    if (contextRepo !== undefined) await adoptContextRepo(ctx, contextRepo, emit);
    ctx = await setupIdentities(ctx, roles, missing, emit);
    await setupProps(ctx, human, emit);
  } else {
    for (const name of missingRepos(existing, input.repos)) {
      const set = await setupRepo(ctx, name, ask, emit, knownPath(name));
      if (set) sets.push(set);
    }
    // Eine Rolle, die nach einem Update dazukam (etwa die Triage), bekommt ihre Identität.
    const roles = loopRoles(existing);
    const missing = await checkRoles(ctx, roles, existing.human);
    if (contextRepo !== undefined) await adoptContextRepo(ctx, contextRepo, emit);
    if (missing.length > 0) {
      ctx = await setupIdentities(
        ctx,
        roles.filter((r) => missing.includes(r)),
        missing,
        emit,
      );
    }
    await setupMissingSkills(homes, existing, emit);
    // Wer erst nach der Einrichtung Admin wurde, deklariert die Properties mit einem neuen `init`.
    await setupProps(ctx, requireWriter(ctx).handle, emit);
    if (sets.length === 0) {
      emit('config', 'skipped', m.configUnchanged(file));
      return { config: existing, steps };
    }
  }

  const config = await updateLoopConfig(file, sets);
  emit('config', 'done', m.configWritten(file));
  return { config, steps };
}
