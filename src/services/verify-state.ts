/**
 * Users- und Config-Stände der Commits für `verify` (backe.md §2.13) und die Signaturprüfung
 * gegen einen solchen Stand.
 */
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { z } from 'zod';
import { BackeError } from '../core/errors.ts';
import { signatureFingerprint, sshFingerprint } from '../core/fingerprint.ts';
import {
  type BacklogConfig,
  BacklogConfigSchema,
  type User,
  validateEntity,
} from '../core/schemas.ts';
import {
  type CommitInfo,
  cached,
  listTree,
  objectInfo,
  readBlobs,
  remember,
  type Signature,
  signatures,
} from '../git/history.ts';
import { stateDir } from '../git/local-state.ts';
import { exists, writeFileAtomic } from '../store/files.ts';
import { parseEntityFile } from '../store/frontmatter.ts';
import { readJsonc } from '../store/jsonc.ts';
import { BACKLOG_CONFIG, classifyPath } from '../store/layout.ts';
import { m } from './verify-state.messages.ts';

/** Users- und Config-Stand eines Commits; eine kaputte Config ist ihre Fehlermeldung. */
export type State = { usersTree: string; users: Map<string, User>; config: BacklogConfig | string };

export const REGULAR_FILE = /^100[0-7]{3}$/;

export function zodMessage(error: z.ZodError): string {
  return error.issues
    .map((i) => `${i.path.length > 0 ? i.path.join('.') : '<root>'}: ${i.message}`)
    .join('; ');
}

/** JSONC lesen und gegen das Schema prüfen; ein Fehler kommt als Meldung zurück. */
export function parseJsoncAs<T>(schema: z.ZodType<T>, text: string, file: string): T | string {
  try {
    const result = schema.safeParse(readJsonc(text, file));
    return result.success ? result.data : zodMessage(result.error);
  } catch (err) {
    if (err instanceof BackeError) return err.message;
    throw err;
  }
}

/** Die regulären User-Dateien eines Users-Baums. */
async function userFiles(wc: string, tree: string) {
  return (await listTree(wc, tree)).filter(
    (e) => REGULAR_FILE.test(e.mode) && classifyPath(`users/${e.name}`).kind === 'user',
  );
}

function parseUsers(
  files: readonly { name: string; oid: string }[],
  blobs: Map<string, Buffer | null>,
): Map<string, User> {
  const users = new Map<string, User>();
  for (const { name, oid } of files) {
    const path = `users/${name}`;
    try {
      const { data } = parseEntityFile((blobs.get(oid) as Buffer).toString('utf8'), path);
      users.set(name.slice(0, -'.md'.length), validateEntity('user', data, path).data as User);
    } catch (err) {
      // Eine ungültige User-Datei verleiht keine Rechte; ihr Commit ist schon `nicht prüfbar`.
      if (!(err instanceof BackeError)) throw err;
    }
  }
  return users;
}

/**
 * Stände je Commit; Users-Bäume und Config-Blobs werden je Objekt-ID nur einmal gelesen, alle
 * User-Dateien und Configs zusammen mit einem `cat-file`.
 */
export async function loadStates(wc: string, shas: readonly string[]): Promise<Map<string, State>> {
  const info = await objectInfo(
    wc,
    shas.flatMap((s) => [`${s}:users`, `${s}:${BACKLOG_CONFIG}`]),
  );
  const usersTreeOf = (sha: string) => {
    const users = info.get(`${sha}:users`);
    return users?.type === 'tree' ? users.oid : 'none';
  };
  const configBlobOf = (sha: string) => {
    const config = info.get(`${sha}:${BACKLOG_CONFIG}`);
    return config?.type === 'blob' ? config.oid : 'none';
  };
  const trees = [...new Set(shas.map(usersTreeOf))].filter((t) => t !== 'none');
  const configBlobs = [...new Set(shas.map(configBlobOf))].filter((b) => b !== 'none');
  const files = new Map<string, Awaited<ReturnType<typeof userFiles>>>();
  for (const tree of trees) files.set(tree, await userFiles(wc, tree));
  const blobs = await readBlobs(wc, [
    ...[...files.values()].flatMap((list) => list.map((e) => e.oid)),
    ...configBlobs,
  ]);
  const usersByTree = new Map<string, Map<string, User>>([['none', new Map()]]);
  for (const [tree, list] of files) usersByTree.set(tree, parseUsers(list, blobs));
  const configs = new Map<string, BacklogConfig | string>([['none', m.configMissing]]);
  for (const blob of configBlobs) {
    const text = (blobs.get(blob) as Buffer).toString('utf8');
    configs.set(blob, parseJsoncAs(BacklogConfigSchema, text, BACKLOG_CONFIG));
  }
  const states = new Map<string, State>();
  for (const sha of shas) {
    const usersTree = usersTreeOf(sha);
    states.set(sha, {
      usersTree,
      users: usersByTree.get(usersTree) as Map<string, User>,
      config: configs.get(configBlobOf(sha)) as BacklogConfig | string,
    });
  }
  return states;
}

// --- Signaturen -----------------------------------------------------------------------------

/**
 * Cache-Verzeichnis der `allowed_signers`-Dateien; die Endung ist die Formatversion. Ändert sich,
 * was in eine Datei gehört, steigt sie, und alte Caches unter anderem Namen liest niemand mehr.
 */
const ALLOWED_SIGNERS_CACHE = 'allowed_signers.v1';

