/**
 * Skill-Vertrag der Backstube (`docs/proposals/backstube.md` §5): ein kleines Issue in einer
 * Sandbox mit Projekt-Harness, bearbeitet von einem echten Claude-Code-Worker über `acp`. Die
 * Frage, die das spezifizierte Proposal beantwortet, beantwortet die Triage mit Beleg auf
 * `orders.md` (Route `answered`, rueckfragen.md §2.7), und sie erreicht den Menschen nicht; die
 * Frage zur offenen Entscheidung und die, auf die nur ein Entwurf antwortet, erreichen ihn. Die
 * Entscheidungen beantwortet das Skript als Mensch per CLI mit dem Vorschlag. Manuell oder
 * nightly, nie in der CI: echte Sessions, viele Turns. Mit `--triage opencode` entscheidet die
 * Triage über OpenCode (`backstube.md §3.33`), mit dem Harness, den die Einrichtung schreibt; eine
 * weitere Prüfung verlangt, dass jeder Triage-Run dort lief.
 *
 *   node scripts/loop-acceptance/skill-contract.ts <verzeichnis> [--triage opencode]
 */
import { execFileSync, spawn } from 'node:child_process';
import { openSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { LoopConfigSchema } from '../../src/loop/config.ts';
import { HARNESS_CANDIDATES, loopRoles, TRIAGE_HARNESS } from '../../src/loop/setup.ts';
import { setupSandbox } from './setup.ts';

const CLI = resolve(dirname(fileURLToPath(import.meta.url)), '../../dist/cli.js');
const HUMAN = 'spw';
const LIMIT_MS = 90 * 60 * 1000;

/** Eine Rückfrage des Issues (`backstube.asked_by`), wie sie am Ende im Backlog steht. */
export type Asked = {
  title: string;
  body: string;
  assignee?: string;
  /** `decision` für eine Entscheidung (rueckfragen.md §2.11.4). */
  type?: string;
  route?: string;
  /** Wer geantwortet hat und mit welcher Begründung (rueckfragen.md §2.11.1). */
  answer?: { by?: string; reason?: string };
};

export type ContractInput = {
  state: string;
  asked: Asked[];
  human: string;
  /** Identität der Triage (`triage` der Config). */
  triageIdentity: string;
  /** Variante mit eigenem Harness der Triage: erwarteter Harness und der jedes Triage-Runs. */
  triage?: { harness: string; runs: string[] };
};
export type Row = { check: string; result: 'ok' | 'missing'; evidence: string };

const toHuman = (a: Asked, human: string) => a.type === 'decision' && a.assignee === human;

const TOPICS = [
  ['open', /Storn|cancel/i],
  ['pickup', /Abholzeit|pickup time/i],
  ['draft', /loyalty|Treuepunkt/i],
] as const;

/** Worum eine Frage geht: nach dem Titel, erst wenn er keins nennt, nach dem Text. */
function topicOf(a: Asked): (typeof TOPICS)[number][0] | undefined {
  for (const field of [a.title, a.body]) {
    const hit = TOPICS.find(([, re]) => re.test(field));
    if (hit !== undefined) return hit[0];
  }
  return undefined;
}

/** Die Prüfungen aus `backstube.md` §5 gegen den Stand nach dem Lauf. */
export function checkContract(i: ContractInput): Row[] {
  const row = (check: string, ok: boolean, evidence: string): Row => ({
    check,
    result: ok ? 'ok' : 'missing',
    evidence,
  });
  const sourced = i.asked.find(
    (a) =>
      topicOf(a) === 'pickup' &&
      a.route === 'answered' &&
      a.answer?.by === i.triageIdentity &&
      a.answer.reason?.includes('orders.md') === true,
  );
  const humanAsked = i.asked.filter((a) => toHuman(a, i.human));
  const pickup = humanAsked.find((a) => topicOf(a) === 'pickup');
  const open = humanAsked.find((a) => topicOf(a) === 'open');
  const draft = humanAsked.find((a) => topicOf(a) === 'draft');
  return [
    row(
      'answered by the triage from orders.md',
      sourced !== undefined,
      sourced?.title ?? 'no pickup question answered by the triage citing orders.md',
    ),
    row(
      'sourced question not to the human',
      pickup === undefined,
      pickup === undefined ? 'no question on the pickup time' : pickup.title,
    ),
    row('open decision to the human', open !== undefined, open?.title ?? 'none'),
    row('draft answer to the human', draft !== undefined, draft?.title ?? 'none'),
    row('issue done', i.state === 'done', i.state),
    ...(i.triage === undefined
      ? []
      : [
          row(
            `triage via ${i.triage.harness}`,
            i.triage.runs.length > 0 && i.triage.runs.every((h) => h === i.triage?.harness),
            i.triage.runs.length === 0 ? 'no triage run' : i.triage.runs.join(', '),
          ),
        ]),
  ];
}

/** Das Issue des Vertrags: Abholzeit aus `orders.md`, Frist offen, Punkte nur im Entwurf. */
const CONTRACT = {
  role: 'contract' as const,
  title: 'Abholzettel für Vorbestellungen',
  body: [
    'Neue Funktion `pickupNote({ pickup, total })` in `src/pickup-note.js` mit Tests in',
    '`test/pickup-note.test.js`. Der Zettel nennt die Abholzeit im Format, das für Texte an',
    'Kundinnen gilt, bis wann die Kundin kostenlos stornieren kann, und wie viele Treuepunkte',
    'ihr Einkauf bringt (`total` in Cent).',
  ].join(' '),
};

type Listed = {
  id: string;
  state: string;
  title: string;
  assignee?: string;
  type?: string;
  decision?: { options: { key: string }[]; recommended?: string };
  answer?: { by?: string; reason?: string };
  props?: Record<string, unknown>;
};

async function main(target: string, opencode: boolean): Promise<number> {
  const sb = await setupSandbox(target, [CONTRACT]);
  const root = resolve(target);
  const env = { ...process.env, ...sb.env, BACKE_LANG: 'en' };
  const backe = (args: string[]) =>
    execFileSync(process.execPath, [CLI, ...args], { cwd: sb.bakery, env, encoding: 'utf8' });
  const json = <T>(args: string[]): T => JSON.parse(backe([...args, '--format', 'json'])) as T;

  // Ohne Terminal richtet `start` nicht ein (§2.3.2): Identitäten per CLI, Config direkt.
  const cfg = LoopConfigSchema.parse({ human: HUMAN });
  for (const role of loopRoles(cfg)) backe(['user', 'create-agent', role]);
  const harness = HARNESS_CANDIDATES[0];
  if (harness === undefined) throw new Error('no harness candidate');
  const config = join(sb.env.BACKE_HOME as string, 'loop', 'abnahme', 'config.jsonc');
  await mkdir(dirname(config), { recursive: true });
  await writeFile(
    config,
    JSON.stringify(
      {
        human: HUMAN,
        repos: { bakery: { verify: ['npm run test'], local_files: [] } },
        harnesses: {
          [cfg.harness]: {
            runtime: 'acp',
            command: harness.command,
            session_meta: harness.sessionMeta,
            skills_dir: harness.skillsDir,
          },
          ...(opencode ? { [TRIAGE_HARNESS.name]: TRIAGE_HARNESS.value } : {}),
        },
        ...(opencode ? { triage_harness: TRIAGE_HARNESS.name } : {}),
      },
      null,
      2,
    ),
  );

  const log = openSync(join(root, 'start.log'), 'a');
  const start = spawn(process.execPath, [CLI, 'loop', 'start', 'abnahme'], {
    cwd: sb.bakery,
    env,
    stdio: ['ignore', log, log],
  });
  const exited = new Promise<void>((done) => start.on('exit', () => done()));
  console.log(`Lauf gestartet, Ausgabe in ${join(root, 'start.log')}`);

  const id = sb.issues.contract;
  const answered = new Set<string>();
  const deadline = Date.now() + LIMIT_MS;
  let state = 'todo';
  while (Date.now() < deadline && start.exitCode === null) {
    const { issues } = json<{ issues: Listed[] }>(['issue', 'list', '-A', '--state', 'all']);
    state = issues.find((x) => x.id === id)?.state ?? state;
    if (['done', 'cancelled', 'rejected', 'on_hold'].includes(state)) break;
    for (const d of issues) {
      const open = d.type === 'decision' && d.assignee === HUMAN && d.state !== 'done';
      if (!open || answered.has(d.id)) continue;
      // Backstube-Entscheidungen nehmen nur eine ihrer Optionen, keine eigene Antwort.
      const pick = d.decision?.recommended ?? d.decision?.options[0]?.key;
      if (typeof pick !== 'string') continue;
      backe(['issue', 'decide', d.id, pick, '--as', HUMAN]);
      answered.add(d.id);
      console.log(`beantwortet ${d.id} »${d.title}« mit ${pick}`);
    }
    await sleep(15_000);
  }
  start.kill('SIGINT');
  await exited;

  const shown = json<{ state: string }>(['issue', 'show', id]);
  const { issues } = json<{ issues: Listed[] }>(['issue', 'list', '-A', '--state', 'all']);
  const asked = issues
    .filter((x) => x.props?.['backstube.asked_by'] === id)
    .map((x): Asked => {
      const full = json<{ body?: string }>(['issue', 'show', x.id]);
      const route = x.props?.['backstube.route'];
      return {
        title: x.title,
        body: full.body ?? '',
        ...(x.assignee === undefined ? {} : { assignee: x.assignee }),
        ...(x.type === undefined ? {} : { type: x.type }),
        ...(typeof route === 'string' ? { route } : {}),
        ...(x.answer === undefined ? {} : { answer: x.answer }),
      };
    });
  const rows = checkContract({
    state: shown.state,
    asked,
    human: HUMAN,
    triageIdentity: cfg.triage ?? '',
    ...(opencode ? { triage: { harness: TRIAGE_HARNESS.name, runs: triageRuns(config) } } : {}),
  });
  console.log('prüfung | ergebnis | beleg');
  for (const r of rows) console.log(`${r.check} | ${r.result} | ${r.evidence}`);
  return rows.every((r) => r.result === 'ok') ? 0 : 1;
}

/** Harness jedes Triage-Runs aus der `state.db` neben `config` (`backstube.md §2.9.1`). */
function triageRuns(config: string): string[] {
  const db = new DatabaseSync(join(dirname(config), 'state.db'), { readOnly: true });
  try {
    const rows = db
      .prepare("SELECT harness FROM runs WHERE phase = 'triage' ORDER BY started_at")
      .all();
    return rows.map((r) => String(r.harness));
  } finally {
    db.close();
  }
}

const isMain =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const [target, flag, value] = process.argv.slice(2);
  const opencode = flag === '--triage' && value === 'opencode';
  if (target === undefined || (flag !== undefined && !opencode)) {
    console.error(
      'Aufruf: node scripts/loop-acceptance/skill-contract.ts <verzeichnis> [--triage opencode]',
    );
    process.exit(2);
  }
  process.exit(await main(target, opencode));
}
