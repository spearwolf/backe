import { catalog } from '../../i18n/catalog.ts';

export const m = catalog({
  en: {
    newerSchema: (found: number, supported: number) =>
      `state.db has schema version ${found}, but this backe only knows version ${supported}`,
    newerSchemaHint: (version: string) =>
      `Upgrade backe (running ${version}) to the version that wrote this database; the file was left untouched`,
    badVersion: (value: string) => `state.db holds an unusable schema_version: ${value}`,
    badVersionHint: 'Move state.db away to let the Backstube build a fresh one',
  },
  de: {
    newerSchema: (found: number, supported: number) =>
      `state.db hat Schema-Version ${found}, dieses backe kennt aber nur Version ${supported}`,
    newerSchemaHint: (version: string) =>
      `backe (läuft in ${version}) auf die Version aktualisieren, die diese Datenbank geschrieben hat; die Datei blieb unverändert`,
    badVersion: (value: string) => `state.db enthält eine unbrauchbare schema_version: ${value}`,
    badVersionHint: 'state.db beiseite legen, dann baut die Backstube eine neue auf',
  },
});
