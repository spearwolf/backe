import { catalog } from '../../i18n/catalog.ts';

export const m = catalog({
  en: {
    noCommand: (harness: string) => `Harness »${harness}« has no command`,
    startFailed: (harness: string, command: string, reason: string) =>
      `Agent of harness »${harness}« could not be started (»${command}«): ${reason}`,
  },
  de: {
    noCommand: (harness: string) => `Harness »${harness}« hat kein Kommando`,
    startFailed: (harness: string, command: string, reason: string) =>
      `Agent des Harness »${harness}« ließ sich nicht starten (»${command}«): ${reason}`,
  },
});
