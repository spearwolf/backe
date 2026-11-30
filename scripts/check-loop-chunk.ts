/**
 * Prüft, dass die Backstube in einem eigenen Chunk liegt (`backstube.md §2.14`, »Kosten für alle
 * anderen«): `dist/cli.js` enthält `node:sqlite` nicht, genau ein anderes `dist/*.js` enthält es.
 * Sonst lüde jeder Aufruf von `backe issue …` das SQLite-Modul mit. Dasselbe gilt für den ACP-Code
 * der Runtime `acp`: kein Treffer auf `ACP_NEEDLE` in `cli.js`.
 */
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { argv, stderr, stdout } from 'node:process';

const NEEDLE = 'node:sqlite';
/** Stringliteral, das nur `runtime/acp.ts` enthält (Handler für die Permission-Anfragen des Agents). */
const ACP_NEEDLE = 'session/request_permission';

/** Verstöße des Builds in `dir` (leer heißt: gut); jede Meldung nennt die betroffenen Dateien. */
export async function checkLoopChunk(dir: string): Promise<string[]> {
  const names = (await readdir(dir)).filter((n) => n.endsWith('.js')).sort();
  if (!names.includes('cli.js')) return [`${join(dir, 'cli.js')} is missing`];
  const withSqlite: string[] = [];
  for (const name of names) {
    if ((await readFile(join(dir, name), 'utf8')).includes(NEEDLE)) withSqlite.push(name);
  }
  if ((await readFile(join(dir, 'cli.js'), 'utf8')).includes(ACP_NEEDLE)) {
    return ['cli.js contains the ACP runtime; it must load through await import()'];
  }
  if (withSqlite.includes('cli.js')) {
    return [`cli.js contains ${NEEDLE}; the loop must load through await import()`];
  }
  if (withSqlite.length === 0) return [`no dist/*.js besides cli.js contains ${NEEDLE}`];
  if (withSqlite.length > 1) {
    return [`${NEEDLE} is in more than one chunk: ${withSqlite.join(', ')}`];
  }
  return [];
}

if (import.meta.main) {
  const dir = argv[2] ?? join(import.meta.dirname, '..', 'dist');
  const problems = await checkLoopChunk(dir);
  for (const p of problems) stderr.write(`check-loop-chunk: ${p}\n`);
  if (problems.length > 0) process.exitCode = 1;
  else stdout.write(`check-loop-chunk: ${NEEDLE} stays out of cli.js\n`);
}
