import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    fixNoTerminal: '--fix asks before it installs skills and needs a terminal for that',
    fixNoTerminalHint: 'Run backe loop doctor --fix in a terminal',
    worktreeOk: (path: string) => path,
    worktreeLazy: (path: string) => `${path} does not exist yet; created by the first merge job`,
    worktreeMissing: (path: string) => `merge worktree ${path} does not exist`,
    worktreeBroken: (path: string) => `merge worktree ${path} is broken`,
    worktreeHint: 'backe loop doctor --fix re-creates it; the queue also does that on its next job',
    worktreeFixed: (path: string) => `merge worktree ${path} re-created on the current target`,
    worktreeFixFailed: (path: string, error: string) =>
      `merge worktree ${path} could not be re-created: ${error}`,
    checkedOutOk: (target: string) => `${target} is checked out nowhere`,
    checkedOutFail: (target: string, path: string) =>
      `${target} is checked out in ${path} and the project repo has no remote: auto-merge would update the branch under that checkout and is refused`,
    checkedOutHint: (path: string, name: string) =>
      `Switch ${path} to another branch, or add a remote that matches repos.${name}`,
    pushOk: (remote: string, target: string) => `${remote} accepts a push to ${target} (dry run)`,
    pushDenied: (remote: string, target: string, line: string) =>
      `${remote} refuses a push to ${target}: ${line}`,
    pushDeniedHint: (remote: string) =>
      `Give the credentials that ${remote} uses write access to the branch (deploy key, token scope, branch protection), otherwise auto-merge fails at its last step`,
    pushUnreachable: (remote: string, line: string) =>
      `${remote} is not reachable, push rights not checked: ${line}`,
    pushUnreachableHint: 'Check the network and run backe loop doctor again',
    pushFailed: (remote: string, target: string, line: string) =>
      `dry-run push to ${remote} ${target} failed: ${line}`,
    pushFailedHint: (remote: string) => `Run git push --dry-run ${remote} in the clone to see why`,
    pushNoTarget: (remote: string, target: string) => `${remote} has no branch ${target}`,
    pushNoTargetHint: (name: string) =>
      `Push the target branch once, or fix the default_ref of ${name}`,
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
    formatOk: (version: number) => `Backlog format ${version}`,
    formatOld: (version: number, needed: number) =>
      `Backlog format ${version}: the Backstube needs format ${needed}, it asks its questions as decisions`,
    migrateHint: 'backe backlog migrate',
    propsOk: (n: number) => `${n} backstube properties are declared`,
    propsMissing: (keys: string) => `Not declared: ${keys}`,
    propsDiffer: (keys: string) => `Declared differently: ${keys}`,
    propsHint:
      'An admin adds you to admins in .backe/backlog.jsonc (or declares the properties there by hand); then run backe loop init again',
    propsDifferHint: (keys: string) =>
      `A hand edit: an admin aligns the declaration of ${keys} in .backe/backlog.jsonc with the one of the Backstube; backe loop init leaves declared properties as they are`,
    skippedWithoutConfig:
      'Without a valid config, identities, harnesses, project repos and notify were not checked',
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
    modeOk: (mode: string) => `Workers run in mode ${mode}, guarded by the blocklist hook`,
    modeOther: (key: string, is: string, mode: string) =>
      `${key} is »${is}«, not »${mode}«: worker sessions ask for permissions and fail at the allowlist as soon as they need a tool of the host`,
    modeHint: (key: string, mode: string) => `backe loop doctor --fix, or set ${key} to »${mode}«`,
    modeConfirm: (key: string, mode: string) =>
      `Set ${key} to »${mode}« so that workers run without permission requests, guarded by the blocklist hook?`,
    modeFixed: (key: string, mode: string) => `${key} set to »${mode}«`,
    sessionMetaOk: 'Remote Control is off in worker sessions',
    sessionMetaMissing: (key: string) =>
      `${key} is not false: every worker session inherits Remote Control from the host settings and shows up in the Claude app`,
    sessionMetaHint: (key: string) => `backe loop doctor --fix, or set ${key} to false`,
    sessionMetaConfirm: (key: string) =>
      `Set ${key} to false so that worker sessions start without Remote Control?`,
    sessionMetaFixed: (key: string) => `${key} set to false`,
    commandSuperseded: (key: string) =>
      `${key} starts the Claude Code adapter directly via npx: npm_config_package reaches every MCP server of the session, and servers started with npx fail`,
    commandHint: (key: string) =>
      `backe loop doctor --fix, or replace ${key} with the command from backstube.md §2.3.5`,
    commandConfirm: (key: string) =>
      `Replace ${key} with the current adapter command so that MCP servers started with npx work?`,
    commandFixed: (key: string) => `${key} replaced with the current adapter command`,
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
    verifyFixedPorts: (cmds: string[]) =>
      `fixed ports collide between parallel worktrees: ${cmds.join('; ')}`,
    verifyFixedPortsHint: 'Derive ports from BACKE_LOOP_PORT_BASE (backstube.md §2.12)',
    contextOk: 'context files present or not required',
    contextMissing: (harness: string, files: string) =>
      `${harness}: none of ${files} in the project repo; sessions would run without project conventions`,
    contextHint: 'Add one of the files to the project repo; the backstube creates none',
    notifyMissing: 'no notify command; what needs you shows only in backe loop status and backe ui',
    notifyMissingHint: 'Add notify.command to the config',
    notifyOk: (file: string) => file,
    notifyNotFound: (bin: string) => `${bin} not found on PATH`,
    notifyNotFoundHint: 'Fix notify.command in the config',
  },
  de: {
    fixNoTerminal: '--fix fragt, bevor es Skills installiert, und braucht dafür ein Terminal',
    fixNoTerminalHint: 'backe loop doctor --fix in einem Terminal ausführen',
    worktreeOk: (path: string) => path,
    worktreeLazy: (path: string) => `${path} fehlt noch; der erste Merge-Job legt ihn an`,
    worktreeMissing: (path: string) => `Merge-Worktree ${path} fehlt`,
    worktreeBroken: (path: string) => `Merge-Worktree ${path} ist kaputt`,
    worktreeHint:
      'backe loop doctor --fix legt ihn neu an; die Queue tut das auch beim nächsten Job',
    worktreeFixed: (path: string) => `Merge-Worktree ${path} auf dem aktuellen Ziel neu angelegt`,
    worktreeFixFailed: (path: string, error: string) =>
      `Merge-Worktree ${path} ließ sich nicht neu anlegen: ${error}`,
    checkedOutOk: (target: string) => `${target} ist nirgends ausgecheckt`,
    checkedOutFail: (target: string, path: string) =>
      `${target} ist in ${path} ausgecheckt und das Project-Repo hat keinen Remote: Auto-Merge risse den Branch unter diesem Checkout weg und wird verweigert`,
    checkedOutHint: (path: string, name: string) =>
      `${path} auf einen anderen Branch umschalten, oder einen Remote ergänzen, der zu repos.${name} passt`,
    pushOk: (remote: string, target: string) =>
      `${remote} nimmt einen Push auf ${target} an (Dry-Run)`,
    pushDenied: (remote: string, target: string, line: string) =>
      `${remote} lehnt einen Push auf ${target} ab: ${line}`,
    pushDeniedHint: (remote: string) =>
      `Den Zugangsdaten, die ${remote} nutzt, Schreibrecht auf den Branch geben (Deploy-Key, Token-Scope, Branch-Schutz), sonst scheitert Auto-Merge im letzten Schritt`,
    pushUnreachable: (remote: string, line: string) =>
      `${remote} ist nicht erreichbar, Push-Rechte ungeprüft: ${line}`,
    pushUnreachableHint: 'Netzwerk prüfen und backe loop doctor erneut ausführen',
    pushFailed: (remote: string, target: string, line: string) =>
      `Dry-Run-Push nach ${remote} ${target} scheiterte: ${line}`,
    pushFailedHint: (remote: string) =>
      `Im Clone git push --dry-run ${remote} ausführen, um den Grund zu sehen`,
    pushNoTarget: (remote: string, target: string) => `${remote} hat keinen Branch ${target}`,
    pushNoTargetHint: (name: string) =>
      `Den Ziel-Branch einmal pushen, oder default_ref von ${name} korrigieren`,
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
    formatOk: (version: number) => `Backlog-Format ${version}`,
    formatOld: (version: number, needed: number) =>
      `Backlog-Format ${version}: Die Backstube braucht Format ${needed}, sie stellt ihre Fragen als Entscheidungen`,
    migrateHint: 'backe backlog migrate',
    propsOk: (n: number) => `${n} backstube-Properties deklariert`,
    propsMissing: (keys: string) => `Nicht deklariert: ${keys}`,
    propsDiffer: (keys: string) => `Anders deklariert: ${keys}`,
    propsHint:
      'Ein Admin nimmt dich in .backe/backlog.jsonc unter admins auf (oder deklariert die Properties dort von Hand); danach backe loop init erneut ausführen',
    propsDifferHint: (keys: string) =>
      `Ein Hand-Edit: Ein Admin gleicht die Deklaration von ${keys} in .backe/backlog.jsonc an die der Backstube an; backe loop init lässt deklarierte Properties, wie sie sind`,
    skippedWithoutConfig:
      'Ohne gültige Config sind Identitäten, Harnesses, Project-Repos und Meldungen nicht geprüft',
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
    modeOk: (mode: string) =>
      `Worker laufen im Modus ${mode}, geschützt durch die Sperrliste als Hook`,
    modeOther: (key: string, is: string, mode: string) =>
      `${key} ist »${is}«, nicht »${mode}«: Worker-Sessions stellen Permission-Anfragen und scheitern an der Allowlist, sobald sie ein Werkzeug des Hosts brauchen`,
    modeHint: (key: string, mode: string) =>
      `backe loop doctor --fix, oder ${key} auf »${mode}« setzen`,
    modeConfirm: (key: string, mode: string) =>
      `${key} auf »${mode}« setzen, damit Worker ohne Permission-Anfragen laufen, geschützt durch die Sperrliste als Hook?`,
    modeFixed: (key: string, mode: string) => `${key} auf »${mode}« gesetzt`,
    sessionMetaOk: 'Remote Control ist in Worker-Sessions aus',
    sessionMetaMissing: (key: string) =>
      `${key} ist nicht false: Jede Worker-Session erbt Remote Control aus den Settings des Hosts und erscheint in der Claude-App`,
    sessionMetaHint: (key: string) => `backe loop doctor --fix, oder ${key} auf false setzen`,
    sessionMetaConfirm: (key: string) =>
      `${key} auf false setzen, damit Worker-Sessions ohne Remote Control starten?`,
    sessionMetaFixed: (key: string) => `${key} auf false gesetzt`,
    commandSuperseded: (key: string) =>
      `${key} startet den Adapter von Claude Code direkt über npx: npm_config_package erreicht jeden MCP-Server der Session, und Server, die über npx starten, scheitern`,
    commandHint: (key: string) =>
      `backe loop doctor --fix, oder ${key} durch das Kommando aus backstube.md §2.3.5 ersetzen`,
    commandConfirm: (key: string) =>
      `${key} durch das aktuelle Adapter-Kommando ersetzen, damit MCP-Server über npx starten?`,
    commandFixed: (key: string) => `${key} durch das aktuelle Adapter-Kommando ersetzt`,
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
    verifyFixedPorts: (cmds: string[]) =>
      `feste Ports kollidieren zwischen parallelen Worktrees: ${cmds.join('; ')}`,
    verifyFixedPortsHint: 'Ports aus BACKE_LOOP_PORT_BASE ableiten (backstube.md §2.12)',
    contextOk: 'Kontextdateien vorhanden oder nicht verlangt',
    contextMissing: (harness: string, files: string) =>
      `${harness}: keine von ${files} im Project-Repo; Sessions liefen ohne Projektkonventionen`,
    contextHint: 'Eine der Dateien im Project-Repo anlegen; die Backstube erzeugt keine',
    notifyMissing:
      'kein Kommando für Meldungen; was dich braucht, zeigen nur backe loop status und backe ui',
    notifyMissingHint: 'notify.command in der Config ergänzen',
    notifyOk: (file: string) => file,
    notifyNotFound: (bin: string) => `${bin} nicht auf dem PATH`,
    notifyNotFoundHint: 'notify.command in der Config korrigieren',
  },
});
