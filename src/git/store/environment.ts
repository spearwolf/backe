/**
 * Was git beim Bauen und Signieren eines Commits außerhalb der Objekte liest (`backe.md §2.26`,
 * Stufe 4): die Config aller Ebenen und die Attribut-Dateien. Der Store baut einen Commit nur
 * selbst, wenn dort nichts steht, das git anders handeln ließe als ihn; sonst bleibt die CLI.
 * Wo die Config des Systems liegt, weiß nur das git selbst; das fragt `git var -l` einmal je
 * git-Binary und merkt es sich in `<gitDir>/backe/git-system.json`.
 */
import { mkdir, readFile, realpath, stat } from 'node:fs/promises';
import { delimiter, dirname, join, resolve } from 'node:path';
import { writeFileAtomic } from '../../store/files.ts';
import { git } from '../exec.ts';
import { type ConfigEntry, parseConfig, type RepoProfile, readIfExists } from './profile.ts';

type SystemFiles = { config: string; attributes: string };

/** Keys, die das Bauen oder Signieren eines Commits ändern; ihr Wert entscheidet unten. */
const RELEVANT = new Set([
  'gpg.ssh.program',
  'i18n.commitencoding',
  'core.filemode',
  'core.sharedrepository',
  'core.attributesfile',
]);

/** Attribute, unter denen `git add` andere Bytes ablegt als die der Datei (ohne `\r`). */
const CONVERTING = /(?:^|\s)[-!]?(?:filter|ident|working-tree-encoding)(?:[=\s]|$)/;

/** Wie `git_env_bool`: gesetzt und nicht `false`, `no`, `off`, `0` oder leer. */
function envTrue(value: string | undefined): boolean {
  return value !== undefined && !/^(?:|false|no|off|0+)$/i.test(value);
}

/** Wie `git_config_bool`: ein Key ohne `=` ist wahr. */
function configFalse(value: string | undefined): boolean {
  return value !== undefined && /^(?:|false|no|off|0+)$/i.test(value.trim());
}

/** Kennung des git, das `spawn('git')` startet: erster ausführbarer Treffer im PATH. */
async function gitBinary(): Promise<string | undefined> {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (dir === '') continue;
    try {
      const file = await realpath(join(dir, 'git'));
      const st = await stat(file);
      if (st.isFile() && (st.mode & 0o111) !== 0) return `${file}:${st.size}:${st.mtimeMs}`;
    } catch {
      // nicht hier
    }
  }
  return undefined;
}

/** Je git-Binary: die Dateien des Systems, `null` für ein git ohne diese Variablen. */
const probed = new Map<string, SystemFiles | null>();

async function systemFiles(wc: string, profile: RepoProfile): Promise<SystemFiles | undefined> {
  const id = await gitBinary();
  if (id === undefined) return undefined;
  let files = probed.get(id);
  if (files === undefined) {
    const cache = join(profile.gitDir, 'backe', 'git-system.json');
    try {
      const saved = JSON.parse(await readFile(cache, 'utf8')) as { id?: unknown; files?: unknown };
      if (saved.id === id) files = saved.files as SystemFiles | null;
    } catch {
      // fehlt oder unlesbar: neu fragen
    }
    if (files === undefined) {
      files = await probe(wc);
      // Ein gescheiterter Aufruf (etwa eine kaputte Config) ist keine Antwort; nächstes Mal neu.
      if (files === undefined) return undefined;
      await mkdir(dirname(cache), { recursive: true });
      await writeFileAtomic(cache, `${JSON.stringify({ id, files })}\n`);
    }
    probed.set(id, files);
  }
  return files ?? undefined;
}

/**
 * Die einkompilierten Pfade der System-Config und -Attribute, ohne Überschreibung aus dem Env;
 * `null` für ein git, das sie nicht nennt (vor 2.42), `undefined`, wenn der Aufruf scheitert.
 */
async function probe(wc: string): Promise<SystemFiles | null | undefined> {
  const r = await git(['var', '-l'], {
    cwd: wc,
    env: {
      GIT_CONFIG_SYSTEM: undefined,
      GIT_CONFIG_NOSYSTEM: undefined,
      GIT_ATTR_NOSYSTEM: undefined,
    },
  }).catch(() => undefined);
  if (r === undefined) return undefined;
  const value = (name: string) =>
    r.stdout
      .split('\n')
      .findLast((l) => l.startsWith(`${name}=`))
      ?.slice(name.length + 1);
  const config = value('GIT_CONFIG_SYSTEM');
  const attributes = value('GIT_ATTR_SYSTEM');
  return config && attributes ? { config, attributes } : null;
}

/** `~/` gegen `home`, Relatives gegen `base`; `~user` kann der Store nicht auflösen. */
function expand(path: string, home: string | undefined, base: string): string | undefined {
  if (path.startsWith('~/')) return home === undefined ? undefined : join(home, path.slice(2));
  if (path.startsWith('~')) return undefined;
  return resolve(base, path);
}

type Read = { top: ConfigEntry[]; included: ConfigEntry[] };

/**
 * Liest `file` samt allen `include.path` und `includeIf.*.path`, Bedingungen ungeprüft: Was in
 * einer eingebundenen Datei steht, zählt in `included` als „könnte gelten“. `false` bei einer
 * Datei, an der git scheitern würde.
 */
