/**
 * Prozessbudgets je Befehl (backe.md §2.26): gezählt über `BACKE_TRACE_SPAWN`, wie viele `git`- und
 * `ssh-keygen`-Prozesse ein Aufruf von `dist/cli.js` startet. Fixture: Backlog `acme` mit bare
 * Remote und 30 Issues in je einem Commit, gepusht und geprüft, Modus `manual`, damit kein Write
 * einen Hintergrund-Sync startet; nur der Claim läuft in `auto`, weil er erst dort synchron pusht.
 * Die Grenzen sind gemessene Ist-Werte und dürfen nur fallen. Ein Write startet nach Stufe 4 noch
 * `rev-parse` (Code-Repo im cwd), `status` (ungesicherte Änderungen), `ssh-keygen` (Signatur),
 * `update-ref` und `reset` (Index der Pfade); unter die Zielbudgets aus backe.md §2.26 kommt er
 * erst, wenn der Index im Prozess gelesen und geschrieben wird.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Env } from '../../src/context/paths.ts';
import { tempDir } from '../helpers/backlog.ts';
import { writeOp } from '../helpers/context.ts';
import { testBacklog } from '../helpers/git.ts';
import { cli } from './cli.ts';

/** Obergrenzen je Befehl, gemessen am 2026-12-02 (backe.md §2.26). */
const BUDGET = {
  list: 1,
  show: 1,
  new: 5,
  edit: 6,
  mv: 6,
  claim: 13,
  syncPush: 6,
  syncIdle: 3,
  verify: 2,
};

const ISSUES = 30;

let env: Env;
let cwd: string;

async function run(args: string[], extra: Env = {}): Promise<void> {
  const r = await cli(args, { env: { ...env, ...extra }, cwd });
  expect({ code: r.code, stderr: r.stderr }).toMatchObject({ code: 0 });
}

/** Führt `args` aus und prüft die Zahl der gestarteten Prozesse gegen `BUDGET[name]`. */
async function within(name: keyof typeof BUDGET, args: string[]): Promise<void> {
  const file = join(await tempDir(), 'spawns.tsv');
  await run(args, { BACKE_TRACE_SPAWN: file });
  const lines = (await readFile(file, 'utf8')).split('\n').filter((l) => l !== '');
  expect.soft(lines.length, `${name}:\n${lines.join('\n')}`).toBeLessThanOrEqual(BUDGET[name]);
}

// Ein Test für alle Befehle: Temp-Verzeichnisse leben einen Test lang, die Fixture ist teuer.
test('each command stays within its process budget', async () => {
  const b = await testBacklog({ remote: true });
  cwd = await tempDir();
  env = { ...b.env, BACKE_USER: 'spw', NO_COLOR: '1' };
  await run(['config', 'set', 'backlogs.acme.sync.mode', 'manual']);
  const ctx = await b.context();
  const ids: string[] = [];
  for (let i = 0; i < ISSUES; i++) {
    ids.push(await writeOp(ctx, { op: 'issue.create', title: `Issue ${i}` }));
  }
  // Die erste Runde pusht, die zweite prüft den gepushten Stand und rückt `clean` nach: der
  // eingeschwungene Zustand, in dem ein Write nicht die ganze Historie prüft.
  await run(['sync']);
  await run(['sync']);
  const [a, c, d, e] = ids as [string, string, string, string];

  await within('list', ['ls']);
  await within('show', ['show', a]);
  await within('new', ['new', '-t', 'Neu']);
  await within('edit', ['issue', 'edit', c, '--title', 'Anders']);
  await within('mv', ['mv', d, 'review']);
  await run(['config', 'set', 'backlogs.acme.sync.mode', 'auto']);
  await within('claim', ['issue', 'claim', e]);
  await run(['config', 'set', 'backlogs.acme.sync.mode', 'manual']);
  await run(['new', '-t', 'Zu pushen']);
  await within('syncPush', ['sync']);
  // Nichts Neues auf dem Remote; die Runde prüft nur den eben gepushten Stand.
  await within('syncIdle', ['sync']);
  await within('verify', ['verify']);
});
