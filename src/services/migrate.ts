/**
 * Clones älterer Installationen zusammenführen (backe.md §2.16.1): Ältere Installationen halten je
 * Identität eine verwaltete Arbeitskopie `<BACKE_HOME>/backlogs/<backlog>/<handle>/` und, ohne
 * Remote, einen lokalen Hub `hub.git`, über den sie sich austauschen. Ein Host hat je Backlog genau
 * eine Arbeitskopie; der erste Write oder Sync führt die übrigen verlustfrei in sie über: ihre
 * ungepushten Commits als Einheiten wie beim Replay, jede mit dem Key ihres Akteurs. Was sich so
 * nicht sicher übernehmen lässt, bleibt liegen und ist ein Fehler mit Hinweis.
 */
import { mkdir, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { withFileLock } from '../context/lock.ts';
import { type Homes, samePath } from '../context/paths.ts';
import { managedClonePath, managedDir } from '../context/registry.ts';
import { managedClones, type ResolvedContext } from '../context/resolve.ts';
import { configLockPath } from '../context/user-config.ts';
import { BackeError } from '../core/errors.ts';
import { git } from '../git/exec.ts';
import { isAncestor, resolveCommit } from '../git/history.ts';
import { clearLocalState, readLocalState } from '../git/local-state.ts';
import { gitRemotes } from '../git/query.ts';
import { assertOnBranch } from '../git/repo.ts';
import { changedEntries } from '../git/status.ts';
import { exists } from '../store/files.ts';
import { BACKLOG_CONFIG } from '../store/layout.ts';
import { m } from './migrate.messages.ts';
import { readUnits, replayOnto } from './replay.ts';
import { hostSigners, resetKeep, underWriteLock } from './sync.ts';
import { listConflicts } from './sync-state.ts';
import { builtCommitReasons } from './verify.ts';
import { descendsFrom, readCloneConfig } from './working-copy.ts';
import { recoverJournal, requireHeadConfig } from './write.ts';

/** Der lokale Hub einer älteren Installation ohne Remote. */
export function hubPath(homes: Homes, name: string): string {
  return join(managedDir(homes, name), 'hub.git');
}

/** Die Clones unter dem verwalteten Verzeichnis außer `target` selbst. */
async function olderClones(ctx: ResolvedContext, target: string): Promise<string[]> {
  const out: string[] = [];
  for (const clone of await managedClones(ctx.homes, ctx.backlog.value)) {
    if (!((await exists(target)) && (await samePath(clone, target)))) out.push(clone);
  }
  return out;
}

/**
 * Führt `clone` in `target` über, beide unter ihrem Write-Lock: Hand-Edits und offene Konflikte
 * in `clone` halten an (sie gehen nicht automatisch über). Lokal sind die Commits von `clone` über
 * seinem `upstream` (sonst `verified`); stehen sie schon in `target`, ist nichts zu tun, und ist
 * `HEAD` von `target` ein Vorfahre, rückt er per Fast-Forward nach. Sonst kommen sie als Einheiten
 * auf `HEAD` von `target` (`replayOnto`, je Einheit der Key ihres Akteurs) — oder, wenn `clone`
 * schon einen neueren Remote-Stand kannte als `target`, kommen die lokalen Commits beider auf
 * diesen Stand, wie bei einer Sync-Runde. Eine Einheit, die dort nicht mehr passt, hält an, bevor
 * `target` sich ändert. Danach wird `clone` gelöscht.
 */
async function absorb(ctx: ResolvedContext, target: string, clone: string): Promise<void> {
  const stuck = (reason: string) =>
    new BackeError('conflict', m.cloneNotMerged(clone, reason), {
      hint: m.cloneNotMergedHint(clone),
    });
  const localBase = async (wc: string) =>
    (await readLocalState(wc, 'upstream')) ?? (await readLocalState(wc, 'verified'));
  const units = (range: { base: string | undefined; head: string }) =>
    readUnits(target, range).catch((error: unknown) => {
      throw error instanceof BackeError ? stuck(error.message) : error;
    });
  await underWriteLock(clone, () =>
    underWriteLock(target, async () => {
      await recoverJournal(clone);
      await recoverJournal(target);
      if ((await changedEntries(clone)).length > 0) throw stuck(m.hasHandEdits);
      if ((await listConflicts(clone)).length > 0) throw stuck(m.hasConflicts);
      const head = await assertOnBranch(target, (await requireHeadConfig(target)).sync.branch);
      const tip = await resolveCommit(clone, 'HEAD');
      const base = await localBase(clone);
      if (tip === base || (await descendsFrom(target, tip))) return;
      await git(['fetch', '-q', '--no-tags', '--end-of-options', clone, tip], { cwd: target });
      if (await isAncestor(target, head, tip)) {
        await resetKeep(target, head, tip);
        return;
      }
      let onto = head;
      let todo = await units({ base, head: tip });
      const own = await localBase(target);
      if (
        base !== undefined &&
        own !== undefined &&
        !(await isAncestor(target, base, head)) &&
        (await isAncestor(target, own, base))
      ) {
        onto = base;
        todo = [...(await units({ base: own, head })), ...todo];
      }
      const replay = await replayOnto(target, {
        onto,
        units: todo,
        signer: await hostSigners(
          ctx,
          target,
          onto,
          todo.map((u) => u.actor),
        ),
        env: ctx.env,
        now: () => new Date(),
      });
      const [conflict] = replay.conflicts;
      if (conflict !== undefined) throw stuck(conflict.reason.message);
      const reasons = await builtCommitReasons(target, { base: onto, head: replay.head });
      if (reasons.length > 0) throw stuck(reasons.join('; '));
      await resetKeep(target, head, replay.head);
    }),
  );
  await rm(clone, { recursive: true, force: true });
}

/**
 * Clones älterer Installationen liehen sich Objekte (`git clone --reference`). Bevor ein Verleiher
 * wegfällt, holt `target` alles Geliehene zu sich, wie `git clone --dissociate`.
 */
async function dissociate(target: string): Promise<void> {
  const { stdout } = await git(
    ['rev-parse', '--path-format=absolute', '--git-path', 'objects/info/alternates'],
    { cwd: target },
  );
  const file = stdout.trim();
  if (!(await exists(file))) return;
  await git(['repack', '-a', '-d', '-q'], { cwd: target });
  await rm(file, { force: true });
}

/**
 * Den Hub einer älteren Installation braucht niemand mehr, sobald der Remote der Arbeitskopie auf
 * ihn zeigt und sie alles enthält, was er trägt: Dann fallen Remote und Hub weg, und der Backlog
 * ist, was er ohne Hub immer war, einer ohne Remote. Trägt der Hub noch Fremdes, bleibt er als
 * Remote, bis ein Sync es geholt hat.
 */
async function retireHub(homes: Homes, name: string, target: string): Promise<void> {
  const hub = hubPath(homes, name);
  if (!(await exists(hub))) return;
  const { sync } = await readCloneConfig(target, target);
  const url = (await gitRemotes(target)).find((r) => r.name === sync.remote)?.url;
  if (url === undefined || !(await exists(url)) || !(await samePath(url, hub))) return;
  const tip = await resolveCommit(hub, `refs/heads/${sync.branch}`).catch(() => undefined);
  if (tip !== undefined && !(await descendsFrom(target, tip))) return;
  await git(['remote', 'remove', '--', sync.remote], { cwd: target });
  await clearLocalState(target, 'upstream');
  await rm(hub, { recursive: true, force: true });
}

/**
 * Führt die Clones einer älteren Installation unter `<BACKE_HOME>/backlogs/<backlog>/` in die
 * Arbeitskopie `target` des Hosts über, unter dem Config-Lock. Fehlt die verwaltete Arbeitskopie,
 * wird der erste Clone zu ihr; jeder weitere geht per `absorb` in sie über. Gebundene Clones
 * (`backlog add`) liegen woanders und bleiben immer. Ohne ältere Clones und ohne Hub kostet das
 * ein `readdir` und ein `stat`.
 */
export async function mergeOlderClones(ctx: ResolvedContext, target: string): Promise<void> {
  const { homes } = ctx;
  const name = ctx.backlog.value;
  const pending = async () =>
    (await olderClones(ctx, target)).length > 0 || (await exists(hubPath(homes, name)));
  if (!(await pending())) return;
  await withFileLock(configLockPath(homes.backeHome), async () => {
    const clones = await olderClones(ctx, target);
    if (!(await exists(join(target, BACKLOG_CONFIG)))) {
      const first = clones.shift();
      if (first === undefined || target !== managedClonePath(homes, name)) return;
      await mkdir(dirname(target), { recursive: true });
      await rename(first, target);
    }
    if (clones.length > 0) await dissociate(target);
    for (const clone of clones) await absorb(ctx, target, clone);
    await retireHub(homes, name, target);
  });
}