function readConfig(file: string, home: string | undefined, into: Read, depth = 0): boolean {
  const text = readIfExists(file);
  if (text === undefined) return true;
  const entries = parseConfig(text);
  if (entries === undefined) return false;
  for (const e of entries) {
    (depth === 0 ? into.top : into.included).push(e);
    const include = e.section === 'includeif' || (e.section === 'include' && !e.subsection);
    if (!include || e.key !== 'path') continue;
    // git bricht nach zehn Ebenen ab; ein Include ohne Wert ist dort ein Fehler.
    const target = e.value && expand(e.value, home, dirname(file));
    if (depth >= 10 || target === undefined || !readConfig(target, home, into, depth + 1)) {
      return false;
    }
  }
  return true;
}

const fullKey = (e: ConfigEntry) =>
  `${e.section}.${e.subsection === undefined ? '' : `${e.subsection}.`}${e.key}`;

/** `$XDG_CONFIG_HOME/git/<name>`, sonst `~/.config/git/<name>`, wie `xdg_config_home` in git. */
function xdg(name: string, home: string | undefined): string | undefined {
  const base = process.env.XDG_CONFIG_HOME;
  if (base !== undefined && base !== '') return join(base, 'git', name);
  return home === undefined ? undefined : join(home, '.config', 'git', name);
}

export type CommitEnvironment = {
  /** Der Store darf den Commit-Text selbst bauen und mit `ssh-keygen -Y sign` signieren. */
  sign: boolean;
  /**
   * Attribut-Dateien außerhalb des Arbeitsbaums (System, global, `info/attributes`), wenn keine
   * davon konvertiert und `git add` Dateien nur per `stat` und Bytes einzieht; sonst `undefined`.
   */
  attributes: string[] | undefined;
};

/**
 * Was git mit HOME `home` beim Commit von `wc` aus Config und Env liest. `undefined`: Die Config
 * ist nicht sicher zu deuten (Fehler, ein relevanter Key in einer eingebundenen Datei, ein git
 * ohne `GIT_CONFIG_SYSTEM`) oder das Repo ist geteilt (`core.sharedRepository`); dann schreibt
 * der Store keine Objekte, und alles bleibt bei der CLI.
 */
export async function commitEnvironment(
  wc: string,
  profile: RepoProfile,
  home: string | undefined,
): Promise<CommitEnvironment | undefined> {
  const env = process.env;
  const system = await systemFiles(wc, profile);
  if (system === undefined) return undefined;
  const files: string[] = [];
  if (!envTrue(env.GIT_CONFIG_NOSYSTEM)) files.push(env.GIT_CONFIG_SYSTEM ?? system.config);
  if (env.GIT_CONFIG_GLOBAL !== undefined) files.push(env.GIT_CONFIG_GLOBAL);
  else {
    for (const file of [xdg('config', home), home && join(home, '.gitconfig')]) {
      if (file) files.push(file);
    }
  }
  files.push(join(profile.commonDir, 'config'), join(profile.gitDir, 'config.worktree'));
  const read: Read = { top: [], included: [] };
  for (const file of files) {
    // `config.worktree` gilt nur mit `extensions.worktreeConfig`; gelesen schadet es nicht: Was
    // dort steht, macht die Entscheidung höchstens vorsichtiger.
    if (!readConfig(file, home, read)) return undefined;
  }
  if (read.included.some((e) => RELEVANT.has(fullKey(e)))) return undefined;
  const value = (key: string) => read.top.findLast((e) => fullKey(e) === key);

  const program = value('gpg.ssh.program');
  const encoding = value('i18n.commitencoding');
  const sign =
    (program === undefined || program.value === 'ssh-keygen') &&
    (encoding === undefined || /^utf-?8$/i.test(encoding.value ?? '')) &&
    env.GIT_AUTHOR_DATE === undefined &&
    env.GIT_COMMITTER_DATE === undefined;

  // Mit geteiltem Repo setzte git andere Rechte an Objekten und Verzeichnissen.
  const shared = value('core.sharedrepository');
  const umask = shared === undefined || configFalse(shared.value) || shared.value === 'umask';
  if (!umask) return undefined;

  const filemode = value('core.filemode');
  const attributesFile = value('core.attributesfile');
  const global =
    attributesFile === undefined
      ? xdg('attributes', home)
      : attributesFile.value && expand(attributesFile.value, home, wc);
  const plainCheckin =
    !configFalse(filemode?.value) && (attributesFile === undefined || global !== undefined);
  const attributes = [
    ...(envTrue(env.GIT_ATTR_NOSYSTEM) ? [] : [system.attributes]),
    ...(global === undefined ? [] : [global]),
    join(profile.commonDir, 'info', 'attributes'),
  ];
  return {
    sign,
    attributes: plainCheckin && !attributes.some(converts) ? attributes : undefined,
  };
}

/**
 * Ob die Attribut-Datei `file` eine Konvertierung beim Einziehen setzen könnte (`filter`, `ident`,
 * `working-tree-encoding`, auch über ein Makro). Grob, also vorsichtig: Jede Zeile, die eines
 * davon nennt, zählt, gleich für welche Pfade. Eine fehlende Datei setzt nichts.
 */
export function converts(file: string): boolean {
  const lines = readIfExists(file)?.split('\n') ?? [];
  return lines.some((line) => !line.trimStart().startsWith('#') && CONVERTING.test(line));
}
