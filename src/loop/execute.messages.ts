import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    noRuntime: (harness: string) => `No runtime available for harness '${harness}'`,
    spawnFailed: (run: string, reason: string) => `Session ${run} could not be started: ${reason}`,
    startNotPublished: (id: string, run: string) =>
      `The start props of run ${run} did not reach the remote for issue ${id}; no session was started`,
  },
  de: {
    noRuntime: (harness: string) => `Für den Harness »${harness}« ist keine Runtime verfügbar`,
    spawnFailed: (run: string, reason: string) =>
      `Session ${run} konnte nicht gestartet werden: ${reason}`,
    startNotPublished: (id: string, run: string) =>
      `Die Start-Props von Run ${run} sind für Issue ${id} nicht auf dem Remote angekommen; keine Session gestartet`,
  },
});
