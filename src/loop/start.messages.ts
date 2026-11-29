import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    noConfigNoTerminal: (path: string) =>
      `The Backstube is not set up for this backlog (${path} is missing), and without a terminal nothing is set up`,
    noConfigHint: 'Set it up in a terminal with `backe loop init`',
    notSetUp: (path: string) =>
      `The Backstube is not set up for this backlog (${path} is missing); \`backe loop run\` sets nothing up`,
    unknownWorkflow: (name: string, known: string) =>
      `Unknown workflow ${name}; known workflows: ${known}`,
    unknownWorkflowHint: 'Pass one of the known workflows with `--workflow`',
    obstaclesNoTerminal: (n: number) =>
      `Issues that would go on hold: ${n}; without a terminal there is nobody to confirm`,
    obstaclesNoTerminalHint: 'Pass `-y` to place the order anyway, or `--dry-run` to only look',
    confirmObstacles: (n: number) => `Issues that would go on hold: ${n}. Place the order anyway?`,
  },
  de: {
    noConfigNoTerminal: (path: string) =>
      `Die Backstube ist für diesen Backlog nicht eingerichtet (${path} fehlt), und ohne Terminal richtet nichts ein`,
    noConfigHint: 'In einem Terminal mit `backe loop init` einrichten',
    notSetUp: (path: string) =>
      `Die Backstube ist für diesen Backlog nicht eingerichtet (${path} fehlt); \`backe loop run\` richtet nichts ein`,
    unknownWorkflow: (name: string, known: string) =>
      `Unbekannter Workflow ${name}; bekannt sind: ${known}`,
    unknownWorkflowHint: 'Mit `--workflow` einen der bekannten Workflows angeben',
    obstaclesNoTerminal: (n: number) =>
      `Issues, die auf on_hold gingen: ${n}; ohne Terminal kann niemand bestätigen`,
    obstaclesNoTerminalHint:
      'Mit `-y` den Auftrag trotzdem annehmen, mit `--dry-run` nur die Vorschau zeigen',
    confirmObstacles: (n: number) =>
      `Issues, die auf on_hold gingen: ${n}. Den Auftrag trotzdem annehmen?`,
  },
});
