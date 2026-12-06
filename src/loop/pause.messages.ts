import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    noConfig: (backlog: string) => `The Backstube is not set up for backlog ${backlog}`,
    noConfigHint: 'Set it up with `backe loop init`',
    unknownRepo: (repo: string) => `The Backstube does not know project repo ${repo}`,
    knownRepos: (repos: string) => `Project repos in the loop config: ${repos}`,
  },
  de: {
    noConfig: (backlog: string) =>
      `Die Backstube ist für den Backlog ${backlog} nicht eingerichtet`,
    noConfigHint: 'Mit `backe loop init` einrichten',
    unknownRepo: (repo: string) => `Die Backstube kennt das Project-Repo ${repo} nicht`,
    knownRepos: (repos: string) => `Project-Repos in der Loop-Config: ${repos}`,
  },
});
