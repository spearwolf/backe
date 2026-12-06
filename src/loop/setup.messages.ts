import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    identityCreated: (role: string, operator: string) =>
      `Created agent ${role} with operator ${operator}`,
    identityExists: (role: string) => `${role} is already set up on this host`,
    roleWithoutIdentity: (role: string) =>
      `${role} is a user of the backlog but has no identity on this host`,
    roleWithoutIdentityHint: (backlog: string, role: string) =>
      `Copy the key of ${role} from the host that created it and add identities.${backlog}.${role}.key to the user config; then run backe loop init again`,
    identityWithoutUser: (role: string) =>
      `${role} has an identity on this host but is no user of the backlog`,
    identityWithoutUserHint: (backlog: string, role: string, human: string) =>
      `Remove identities.${backlog}.${role} from the user config (backe config edit), or add the user with backe user add ${role} --agent --operator ${human} --key <the .pub file of its key>; then run backe loop init again`,
    propsDeclared: (n: number) => `Declared ${n} backstube properties`,
    propsPresent: 'All backstube properties are already declared',
    propsNotAdmin: (handle: string, n: number, admins: string) =>
      `${n} backstube properties stay undeclared: ${handle} is not an admin; undeclared properties stay free. An admin (${admins}) adds ${handle} to admins in .backe/backlog.jsonc (or declares the properties there by hand); then run backe loop init again`,
    propsDiffer: (keys: string) =>
      `Declared differently in .backe/backlog.jsonc, stays as it is: ${keys}`,
    repoDetected: (repo: string, verify: string) => `${repo}: verify ${verify}`,
    repoNoVerify: (repo: string) =>
      `${repo}: no verify; auto-merge needs one, add repos.${repo}.verify to the config`,
    repoNotLocal: (repo: string, reason: string) =>
      `${repo} gets no entry: ${reason}; backe repo scan <directory> finds local clones`,
    repoRegistered: (repo: string, url: string, ref: string | undefined) =>
      ref === undefined
        ? `${repo}: registered ${url} in the backlog, without default_ref`
        : `${repo}: registered ${url} in the backlog, default_ref ${ref}`,
    repoLocated: (repo: string, path: string) => `${repo}: local path ${path}`,
    noRepos: 'No repos needed',
    harnessFound: (command: string) => `ACP adapter found on PATH: ${command}`,
    harnessGiven: (command: string) => `ACP adapter: ${command}`,
    harnessEmpty: 'No command for the ACP adapter given',
    harnessEmptyHint: 'The setup needs the command that starts the ACP adapter of Claude Code',
    skillsNoDir: (harness: string) =>
      `No skill directory known for ${harness}; set harnesses.${harness}.skills_dir in the config, then run backe loop doctor --fix`,
    skillsCurrent: (dir: string) => `The skills in ${dir} are up to date`,
    skillsDeclined: (names: string) =>
      `Not installed: ${names}; backe loop doctor --fix installs them later`,
    skillsInstalled: (names: string, dir: string) => `Installed ${names} into ${dir}`,
    triageFound: (harness: string, model: string) =>
      `Triage via ${harness} with the model ${model}`,
    triageNone: (harness: string) =>
      `opencode not found: the triage runs on ${harness}; for a harness of its own set triage_harness in the config`,
    notifyFound: (bin: string) => `Notifications via ${bin}`,
    notifyNone:
      'No desktop notifier found: backe loop status and backe ui show what needs you; for notifications set notify.command in the config',
    configWritten: (file: string) => `Wrote ${file}`,
    configUnchanged: (file: string) => `${file} stays as it is`,
  },
  de: {
    identityCreated: (role: string, operator: string) =>
      `Agent ${role} mit Operator ${operator} angelegt`,
    identityExists: (role: string) => `${role} ist auf diesem Host schon eingerichtet`,
    roleWithoutIdentity: (role: string) =>
      `${role} ist User des Backlogs, hat auf diesem Host aber keine Identität`,
    roleWithoutIdentityHint: (backlog: string, role: string) =>
      `Den Key von ${role} vom Host holen, der ihn angelegt hat, identities.${backlog}.${role}.key in der User-Config eintragen und backe loop init erneut ausführen`,
    identityWithoutUser: (role: string) =>
      `${role} hat auf diesem Host eine Identität, ist aber kein User des Backlogs`,
    identityWithoutUserHint: (backlog: string, role: string, human: string) =>
      `identities.${backlog}.${role} aus der User-Config entfernen (backe config edit) oder den User mit backe user add ${role} --agent --operator ${human} --key <die .pub-Datei seines Keys> anlegen; danach backe loop init erneut ausführen`,
    propsDeclared: (n: number) => `${n} backstube-Properties deklariert`,
    propsPresent: 'Alle backstube-Properties sind schon deklariert',
    propsNotAdmin: (handle: string, n: number, admins: string) =>
      `${n} backstube-Properties bleiben undeklariert: ${handle} ist kein Admin; nicht deklarierte Properties bleiben frei. Ein Admin (${admins}) nimmt ${handle} in .backe/backlog.jsonc unter admins auf (oder deklariert die Properties dort von Hand); danach backe loop init erneut ausführen`,
    propsDiffer: (keys: string) => `In .backe/backlog.jsonc anders deklariert, bleibt so: ${keys}`,
    repoDetected: (repo: string, verify: string) => `${repo}: verify ${verify}`,
    repoNoVerify: (repo: string) =>
      `${repo}: kein verify; Auto-Merge braucht eins, repos.${repo}.verify in der Config ergänzen`,
    repoNotLocal: (repo: string, reason: string) =>
      `${repo} bekommt keinen Eintrag: ${reason}; backe repo scan <verzeichnis> findet lokale Clones`,
    repoRegistered: (repo: string, url: string, ref: string | undefined) =>
      ref === undefined
        ? `${repo}: ${url} im Backlog registriert, ohne default_ref`
        : `${repo}: ${url} im Backlog registriert, default_ref ${ref}`,
    repoLocated: (repo: string, path: string) => `${repo}: lokaler Pfad ${path}`,
    noRepos: 'Keine Repos nötig',
    harnessFound: (command: string) => `ACP-Adapter auf dem PATH gefunden: ${command}`,
    harnessGiven: (command: string) => `ACP-Adapter: ${command}`,
    harnessEmpty: 'Kein Kommando für den ACP-Adapter angegeben',
    harnessEmptyHint:
      'Die Einrichtung braucht das Kommando, das den ACP-Adapter von Claude Code startet',
    skillsNoDir: (harness: string) =>
      `Kein Skill-Verzeichnis für ${harness} bekannt; harnesses.${harness}.skills_dir in der Config setzen, danach backe loop doctor --fix ausführen`,
    skillsCurrent: (dir: string) => `Die Skills in ${dir} sind aktuell`,
    skillsDeclined: (names: string) =>
      `Nicht installiert: ${names}; backe loop doctor --fix installiert sie später`,
    skillsInstalled: (names: string, dir: string) => `${names} nach ${dir} installiert`,
    triageFound: (harness: string, model: string) =>
      `Triage über ${harness} mit dem Modell ${model}`,
    triageNone: (harness: string) =>
      `opencode nicht gefunden: Die Triage läuft auf ${harness}; für einen eigenen Harness triage_harness in der Config setzen`,
    notifyFound: (bin: string) => `Meldungen über ${bin}`,
    notifyNone:
      'Kein Desktop-Notifier gefunden: backe loop status und backe ui zeigen, was dich braucht; für Meldungen notify.command in der Config setzen',
    configWritten: (file: string) => `${file} geschrieben`,
    configUnchanged: (file: string) => `${file} bleibt, wie sie ist`,
  },
});
