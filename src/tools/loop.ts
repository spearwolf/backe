/**
 * Tools der Backstube nur für `backe ui` (ui.md §2.3.2): `loop_pause` und `loop_resume` rufen
 * `setPaused`, dieselbe Funktion wie `backe loop pause|resume`. Das Ergebnis ist `{paused}` ohne
 * `commit`, denn der Pause-Zustand liegt in der Datenbank der Backstube, nicht im Backlog; darum
 * laufen sie als `outside` neben der Warteschlange der Backlog-Writes und warten nie hinter ihnen
 * (Notbremse, ui.md §2.18). Die Engine lädt nur per `await import()`, damit das SQLite-Modul aus
 * `cli.js` draußen bleibt.
 */
import { z } from 'zod';
import { type ToolDef, tool } from './define.ts';

const UI_ONLY = ['ui'] as const;

function pauseTool(
  name: 'loop_pause' | 'loop_resume',
  pause: boolean,
  description: string,
): ToolDef {
  return tool({
    name,
    description,
    input: z.strictObject({ repo: z.string().optional() }),
    kind: 'outside',
    surfaces: UI_ONLY,
    run: async (ctx, a) => {
      const { setPaused } = await import('../loop/index.ts');
      return setPaused({
        homes: ctx.homes,
        backlog: ctx.backlog.value,
        pause,
        ...(a.repo === undefined ? {} : { repo: a.repo }),
      });
    },
  });
}

export const LOOP_TOOLS: readonly ToolDef[] = [
  pauseTool(
    'loop_pause',
    true,
    'Pause the Backstube dispatch and all merge queues, or only one project repo (like backe loop pause)',
  ),
  pauseTool(
    'loop_resume',
    false,
    'Resume the Backstube dispatch and merge queues, or only one project repo (like backe loop resume)',
  ),
];
