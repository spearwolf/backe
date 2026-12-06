import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    canonicalUrlShared: (canonical: string, others: readonly string[]) =>
      `Canonical URL '${canonical}' also belongs to ${others.map((n) => `'${n}'`).join(', ')}`,
    invalidIssueRef: (key: string, path: string, ref: string) =>
      `Issue '${key}' (${path}): ref '${ref}' is invalid`,
    withUnregisteredRepo: (message: string, name: string) =>
      `${message}, project repo '${name}' is not registered`,
    githubNoUsableAnswer: 'GitHub returned no usable response',
    githubRequestFailed: (detail: string) => `GitHub request failed: ${detail}`,
    unreachable: (detail: string) => `unreachable: ${detail}`,
    repoArchived: 'Project repo is archived',
    staleCache: (cached: string) => ` (cache from ${cached}; --fresh checks again)`,
    looksLikeCommit: (label: string, ref: string) =>
      `${label} '${ref}' looks like a commit and cannot be checked via ls-remote`,
    missingOnRemote: (label: string, ref: string, stale: string) =>
      `${label} '${ref}' does not exist on the remote${stale}`,
    errorCount: (count: number) => `backe repo check: ${count} ${count === 1 ? 'error' : 'errors'}`,
    bindingUnreadable: (path: string, reason: string) =>
      `Binding ${path} could not be checked: ${reason}`,
    bindingNotRoot: (path: string) => `Binding ${path} is not the root of a git clone`,
    bindingNoAccess: (path: string, code: string) =>
      `Binding ${path} cannot be accessed (${code}); the project repo stays bound`,
    bindingMissing: (path: string) =>
      `Binding ${path} does not exist, so the project repo counts as unbound`,
    bindingWithoutEntry: (path: string, nick: string, backlog: string) =>
      `Binding ${path} belongs to no project repo '${nick}' in the backlog; backe config set backlogs.${backlog}.repos.${nick} --unset removes it`,
    skippedWithoutUrl: (name: string) => `Project repo '${name}' has no url; --remote skips it`,
  },
  de: {
    canonicalUrlShared: (canonical: string, others: readonly string[]) =>
      `Kanonische URL »${canonical}« gehört auch zu ${others.map((n) => `»${n}«`).join(', ')}`,
    invalidIssueRef: (key: string, path: string, ref: string) =>
      `Issue »${key}« (${path}): Ref »${ref}« ist ungültig`,
    withUnregisteredRepo: (message: string, name: string) =>
      `${message}, Project-Repo »${name}« ist nicht registriert`,
    githubNoUsableAnswer: 'GitHub lieferte keine auswertbare Antwort',
    githubRequestFailed: (detail: string) => `GitHub-Abfrage fehlgeschlagen: ${detail}`,
    unreachable: (detail: string) => `nicht erreichbar: ${detail}`,
    repoArchived: 'Project-Repo ist archiviert',
    staleCache: (cached: string) => ` (Cache vom ${cached}; --fresh prüft neu)`,
    looksLikeCommit: (label: string, ref: string) =>
      `${label} »${ref}« sieht wie ein Commit aus und ist per ls-remote nicht prüfbar`,
    missingOnRemote: (label: string, ref: string, stale: string) =>
      `${label} »${ref}« existiert im Remote nicht${stale}`,
    errorCount: (count: number) => `backe repo check: ${count} Fehler`,
    bindingUnreadable: (path: string, reason: string) =>
      `Bindung ${path} ließ sich nicht prüfen: ${reason}`,
    bindingNotRoot: (path: string) => `Bindung ${path} ist nicht die Wurzel eines Git-Clones`,
    bindingNoAccess: (path: string, code: string) =>
      `Auf Bindung ${path} besteht kein Zugriff (${code}); das Project-Repo bleibt gebunden`,
    bindingMissing: (path: string) =>
      `Bindung ${path} existiert nicht, das Project-Repo gilt als ungebunden`,
    bindingWithoutEntry: (path: string, nick: string, backlog: string) =>
      `Bindung ${path} gehört zu keinem Project-Repo »${nick}« im Backlog; backe config set backlogs.${backlog}.repos.${nick} --unset entfernt sie`,
    skippedWithoutUrl: (name: string) =>
      `Project-Repo »${name}« hat keine url; --remote überspringt es`,
  },
});
