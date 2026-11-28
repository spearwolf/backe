/**
 * Der Skill `backe` im MCP-Modus (backe.md §2.19, §3.12): geladen aus `skills/backe/` im Paket
 * und über die Skills-Erweiterung des SDK ausgeliefert. Die übrigen Skills unter `skills/`
 * (backstube.md §2.14) bleiben draußen. Die SDK-Anbindung ist experimentell und steckt darum
 * nur hier.
 */
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type SkillCatalog,
  type SkillFiles,
  SkillsExtension,
} from '@modelcontextprotocol/server/ext/skills';
import { nodeSkillFiles } from '@modelcontextprotocol/server/ext/skills/node';

export const SKILL_NAME = 'backe';
export const SKILL_URI = `skill://${SKILL_NAME}/SKILL.md`;

/**
 * Der nächste Ordner mit `package.json` oberhalb des Moduls `from`. Im Bundle ist das das Paket
 * neben `dist/`, im Quellbaum die Wurzel des Repos; so findet `backe mcp` seine Skills relativ
 * zum Code, nicht zum Arbeitsverzeichnis.
 */
export function packageRoot(from: string): string {
  let dir = dirname(fileURLToPath(from));
  while (!existsSync(join(dir, 'package.json'))) {
    const up = dirname(dir);
    if (up === dir) throw new Error(`No package.json above ${fileURLToPath(from)}`);
    dir = up;
  }
  return dir;
}

/** `skills/` des Pakets, in dem dieses Modul liegt. */
export const defaultSkillsDir = (): string => join(packageRoot(import.meta.url), 'skills');

/** Sieht von `files` nur den Ordner `name`: die Wurzel listet nur ihn, alles andere ist zu. */
export function onlySkill(files: SkillFiles, name: string): SkillFiles {
  const inside = (path: string) => {
    if (path !== name && !path.startsWith(`${name}/`)) {
      throw new Error(`Path '${path}' is outside the skill '${name}'`);
    }
  };
  return {
    async list(dir) {
      if (dir === '') return (await files.list('')).filter((e) => e.name === name);
      inside(dir);
      return files.list(dir);
    },
    async read(path) {
      inside(path);
      return files.read(path);
    },
  };
}

/**
 * Lädt den Skill `backe` aus `dir`. Scheitert das oder fehlt der Skill, meldet `report` eine
 * Zeile und es gibt keinen Katalog; der Server startet dann ohne Skill. Warnungen des SDK gehen
 * ebenfalls als Zeile an `report`.
 */
export async function loadBackeSkill(
  dir: string,
  report: (line: string) => void,
): Promise<SkillCatalog | undefined> {
  const line = (message: string) => report(`backe mcp: skill catalog: ${message}\n`);
  try {
    const catalog = await SkillsExtension.load(onlySkill(nodeSkillFiles(dir), SKILL_NAME), {
      onWarning: (w) => line(`${w.path}: ${w.message}`),
    });
    if (catalog.entries.some((e) => e.uri === SKILL_URI)) return catalog;
    line(`no skill '${SKILL_NAME}' in ${dir}`);
  } catch (error) {
    line(error instanceof Error ? error.message : String(error));
  }
  return undefined;
}
