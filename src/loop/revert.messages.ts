import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    noConfig: (backlog: string) => `The Backstube is not set up for backlog ${backlog}`,
    noConfigHint: 'Set it up with `backe loop init`',
    issueNotFound: (id: string) => `Issue ${id} not found`,
    notDone: (id: string, state: string) =>
      `Issue ${id} is ${state}, not done; only a merged issue can be reverted`,
    noRepo: (id: string) => `Issue ${id} has no project repo`,
    noVerify: (repo: string) =>
      `Project repo ${repo} has no verify commands in the loop config; the merge queue cannot revert there`,
    noTarget: (repo: string) =>
      `Project repo ${repo} has no default_ref; there is no target branch`,
    noSquash: (id: string, repo: string, ref: string) =>
      `No commit of issue ${id} found on ${ref} of project repo ${repo} (neither in »repos« nor by its Backe-Issue trailer)`,
    notSquash: (strategy: string) =>
      `merge.strategy is ${strategy}; backe loop revert only reverts issues merged with squash`,
    notSquashHint: 'Revert the commits of the issue by hand',
    notSingleCommit: (id: string, sha: string, detail: string) =>
      `Commit ${sha} of issue ${id} is not a single change (${detail}); only squash merges are revertable`,
    notSingleCommitHint: 'Revert the merge by hand',
    dependentBlocked: (dep: string, reason: string) =>
      `The done dependent ${dep} cannot be reverted: ${reason}`,
    dependentBlockedHint: (dep: string) =>
      `Remove the dependency from depends_on of ${dep} (\`backe issue update ${dep} --rm-dep <id>\`) or revert ${dep} by hand`,
  },
  de: {
    noConfig: (backlog: string) =>
      `Die Backstube ist für den Backlog ${backlog} nicht eingerichtet`,
    noConfigHint: 'Mit `backe loop init` einrichten',
    issueNotFound: (id: string) => `Issue ${id} nicht gefunden`,
    notDone: (id: string, state: string) =>
      `Issue ${id} steht auf ${state}, nicht auf done; rückgängig machen lässt sich nur ein gemergtes Issue`,
    noRepo: (id: string) => `Issue ${id} hat kein Project-Repo`,
    noVerify: (repo: string) =>
      `Das Project-Repo ${repo} hat keine verify-Kommandos in der Loop-Config; die Merge-Queue kann dort nichts rückgängig machen`,
    noTarget: (repo: string) =>
      `Das Project-Repo ${repo} hat keinen default_ref und damit keinen Ziel-Branch`,
    noSquash: (id: string, repo: string, ref: string) =>
      `Kein Commit des Issues ${id} auf ${ref} im Project-Repo ${repo} gefunden (weder in »repos« noch über seinen Trailer Backe-Issue)`,
    notSquash: (strategy: string) =>
      `merge.strategy ist ${strategy}; backe loop revert macht nur mit squash gemergte Issues rückgängig`,
    notSquashHint: 'Die Commits des Issues von Hand rückgängig machen',
    notSingleCommit: (id: string, sha: string, detail: string) =>
      `Commit ${sha} des Issues ${id} ist keine einzelne Änderung (${detail}); rückgängig machen lassen sich nur Squash-Merges`,
    notSingleCommitHint: 'Den Merge von Hand rückgängig machen',
    dependentBlocked: (dep: string, reason: string) =>
      `Das erledigte abhängige Issue ${dep} lässt sich nicht rückgängig machen: ${reason}`,
    dependentBlockedHint: (dep: string) =>
      `Die Abhängigkeit aus depends_on von ${dep} entfernen (\`backe issue update ${dep} --rm-dep <id>\`) oder ${dep} von Hand rückgängig machen`,
  },
});
