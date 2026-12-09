import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    noConfigNoTerminal: (path: string) =>
      `The Backstube is not set up for this backlog (${path} is missing); only a terminal with text output sets it up`,
    noConfigHint: 'Set it up in a terminal with `backe loop init`',
    identitiesMissing: (roles: string) =>
      `The Backstube has no identity here for ${roles}; only a terminal with text output sets it up`,
    notSetUp: (path: string) =>
      `The Backstube is not set up for this backlog (${path} is missing); \`backe loop run\` sets nothing up`,
    unknownWorkflow: (name: string, known: string) =>
      `Unknown workflow ${name}; known workflows: ${known}`,
    unknownWorkflowHint: 'Pass one of the known workflows with `--workflow`',
    orderPlacedHint:
      'The order is placed: the instance that is starting picks it up, otherwise the next `backe loop start` or `backe loop run`; `backe loop status` shows the instance',
    formatTooOld: (version: number, needed: number) =>
      `The Backstube needs backlog format ${needed}, this backlog has format ${version}: it asks its questions as decisions`,
    migrateHint: 'backe backlog migrate',
  },
  de: {
    noConfigNoTerminal: (path: string) =>
      `Die Backstube ist für diesen Backlog nicht eingerichtet (${path} fehlt); eingerichtet wird nur in einem Terminal mit Textausgabe`,
    noConfigHint: 'In einem Terminal mit `backe loop init` einrichten',
    identitiesMissing: (roles: string) =>
      `Der Backstube fehlt hier die Identität für ${roles}; eingerichtet wird nur in einem Terminal mit Textausgabe`,
    notSetUp: (path: string) =>
      `Die Backstube ist für diesen Backlog nicht eingerichtet (${path} fehlt); \`backe loop run\` richtet nichts ein`,
    unknownWorkflow: (name: string, known: string) =>
      `Unbekannter Workflow ${name}; bekannt sind: ${known}`,
    unknownWorkflowHint: 'Mit `--workflow` einen der bekannten Workflows angeben',
    orderPlacedHint:
      'Der Auftrag ist erteilt: Die startende Instanz greift ihn auf, sonst der nächste `backe loop start` oder `backe loop run`; `backe loop status` zeigt die Instanz',
    formatTooOld: (version: number, needed: number) =>
      `Die Backstube braucht Backlog-Format ${needed}, dieses Backlog hat Format ${version}: Sie stellt ihre Fragen als Entscheidungen`,
    migrateHint: 'backe backlog migrate',
  },
});
