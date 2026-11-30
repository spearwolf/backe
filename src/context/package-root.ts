/**
 * Wurzel des installierten Pakets, geteilt von `backe mcp` (Skill `backe`) und der Backstube
 * (Skills unter `skills/`, backstube.md §2.14). Hier statt in `src/mcp/skills.ts`, damit der Loop
 * das MCP-SDK nicht mitlädt.
 */
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Der nächste Ordner mit `package.json` oberhalb des Moduls `from`. Im Bundle ist das das Paket
 * neben `dist/`, im Quellbaum die Wurzel des Repos; so finden `backe mcp` und `backe loop` ihre
 * Skills relativ zum Code, nicht zum Arbeitsverzeichnis.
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
