import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    noRuntime: (harness: string) => `No runtime available for harness '${harness}'`,
    spawnFailed: (run: string, reason: string) => `Session ${run} could not be started: ${reason}`,
  },
  de: {
    noRuntime: (harness: string) => `Für den Harness »${harness}« ist keine Runtime verfügbar`,
    spawnFailed: (run: string, reason: string) =>
      `Session ${run} konnte nicht gestartet werden: ${reason}`,
  },
});
