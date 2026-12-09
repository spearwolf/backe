/**
 * `backe backlog migrate [--dry-run]` (rueckfragen.md §2.11.6): stellt Entscheidungen ohne Typ
 * (`props.kind`) auf `type: decision` um und hebt die Formatversion auf 2, nur für Admins.
 * Synchron mit dem Remote wie ein Claim (backe.md §2.16.5): erst eine Sync-Runde, die ungepushte
 * lokale Commits noch nach den Regeln von Version 1 einspielt, dann die Umstellung als ein
 * signierter Commit, dann die Push-Runde. Kam die Migration eines anderen Admins zuerst auf den
 * Remote, meldet der Lauf einen Konflikt (`migratedElsewhere`) statt einer zweiten Umstellung.
 */
import { withFileLock } from '../context/lock.ts';
import { type ResolvedContext, requireWriter } from '../context/resolve.ts';
import { BackeError } from '../core/errors.ts';
import { shortSha } from '../core/ids.ts';
import { sameValue } from '../core/same-value.ts';
import { listCommits, resolveCommit } from '../git/history.ts';
import { parseCommitMessage, TRAILER_OP } from '../git/message.ts';
import { gitTreeSource } from '../git/tree-source.ts';
import { isAdmin } from '../ops/admin.ts';
import { violation } from '../ops/invariants.ts';
import { type MigrationPlan, type MigrationSkip, planMigration } from '../ops/migrate-op.ts';
import { type BacklogSnapshot, loadSnapshotFrom } from '../store/snapshot.ts';
import { m } from './backlog-migrate.messages.ts';
import type { ClaimDeps } from './claim.ts';
import { doneInfos, migrateOp } from './decision-history.ts';
import { scheduleDeferred } from './schedule.ts';
import { foregroundLock, syncHeld, syncRemote } from './sync.ts';
import { listConflicts, syncFile } from './sync-state.ts';
import { ensureWorkingCopy } from './working-copy.ts';
import { executeWrite, requireHeadConfig } from './write.ts';

export type MigrationReport = {
  dry_run: boolean;
  /** Der Umstellungs-Commit; ohne Write (`--dry-run`, nichts zu tun) `undefined`. */
  commit: string | undefined;
  /** Umgestellte bzw. (bei `--dry-run`) umzustellende Issues. */
  migrated: string[];
  /** Nicht umstellbare Entscheidungen; sie bleiben Aufgaben mit ihren Properties. */
  skipped: MigrationSkip[];
  /** Umgestellte Entscheidungen, die nicht `done` sind und deren `decision.chosen` entfällt. */
  dropped_chosen: string[];
  /** Nach der Push-Runde gepushter Commit, falls gepusht wurde. */
  pushed?: string;
  /** Hinweise der Sync-Runden und eines frischen Klons. */
  warnings: string[];
};

const report = (
  plan: MigrationPlan,
  extra: Pick<MigrationReport, 'dry_run' | 'commit' | 'warnings'> & { pushed?: string },
): MigrationReport => ({
  ...extra,
  migrated: plan.op.issues.map((e) => e.id),
  skipped: plan.skipped,
  dropped_chosen: plan.dropped,
});

/** Plan der Umstellung für den Stand `s` von `rev`, samt Historie der beantworteten Entscheidungen. */
async function planAt(wc: string, rev: string, s: BacklogSnapshot): Promise<MigrationPlan> {
  return planMigration(s, await doneInfos(wc, rev, s));
}

const opOf = (c: { message: string }) =>
  migrateOp(parseCommitMessage(c.message).trailers.get(TRAILER_OP) ?? []);

/**
 * Wo die Umstellung nach der Push-Runde steht. Gesucht wird zwischen dem Parent von `written` (dem
 * Stand, auf den geschrieben wurde) und HEAD: `landed` ist der jüngste Commit mit genau unserer
 * Operation — `written` selbst oder sein Neubau beim Replay. Fehlt er, hat das Replay sie
 * beiseitegelegt; `other` nennt dann einen fremden Umstellungs-Commit, falls jemand anderes das
 * Backlog inzwischen umgestellt hat.
 */
