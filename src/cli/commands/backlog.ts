/** `backe backlog list | use | clone | import | remove | show | migrate` (backe.md §2.14, repos.md §2.2, rueckfragen.md §2.11.6). */
import type { Command } from 'commander';
import { listBacklogs, useBacklog } from '../../context/registry.ts';
import { BackeError } from '../../core/errors.ts';
import { shortSha } from '../../core/ids.ts';
import { importBacklog } from '../../services/backlog-import.ts';
import { type MigrationReport, migrateBacklog } from '../../services/backlog-migrate.ts';
import {
  cloneBacklog,
  removeBacklog,
  showBacklog,
  type WorkingCopyInfo,
} from '../../services/working-copy.ts';
import { absPath, action, type CommandEnv, emit, type Runtime, subcommand } from '../options.ts';
import { columns, lines, paint, renderHints, safeText } from '../output.ts';
import { m } from './backlog.messages.ts';

/** Lokale Pfade (`./…`, `../…`, `~/…`) werden expandiert; URLs bleiben, wie sie sind. */
const PATH_LIKE = /^(?:\.\.?(?:\/|$)|~(?:\/|$))/;

/** Hinweise eines Clones (etwa Verify-Gründe im Modus `warn`) im Text-Modus nach stderr. */
function hints(env: CommandEnv, notices: readonly string[]): void {
  if (env.format !== 'json' && notices.length > 0) env.io.stderr(renderHints(notices));
}

/** `working copy: <pfad> (Anker <sha7>|fehlt)`. */
function workingCopyLine(wc: WorkingCopyInfo): string {
  const state = wc.exists
    ? m.anchor(wc.anchor === undefined ? '-' : shortSha(wc.anchor))
    : m.missing;
  return m.workingCopyLine(wc.path, state);
}

/** Bericht der Umstellung: Commit, umgestellte Issues, je nicht umstellbarem Issue der Grund. */
function migrationText(r: MigrationReport): string {
  const out = [r.dry_run ? m.wouldMigrate(r.migrated.length) : m.migrated(r.migrated.length)];
  if (r.migrated.length > 0) out.push(`  ${r.migrated.join(' ')}`);
  for (const s of r.skipped) out.push(m.skipped(s.id, m.skipReason(s.reason)));
  if (r.dropped_chosen.length > 0) out.push(m.droppedChosen(r.dropped_chosen.join(' ')));
  if (r.commit !== undefined) out.push(m.commitLine(shortSha(r.commit)));
  return safeText(lines(out));
}

export function backlogCommands(program: Command, rt: Runtime): void {
  const backlog = subcommand(program, 'backlog', m.description);

  subcommand(backlog, 'list', m.listDescription).action(
    action(rt, async (env) => {
      const entries = listBacklogs(env.userConfig);
      if (env.format === 'json') return emit(env, entries, () => '');
      if (entries.length === 0) {
        env.io.stderr(renderHints([m.noBacklogYet]));
        return;
      }
      // `* ` vor dem aktuellen, zwei Leerzeichen vor den anderen; dann Name und Remote.
      const rows = columns(entries.map((e) => [e.name, e.remote ?? ''])).map((row, i) =>
        entries[i]?.current ? paint(env.color, 'bold', `* ${row}`) : `  ${row}`,
      );
      env.out(lines(rows));
    }),
  );

  subcommand(backlog, 'use <name>', m.useDescription).action(
    action(rt, async (env, name: string) => {
      await useBacklog(env.homes, name);
      emit(env, { current: name }, () => safeText(`${m.current(name)}\n`));
    }),
  );

  subcommand(backlog, 'clone <url>', m.cloneDescription)
    .option('--name <name>', m.nameOption)
    .action(
      action(rt, async (env, url: string, opts: { name?: string }) => {
        const r = await cloneBacklog({
          homes: env.homes,
          env: env.io.env,
          url: PATH_LIKE.test(url) ? absPath(url, env.io) : url,
          ...(opts.name === undefined ? {} : { name: opts.name }),
        });
        emit(env, r, () => safeText(`${r.root}\n`));
        hints(env, r.notices);
      }),
    );

  subcommand(backlog, 'import <path>', m.importDescription).action(
    action(
      rt,
      async (env, path: string) => {
        const r = await importBacklog({
          homes: env.homes,
          env: env.io.env,
          path: absPath(path, env.io),
        });
        emit(env, r, () => safeText(`${r.root}\n`));
      },
      { lenientConfig: true },
    ),
  );

  subcommand(backlog, 'remove <name>', m.removeDescription)
    .option('--purge', m.purgeOption)
    .option('--force', m.forceOption)
    .action(
      action(rt, async (env, name: string, opts: { purge?: boolean; force?: boolean }) => {
        if (opts.force === true && opts.purge !== true) {
          throw new BackeError('usage', m.forceNeedsPurge);
        }
        const { purged } = await removeBacklog({
          homes: env.homes,
          name,
          purge: opts.purge === true,
          force: opts.force === true,
        });
        emit(env, { removed: name, purged }, () =>
          safeText(lines([m.removed(name), ...(purged === undefined ? [] : [m.purged(purged)])])),
        );
      }),
    );

  // Kein `write`: Die Umstellung synct selbst wie ein Claim (rueckfragen.md §2.11.6).
  subcommand(backlog, 'migrate', m.migrateDescription)
    .option('--dry-run', m.dryRunOption)
    .action(
      action(rt, async (env, opts: { dryRun?: boolean }) => {
        const r = await migrateBacklog(await env.context(), { dryRun: opts.dryRun === true });
        emit(env, r, () => migrationText(r));
        hints(env, r.warnings);
      }),
    );

  subcommand(backlog, 'show [name]', m.showDescription).action(
    action(rt, async (env, given: string | undefined) => {
      const name = given ?? (await env.context()).backlog.value;
      const r = await showBacklog(env.homes, env.userConfig, name);
      // JSON mit snake_case-Keys (`working_copy`).
      emit(env, { entry: r.entry, working_copy: r.workingCopy }, () => {
        const { entry, workingCopy } = r;
        const out = [`name: ${entry.name}`];
        if (entry.remote !== undefined) out.push(`remote: ${entry.remote}`);
        if (entry.user !== undefined) out.push(`user: ${entry.user}`);
        out.push(m.currentFlag(entry.current), workingCopyLine(workingCopy));
        return safeText(lines(out));
      });
    }),
  );
}
