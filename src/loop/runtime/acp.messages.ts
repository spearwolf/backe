import { catalog } from '../../i18n/catalog.ts';

export const m = catalog({
  en: {
    noCommand: (harness: string) => `Harness »${harness}« has no command`,
    startFailed: (harness: string, command: string, reason: string) =>
      `Agent of harness »${harness}« could not be started (»${command}«): ${reason}`,
    modelNotOffered: (model: string, offered: string[]) =>
      `Model »${model}« of the phase is not offered by the harness (offered: ${offered.length === 0 ? 'none' : offered.join(', ')})`,
    askNotOffered: 'The session was started without elicitation and cannot ask questions',
  },
  de: {
    noCommand: (harness: string) => `Harness »${harness}« hat kein Kommando`,
    startFailed: (harness: string, command: string, reason: string) =>
      `Agent des Harness »${harness}« ließ sich nicht starten (»${command}«): ${reason}`,
    modelNotOffered: (model: string, offered: string[]) =>
      `Modell »${model}« der Phase bietet der Harness nicht an (angeboten: ${offered.length === 0 ? 'keins' : offered.join(', ')})`,
    askNotOffered: 'Die Session wurde ohne Elicitation gestartet und kann keine Rückfragen stellen',
  },
});