async function landedMigration(
  wc: string,
  written: string,
): Promise<{ landed?: string; other?: string }> {
  const base = await resolveCommit(wc, `${written}^`);
  const [own] = await listCommits(wc, { from: base, to: written });
  const ours = own === undefined ? undefined : opOf(own);
  const head = await resolveCommit(wc, 'HEAD');
  const migrations = (await listCommits(wc, { from: base, to: head })).filter(
    (c) => opOf(c) !== undefined,
  );
  const landed = migrations.findLast((c) => sameValue(opOf(c), ours))?.sha;
  if (landed !== undefined) return { landed };
  const other = migrations.at(-1)?.sha;
  return other === undefined ? {} : { other };
}

/** Die Gründe, aus denen das Replay die Umstellung in die Konfliktablage gelegt hat. */
async function setAsideReasons(wc: string, ids: readonly string[]): Promise<string> {
  const entries = (await listConflicts(wc)).filter((e) => ids.includes(e.id));
  const entry = entries.find((e) => e.units[0]?.ops.some((op) => op.op === 'backlog.migrate'));
  return entry?.reason.message ?? '';
}

const admin = (s: BacklogSnapshot, handle: string): boolean =>
  isAdmin(s.config, handle, s.users.get(handle)?.data);

export async function migrateBacklog(
  ctx: ResolvedContext,
  opts: { dryRun: boolean },
  deps: ClaimDeps = {},
): Promise<MigrationReport> {
  const { handle } = requireWriter(ctx);
  const { root: wc, notices } = await ensureWorkingCopy(ctx);
  const head = await resolveCommit(wc, 'HEAD');
  const atHead = await loadSnapshotFrom(await gitTreeSource(wc, head), `Commit ${head}`);
  if (opts.dryRun) {
    return report(await planAt(wc, head, atHead), {
      dry_run: true,
      commit: undefined,
      warnings: admin(atHead, handle) ? notices : [...notices, m.dryRunNeedsAdmin(handle)],
    });
  }
  // Vor jeder Sync-Runde: Ein Nicht-Admin soll nichts anstoßen, was er nicht abschließen darf.
  if (!admin(atHead, handle)) throw violation('policy', m.adminsOnly(handle));

  const planned: { plan?: MigrationPlan } = {};
  const write = async () => {
    const r = await executeWrite(
      ctx,
      {
        kind: 'derive',
        // Unter dem Write-Lock auf dem frischen Stand: Plan und Historie gehören zu HEAD.
        derive: async (s) => {
          planned.plan = await planAt(wc, await resolveCommit(wc, 'HEAD'), s);
          return planned.plan.op;
        },
      },
      deps,
    );
    return { commit: r.commit, plan: planned.plan as MigrationPlan, warnings: r.verifyNotices };
  };

  const config = await requireHeadConfig(wc);
  if ((await syncRemote(wc, config.sync.remote)) === undefined) {
    const w = await write();
    return report(w.plan, {
      dry_run: false,
      commit: w.commit,
      warnings: [...notices, ...w.warnings],
    });
  }
  // Reihenfolge der Locks wie beim Claim: `sync.lock`, darin kurz der Write-Lock.
  try {
    return await withFileLock(
      await syncFile(wc, 'sync.lock'),
      async () => {
        const warnings = [...notices, ...(await syncHeld(ctx, deps)).notices];
        const w = await write();
        warnings.push(...w.warnings);
        if (w.commit === undefined) {
          return report(w.plan, { dry_run: false, commit: undefined, warnings });
        }
        const round = await syncHeld(ctx, deps);
        warnings.push(...round.notices);
        // Die Push-Runde kann die Umstellung neu gebaut oder in die Konfliktablage gelegt haben.
        const { landed, other } = await landedMigration(wc, w.commit);
        if (landed === undefined) {
          const message =
            other === undefined
              ? m.migrationSetAside(await setAsideReasons(wc, round.conflicts))
              : m.migratedElsewhere(shortSha(other));
          throw new BackeError('conflict', message, {
            hint: m.migrateAgainHint,
            details: {
              ...report(w.plan, { dry_run: false, commit: undefined, warnings }),
              migrated: [],
              conflicts: round.conflicts,
            },
          });
        }
        if (round.conflicts.length > 0) {
          warnings.push(m.conflictsAfterPush(round.conflicts.join(', ')));
        }
        return report(w.plan, {
          dry_run: false,
          commit: landed,
          warnings,
          ...(round.pushed === undefined ? {} : { pushed: round.pushed }),
        });
      },
      foregroundLock(deps.lock),
    );
  } finally {
    // Ein Hintergrund-Lauf, der währenddessen nur `sync.dirty` setzen konnte, startet jetzt.
    await scheduleDeferred(ctx, wc, deps);
  }
}
