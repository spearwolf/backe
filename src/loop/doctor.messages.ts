import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    fixUnsupported: '--fix is not available yet',
    fixUnsupportedHint:
      'backe loop doctor only reports for now; merge worktrees and skills come with later modules',
    configMissing: (file: string) => `${file} does not exist`,
    configMissingHint: 'backe loop init',
    configOk: (file: string) => file,
    identitiesOk: (n: number) => `${n} roles have an identity and a key file`,
    identityMissing: (role: string) => `${role} has no identity on this host`,
    identityMissingHint: (backlog: string, role: string) =>
      `backe loop init, or add identities.${backlog}.${role}.key to the user config`,
    keyFileMissing: (role: string, file: string) => `${role}: key file ${file} does not exist`,
    keyFileMissingHint: (role: string) => `Restore the key file of ${role} or fix its path`,
    propsOk: (n: number) => `${n} backstube properties are declared`,
    propsMissing: (keys: string) => `Not declared: ${keys}`,
    propsDiffer: (keys: string) => `Declared differently: ${keys}`,
    propsHint:
      'An admin adds you to admins in .backe/backlog.jsonc (or declares the properties there by hand); then run backe loop init again',
    dbMissing: 'state.db does not exist yet; it is created on start',
    dbOk: (version: number) => `schema version ${version}`,
    dbOlder: (found: number, current: number) =>
      `schema version ${found}, is migrated to ${current} on start`,
    dbNewer: (found: number, current: number) =>
      `schema version ${found} is newer than the supported ${current}`,
    dbNewerHint: 'Update backe',
    dbUnreadable: (error: string) => `state.db cannot be read: ${error}`,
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
    fixUnsupported: '--fix gibt es noch nicht',
    fixUnsupportedHint:
      'backe loop doctor meldet vorerst nur; Merge-Worktrees und Skills kommen mit späteren Modulen',
    configMissing: (file: string) => `${file} fehlt`,
    configMissingHint: 'backe loop init',
    configOk: (file: string) => file,
    identitiesOk: (n: number) => `${n} Rollen haben Identität und Key-Datei`,
    identityMissing: (role: string) => `${role} hat auf diesem Host keine Identität`,
    identityMissingHint: (backlog: string, role: string) =>
      `backe loop init, oder identities.${backlog}.${role}.key in die User-Config eintragen`,
    keyFileMissing: (role: string, file: string) => `${role}: Key-Datei ${file} fehlt`,
    keyFileMissingHint: (role: string) =>
      `Die Key-Datei von ${role} wiederherstellen oder ihren Pfad korrigieren`,
    propsOk: (n: number) => `${n} backstube-Properties deklariert`,
    propsMissing: (keys: string) => `Nicht deklariert: ${keys}`,
    propsDiffer: (keys: string) => `Anders deklariert: ${keys}`,
    propsHint:
      'Ein Admin nimmt dich in .backe/backlog.jsonc unter admins auf (oder deklariert die Properties dort von Hand); danach backe loop init erneut ausführen',
    dbMissing: 'state.db fehlt noch; sie wird beim Start angelegt',
    dbOk: (version: number) => `Schema-Version ${version}`,
    dbOlder: (found: number, current: number) =>
      `Schema-Version ${found}, wird beim Start auf ${current} migriert`,
    dbNewer: (found: number, current: number) =>
      `Schema-Version ${found} ist neuer als die unterstützte ${current}`,
    dbNewerHint: 'backe aktualisieren',
    dbUnreadable: (error: string) => `state.db nicht lesbar: ${error}`,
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
