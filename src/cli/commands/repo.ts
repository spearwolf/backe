/** `backe repo add | list | rm | check | where | scan` (repos.md §2.7; `check` backe.md §2.11). */
import type { Command } from 'commander';
import { checkRepoResult, type RepoCheck, repoCheckExit } from '../../services/repo-check.ts';
import { locateRepo, type ScanEntry, scanRepos } from '../../services/repo-local.ts';
import { addRepoAt, listRepos, type RepoAddResult, removeRepo } from '../../services/repos.ts';
import { repoAddJson, repoCheckJson, repoLocateJson } from '../../services/views.ts';
import {
  absPath,
  action,
  bodyArg,
  emit,
  emitNotices,
  emitOutcome,
  type Runtime,
  subcommand,
  syncOption,
} from '../options.ts';
import { columns, lines, safeText } from '../output.ts';
import { m } from './repo.messages.ts';

type AddOpts = {
  name?: string;
  url?: string;
  ref?: string;
  description?: string;
  force?: boolean;
};

export function repoCommands(program: Command, rt: Runtime): void {
  const repo = subcommand(program, 'repo', m.description);
  repo.addHelpText('after', () => m.guide);

  subcommand(repo, 'add [path]', m.addDescription)
    .option('--name <name>', m.nameOption)
    .option('--url <url>', m.urlOption)
    .option('--ref <ref>', m.refOption)
    .option('-d, --description <md|->', m.descriptionOption)
    .option('--force', m.rebindOption)
    .action(
      action(
        rt,
        async (env, path: string | undefined, opts: AddOpts) => {
          const body = await bodyArg(env, opts);
          const r = await addRepoAt(await env.context(), {
            path: absPath(path ?? '.', env.io),
            ...(opts.name === undefined ? {} : { name: opts.name }),
            ...(opts.url === undefined ? {} : { url: opts.url }),
            ...(opts.ref === undefined ? {} : { defaultRef: opts.ref }),
            ...(body === undefined ? {} : { body }),
            ...(opts.force === true ? { force: true } : {}),
          });
          emit(env, repoAddJson(r), () => `${addLine(r)}\n`);
          emitNotices(env, r.notices ?? [], r.warnings ?? []);
          env.committed(r.commit ?? undefined);
        },
        { write: true },
      ),
    );

  syncOption(subcommand(repo, 'list', m.listDescription)).action(
    action(
      rt,
      async (env) => {
        const rows = await listRepos(await env.context());
        // JSON mit den Feldnamen der Repo-Datei (`default_ref`).
        const out = rows.map(({ defaultRef, ...r }) => ({
          name: r.name,
          path: r.path,
          url: r.url,
          canonical: r.canonical,
          default_ref: defaultRef,
          issues: r.issues,
        }));
        emit(env, out, () =>
          lines(
            columns(
              rows.map((r) => [
                r.name,
                r.path ?? '-',
                r.url ?? '-',
                r.defaultRef ?? '-',
                String(r.issues),
              ]),
            ),
          ),
        );
      },
      { read: true },
    ),
  );

  subcommand(repo, 'rm <name>', m.rmDescription).action(
    action(
      rt,
      async (env, name: string) => {
        emitOutcome(env, await removeRepo(await env.context(), name), 'other');
      },
      { write: true },
    ),
  );

  subcommand(repo, 'check [name...]', m.checkDescription)
    .option('--remote', m.remoteOption)
    .option('--fresh', m.freshOption)
    .action(
      action(rt, async (env, names: string[], opts: { remote?: boolean; fresh?: boolean }) => {
        const { repos: checks, notices } = await checkRepoResult(await env.context(), {
          names,
          ...(opts.remote === true ? { remote: true } : {}),
          ...(opts.fresh === true ? { fresh: true } : {}),
        });
        emit(env, repoCheckJson({ repos: checks, notices }), () =>
          lines(checks.flatMap(checkLines)),
        );
        emitNotices(env, notices);
        const failure = repoCheckExit(checks);
        if (failure !== undefined) throw failure;
      }),
    );

  subcommand(repo, 'where <name>', m.whereDescription).action(
    action(rt, async (env, name: string) => {
      const r = await locateRepo(await env.context(), name);
      emit(env, repoLocateJson(r), () => `${safeText(r.path)}\n`);
    }),
  );

  subcommand(repo, m.scanCommand, m.scanDescription)
    .option('--force', m.forceOption)
    .option('--dry-run', m.dryRunOption)
    .action(
      action(rt, async (env, dir: string, opts: { force?: boolean; dryRun?: boolean }) => {
        const entries = await scanRepos(await env.context(), absPath(dir, env.io), {
          ...(opts.force === true ? { force: true } : {}),
          ...(opts.dryRun === true ? { dryRun: true } : {}),
        });
        emit(
          env,
          {
            entries: entries.map(({ name, path, status, previous, other }) => ({
              name,
              path,
              status,
              previous,
              other,
            })),
          },
          () => lines(entries.map((e) => safeText(scanLine(e)))),
        );
      }),
    );
}

/** `repo add webapp  /pfad`; außer bei `added` mit dem Stand davor (`unverändert: …`). */
function addLine(r: RepoAddResult): string {
  const text = `repo add ${r.name}${r.path === undefined ? '' : `  ${r.path}`}`;
  return safeText(r.status === 'added' ? text : `${m.addStatus(r.status)}: ${text}`);
}

function scanLine(e: ScanEntry): string {
  const status =
    e.status === 'taken'
      ? m.scanTaken(e.other as string)
      : e.status === 'differs'
        ? `${m.scanStatus('differs')} (${e.previous})`
        : m.scanStatus(e.status);
  return `${e.name}  ${e.path}  ${status}`;
}

function checkLines(c: RepoCheck): string[] {
  const state = c.findings.some((f) => f.level === 'error')
    ? m.stateError
    : c.findings.some((f) => f.level === 'warning')
      ? m.stateWarning
      : 'ok';
  const out = [`${c.name}  ${state}  ${c.url ?? '-'}`];
  for (const f of c.findings) out.push(`  ${f.level}: ${f.message}`);
  if (c.github !== undefined) {
    out.push(`  github: ${c.github.visibility}${c.github.archived ? m.archived : ''}`);
  }
  if (c.cached !== undefined) out.push(`  ${m.cachedFrom(c.cached)}`);
  return out.map(safeText);
}
