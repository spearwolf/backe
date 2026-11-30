import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    fixNoTerminal: '--fix asks before it installs skills and needs a terminal for that',
    fixNoTerminalHint: 'Run backe loop doctor --fix in a terminal',
    fixWorktreesPending:
      '--fix does not repair merge worktrees yet; that comes with the merge queue',
    skillsOk: (n: number, dir: string) => `${n} skills in ${dir} match the package`,
    skillsMissing: (names: string, dir: string) => `missing in ${dir}: ${names}`,
    skillsOutdated: (names: string, dir: string) =>
      `differs from the package version in ${dir}: ${names}`,
    skillsInstalled: (names: string, dir: string) => `installed ${names} into ${dir}`,
    skillsNoDir: 'no skills_dir; the skills of the Backstube cannot be checked',
    skillsNoDirHint: (name: string) =>
      `Set harnesses.${name}.skills_dir to the user skill directory of the harness (Claude Code: ~/.claude/skills), then run backe loop doctor --fix`,
    configMissing: (file: string) => `${file} does not exist`,
    configMissingHint: 'backe loop init',
    configOk: (file: string) => file,
    identitiesOk: (n: number) => `${n} roles have an identity and a key file`,
    identityMissing: (role: string) => `${role} has no identity on this host`,
    identityMissingHint: (backlog: string, roles: string[]) =>
      `backe loop init, or add ${roles.map((r) => `identities.${backlog}.${r}.key`).join(', ')} to the user config`,
    keyFileMissing: (role: string, file: string) => `${role}: key file ${file} does not exist`,
    keyFileMissingHint: (roles: string) => `Restore the key files of ${roles} or fix their paths`,
    propsOk: (n: number) => `${n} backstube properties are declared`,
    propsMissing: (keys: string) => `Not declared: ${keys}`,
    propsDiffer: (keys: string) => `Declared differently: ${keys}`,
    propsHint:
      'An admin adds you to admins in .backe/backlog.jsonc (or declares the properties there by hand); then run backe loop init again',
    propsDifferHint: (keys: string) =>
      `A hand edit: an admin aligns the declaration of ${keys} in .backe/backlog.jsonc with the one of the Backstube; backe loop init leaves declared properties as they are`,
    skippedWithoutConfig:
      'Without a valid config, identities, harnesses, repos and notify were not checked',
    dbMissing: 'state.db does not exist yet; it is created on start',
    dbOk: (version: number) => `schema version ${version}`,
    dbOlder: (found: number, current: number) =>
      `schema version ${found}, is migrated to ${current} on start`,
    dbNewer: (found: number, current: number) =>
      `schema version ${found} is newer than the supported ${current}`,
    dbNewerHint: 'Update backe',
    dbBadVersion: (raw: string) => `schema version ${raw} is not a whole number; start fails`,
    dbNoVersion: 'tables without a schema version; start fails',
    dbBrokenHint:
      'Move state.db aside; start creates a new one and reconstructs the runs of held issues, the orders are lost',
    dbUnreadable: (error: string) => `state.db cannot be read: ${error}`,
    sessionMetaOk: 'Remote Control is off in worker sessions',
    sessionMetaMissing: (key: string) =>
      `${key} is not false: every worker session inherits Remote Control from the host settings and shows up in the Claude app`,
    sessionMetaHint: (key: string) => `backe loop doctor --fix, or set ${key} to false`,
    sessionMetaConfirm: (key: string) =>
      `Set ${key} to false so that worker sessions start without Remote Control?`,
    sessionMetaFixed: (key: string) => `${key} set to false`,
    harnessOk: (file: string) => file,
    harnessMissing: (bin: string) => `${bin} not found on PATH`,
    harnessMissingHint: (name: string) =>
      `Install the ACP adapter or fix harnesses.${name}.command`,
    repoPathOk: (path: string) => path,
    repoPathHint: (name: string) =>
      `backe repo scan <directory>, or check repos.${name} in the backlog`,
    localFilesOk: (n: number) => `${n} local files present`,
    localFileMissing: (file: string) => `${file} is missing in the clone`,
    localFileHint: (name: string) => `Create the file or remove it from repos.${name}.local_files`,
    verifyOk: (n: number) => `${n} commands`,
    verifyEmpty: 'no verify; required for auto-merge',
    verifyEmptyHint: (name: string) => `Add repos.${name}.verify to the config`,
    contextOk: 'context files present or not required',
    contextMissing: (harness: string, files: string) =>
      `${harness}: none of ${files} in the repo; sessions would run without project conventions`,
    contextHint: 'Add one of the files to the repo; the backstube creates none',
    notifyMissing: 'no notify command; questions only reach the question session and the status',
    notifyMissingHint: 'Add notify.command to the config',
    notifyOk: (file: string) => file,
    notifyNotFound: (bin: string) => `${bin} not found on PATH`,
    notifyNotFoundHint: 'Fix notify.command in the config',
  },
  de: {
    fixNoTerminal: '--fix fragt, bevor es Skills installiert, und braucht dafür ein Terminal',
    fixNoTerminalHint: 'backe loop doctor --fix in einem Terminal ausführen',
    fixWorktreesPending:
      '--fix repariert Merge-Worktrees noch nicht; das kommt mit der Merge-Queue',
    skillsOk: (n: number, dir: string) => `${n} Skills in ${dir} passen zum Paket`,
    skillsMissing: (names: string, dir: string) => `fehlt in ${dir}: ${names}`,
    skillsOutdated: (names: string, dir: string) =>
      `weicht in ${dir} von der Paketfassung ab: ${names}`,
    skillsInstalled: (names: string, dir: string) => `${names} nach ${dir} installiert`,
    skillsNoDir: 'kein skills_dir; die Skills der Backstube lassen sich nicht prüfen',
    skillsNoDirHint: (name: string) =>
      `harnesses.${name}.skills_dir auf das User-Skill-Verzeichnis des Harness setzen (Claude Code: ~/.claude/skills), danach backe loop doctor --fix ausführen`,
    configMissing: (file: string) => `${file} fehlt`,
    configMissingHint: 'backe loop init',
    configOk: (file: string) => file,
    identitiesOk: (n: number) => `${n} Rollen haben Identität und Key-Datei`,
    identityMissing: (role: string) => `${role} hat auf diesem Host keine Identität`,
    identityMissingHint: (backlog: string, roles: string[]) =>
      `backe loop init, oder ${roles.map((r) => `identities.${backlog}.${r}.key`).join(', ')} in die User-Config eintragen`,
    keyFileMissing: (role: string, file: string) => `${role}: Key-Datei ${file} fehlt`,
    keyFileMissingHint: (roles: string) =>
      `Die Key-Dateien von ${roles} wiederherstellen oder ihre Pfade korrigieren`,
    propsOk: (n: number) => `${n} backstube-Properties deklariert`,
    propsMissing: (keys: string) => `Nicht deklariert: ${keys}`,
    propsDiffer: (keys: string) => `Anders deklariert: ${keys}`,
    propsHint:
      'Ein Admin nimmt dich in .backe/backlog.jsonc unter admins auf (oder deklariert die Properties dort von Hand); danach backe loop init erneut ausführen',
    propsDifferHint: (keys: string) =>
      `Ein Hand-Edit: Ein Admin gleicht die Deklaration von ${keys} in .backe/backlog.jsonc an die der Backstube an; backe loop init lässt deklarierte Properties, wie sie sind`,
    skippedWithoutConfig:
      'Ohne gültige Config sind Identitäten, Harnesses, Repos und Meldungen nicht geprüft',
    dbMissing: 'state.db fehlt noch; sie wird beim Start angelegt',
    dbOk: (version: number) => `Schema-Version ${version}`,
    dbOlder: (found: number, current: number) =>
      `Schema-Version ${found}, wird beim Start auf ${current} migriert`,
    dbNewer: (found: number, current: number) =>
      `Schema-Version ${found} ist neuer als die unterstützte ${current}`,
    dbNewerHint: 'backe aktualisieren',
    dbBadVersion: (raw: string) =>
      `Schema-Version ${raw} ist keine ganze Zahl; der Start bricht ab`,
    dbNoVersion: 'Tabellen ohne Schema-Version; der Start bricht ab',
    dbBrokenHint:
      'state.db beiseitelegen; der Start legt eine neue an und rekonstruiert die Runs gehaltener Issues, die Aufträge gehen verloren',
    dbUnreadable: (error: string) => `state.db nicht lesbar: ${error}`,
    sessionMetaOk: 'Remote Control ist in Worker-Sessions aus',
    sessionMetaMissing: (key: string) =>
      `${key} ist nicht false: Jede Worker-Session erbt Remote Control aus den Settings des Hosts und erscheint in der Claude-App`,
    sessionMetaHint: (key: string) => `backe loop doctor --fix, oder ${key} auf false setzen`,
    sessionMetaConfirm: (key: string) =>
      `${key} auf false setzen, damit Worker-Sessions ohne Remote Control starten?`,
    sessionMetaFixed: (key: string) => `${key} auf false gesetzt`,
    harnessOk: (file: string) => file,
    harnessMissing: (bin: string) => `${bin} nicht auf dem PATH`,
    harnessMissingHint: (name: string) =>
      `Den ACP-Adapter installieren oder harnesses.${name}.command korrigieren`,
    repoPathOk: (path: string) => path,
    repoPathHint: (name: string) =>
      `backe repo scan <verzeichnis>, oder repos.${name} im Backlog prüfen`,
    localFilesOk: (n: number) => `${n} lokale Dateien vorhanden`,
    localFileMissing: (file: string) => `${file} fehlt im Clone`,
    localFileHint: (name: string) =>
      `Die Datei anlegen oder aus repos.${name}.local_files entfernen`,
    verifyOk: (n: number) => `${n} Kommandos`,
    verifyEmpty: 'kein verify; Pflicht für Auto-Merge',
    verifyEmptyHint: (name: string) => `repos.${name}.verify in der Config ergänzen`,
    contextOk: 'Kontextdateien vorhanden oder nicht verlangt',
    contextMissing: (harness: string, files: string) =>
      `${harness}: keine von ${files} im Repo; Sessions liefen ohne Projektkonventionen`,
    contextHint: 'Eine der Dateien im Repo anlegen; die Backstube erzeugt keine',
    notifyMissing:
      'kein Kommando für Meldungen; Rückfragen erreichen nur die Rückfrage-Session und den Status',
    notifyMissingHint: 'notify.command in der Config ergänzen',
    notifyOk: (file: string) => file,
    notifyNotFound: (bin: string) => `${bin} nicht auf dem PATH`,
    notifyNotFoundHint: 'notify.command in der Config korrigieren',
  },
});
