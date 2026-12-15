/** `backe mcp` (backe.md §2.19): MCP-Server über stdio. */
import { type Command, Option } from 'commander';
import { setLocale } from '../../i18n/locale.ts';
import { runStdio } from '../../mcp/stdio.ts';
import { action, globalOpts, type Runtime, subcommand } from '../options.ts';
import { m } from './mcp.messages.ts';

type Opts = Record<string, unknown>;

export function mcpCommand(program: Command, rt: Runtime): void {
  subcommand(program, 'mcp', m.description)
    // `issue_delete` gibt es immer; das Flag bleibt, damit ältere `.mcp.json`-Einträge starten.
    .addOption(new Option('--allow-delete').hideHelp())
    .action((opts: Opts, cmd: Command) => {
      // Der MCP-Modus spricht immer Englisch (backe.md §2.18), auch in seinen Startfehlern.
      setLocale('en');
      // Der Server löst den Kontext je Tool-Aufruf neu auf und braucht dafür die rohen Flags,
      // nicht einen aufgelösten Kontext; `-B` und `--as` dürfen vor oder nach `mcp` stehen.
      const { backlog, as } = globalOpts(cmd);
      return action(
        rt,
        async (env) => {
          await runStdio(
            {
              cwd: env.io.cwd,
              env: env.io.env,
              flags: {
                ...(backlog === undefined ? {} : { backlog }),
                ...(as === undefined ? {} : { as }),
              },
            },
            { stdin: process.stdin, stdout: process.stdout, stderr: (s) => env.io.stderr(s) },
          );
        },
        { statusLine: () => false },
      )(opts, cmd);
    });
}
