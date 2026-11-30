/**
 * Skills der Backstube im Paket und im Skill-Verzeichnis eines Harness (`backstube.md §2.11.4`,
 * §2.14): prüfen, ob die installierte Fassung zur Paketfassung passt, und sie kopieren. Ob kopiert
 * wird, entscheiden Einrichtung und `doctor --fix` nach Bestätigung; dieses Modul fragt nicht.
 */
import { mkdir, readdir, readFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { writeFileAtomic } from '../context/atomic-write.ts';
import { packageRoot } from '../context/package-root.ts';
import { expandPath } from '../context/paths.ts';
import { BackeError } from '../core/errors.ts';
import { m } from './skills.messages.ts';

/** Skills, die jeder Harness der Backstube braucht; spätere Module ergänzen die Liste. */
export const LOOP_SKILLS: readonly string[] = ['backstube-worker'];

export type SkillStatus = 'ok' | 'missing' | 'outdated';

/** `skills/` des Pakets, in dem dieses Modul liegt. */
export const packagedSkillsDir = (): string => join(packageRoot(import.meta.url), 'skills');

/**
 * `harnesses.<name>.skills_dir` als absoluter Pfad: `~/…` gegen `home`, ein absoluter Pfad, wie
 * er ist. Ein relativer Pfad hätte keine sinnvolle Basis und ist `validation`, ebenso `~user`
 * (`expandPath`). Symlinks im Pfad bleiben, wie sie liegen; geschrieben wird durch sie hindurch.
 */
export function skillsDirPath(raw: string, home: string): string {
  if (!raw.startsWith('~') && !isAbsolute(raw)) {
    throw new BackeError('validation', m.relativeDir(raw), { hint: m.relativeDirHint });
  }
  return expandPath(raw, { home, base: home });
}

const enoent = (error: unknown): boolean =>
  (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';

/**
 * `missing` ohne `<skillsDir>/<name>/SKILL.md`, `outdated`, wenn sie nicht byte-gleich mit der
 * Paketfassung ist, sonst `ok`. Weitere Dateien des Skills vergleicht die Prüfung nicht; die
 * Installation ersetzt sie mit. `from` ist das Skill-Verzeichnis des Pakets (Tests: ein anderes).
 */
export async function skillStatus(
  skillsDir: string,
  name: string,
  from: string = packagedSkillsDir(),
): Promise<SkillStatus> {
  let installed: Buffer;
  try {
    installed = await readFile(join(skillsDir, name, 'SKILL.md'));
  } catch (error) {
    if (enoent(error)) return 'missing';
    throw error;
  }
  const packaged = await readFile(join(from, name, 'SKILL.md'));
  return installed.equals(packaged) ? 'ok' : 'outdated';
}

/** Skills aus `LOOP_SKILLS`, die in `skillsDir` fehlen bzw. von der Paketfassung abweichen. */
export async function staleSkills(
  skillsDir: string,
): Promise<{ missing: string[]; outdated: string[] }> {
  const missing: string[] = [];
  const outdated: string[] = [];
  for (const name of LOOP_SKILLS) {
    const status = await skillStatus(skillsDir, name);
    if (status === 'missing') missing.push(name);
    else if (status === 'outdated') outdated.push(name);
  }
  return { missing, outdated };
}

/**
 * Kopiert jede Datei aus `<from>/<name>/` nach `<skillsDir>/<name>/`, je Datei atomar, und legt
 * fehlende Verzeichnisse an. Dateien, die nur im Ziel liegen, bleiben liegen.
 */
export async function installSkill(
  skillsDir: string,
  name: string,
  from: string = packagedSkillsDir(),
): Promise<void> {
  const source = join(from, name);
  const entries = await readdir(source, { recursive: true, withFileTypes: true });
  const target = join(skillsDir, name);
  await mkdir(target, { recursive: true });
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const rel = relative(source, join(entry.parentPath, entry.name));
    const dest = join(target, rel);
    await mkdir(dirname(dest), { recursive: true });
    await writeFileAtomic(dest, await readFile(join(source, rel)));
  }
}
