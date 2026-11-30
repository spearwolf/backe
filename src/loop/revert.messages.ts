import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    noConfig: (backlog: string) => `The Backstube is not set up for backlog ${backlog}`,
    noConfigHint: 'Set it up with `backe loop init`',
    issueNotFound: (id: string) => `Issue ${id} not found`,
    notDone: (id: string, state: string) =>
      `Issue ${id} is ${state}, not done; only a merged issue can be reverted`,
    noRepo: (id: string) => `Issue ${id} has no repository`,
    noVerify: (repo: string) =>
      `Repository ${repo} has no verify commands in the loop config; the merge queue cannot revert there`,
    noTarget: (repo: string) => `Repository ${repo} has no default_ref; there is no target branch`,
    noSquash: (id: string, repo: string, ref: string) =>
      `No commit of issue ${id} found on ${ref} of repository ${repo} (neither in repos nor by its Backe-Issue trailer)`,
  },
  de: {
    noConfig: (backlog: string) =>
      `Die Backstube ist für den Backlog ${backlog} nicht eingerichtet`,
    noConfigHint: 'Mit `backe loop init` einrichten',
    issueNotFound: (id: string) => `Issue ${id} nicht gefunden`,
    notDone: (id: string, state: string) =>
      `Issue ${id} steht auf ${state}, nicht auf done; rückgängig machen lässt sich nur ein gemergtes Issue`,
    noRepo: (id: string) => `Issue ${id} hat kein Repo`,
    noVerify: (repo: string) =>
      `Das Repo ${repo} hat keine verify-Kommandos in der Loop-Config; die Merge-Queue kann dort nichts rückgängig machen`,
    noTarget: (repo: string) =>
      `Das Repo ${repo} hat keinen default_ref und damit keinen Ziel-Branch`,
    noSquash: (id: string, repo: string, ref: string) =>
      `Kein Commit des Issues ${id} auf ${ref} im Repo ${repo} gefunden (weder in repos noch über seinen Trailer Backe-Issue)`,
  },
});