/** `<stateDir>/allowed_signers.v1/<users-tree>` aus den nicht widerrufenen Keys; einmal je Baum. */
async function allowedSigners(wc: string, state: State): Promise<string> {
  const dir = join(await stateDir(wc), ALLOWED_SIGNERS_CACHE);
  const file = join(dir, state.usersTree);
  if (!(await exists(file))) {
    const lines: string[] = [];
    for (const [handle, user] of state.users) {
      const active = activeFingerprints(user);
      for (const key of user.keys ?? []) {
        if (active.has(sshFingerprint(key))) lines.push(`${handle} namespaces="git" ${key}`);
      }
    }
    await mkdir(dir, { recursive: true });
    await writeFileAtomic(
      file,
      lines
        .sort()
        .map((l) => `${l}\n`)
        .join(''),
    );
  }
  return file;
}

const SSH_SIGNATURE = '-----BEGIN SSH SIGNATURE-----';

function isSshSignature(gpgsig: string | undefined): boolean {
  return gpgsig?.startsWith(SSH_SIGNATURE) === true;
}

/**
 * Nur SSH-Signaturen gehen an git: andere Formate prüfte git gegen fremde Keyrings, und ein
 * unbekanntes Format bricht `git log` ab. Merge-Commits sind ohnehin ungültig.
 */
const checkable = (commit: CommitInfo) =>
  commit.parents.length <= 1 && isSshSignature(commit.gpgsig);

const sigKey = (state: State, sha: string) => `signature\0${state.usersTree}\0${sha}`;

/**
 * Signaturstatus je Commit und Users-Stand. `prefetch` prüft viele Commits mit gleichem Users-Baum
 * in einem git-Aufruf; `of` holt nur nach, was noch fehlt (etwa gegen einen eingefrorenen Stand).
 * Der Status folgt allein aus Commit und Users-Baum, aus dem `allowed_signers` entsteht; darum
 * gilt er prozessweit wie der Objekt-Cache. Nur `E` (Prüfung nicht möglich, etwa ohne
 * `ssh-keygen`) kann beim nächsten Mal anders ausgehen und wird nicht gemerkt.
 */
export function signatureCache(wc: string) {
  const fresh = new Map<string, Signature>();
  const known = (state: State, sha: string) =>
    fresh.get(sigKey(state, sha)) ?? cached<Signature>(sigKey(state, sha));
  async function check(state: State, shas: readonly string[]): Promise<void> {
    const missing = shas.filter((sha) => known(state, sha) === undefined);
    if (missing.length === 0) return;
    for (const [sha, sig] of await signatures(wc, missing, await allowedSigners(wc, state))) {
      fresh.set(sigKey(state, sha), sig);
      if (sig.status !== 'E') remember(sigKey(state, sha), sig);
    }
  }
  return {
    async prefetch(entries: readonly { commit: CommitInfo; state: State }[]): Promise<void> {
      const groups = new Map<string, { state: State; shas: string[] }>();
      for (const { commit, state } of entries) {
        if (!checkable(commit)) continue;
        const group = groups.get(state.usersTree) ?? { state, shas: [] };
        group.shas.push(commit.sha);
        groups.set(state.usersTree, group);
      }
      for (const { state, shas } of groups.values()) await check(state, shas);
    },
    async of(commit: CommitInfo, state: State): Promise<Signature | undefined> {
      if (!checkable(commit)) return undefined;
      await check(state, [commit.sha]);
      return known(state, commit.sha);
    },
  };
}

/**
 * Was git zu einem Commit meldete, den backe eben selbst signiert hat, ohne git zu fragen: Gültig
 * ist die Signatur, `ssh-keygen -Y sign` hat sie gerade über genau diesen Commit erzeugt, und ihr
 * Key steht in ihr. Als Prinzipal nennt git den User, unter dem `allowed_signers` des Stands den
 * Key führt — eindeutig nur, wenn er aktiver Key genau eines Users ist. Sonst `undefined`, als
 * fehlte die Signatur.
 */
export function builtSignature(gpgsig: string | undefined, state: State): Signature | undefined {
  const fingerprint = gpgsig === undefined ? undefined : signatureFingerprint(gpgsig);
  if (fingerprint === undefined) return undefined;
  const holders = [...state.users].filter(([, u]) => activeFingerprints(u).has(fingerprint));
  const [only] = holders;
  return holders.length === 1 && only !== undefined
    ? { status: 'G', fingerprint, principal: only[0] }
    : undefined;
}

/** Fingerprints der nicht widerrufenen Keys eines Users. */
export function activeFingerprints(user: User | undefined): Set<string> {
  const revoked = new Set((user?.revoked_keys ?? []).map((r) => sshFingerprint(r.key)));
  return new Set((user?.keys ?? []).map(sshFingerprint).filter((fp) => !revoked.has(fp)));
}

/**
 * Gründe aus Signatur-Header und git-Ergebnis, gegen die Users des Signer-Stands. Ein `G` zählt
 * nur, wenn der Key ein aktiver Key des gemeldeten Prinzipals ist.
 */
export function signatureReasons(
  sig: Signature | undefined,
  gpgsig: string | undefined,
  users: ReadonlyMap<string, User>,
): string[] {
  if (gpgsig === undefined) return [m.unsigned];
  if (!isSshSignature(gpgsig)) return [m.notSshSignature];
  if (sig === undefined || sig.status === 'N') return [m.unsigned];
  if (sig.status === 'B') return [m.signatureInvalid];
  if (sig.status === 'G') {
    return activeFingerprints(users.get(sig.principal)).has(sig.fingerprint)
      ? []
      : [m.keyForeign(sig.fingerprint, sig.principal)];
  }
  if (sig.status === 'E' || sig.fingerprint === '') return [m.signatureUnverifiable];
  for (const [handle, user] of users) {
    if ((user.revoked_keys ?? []).some((r) => sshFingerprint(r.key) === sig.fingerprint)) {
      return [m.keyRevoked(sig.fingerprint, handle)];
    }
  }
  return [m.keyOfNoUser(sig.fingerprint)];
}
