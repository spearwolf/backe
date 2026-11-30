import { catalog } from '../../i18n/catalog.ts';

export const m = catalog({
  en: {
    pushFailed: (remote: string, target: string, firstLine: string) =>
      `Publishing to ${remote}/${target} failed: ${firstLine}`,
    updateRefFailed: (target: string, firstLine: string) =>
      `Updating ${target} failed: ${firstLine}`,
    noConflictPaths: (command: string) => `${command} failed without conflicting files`,
  },
  de: {
    pushFailed: (remote: string, target: string, firstLine: string) =>
      `Veröffentlichen nach ${remote}/${target} fehlgeschlagen: ${firstLine}`,
    updateRefFailed: (target: string, firstLine: string) =>
      `Aktualisieren von ${target} fehlgeschlagen: ${firstLine}`,
    noConflictPaths: (command: string) => `${command} scheiterte ohne Konfliktdateien`,
  },
});
