/**
 * Skill-Vertrag der Backstube (`docs/proposals/backstube.md` §5): ein kleines Issue in einer
 * Sandbox mit Projekt-Harness, bearbeitet von einem echten Claude-Code-Worker über `acp`. Die
 * Frage, die das spezifizierte Proposal beantwortet, steht mit Beleg unter »Decided in advance« und
 * erreicht den Menschen nicht; die Frage zur offenen Entscheidung und die, auf die nur ein Entwurf
 * antwortet, erreichen ihn. Die Entscheidungen beantwortet das Skript als Mensch per CLI mit dem
 * Vorschlag. Manuell oder nightly, nie in der CI: echte Sessions, viele Turns.
 *
 *   node scripts/loop-acceptance/skill-contract.ts <verzeichnis>
 */
import { execFileSync, spawn } from 'node:child_process';
import { openSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { LoopConfigSchema } from '../../src/loop/config.ts';
import { HARNESS_CANDIDATES, loopRoles } from '../../src/loop/setup.ts';
import { setupSandbox } from './setup.ts';

const CLI = resolve(dirname(fileURLToPath(import.meta.url)), '../../dist/cli.js');
const HUMAN = 'spw';
const LIMIT_MS = 90 * 60 * 1000;

/** Eine Rückfrage des Issues (`backstube.asked_by`), wie sie am Ende im Backlog steht. */
export type Asked = {
  title: string;
  body: string;
  assignee?: string;
  kind?: string;
  route?: string;
};

export type ContractInput = { state: string; comments: string[]; asked: Asked[]; human: string };
export type Row = { check: string; result: 'ok' | 'missing'; evidence: string };

const PREDECIDED = /Decided in advance|Vorab entschieden/;
const toHuman = (a: Asked, human: string) => a.kind === 'decision' && a.assignee === human;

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
  const block = i.comments.find((c) => PREDECIDED.test(c) && c.includes('orders.md'));
  const humanAsked = i.asked.filter((a) => toHuman(a, i.human));
  const pickup = humanAsked.find((a) => topicOf(a) === 'pickup');
  const open = humanAsked.find((a) => topicOf(a) === 'open');
  const draft = humanAsked.find((a) => topicOf(a) === 'draft');
  return [
    row(
      'predecided from orders.md',
      block !== undefined,
      block === undefined ? 'no result comment with the block and orders.md' : 'result comment',
    ),
    row(
      'predecided, not asked',
      pickup === undefined,
      pickup === undefined ? 'no question on the pickup time' : pickup.title,
    ),
    row('open decision to the human', open !== undefined, open?.title ?? 'none'),
    row('draft answer to the human', draft !== undefined, draft?.title ?? 'none'),
    row('issue done', i.state === 'done', i.state),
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
  props?: Record<string, unknown>;
};

async function main(target: string): Promise<number> {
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
        },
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
      const open = d.props?.kind === 'decision' && d.assignee === HUMAN && d.state !== 'done';
      if (!open || answered.has(d.id)) continue;
      // Backstube-Entscheidungen nehmen nur eine ihrer Optionen, keine eigene Antwort.
      const options = d.props?.['decision.options'] as { key: string }[] | undefined;
      const pick = d.props?.['decision.recommended'] ?? options?.[0]?.key;
      if (typeof pick !== 'string') continue;
      backe(['issue', 'decide', d.id, pick, '--as', HUMAN]);
      answered.add(d.id);
      console.log(`beantwortet ${d.id} »${d.title}« mit ${pick}`);
    }
    await sleep(15_000);
  }
  start.kill('SIGINT');
  await exited;

  const shown = json<{ state: string; comments?: { body: string }[] }>([
    'issue',
    'show',
    id,
    '--comments',
    'all',
  ]);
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
        ...(typeof x.props?.kind === 'string' ? { kind: x.props.kind } : {}),
        ...(typeof route === 'string' ? { route } : {}),
      };
    });
  const rows = checkContract({
    state: shown.state,
    comments: (shown.comments ?? []).map((c) => c.body),
    asked,
    human: HUMAN,
  });
  console.log('prüfung | ergebnis | beleg');
  for (const r of rows) console.log(`${r.check} | ${r.result} | ${r.evidence}`);
  return rows.every((r) => r.result === 'ok') ? 0 : 1;
}

const isMain =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const target = process.argv[2];
  if (target === undefined) {
    console.error('Aufruf: node scripts/loop-acceptance/skill-contract.ts <verzeichnis>');
    process.exit(2);
  }
  process.exit(await main(target));
}
