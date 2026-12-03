import { randomBytes } from 'node:crypto';
import { lstat, readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { BackeError } from '../core/errors.ts';
import { isMissing } from '../store/files.ts';
import { m } from './commit.messages.ts';
import { m as changesMessages } from './commit-changes.messages.ts';
import { type GitEnv, git, sshKeygen, transportEnv } from './exec.ts';
import { cached, objectInfo, remember, storeOf } from './history.ts';
import { stateDir } from './local-state.ts';
import {
  commitPayload,
  editTree,
  objectId,
  type TreeEdit,
  withSignature,
  writeObject,
} from './store/build.ts';
import { type CommitEnvironment, commitEnvironment, converts } from './store/environment.ts';
import { openRepo, type RepoProfile } from './store/profile.ts';

export type CommitInput = {
  paths: readonly string[];
  message: string;
  key: string;
  author: { name: string; email: string };
  env: GitEnv;
  parent: string | undefined;
  /**
   * Wohin HEAD springt: `{ from }` setzt HEAD per `update-ref` von `from` (Default `{ from: parent }`)
   * auf den neuen Commit und gleicht danach den Index der Pfade an; `false` erzeugt nur das
   * Commit-Objekt (Glied einer Kette), ohne `update-ref` und ohne Index-Reset.
   */
  updateRef?: { from: string | undefined } | false;
};

type FailureDetails = { exitCode?: number; stderr?: string };

/** Pfade als NUL-getrennte Liste für `--pathspec-from-file=- --pathspec-file-nul`. */
function pathList(paths: readonly string[]): string {
  return paths.map((p) => `${p}\0`).join('');
}

/** Details eines fehlgeschlagenen git-Aufrufs (`unexpected` aus `git()`), sonst `undefined`. */
function gitFailure(error: unknown): FailureDetails | undefined {
  if (error instanceof BackeError && error.code === 'unexpected') {
    return (error.details ?? {}) as FailureDetails;
  }
  return undefined;
}

/** Schlüssel im Cache aus `history.ts`: der Baum eines Commits, den dieser Prozess signiert hat. */
const treeKey = (commit: string) => `committree\0${commit}`;

/** Baum von `parent`; ohne Parent der leere Baum. Für selbst signierte Commits ohne git. */
export async function treeOf(wc: string, parent: string | undefined): Promise<string> {
  const known = parent === undefined ? undefined : cached<string>(treeKey(parent));
  if (known !== undefined) return known;
  if (parent !== undefined) {
    // `<commit>:` ist sein Baum; mit Store ohne Prozess. Fehlt er, meldet `rev-parse` den Fehler.
    const tree = (await objectInfo(wc, [`${parent}:`])).get(`${parent}:`);
    if (tree?.type === 'tree') return tree.oid;
  } else {
    const format = openRepo(wc)?.objectFormat;
    if (format !== undefined) return objectId(format, 'tree', Buffer.alloc(0));
  }
  const { stdout } =
    parent === undefined
      ? await git(['hash-object', '-t', 'tree', '--stdin'], { cwd: wc })
      : await git(['rev-parse', `${parent}^{tree}`], { cwd: wc });
  return stdout.trim();
}

/**
 * Baut den Baum aus dem Baum von `parent` und `edits` im Store (backe.md §2.26); `edits` legt
 * seine Blobs selbst ab. `undefined`, wenn der Store `wc` nicht bedient, git dort Objekte anders
 * schriebe (`commitEnvironment`) oder `edits` ablehnt.
 */
export async function storeTree(
  wc: string,
  parent: string | undefined,
  edits: (profile: RepoProfile, environment: CommitEnvironment) => Promise<TreeEdit[] | undefined>,
): Promise<string | undefined> {
  const profile = openRepo(wc);
  const repo = storeOf(wc);
  if (profile === undefined || repo === undefined) return undefined;
  // Objekte schreibt bei der CLI `hash-object` bzw. `add` mit dem HOME dieses Prozesses.
  const environment = await commitEnvironment(wc, profile, process.env.HOME);
  const list = environment && (await edits(profile, environment));
  if (list === undefined) return undefined;
  const base = parent === undefined ? undefined : await treeOf(wc, parent);
  return editTree(repo, profile, base, list);
}

export type SignedCommitInput = {
  tree: string;
  parent: string | undefined;
  message: string;
  key: string;
  author: { name: string; email: string };
  env: GitEnv;
};

/** Was `fmt_ident` in git aus Name oder Mail entfernt: `crud` am Rand, `<`, `>` und `\n` überall. */
const CRUD = /^[\0-\x20,:;<>"\\']|[\0-\x20,:;<>"\\']$|[<>\n]/;

/**
 * Autor bzw. Committer wie `commit-tree` ihn schreibt: Name, Mail, Sekunden und Zeitzone von jetzt.
 * `undefined`, wenn git Name oder Mail bereinigen würde; dann baut git den Commit.
 */
function ident(author: { name: string; email: string }, now: Date): string | undefined {
  const { name, email } = author;
  if (name === '' || email === '' || CRUD.test(name) || CRUD.test(email)) return undefined;
  const offset = -now.getTimezoneOffset();
  const abs = Math.abs(offset);
  const hhmm = `${Math.floor(abs / 60)}`.padStart(2, '0') + `${abs % 60}`.padStart(2, '0');
  return `${name} <${email}> ${Math.floor(now.getTime() / 1000)} ${offset < 0 ? '-' : '+'}${hhmm}`;
}

function signingFailed(key: string, error: unknown): unknown {
  const failure = gitFailure(error);
  if (failure === undefined) return error;
  const first = (failure.stderr ?? '').split('\n')[0] ?? '';
  return new BackeError('usage', m.signingFailed(key, first), {
    hint: m.signingFailedHint,
    details: failure,
  });
}

/**
 * Baut und signiert den Commit im Store (backe.md §2.26): denselben Text, den `commit-tree -S`
 * bauen würde, signiert mit genau dem Aufruf, den git dafür macht (`ssh-keygen -Y sign -n git -f
 * <key>`), Signatur als Header wie bei git. `undefined`, wenn git dabei etwas anders täte: anderes
 * Signierprogramm, Encoding-Header, Datum aus dem Env, ein Key, den git selbst deutet (`~`,
 * `key::`, `ssh-…` als Key-Text), bereinigte Namen oder ein NUL in der Message.
 */
async function storeCommit(wc: string, input: SignedCommitInput): Promise<string | undefined> {
  const profile = openRepo(wc);
  if (profile === undefined || /^(?:~|key::|ssh-)/.test(input.key)) return undefined;
  const who = ident(input.author, new Date());
  if (who === undefined || input.message.includes('\0')) return undefined;
  if ((await commitEnvironment(wc, profile, input.env.HOME))?.sign !== true) return undefined;
  const payload = commitPayload({
    tree: input.tree,
    parents: input.parent === undefined ? [] : [input.parent],
    author: who,
    committer: who,
    message: input.message,
  });
  const { stdout } = await sshKeygen(['-Y', 'sign', '-n', 'git', '-f', input.key], {
    cwd: wc,
    env: transportEnv(input.env),
    input: payload,
  }).catch((error: unknown) => {
    throw signingFailed(input.key, error);
  });
  // git entfernt `\r` vor Zeilenenden der Signatur (Windows) und verlangt eine.
  const signature = stdout.replace(/\r\n/g, '\n');
  if (!signature.endsWith('\n') || !signature.includes('-----BEGIN SSH SIGNATURE-----')) {
    throw new BackeError('usage', m.signingFailed(input.key, signature.split('\n')[0] ?? ''), {
      hint: m.signingFailedHint,
    });
  }
  return writeObject(profile, 'commit', withSignature(payload, signature, profile.objectFormat));
}

/**
 * Erzeugt ein signiertes Commit-Objekt (SSH-Signatur mit `key`); weder Refs noch Index noch
 * Arbeitsbaum ändern sich. Autor und Committer sind `author`. Im Store gebaut, wo er git
 * gleichkommt, sonst über `commit-tree -S`.
 */
export async function signedCommit(wc: string, input: SignedCommitInput): Promise<string> {
  const sha = (await storeCommit(wc, input)) ?? (await cliCommit(wc, input));
  // Der nächste Write im selben Prozess baut meist auf diesem Commit auf (Backstube, MCP).
  remember(treeKey(sha), input.tree);
  return sha;
}

async function cliCommit(wc: string, input: SignedCommitInput): Promise<string> {
  const { tree, parent } = input;
  const commitEnv = {
    ...transportEnv(input.env),
    GIT_AUTHOR_NAME: input.author.name,
    GIT_AUTHOR_EMAIL: input.author.email,
    GIT_COMMITTER_NAME: input.author.name,
    GIT_COMMITTER_EMAIL: input.author.email,
  };
  const created = await git(
    [
      '-c',
      'gpg.format=ssh',
      '-c',
      `user.signingkey=${input.key}`,
      'commit-tree',
      '-S',
      tree,
      ...(parent === undefined ? [] : ['-p', parent]),
      '-F',
      '-',
    ],
    { cwd: wc, env: commitEnv, input: input.message },
  ).catch((error: unknown) => {
    throw signingFailed(input.key, error);
  });
  return created.stdout.trim();
}

/**
 * Was `git add -A -f -- <paths>` aus dem Arbeitsbaum in den Baum von `parent` legt, als
 * Änderungen für `editTree`; Blobs legt es ab. `undefined`, wo `git add` andere Bytes oder Modi
 * ablegen könnte als die Dateien tragen — eine Attribut-Datei, die konvertiert, `\r` im Inhalt
 * (Zeilenenden), Symlinks und andere Sonderdateien, `.git` im Baum, Pfade außerhalb von NFC —
 * und wo es scheitert: ein Pfad, der weder im Arbeitsbaum noch in `parent` steht.
 */
async function worktreeEdits(
  wc: string,
  profile: RepoProfile,
  environment: CommitEnvironment,
  paths: readonly string[],
  parent: string | undefined,
): Promise<TreeEdit[] | undefined> {
  if (environment.attributes === undefined) return undefined;
  const edits: TreeEdit[] = [];
  const dirs = new Set<string>(['']);
  async function visit(path: string): Promise<boolean> {
    if (path.normalize('NFC') !== path) return false;
    const abs = join(wc, path);
    const st = await lstat(abs).catch((error: unknown) => {
      if (isMissing(error)) return undefined;
      throw error;
    });
    if (st === undefined) {
      const spec = `${parent}:${path}`;
      if (parent === undefined || (await objectInfo(wc, [spec])).get(spec) === undefined) {
        return false;
      }
    }
    if (st === undefined || st.isDirectory()) edits.push({ path, remove: 'any' });
    if (st === undefined) return true;
    if (st.isFile()) {
      const content = await readFile(abs);
      if (content.includes(0x0d)) return false;
      const mode = st.mode & 0o100 ? '100755' : '100644';
      edits.push({ path, mode, oid: await writeObject(profile, 'blob', content) });
      return true;
    }
    if (!st.isDirectory()) return false;
    dirs.add(path);
    for (const name of await readdir(abs)) {
      if (name.toLowerCase() === '.git' || !(await visit(`${path}/${name}`))) return false;
    }
    return true;
  }
  for (const path of paths) {
    for (let i = path.indexOf('/'); i > 0; i = path.indexOf('/', i + 1)) dirs.add(path.slice(0, i));
    if (!(await visit(path))) return undefined;
  }
  for (const dir of dirs) if (converts(join(wc, dir, '.gitattributes'))) return undefined;
  return edits;
}

/** Wie `storeTree` für `paths` aus dem Arbeitsbaum, sonst über einen temporären Index. */
async function pathsTree(wc: string, input: CommitInput): Promise<string> {
  const tree = await storeTree(wc, input.parent, (profile, environment) =>
    worktreeEdits(wc, profile, environment, input.paths, input.parent),
  );
  if (tree !== undefined) return tree;
  const rnd = randomBytes(6).toString('hex');
  const indexFile = join(await stateDir(wc), `index-${process.pid}-${rnd}`);
  const env = { GIT_INDEX_FILE: indexFile, GIT_LITERAL_PATHSPECS: '1' };
  try {
    const { parent } = input;
    await git(parent === undefined ? ['read-tree', '--empty'] : ['read-tree', parent], {
      cwd: wc,
      env,
    });
    // `-f`: Die Pfade gehören backe; eine `.gitignore` im Backlog darf sie nicht aussperren.
    await git(['add', '-A', '-f', '--pathspec-from-file=-', '--pathspec-file-nul'], {
      cwd: wc,
      env,
      input: pathList(input.paths),
    });
    return (await git(['write-tree'], { cwd: wc, env })).stdout.trim();
  } finally {
    await rm(indexFile, { force: true });
  }
}

/**
 * Committet genau `input.paths` (Löschungen inklusive) signiert; Index und Arbeitsbaum des
 * Aufrufers bleiben für alle anderen Pfade unberührt. Den Baum baut der Store aus dem Baum des
 * Parents und den Dateien der Pfade (backe.md §2.26), sonst ein temporärer Index. Eine Kette
 * entsteht mit `updateRef: false` für die ersten Glieder und `updateRef: { from: <alter HEAD> }`
 * für das letzte: HEAD springt einmal vom alten Stand auf das Ende der Kette.
 */
export async function commitPaths(wc: string, input: CommitInput): Promise<string> {
  const { parent } = input;
  const tree = await pathsTree(wc, input);
  if (tree === (await treeOf(wc, parent))) {
    throw new BackeError('unexpected', changesMessages.noTreeChange);
  }

  const sha = await signedCommit(wc, { ...input, tree });
  const target = input.updateRef ?? { from: parent };
  if (target === false) return sha;

  const subject = input.message.split('\n')[0] ?? '';
  await git(['update-ref', '-m', subject, 'HEAD', sha, target.from ?? ''], { cwd: wc }).catch(
    (error: unknown) => {
      const failure = gitFailure(error);
      const stderr = failure?.stderr ?? '';
      if (
        failure?.exitCode === 128 &&
        (stderr.includes('but expected') || stderr.includes('cannot lock ref'))
      ) {
        throw new BackeError('conflict', m.headMoved, {
          details: failure,
        });
      }
      throw error;
    },
  );

  // Der Commit ist gelandet; den Index nachzuziehen ist Kosmetik. Scheitert es (index.lock
  // gehalten, Signal an den git-Prozess), zeigt `git status` die Pfade eben als geändert.
  await git(['reset', '-q', '--pathspec-from-file=-', '--pathspec-file-nul'], {
    cwd: wc,
    env: { GIT_LITERAL_PATHSPECS: '1' },
    input: pathList(input.paths),
  }).catch(() => undefined);
  return sha;
}
