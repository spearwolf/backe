import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    syntax: (file: string, line: number, code: string) => `${file}:${line}: ${code}`,
    editNotApplied: (file: string) => `Edit to ${file} could not be applied; file unchanged`,
    githubPr: (file: string) =>
      `${file}: merge.via "github-pr" is not available yet (backstube.md §2.6.5)`,
    githubPrHint: 'Set merge.via to "git" or remove it',
  },
  de: {
    syntax: (file: string, line: number, code: string) => `${file}:${line}: ${code}`,
    editNotApplied: (file: string) =>
      `Edit an ${file} konnte nicht angewendet werden; Datei unverändert`,
    githubPr: (file: string) =>
      `${file}: merge.via "github-pr" gibt es noch nicht (backstube.md §2.6.5)`,
    githubPrHint: 'merge.via auf "git" setzen oder weglassen',
  },
});
