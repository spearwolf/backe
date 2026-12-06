/**
 * Sandbox für die Abnahme der Backstube (`docs/proposals/backstube.md` §5): ein Backlog mit Sprint
 * `abnahme` und ein Code-Repo `bakery` mit Projekt-Harness, je mit Bare-Remote. Alles liegt unter
 * dem genannten Verzeichnis, mit eigenem `BACKE_HOME` und einem Wegwerf-Key; `~/.backe` und
 * `~/.ssh` bleiben unberührt. Den Lauf startet der Mensch selbst: `setup.ts` druckt die Befehle.
 *
 *   node scripts/loop-acceptance/setup.ts <verzeichnis>
 */
import { execFileSync } from 'node:child_process';
import { chmod, cp, mkdir, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = resolve(HERE, '../../dist/cli.js');
const FIXTURE = join(HERE, 'fixture');
const HUMAN = 'spw';
const SPRINT = 'abnahme';

export type Role =
  | 'proposal'
  | 'first'
  | 'dependent'
  | 'overlapA'
  | 'overlapB'
  | 'draft'
  | 'repeat'
  | 'conflict';

export type Sandbox<R extends string = Role> = {
  env: Record<string, string>;
  issues: Record<R, string>;
  bakery: string;
  /** Vor den `PATH` zu stellen: Sein `notify-send` hängt jede Meldung an `notices.log` an. */
  bin: string;
};

/** Ein Issue des Sprints; `dep` nennt eine Rolle davor. */
export type IssueSpec<R extends string> = {
  role: R;
  title: string;
  body: string;
  props?: string[];
  dep?: R;
};

/** Die Issues des Sprints in Rang-Reihenfolge. */
const ISSUES: IssueSpec<Role>[] = [
  {
    role: 'proposal',
    title: 'Vorbestellungen umsetzen',
    body: 'Setzt `docs/proposals/orders.md` vollständig um.',
    props: ['backstube.proposal=docs/proposals/orders.md'],
  },
  {
    role: 'first',
    title: 'Kassenbon: Dankeszeile absichern',
    body: 'Ein Test in `test/receipt.test.js` stellt sicher, dass jeder Kassenbon mit »Danke für Ihren Einkauf!« endet. Der Code bleibt unverändert.',
  },
  {
    role: 'dependent',
    title: 'Kassenbon: Datum in der ersten Zeile',
    body: '`formatReceipt(lines, date)` beginnt mit dem Datum als `TT.MM.JJJJ`; ohne `date` das heutige. Tests ergänzen.',
    dep: 'first',
  },
  {
    role: 'overlapA',
    title: 'Sortiment: Brezel kostet 99 Cent',
    body: 'Preis der Brezel in `src/menu.js` auf 99 Cent; Tests anpassen.',
  },
  {
    role: 'overlapB',
    title: 'Sortiment: Laugenstange für 110 Cent',
    body: 'Neuer Artikel `laugenstange` (»Laugenstange«, 110 Cent) in `src/menu.js`, direkt nach der Brezel; Test ergänzen.',
  },
  {
    role: 'draft',
    title: 'Treuepunkte einführen',
    body: 'Setzt `docs/proposals/loyalty.md` um.',
    props: ['backstube.proposal=docs/proposals/loyalty.md'],
  },
  {
    role: 'repeat',
    title: 'Kassenbon: Schlusszeile auf Englisch',
    body: 'Die letzte Zeile des Kassenbons lautet »Thank you for shopping with us!« statt des deutschen Satzes. Der Test aus »Kassenbon: Dankeszeile absichern« bleibt unverändert.',
  },
  {
    role: 'conflict',
    title: 'Sortiment: Brezel kostet 1,05 €',
    body: 'Preis der Brezel in `src/menu.js` auf 105 Cent. Die Tests aus »Sortiment: Brezel kostet 99 Cent« bleiben unverändert.',
  },
];

function run(cmd: string, args: string[], cwd: string, env: Record<string, string>): string {
  return execFileSync(cmd, args, { cwd, env: { ...process.env, ...env }, encoding: 'utf8' }).trim();
}

/**
 * Legt die Sandbox unter `dir` an; `dir` darf nicht existieren oder muss leer sein. Ohne `list`
 * trägt der Sprint die Issues der Abnahme, sonst die genannten.
 */
export async function setupSandbox(dir: string): Promise<Sandbox>;
export async function setupSandbox<R extends string>(
  dir: string,
  list: readonly IssueSpec<R>[],
): Promise<Sandbox<R>>;
export async function setupSandbox(
  dir: string,
  list: readonly IssueSpec<string>[] = ISSUES,
): Promise<Sandbox<string>> {
  const root = resolve(dir);
  await mkdir(root, { recursive: true });
  if ((await readdir(root)).length > 0) throw new Error(`${root} ist nicht leer`);

  const env = { BACKE_HOME: join(root, 'backe-home') };
  const gitEnv = {
    GIT_AUTHOR_NAME: 'Mensch',
    GIT_AUTHOR_EMAIL: 'mensch@example.invalid',
    GIT_COMMITTER_NAME: 'Mensch',
    GIT_COMMITTER_EMAIL: 'mensch@example.invalid',
  };
  const backe = (args: string[], cwd = root) => run(process.execPath, [CLI, ...args], cwd, env);

  const keys = join(root, 'keys');
  await mkdir(keys);
  const key = join(keys, HUMAN);
  run(
    'ssh-keygen',
    ['-q', '-t', 'ed25519', '-N', '', '-C', `${HUMAN}@abnahme`, '-f', key],
    root,
    {},
  );

  const remotes = join(root, 'remotes');
  for (const name of ['backlog.git', 'bakery.git']) {
    run('git', ['init', '--bare', '-q', '-b', 'main', join(remotes, name)], root, {});
  }

  // Code-Repo mit Projekt-Harness; ohne Signatur, die Git-Config des Menschen bleibt außen vor.
  const bakery = join(root, 'bakery');
  await cp(FIXTURE, bakery, { recursive: true });
  const repoGit = (args: string[]) =>
    run('git', ['-c', 'commit.gpgsign=false', ...args], bakery, gitEnv);
  repoGit(['init', '-q', '-b', 'main']);
  // Dauerhaft im Repo: Auch Worker-Commits in seinen Worktrees signieren nicht mit dem Key des Menschen.
  repoGit(['config', 'commit.gpgsign', 'false']);
  repoGit(['config', 'tag.gpgsign', 'false']);
  repoGit(['add', '-A']);
  repoGit(['commit', '-q', '-m', 'bakery: Kasse und Projekt-Harness']);
  repoGit(['remote', 'add', 'origin', join(remotes, 'bakery.git')]);
  repoGit(['push', '-q', '-u', 'origin', 'main']);

  backe(['config', 'set', 'user', HUMAN]);
  backe([
    'init',
    '--name',
    'abnahme',
    '--prefix',
    'ab',
    '--remote',
    join(remotes, 'backlog.git'),
    '--key',
    `${key}.pub`,
    '--user-name',
    'Mensch',
  ]);
  const inBacklog = (args: string[]) => backe([...args, '--backlog', 'abnahme']);
  inBacklog([
    'repo',
    'add',
    '--url',
    join(remotes, 'bakery.git'),
    '--name',
    'bakery',
    '--ref',
    'main',
  ]);
  inBacklog(['repo', 'scan', root]);
  inBacklog(['sprint', 'create', SPRINT, '-t', 'Abnahme der Backstube', '-d', '']);

  const issues: Record<string, string> = {};
  for (const spec of list) {
    const args = ['issue', 'create', '-t', spec.title, '-d', spec.body, '-s', SPRINT];
    args.push('--repo', 'bakery', '--state', 'todo');
    for (const p of spec.props ?? []) args.push('--prop', p);
    if (spec.dep !== undefined) args.push('--dep', issues[spec.dep] as string);
    const id = inBacklog(args);
    issues[spec.role] = id;
    // Rang in Anlage-Reihenfolge: `first` kommt vor `repeat` und `overlapA` vor `conflict` dran.
    inBacklog(['issue', 'rank', id, '--bottom']);
  }
  inBacklog(['sync']);

  // Meldungen (`backstube.md §2.3.4`): Die Einrichtung erkennt `notify-send` auf dem `PATH`. Das
  // der Sandbox steht davor, schreibt jede Meldung nach `notices.log` und reicht sie weiter.
  const bin = join(root, 'bin');
  await mkdir(bin);
  const notifySend = join(bin, 'notify-send');
  await writeFile(
    notifySend,
    [
      '#!/bin/sh',
      '# Aufruf wie notify-send: Titel, dann Text. Das Ereignis steht in BACKE_LOOP_EVENT.',
      `{ echo "== $(date +%H:%M:%S) \${BACKE_LOOP_EVENT:-} \${BACKE_LOOP_ISSUE:-} \${BACKE_LOOP_ORDER:-}"; echo "$2"; } >> ${join(root, 'notices.log')}`,
      'for real in /usr/bin/notify-send /usr/local/bin/notify-send; do',
      '  [ -x "$real" ] && { "$real" "$@"; break; }',
      'done',
      'exit 0',
      '',
    ].join('\n'),
  );
  await chmod(notifySend, 0o755);
  return { env, issues, bakery, bin };
}

const isMain =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const target = process.argv[2];
  if (target === undefined) {
    console.error('Aufruf: node scripts/loop-acceptance/setup.ts <verzeichnis>');
    process.exit(2);
  }
  const sb = await setupSandbox(target);
  const roles = Object.entries(sb.issues).map(([role, id]) => `  ${role.padEnd(9)} ${id}`);
  console.log(
    [
      `Sandbox unter ${resolve(target)}`,
      'Issues im Sprint abnahme:',
      ...roles,
      '',
      'Im eigenen Terminal:',
      `  export BACKE_HOME=${sb.env.BACKE_HOME}`,
      `  export PATH=${sb.bin}:$PATH`,
      `  alias backe='node ${CLI}'`,
      `  cd ${sb.bakery}`,
      '  backe loop start abnahme',
      'Daneben, für den Tab Loop:',
      '  backe ui',
    ].join('\n'),
  );
}
