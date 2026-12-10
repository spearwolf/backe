# backe ui — lokale Web-Oberfläche für ein Backlog

> **Status: in Umsetzung.** Gebaut ist alles aus §2, auch der Tab Loop (§2.18) gegen das Lesemodell der Backstube (BS §2.14). Offen sind zwei Entscheidungen in §4.1 (Backlog-Config aus der UI, Fehlertexte in der UI-Sprache), der Wunsch an BK in §4.2 und der spätere Ausbau in §4.3.
> Bezug: Adapter über den Service-Layer von BK (`backe.md`), vor allem BK §2.14 (Kontext), §2.16 (Schreibpfad und Sync), §2.18 (Ausgabe), §2.19 (MCP als Vorbild des Adapters), §2.22–§2.24 (Abhängigkeiten, Sub-Issues, Properties); für den Tab Loop das Lesemodell der Backstube (`backstube.md` §2.14). RP (`repos.md`) regelt die Project-Repos; die betroffenen Abschnitte verweisen dorthin. RF (`rueckfragen.md`) spezifiziert den Entscheidungstyp, den §2.9.6 und §2.18 zeigen (RF §2.11).
> Skizzen: [`layout-tabs.png`](../assets/layout-tabs.png), [`backlog.png`](../assets/backlog.png), [`board.png`](../assets/board.png), [`issue-details.png`](../assets/issue-details.png), [`settings.png`](../assets/settings.png).

## 0. Problem & Abgrenzung

### 0.1 Problem

Ein Backlog, an dem mehrere Agents parallel arbeiten, ändert sich im Minutentakt. Über das CLI sieht ein Mensch davon nur, was er gerade abfragt: `issue list` ist eine Momentaufnahme, `sprint show` auch. Wer wissen will, was gerade läuft, was blockiert ist und was sich seit vorhin bewegt hat, fragt immer wieder dieselben Befehle ab.

`backe ui` startet eine lokale Web-Oberfläche für genau ein Backlog: eine Liste, ein Board, eine Detailansicht pro Issue und die Verwaltung von Projekten, Sprints, Repos und Usern. Jede Änderung am Backlog — aus dem CLI, aus einem MCP-Agent, aus einem anderen Clone oder aus der UI selbst — erscheint dort sofort ohne Reload. Betreibt das Backlog eine Backstube (`backe loop`), zeigt der Tab Loop ihren Zustand ebenso live (§2.18).

### 0.2 Ziele

- **Live-Übersicht.** Jede Änderung, die die Arbeitskopie erreicht, ist in jeder offenen Ansicht sichtbar, ohne Reload und ohne Polling durch den Nutzer (§2.4). Das ist der Hauptzweck der UI.
- **Lesen und Schreiben.** Issues anlegen, bearbeiten, verschieben, umsortieren, kommentieren, Anhänge hinzufügen; Projekte, Sprints, Repos und User verwalten. Jeder Write ist ein signierter Commit der Identität, als die die UI läuft (BK §2.12).
- **Ein dritter Adapter, kein eigener Datenpfad.** Die UI nutzt denselben Service-Layer wie CLI und MCP (BK §3.7). Sie kann nichts, was das CLI nicht kann, und sie umgeht keine Prüfung (§3.3).
- **Blick in die Fabrik.** Läuft `backe loop` für das Backlog, zeigt der Tab Loop, welche Phase wo läuft, worauf was wartet und was den Menschen braucht, und bietet die Notbremse (§2.18).
- **Ein Backlog im Fokus**, mit Umschalter zwischen den registrierten Backlogs (§2.6).
- **Ruhige, klare Oberfläche:** neutral hell oder dunkel, Zustände über Icon und Text statt über Farbe (§2.13).
- **Keine neue Runtime-Abhängigkeit für das CLI.** Der Server läuft auf `node:http`, das Frontend wird vorgebaut ausgeliefert (§2.16).

### 0.3 Nicht-Ziele (erste Version)

- Kein Zugriff von anderen Rechnern. Der Server lauscht nur auf `127.0.0.1` (§2.15).
- Kein Mehrbenutzer-Server. Eine laufende UI schreibt als genau eine Identität je Backlog.
- Keine Webhooks, keine Integrationen mit Fremdsystemen, keine Benachrichtigungen außerhalb des offenen Browsers. Sie bräuchten einen dauerhaft laufenden Prozess und gehören, wenn überhaupt, zu BK (»Watcher/Daemon«, BK §4.2).
- Kein Bearbeiten der Backlog-Config `.backe/backlog.jsonc` (§4.1, §4.2).
- Kein Offline-Betrieb des Browsers. Ohne laufenden Server zeigt die UI nur den Verbindungsstatus.
- Kein Daemon. `backe ui` ist ein Vordergrundprozess wie `backe mcp` (BK §3.8).

### 0.4 Anti-Ziele

Die UI ist gescheitert, auch wenn alles technisch funktioniert, wenn …

- … jemand nach einer Änderung im CLI die Seite neu lädt, weil er der Anzeige nicht traut;
- … ein Write aus der UI etwas tut, was derselbe Befehl im CLI ablehnen würde, oder andere Commits erzeugt;
- … ein Board mit einigen tausend Issues beim Ziehen einer Karte ruckelt;
- … eine fremde Webseite im selben Browser über `localhost` im Namen des Nutzers signierte Commits auslöst (§2.15).

## 1. Ist-Zustand

`backe ui` ist gebaut wie in §2 beschrieben: Server in `src/ui/`, Tool-Katalog in `src/tools/`, Frontend in `web/`, gebaut nach `dist/ui/`. Den Tab Loop speisen das Lesemodell und die Notbremse aus `src/loop/`, die der Server nur per `await import()` lädt; im Frontend ist er ein eigener Chunk. Die Notbremse pausiert und setzt fort für alles und je Queue.

## 2. Soll-Zustand

### 2.1 Befehl `backe ui`

```
backe ui [-p | --port <n>] [--open]          globale Optionen -B/--backlog und --as wie bei mcp
```

- **Port:** Default `8002`. `--port` nimmt 0–65535; `--port 0` wählt einen freien Port. Belegter Port → `Error: Port 8002 is in use`, Hinweis `backe ui --port <n>`, Exit-Code 6.
- **Adresse:** immer `127.0.0.1`, keine Option dafür (§2.15).
- **Start-Ausgabe** auf stdout, eine Zeile: `backe ui: http://127.0.0.1:8002/?token=<token>`. Die URL trägt das Sitzungs-Token (§2.15). `--open` öffnet sie zusätzlich im Standardbrowser (`xdg-open` bzw. `open`); ein Startfehler oder ein Exit-Code ≠ 0 des Öffners ist ein Hinweis auf stderr, kein Fehler; auf anderen Plattformen als Linux und macOS kommt der Hinweis sofort.
- **Start-Backlog:** aus dem Kontext (BK §2.14), ausgehend von Arbeitsverzeichnis, Env und globalen Optionen. Fehlt nur die Angabe eines Backlogs und ist mindestens einer registriert, startet die UI ohne Start-Backlog und zeigt den Umschalter. Ein genannter, unbekannter Backlog (`-B`, `BACKE_BACKLOG`, Projekt-Config) ist ein Startfehler wie im CLI, ebenso ein Backlog-Repo außerhalb von `BACKE_HOME` im Startverzeichnis (RP §2.2). Ein Clone je Handle, den `-B` oder `BACKE_BACKLOG` als Pfad unter `<BACKE_HOME>/backlogs/` nennt, ist Start-Backlog, auch wenn sein Backlog nicht registriert ist (RP §2.3). Ein Project-Repo sucht die UI im Startverzeichnis nicht (RP §2.10). Ist keins registriert: Fehler wie im CLI (Exit-Code 2, Hinweis `backe init` / `backe backlog use`).
- **Identität:** je Backlog wie beim CLI aufgelöst, bei jedem Aufruf neu (wie MCP, BK §2.19). Ein Handle ohne Key in der User-Config darf lesen, nicht schreiben; die UI zeigt dann »nur lesen« und blendet Schreibaktionen aus.
- **Lebensdauer:** läuft bis SIGINT oder SIGTERM und endet dann mit Exit-Code 0; beide Signale nimmt der Prozess an, sobald die Startzeile auf stdout steht. Mit dem Ende nimmt der Server nichts Neues mehr an; Anfragen, die danach noch über eine offene Verbindung kommen, lehnt er ab (§2.3.3). Vor dem Ende warten die Write-Warteschlangen, die von ihnen angestoßenen Hintergrund-Syncs und laufende synchrone Aufrufe ab (wie BK §2.19, »Ende«), ebenso die Arbeit laufender Anfragen, auch ein Upload, der noch Bytes liest; danach verschwindet das Upload-Verzeichnis (§2.15), und laufende Downloads und Event-Streams bricht das Ende ab. Offene Browser-Tabs zeigen danach »Verbindung getrennt«.
- **Sprache** der Konsolen-Ausgabe nach BK §2.18.

### 2.2 Architektur

```
src/
├── cli/         + Befehl `ui`
├── mcp/
├── ui/          Adapter: HTTP-Server, API, Event-Stream, Watcher, statische Auslieferung
├── services/    unverändert genutzt
└── …
web/             Frontend: Vite, React, TypeScript, Tailwind, shadcn/ui; baut nach dist/ui/
```

- `src/ui/` hängt wie `src/mcp/` nur von `services/` und darunter ab.
- `web/` importiert aus `src/` nur reine Module ohne I/O: die API-Typen aus `src/ui/api.ts` und die Domain-Logik aus `src/core/`, `src/ops/graph.ts` (Bereitschaft, `dependents`, `children`, Zyklen) und `src/ops/issue-query.ts` (Filter von `issue list`). Abgeleitete Werte rechnet der Client damit selbst (§3.5); die Regeln von BK §2.22 und §2.23 existieren so nur einmal. Ein Test stellt sicher, dass das Web-Bundle kein `node:`-Modul zieht.

### 2.3 HTTP-API

Alle Endpunkte liegen unter `/api` und verlangen das Sitzungs-Cookie (§2.15). JSON ist kompakt und hat dieselben Keys wie die `--format json`-Ausgabe des entsprechenden Befehls (BK §2.18). `<b>` ist der Name eines registrierten Backlogs.

#### 2.3.1 Lesen

| Methode und Pfad | Inhalt |
| --- | --- |
| `GET /api/backlogs` | `{backlogs:[{name, current, can_write, user, prefix}], lang}`: die registrierten Backlogs plus der Start-Backlog; `current` kennzeichnet den Start-Backlog, `user` ist das Handle oder `null`, `prefix` das ID-Präfix aus der Backlog-Config (`null` ohne lesbare Config), `lang` die Sprache des Servers (§2.14) |
| `GET /api/b/<b>/state` | Gesamtzustand für den Client: `{rev, head, context, config, issues, projects, sprints, repos, users, problems, sync}`. `issues` enthält alle Frontmatter-Felder jedes Issues, **ohne Body**. `users` enthält Key-Fingerprints, keine Keys. `config` ist der lesbare Teil von `backlog.jsonc` samt deklarierter Properties. `sync` ist das JSON von `sync status`, `null` ohne eigene Arbeitskopie. Die Listen sind immer vorhanden; Einträge von `projects` sind `{path, …}`, von `sprints` `{slug, …}`, von `repos` `{name, …}` und mit Schreibrecht `path` der Bindung (RP §2.10), jeweils mit der Beschreibung als `body` (fehlt, wenn leer, wie bei `sprint show --format json`), von `users` wie `user show --json` ohne `body`. Patches tragen diese Einträge in derselben Form; eine geänderte Beschreibung eines Projekts, Sprints oder Repos ist ein `upsert`. |
| `GET /api/b/<b>/issues/<id>` | wie `issue show --comments all --format json`: Body, Kommentare, `dependents`, `children`, Fortschritt |
| `GET /api/b/<b>/issues/<id>/attachments` | wie `attach list <id> --format json`: Name, Datei oder URL, Größe; `not_loaded` bei nicht geladenen LFS-Anhängen (BK §2.8) |
| `GET /api/b/<b>/issues/<id>/attachments/<name>` | Dateibytes eines Anhangs (§2.9.4, Header nach §2.15); ein URL-Anhang hat keine Bytes → 404 |
| `GET /api/b/<b>/search?q=<text>` | Volltextsuche wie `issue list -q <text> --state all --all`; ohne `q` → 400 |
| `GET /api/b/<b>/loop?shift=<uuid>` | Loop-Zustand wie `backe loop status --format json` (BS §2.14); ohne `shift` (auch leer) die offene bzw. zuletzt beendete Schicht, mit `shift` die genannte; eine unbekannte UUID ergibt 404 `not_found`. Läuft für das Backlog ein Watcher (§2.4.2), kommt das Backlog aus dessen Snapshot statt aus einem neuen Laden; 404 `not_found`, wenn für das Backlog keine Loop-Config existiert |
| `GET /api/b/<b>/loop/journal?issue=<id>&before=<n>&limit=<n>` | Journal wie `backe loop log --format json` (BS §2.9.2), neueste zuerst; `limit` Default 100, höchstens 1000; `before` ist eine Journal-ID |
| `GET /api/b/<b>/events` | Event-Stream (§2.4.3) |

#### 2.3.2 Schreiben

> **Siehe RP §2.10 (`repos.md`):** Parameter von `repo_add`.

`POST /api/b/<b>/tools/<tool>` mit den Parametern des Tools als JSON-Body. Tool-Namen, Parameter und Ergebnis-JSON entsprechen den MCP-Tools (BK §2.19, Tabelle »Tools«), gebaut aus demselben Katalog `src/tools/`, damit es nur ein Vokabular gibt. Zusätzlich zu den MCP-Tools — die die UI für die Verwaltung braucht und die das CLI schon kann — gibt es:

| Tool | Entspricht |
| --- | --- |
| `issue_delete` | `issue delete` (in der UI immer verfügbar, mit Bestätigungsdialog) |
| `issue_link`, `issue_unlink` | `issue link`, `issue unlink` |
| `comment_edit`, `comment_delete` | `comment edit`, `comment delete` |
| `attachment_rm` | `attach rm` |
| `project_create`, `project_mv`, `project_rm` | `project create`, `mv`, `rm` |
| `sprint_create`, `sprint_update`, `sprint_close` | `sprint create`, `sprint edit`, `sprint close`; `sprint_update` nimmt `slug`, `title?`, `start?` und `end?` (Datum oder `null`, das entfernt) und `body?` (das Sprint-Ziel) |
| `repo_add`, `repo_rm`, `repo_check` | `repo add`, `rm`, `check` |
| `user_add`, `user_create_agent`, `user_revoke_key`, `user_rm` | die gleichnamigen `user`-Befehle |
| `loop_pause`, `loop_resume` | `backe loop pause`, `backe loop resume` mit `repo?` (BS §2.6.5); Ergebnis `{paused}` wie `--format json`, ohne `commit`, denn der Pause-Zustand liegt in der Datenbank der Backstube, nicht im Backlog. Sie verlangen Schreibrecht wie jedes Tool, laufen aber neben der Write-Warteschlange: Die Notbremse wartet nie hinter Writes ins Backlog |

Außer `issue_delete`, das MCP mit `--allow-delete` registriert, gibt es diese Tools nur in der UI. Für alle Tools gilt:

- **Schreibrecht:** Jeder Tool-Aufruf verlangt eine schreibende Identität (§2.1 »Identität«), auch der eines lesenden Tools — wie MCP, das ohne sie gar nicht startet. Gelesen wird über die Endpunkte aus §2.3.1. Ohne Schreibrecht: 400 `usage` wie im CLI.
- **Reihenfolge der Prüfungen:** Nach Sitzung, `Host` und `Origin` (§2.15) prüft der Server erst den Medientyp, dann den Tool-Namen, dann liest er den Body, dann prüft er das Schema; erst danach löst er Kontext und Identität auf. Eine abgelehnte Anfrage liest so keinen Body, ein unbekanntes Tool löst keinen Kontext auf.
- **Medientyp:** `Content-Type: application/json`; Parameter wie `; charset=utf-8` und Groß- und Kleinschreibung zählen nicht. Sonst 403 `forbidden`, bevor ein Byte des Bodys gelesen wird.
- **Body:** höchstens 16 MiB (16 777 216 Bytes), angekündigt per `Content-Length` oder beim Lesen gezählt. Darüber liest der Server nicht weiter: 400 `validation`, `Connection: close`. Ein leerer Body gilt als `{}`; kein gültiges JSON oder kein Objekt → 400 `usage`.
- **Schema:** Passen die Parameter nicht zum Tool, kommt 400 `usage` mit `details.issues: [{path, message}]`; `path` sind die Schlüssel bis zur Fundstelle, mit `.` verbunden, leer für die Wurzel.
- **Unbekanntes Tool** → 404 `not_found`. Andere Methoden als POST auf `…/tools/<tool>` sind ein unbekannter Endpunkt (§2.3.3).
- **Ergebnis:** 200 mit dem Ergebnis-JSON des Tools, genau wie MCP es als Text liefert; ein Tool ohne Ergebnis antwortet `null`. Das Write-JSON enthält `commit`. Den neuen Zustand selbst bekommt der Client über den Event-Stream, nicht aus der Antwort (§2.5).
- **`batch`** nimmt die Operationen des MCP-Tools (BK §2.19, Tabelle »Tools«) und immer auch `issue.delete`. Jede andere Operation lehnt der Server ab, bevor etwas geschrieben wird: 400 `validation` `line <n>: '<op>' is not available in backe ui` mit `details.line`.
- **`repo_add`** nimmt `path?`, `name?`, `url?`, `ref?`, `description?`, `force?` wie `backe repo add` (RP §2.7); `path` ist absolut, und ohne `path` und `url` ist es `usage` (RP §2.10).
- **`repo_check`** ist ein lesendes Tool und antwortet wie `repo check --format json` mit `{repos, notices}`, immer mit 200, auch bei Befunden der Stufe `error`. Einen Exit-Code wie im CLI gibt es nicht; jeder Befund trägt seine Stufe selbst.
- **`user_add`** nimmt in `key` die Public-Key-Zeile (`ssh-ed25519 AAAA… [kommentar]`), keinen Pfad (§2.15). Der Service prüft sie wie bei `user add` und speichert sie ohne umgebenden Leerraum.
- **`user_create_agent`** antwortet wie `user create-agent --format json` mit `{handle, key_path, commit}`; der private Key liegt wie dort unter `<BACKE_HOME>/keys/<backlog>/<handle>`.
- **Nebenläufigkeit und Sync** wie im MCP-Modus (BK §2.19): lokale Writes nacheinander über eine Warteschlange je Backlog, die beim ersten Aufruf entsteht und bis zum Ende des Servers lebt, danach ein Hintergrund-Sync; `issue_claim`, `issue_next` mit `claim` und `sync_now` synchron mit dem Remote.

**Upload:** `PUT /api/b/<b>/issues/<id>/attachments/<name>` mit den Dateibytes als Body und `Content-Type: application/octet-stream` (sonst 403 wie oben). Der Server prüft zuerst den Namen gegen die Regel für Anhangsnamen (BK §2.8; sonst 400 `validation`), dann das Schreibrecht wie bei den Tools, dann die Größe. Die Grenze ist `attachments.max_bytes` (BK §2.8): Ein `Content-Length` darüber scheitert sofort, sonst zählt der Server beim Lesen mit und bricht beim ersten Byte über der Grenze ab. Beide Fälle bringen dieselbe Meldung wie `attach add` (400 `validation`, `details.reason: "too_large"`) und `Connection: close`. Die Bytes landen in einer Temp-Datei (§2.15 »Uploads«); danach ruft der Server über dieselbe Warteschlange wie die Tools denselben Service wie `attach add <datei> --name <name>` und antwortet wie `attachment_add`. Andere Methoden als GET, HEAD und PUT auf `…/attachments/<name>` sind ein unbekannter Endpunkt.

#### 2.3.3 Fehler

Fehler kommen als `{"error":{code, message, hint?, details?}}` wie im CLI (BK §2.18). Der HTTP-Status folgt dem Exit-Code: `2` → 400, `3` → 404, `4` → 409, `5` → 422, `6` → 502, `1` → 500. Fehlendes oder falsches Sitzungs-Cookie → 401 mit `code: "unauthorized"`, falscher `Host` oder `Origin` → 403 mit `code: "forbidden"` (§2.15). Anfragen, die ankommen, nachdem der Server mit dem Ende begonnen hat (§2.1 »Lebensdauer«), bekommen 503 mit `code: "unavailable"` und `Connection: close`, auch auf einer Keep-Alive-Verbindung mit bereits nachgeschickten Anfragen. Wie 401 und 403 liegt 503 außerhalb der Abbildung der Exit-Codes. Ein unbekannter Endpunkt ist 404 `not_found`.

### 2.4 Live-Updates

#### 2.4.1 Änderungsquellen

Für jedes Backlog, das mindestens ein Browser-Tab abonniert hat, beobachtet der Server die Arbeitskopie des Backlogs auf diesem Host (BK §2.16.1). Der Watcher endet 30 s nach dem letzten Abonnenten.

1. **Ref der Arbeitskopie.** Jeder Weg, der den Stand ändert — Write aus CLI, MCP oder UI, Fast-Forward oder Replay des Sync, ein manuelles `git` —, bewegt den Ref von `sync.branch`. Beobachtet wird die Arbeitskopie, aus der auch `/state` liest. Der Server beobachtet per `fs.watch` die Verzeichnisse unter `refs/heads/` und `packed-refs` im gemeinsamen Git-Dir sowie `HEAD` im Git-Dir der Arbeitskopie (bei einem Worktree verschieden); ein Ereignis löst `git rev-parse HEAD` aus, ohne Entprellung — Ereignisse während einer laufenden Runde fassen sich zu genau einer weiteren zusammen. Git schreibt Refs über Lock-Datei und Umbenennen, deshalb werden Verzeichnisse beobachtet, nicht die Ref-Datei.
2. **Arbeitsbaum.** Hand-Edits vor `backe commit` liest auch das CLI (BK §2.3); die UI zeigt denselben Stand. Je ein rekursiver `fs.watch` auf `issues/`, `projects/`, `sprints/`, `repos/`, `users/` und `.backe/` sammelt geänderte Pfade, entprellt über 150 ms; die Wurzel der Arbeitskopie wird nur flach beobachtet, damit ein solches Verzeichnis, das entsteht oder verschwindet, neu beobachtet und vollständig nachgeladen wird. `.git/` und der übrige Arbeitsbaum bleiben unbeobachtet, auch damit keine inotify-Watches auf `.git/objects/` entfallen. Sicherungs- und Swap-Dateien von Editoren (die Muster aus BK §2.13, »Editor- und Systemdateien«) zählen nicht, ebenso wenig die Temp-Dateien, über die `backe` atomar schreibt (`.<name>.tmp-<pid>-<hex>`); deren Umbenennen meldet sich unter dem echten Namen.
3. **Andere Identitäten auf derselben Maschine.** Alle Identitäten des Hosts — die UI, CLI-Aufrufe, Agents, die Rollen der Backstube — schreiben in dieselbe Arbeitskopie (BK §2.16.1). Ihre Writes bewegen den Ref aus Punkt 1 und kommen ohne Sync und ohne Warten auf `pull_interval` an.
4. **Entfernte Änderungen** auf einem echten Remote lassen sich nicht beobachten. Der Server synchronisiert im Takt von `pull_interval` wie der MCP-Server (BK §2.19, »Hintergrund-Sync«).
5. **Sicherheitsnetz:** `fs.watch` kann Ereignisse verlieren (Netzlaufwerke, Überlauf, FSEvents unter macOS, das Änderungen zusammenfasst). Alle 10 s vergleicht der Server `HEAD` mit dem zuletzt gesehenen Stand und die gegenüber `HEAD` geänderten, neuen und gelöschten Dateien der Backlog-Verzeichnisse (`git --no-optional-locks status`) nach Inhalt mit dem letzten Blick; was abweicht, lädt er nach wie ein Ereignis des Arbeitsbaums. So kommt auch ein Hand-Edit ohne Commit an, dessen Ereignis verloren ging.
6. **Loop-Zustand.** Hat das Backlog eine Loop-Config (BS §2.3), beobachtet der Server zusätzlich `<BACKE_HOME>/loop/<backlog>/` flach. Ein Ereignis dort (meist auf `state.db-wal`) und der Takt des Sicherheitsnetzes lassen ihn über seine lesende Verbindung `PRAGMA data_version` abfragen; nur wenn sich der Wert geändert hat, liest er das Lesemodell (BS §2.14) neu und schickt, was sich geändert hat, als `loop` bzw. `loop_journal` (§2.4.3). Entprellt wird über 250 ms, nach einem Ereignis schon vor der Abfrage: inotify meldet die WAL-Frames, bevor SQLite den Commit im `-shm` sichtbar macht, und das geschieht per mmap ohne eigenes Ereignis; eine sofortige Abfrage sähe den Commit nicht, und erst der Takt holte ihn nach. Das Backlog nimmt das Lesemodell dabei aus dem Snapshot, den der Server für die Patches ohnehin hält (§2.4.2), statt es neu zu laden; liest es während einer Runde, gilt der zuletzt ausgelieferte Stand. Nach jedem ausgelieferten `patch` liest er das Lesemodell ebenso neu, entprellt wie oben, denn Umfang, Aufträge (`open`, `done`) und `attention` hängen auch am Backlog; dasselbe gilt, wenn sich `config.jsonc` geändert hat. Wird `state.db` ersetzt (erkannt an Gerät, Inode und Geburtszeit der Datei) oder verschwindet sie, öffnet er die Verbindung neu und liest neu; das Journal der neuen Datei zählt von vorn, und das nächste `loop_journal` trägt `restart: true`, auch ohne Einträge. Beim Start merkt er sich den höchsten Journal-Eintrag und schickt ältere nie. Scheitert das Lesen (kaputte Datei, ungültige Config, neueres Schema), bleibt der letzte Stand, und der nächste Anlass liest erneut. Ob der Loop-Prozess lebt, prüft er im selben Takt über `instance.running` des Lesemodells, also nach der Regel aus BS §2.9.1 (Host, PID, Eintrag nach dem letzten Boot). Entsteht die Loop-Config erst, während der Watcher läuft, bemerkt er das über denselben Takt.

Was ein System zu einer Änderung meldet, unterscheidet sich: inotify nennt die Datei, FSEvents oft nur ein Verzeichnis, manche Systeme gar keinen Namen. Ein Ereignis auf einem beobachteten Verzeichnis selbst (libuv meldet es unter dessen eigenem Namen, Nodes rekursiver Watch unter Linux mit leerem) zählt wie eines ohne Namen, bei jeder Quelle oben: als Bewegung eines Refs oder als unbekannter Pfad im Arbeitsbaum.

Sync-Zustand und Konflikte (`sync.json`, `conflicts/` unter `.git/backe/`) werden ebenso beobachtet, entprellt über 150 ms, und nach jeder Bewegung von `HEAD` neu gelesen (`unpushed`); ändert sich das JSON von `sync status`, geht es als Ereignis `sync` hinaus. Ohne eigene Arbeitskopie gibt es weder Sync-Ereignisse noch periodischen Sync.

#### 2.4.2 Delta

Der Server hält je beobachtetem Backlog den zuletzt ausgelieferten Snapshot (BK, `loadSnapshot`). Bei einer Änderung:

1. Geänderte Pfade bestimmen: `git diff --name-only -z <alt> <neu>` bei bewegtem `HEAD`, dazu die Pfade aus dem Arbeitsbaum-Watcher.
2. Nur diese Pfade aus dem Arbeitsbaum neu laden und den Snapshot fortschreiben (`snapshotAt`, samt den Pfaden aus `orphanedProjectPaths`). Vollständig neu geladen wird bei einer Änderung an `.backe/backlog.jsonc` (die `snapshotAt` nicht liest), bei einem Pfad, der keine einzelne Entitätsdatei ist (etwa ein gelöschtes Verzeichnis), und wenn das System zu einem Ereignis keinen Pfad nennt. Nennt ein Ereignis keine Datei (kein Name, ein Verzeichnis, ein verschwundener Pfad) oder lädt die Runde vollständig, gleicht sie zusätzlich den Arbeitsbaum ab wie das Sicherheitsnetz (§2.4.1 Punkt 5) und nimmt die dort geänderten Dateien mit; so kommt auch ein Kommentar ohne Commit sofort an. Scheitert das Laden (kaputte Config), bleibt der letzte Stand stehen, und die nächste Runde lädt vollständig.
3. Je Entitätsart vergleichen: neu oder geändert → `upsert`, verschwunden → `remove`. Dateien unter `comments/` und `attachments/` eines Issues ergeben einen Eintrag in `touched`; ein Verzeichnis dort zählt nicht selbst. Ein geänderter Body ergibt ebenfalls einen Eintrag in `touched`; den Body selbst trägt der Patch nicht (§3.4). Ob sich ein Kommentar oder Anhang geändert hat, entscheidet sein Inhalt, nicht das bloße Ereignis: Meldet derselbe Stand sich zweimal (Ref-Runde und Arbeitsbaum, oder `backe commit` nach einem Hand-Edit), steht das Issue nur einmal in `touched`.
4. Ein Patch mit fortlaufender Nummer `rev` geht an alle Abonnenten des Backlogs. Ändert sich nichts Sichtbares, entsteht kein Patch.

Ein Watcher beginnt zu beobachten, bevor er `HEAD` und den Snapshot lädt; was sich dazwischen ändert, kommt als Patch nach. Endet er, entsteht danach kein Patch mehr, und ein neues Abonnement startet einen neuen Watcher.

Abgeleitete Werte (`dependents`, `children`, offene Abhängigkeiten, Bereitschaft) stehen nicht im Patch; der Client rechnet sie selbst (§3.5).

#### 2.4.3 Event-Stream

`GET /api/b/<b>/events` liefert Server-Sent Events (§3.1):

| Ereignis | Daten |
| --- | --- |
| `hello` | `{rev, head}` direkt nach dem Verbinden |
| `patch` | `{rev, head, upsert: {issues?, projects?, sprints?, repos?, users?, config?}, remove: {issues?: [id], …}, touched?: [id], actors?: {id: [handle]}, problems?}` |
| `sync` | JSON von `sync status` |
| `loop` | Loop-Zustand wie `GET …/loop`, vollständig, nur bei Änderung |
| `loop_journal` | `{entries: […], restart?: true}`: neue Journal-Einträge seit dem letzten Ereignis, älteste zuerst. `restart: true` nach einer ersetzten `state.db` (§2.4.1 Punkt 6): `entries` stammen aus der neuen Datei; der Client verwirft alle älteren Einträge samt Seitenzeigern und lädt die Seite darunter |
| `reset` | `{}` — der Client lädt `/state` neu |

- **`actors`** nennt je Issue die Handles aus `Backe-Actor` der Commits seit dem letzten `head`, die Pfade dieses Issues ändern, sortiert und ohne Doppelte; nur für Issues, die im Patch stehen (`upsert`, `remove`, `touched`), und es fehlt, wenn leer. Hand-Edits im Arbeitsbaum haben keine Actors. Kommt eine Bewegung von `HEAD` erst eine Runde später als Patch heraus (kaputter Stand dazwischen), reisen ihre Actors mit. Der Client trennt damit fremde Änderungen von eigenen (§2.10, »Browser-Benachrichtigungen«).
- Jedes Ereignis trägt `id: <boot>:<rev>`; `boot` sind 8 Hex-Zeichen Zufall je Serverprozess, `rev` zählt je Backlog ab 0. Nur `patch` erhöht `rev`; `hello`, `sync` und `reset` tragen den aktuellen. Der Server hält die letzten 200 Patches. Verbindet sich ein Client mit `Last-Event-ID` neu, bekommt er die verpassten Patches; liegt `rev` außerhalb des Puffers oder stammt die ID aus einem früheren Serverprozess (anderes `boot`), bekommt er `reset`, ebenso bei einer ungültigen ID.
- **Reihenfolge beim Verbinden:** zuerst `hello`, dann die verpassten Patches oder `reset`, dann `sync` mit dem aktuellen Zustand, falls es eine Arbeitskopie gibt, dann `loop`, falls das Backlog eine Loop-Config hat. `loop` und `loop_journal` zählen wie `sync` nicht zu `rev` und stehen nicht im Puffer; verpasste Journal-Einträge holt der Client über `GET …/loop/journal`.
- **Client-Protokoll:** Der Client verbindet zuerst den Event-Stream und lädt `/state` nach `hello`. `/state.rev` ist der `rev` des Watchers, gelesen vor dem Laden des Zustands; der Zustand ist damit mindestens so neu wie `rev`, und Patches mit `rev` ≤ `state.rev` verwirft der Client. Ohne laufenden Watcher ist `rev` der zuletzt erreichte, sonst 0.
- **Neustart des Watchers:** Endet ein Watcher (30 s nach dem letzten Abonnenten) und startet derselbe Serverprozess später einen neuen, beginnt dieser mit dem `rev` nach dem letzten und leerem Puffer. Eine ältere `Last-Event-ID` ergibt so `reset`, nie fremde Patches.
- Alle 15 s ein Kommentar-Heartbeat (`: ping`), damit die Verbindung nicht stillschweigend abreißt.
- **Langsamer Client:** Ist der Socket-Puffer voll, hält der Server weitere Ereignisse zurück, statt sie im Speicher zu stapeln. Sobald er wieder schreiben kann, schickt er `reset` statt der übersprungenen; ein übersprungener Heartbeat verlangt kein `reset`.

### 2.5 Client-Zustand und Reactivity

- **Transport:** Eine Verbindung je Backlog kapselt `EventSource` und `fetch`. Sie ist ein `@spearwolf/eventize`-Emitter mit den Ereignissen `hello`, `patch`, `sync`, `reset`, `status` (`connecting`, `open`, `offline`) und `failed`: Der Stream kam nicht zustande oder ist endgültig zu. Den Grund verrät ein `EventSource` nicht; die Sitzung lädt dann `/state` und zeigt dessen Fehler samt `hint` statt der Ansicht, etwa für einen Backlog ohne Arbeitskopie oder ein 401 nach einem Neustart des Servers.
- **Store:** `@spearwolf/signalize` hält den Zustand feingranular — ein Signal je Entität (Issue, Projekt, Sprint, Repo, User), je Entitätsart ein Signal für die Menge der Keys, dazu Signale für Kontext, Config und Sync-Status. Abgeleitetes sind Memos: Graph (über `src/ops/graph.ts`), gefilterte und sortierte Listen je Ansicht, Board-Spalten, Suchindex.
- **Patch anwenden:** alle Änderungen eines Patches in einem Batch, damit jede Ansicht genau einmal neu rechnet. Ein Patch, der ein Issue betrifft, rendert nur die Zeilen, Karten und Tabs neu, die dieses Issue oder davon abgeleitete Werte zeigen (§3.6).
- **React-Anbindung:** ein Hook über `useSyncExternalStore`, der ein Signal oder Memo abonniert. Komponenten lesen nur über diesen Hook aus dem Store; React-State bleibt für lokalen UI-Zustand (offene Dialoge, Eingaben).
- **Optimistische Anzeige:** Board-Drag (§2.8) und Statuswechsel setzen eine Überlagerung (»ausstehend«) auf die betroffenen Issues. Auch Feldänderungen am Issue (Titel, Assignee, Projekte, Properties und so weiter) setzen sie, nicht aber die Änderung der Beschreibung: Bodies stehen nicht im Store (§3.4). Die Überlagerung fällt weg, sobald ein Patch mit dem `commit` der Antwort ankommt, und ebenso, sobald der Serverstand die überlagerten Felder zeigt; Letzteres gilt, weil ein Sync-Replay den Hash ändern kann oder zwei Writes in eine Watcher-Runde fallen und der Client ohne Git nicht weiß, ob ein `head` später ist. Bei einem Fehler fällt sie sofort, mit Meldung samt `hint`. Kommt nach einer erfolgreichen Antwort 5 s lang kein passender Patch, lädt der Client `/state` neu; das gilt für jeden Write, dessen Antwort einen `commit` trägt.
- **Ansichtszustand** — Filter, Sortierung, Gruppierung, offene Tabs, eingeklappte Bereiche — steht in der URL, soweit er teilbar sein soll (Filter, aktiver Tab), sonst je Backlog im `localStorage`. Zugriffe auf `localStorage` sind fehlertolerant; ohne ihn funktioniert die UI mit Defaults.

### 2.6 App-Layout

Nach `layout-tabs.png`:

```
backe · Backlogs for humans                         [Backlog ▾]  spw  ● synced  ◐
┌─────────┬───────┬───────────────┬───────────────┐
│ Backlog │ Board │ bk-7f3k2 SSO… ×│ bk-a91c0 Tok… ×│          [ Suche…  ⌘K ]  ⚙
└─────────┴───────┴───────────────┴───────────────┘
```

- **Kopfzeile:** Wortmarke; Backlog-Umschalter (Name und ID-Präfix aller registrierten Backlogs); Identität (Handle, bei fehlendem Key mit Marke »nur lesen«); Sync-Anzeige (`up to date`, `<n> unpushed`, `<n> conflict(s)`, `last sync failed`, `offline` — dieselben Zustände wie die Kopfzeile des CLI, BK §2.16.2); Theme-Umschalter.
- **Tab-Leiste:** `Backlog` und `Board` sind immer da und nicht schließbar. `Loop` steht dahinter, sobald für das Backlog eine Loop-Config existiert (§2.18), und ist ebenfalls nicht schließbar. Issue-Tabs (§2.9) öffnen sich aus jeder Ansicht per Klick und schließen per `×` oder Mittelklick; passen sie nicht in die Breite, scrollt die Leiste. Rechts das Suchfeld (§2.11) und `⚙` für Settings (§2.10), ebenfalls immer da.
- **Routing:** `/b/<backlog>/backlog`, `/b/<backlog>/board`, `/b/<backlog>/loop`, `/b/<backlog>/loop/<uuid>` (eine bestimmte Schicht, §2.18), `/b/<backlog>/issue/<id>`, `/b/<backlog>/settings/<abschnitt>`. Jede Ansicht ist per Link und nach Reload erreichbar. Ein Backlog-Wechsel ist ein Routenwechsel; offene Issue-Tabs gelten je Backlog.
- **Gelöschtes Issue** in einem offenen Tab: Der Tab bleibt, zeigt »gelöscht« und schließt erst auf Wunsch.
- **Tastatur:** `⌘K`/`Ctrl-K` fokussiert die Suche (nicht bei offenem Dialog oder Menü), `c` neues Issue, `Esc` schließt Dialoge. Alle Aktionen sind ohne Maus erreichbar.

### 2.7 Tab Backlog

Nach `backlog.png`: Filterleiste oben, darunter die Issue-Liste.

- **Filter** mit der Semantik von `issue list` (BK §2.18): State (Mehrfachauswahl, Default »offen«, auch `all`), Projekt (Baumauswahl, rekursiv oder `exact`), Sprint, Assignee (User, `me`, `none`), Creator, Repo, Modus (`ready`, `blocked`, `unblockable`), Properties (`=`, `>=`, `<=`, vorhanden), Text. Werte innerhalb eines Filters sind ODER-, verschiedene Filter UND-verknüpft. Kontextwerte (aktives Projekt, Sprint, Repo) filtern nicht mit; die Liste entspricht `issue list --all`. Text filtert sofort über Titel und vereinigt das mit den Treffern von `GET …/search` in Beschreibungen.
- **Darstellung:** Baum (Default, wie `issue list --tree`: Sub-Issues eingerückt unter ihrem Parent) oder flach. Sortierung `rank` (Default) oder `created` (BK §2.18).
- **Zeile:** State-Icon und State, ID, Titel, Assignee, Projekte und Sprints als dezente Chips, `⧗` bei offenen Abhängigkeiten, Fortschritt der Sub-Issues (`3/5`).
- **Aktionen:** Klick öffnet den Issue-Tab; Kontextmenü (Rechtsklick, Kontextmenü-Taste oder `Umschalt+F10` an der fokussierten Zeile) für State, Assignee, Rank (`top`, `bottom`: erste bzw. letzte Zeile), Löschen. Ziehen einer Zeile sortiert um (`issue_rank` mit `before`/`after`, natives Drag-and-drop des Browsers), nur bei Sortierung `rank`; `Alt+↑`/`Alt+↓` an der fokussierten Zeile ist die Tastaturalternative (§2.13). In der Baumdarstellung sortieren Ziehen und `Alt+↑`/`Alt+↓` nur unter Geschwistern, der Fokus folgt der Zeile. Hat der Anker keinen `rank`, schickt der Client einen `batch`: Jedes Issue ohne `rank` bis einschließlich zum Anker bekommt in der globalen Ordnung (BK §2.22) einen Rang am Ende, dann folgt die Verschiebung; ein Commit, die übrige Reihenfolge bleibt. `bottom` ankert dabei am letzten Issue, sobald es Issues ohne `rank` gibt. Umsortierungen einer Sitzung gehen nacheinander hinaus: Jede wartet, bis die vorige beendet ist, und rechnet dann gegen den Serverstand; die Vorschau steht trotzdem sofort. Ohne Schreibrecht gibt es weder Kontextmenü noch ziehbare Zeilen noch den Knopf »Neues Issue« (§2.12).
- **Live:** neue und geänderte Zeilen heben sich 1,5 s lang dezent ab, verschwundene blenden aus. Die Scrollposition bleibt stehen.
- **Virtualisiert:** gerendert werden nur sichtbare Zeilen.

### 2.8 Tab Board

Nach `board.png`:

- **Bahnen** (einklappbar) gruppieren nach Sprint (Default), Projekt, Repo oder gar nicht. Jeder Sprint, jedes Projekt und jedes Repo des Backlogs ist eine Bahn, auch ohne Issue — sonst ließe sich keine Karte in einen frischen Sprint ziehen. Offene Sprints zuerst, nach `start` absteigend, geschlossene eingeklappt am Ende; Projekte nach Pfad, Repos nach Name; eine Bahn »ohne Sprint« bzw. »ohne Projekt« oder »ohne Repo« zuletzt, und nur, wenn darin Issues stehen. Ein Issue in zwei Sprints steht in beiden Bahnen. Scrollt das Board waagerecht, bleibt der Kopf der Bahn (Klappknopf, Name, Anzahl) an der linken Kante stehen.
- **Spalten** sind die Hauptlinie (BK §2.6): `todo`, `in_progress`, `review`, `done`; `backlog` lässt sich einblenden. Innerhalb einer Spalte gilt die Sortierung nach `rank`, dann `created`.
- **Ansichtszustand:** Gruppierung, eingeblendete Spalte `backlog` und eingeklappte Bahnen stehen je Backlog im `localStorage` (§2.5); eine Bahn ohne eigenen Klappzustand ist eingeklappt, wenn ihr Sprint geschlossen ist. Das Board lädt als eigener Chunk, Backlog und Issue-Tab tragen seinen Code nicht mit.
- **Seitenzustände:** `blocked` und `on_hold` stehen in der Spalte ihres `paused_from`, mit deutlicher Marke `BLOCKED` bzw. `ON HOLD` (Skizze). `cancelled` und `rejected` stehen nicht auf dem Board.
- **Karte:** Titel (höchstens zwei Zeilen), ID, Assignee als Initialen, Marken für Seitenzustand, offene Abhängigkeiten (`⧗`) und Sub-Issue-Fortschritt.
- **Drag & Drop:**
  - in eine andere Spalte → `issue_move` in deren State, aus `done` heraus `issue_reopen` (BK §2.6). Aus `blocked`/`on_hold` heraus ist das der explizite Übergang nach BK §2.6. Auch einen Wechsel, den der Workflow nicht anbietet, schickt der Client; die Ablehnung des Servers sagt mehr als eine Karte, die nicht losfliegt;
  - innerhalb einer Zelle → `issue_rank` mit `before`/`after` der neuen Nachbarn. Der Rank gilt backlogweit (BK §2.22); die Karte landet in jeder Ansicht an der entsprechenden relativen Stelle. Nur hier ändert sich der Rang: Ein Spalten- oder Bahnwechsel behält ihn, die Karte steht in der Zielzelle an der Stelle ihres Rangs, und die Markierung beim Ziehen zeigt dort die ganze Zelle statt einer Einfügelinie;
  - in eine andere Bahn → das Sprint-, Projekt- oder Repo-Mitglied wird getauscht (`remove` alt, `add` neu). Wechseln Bahn und Spalte zugleich, gehen beide Operationen als **ein** `batch` und damit als ein Commit raus (BK §2.16.6). Ein Repo-Wechsel ist immer ein `batch` mit `issue.edit`, weil `issue_update` keine Repos kennt; entfernt wird der Eintrag wörtlich samt Ref (`api@main`), hinzu kommt der Name ohne Ref.

  Züge einer Sitzung gehen nacheinander hinaus, über dieselbe Warteschlange wie das Umsortieren im Tab Backlog (§2.7); die Vorschau steht sofort.
- **Abgelehnt** (strikter Workflow, `done` mit offenen Sub-Issues, Belegung): Die Karte springt zurück, die Meldung samt `hint` erscheint; das Zeilenpräfix, das BK den Fehlern eines `batch` voranstellt, fehlt darin, denn den Batch schreibt das Board, nicht der Nutzer. Bei der `done`-Sperre bietet ein Dialog die offenen Sub-Issues und »trotzdem« (`force`) an.
- **Tastatur und Kartenmenü** (§2.13): `Alt+↑`/`Alt+↓` an der fokussierten Karte verschiebt sie in ihrer Zelle, `Alt+←`/`Alt+→` in die Nachbarspalte derselben Bahn. Das Kartenmenü (Rechtsklick, Kontextmenü-Taste oder `Umschalt+F10`) bietet jeden Übergang ohne Maus, auch »Mit Begründung …« (`reason`), dazu Bahn und Rang. »Ganz oben« und »Ganz unten« gelten backlogweit wie im Tab Backlog, »Eine nach oben« und »Eine nach unten« in der Zelle und sind an ihrem Rand gesperrt. Steht die Karte noch in einer weiteren Bahn der Gruppierung, fehlt unter »Bahn« die Bahn »ohne …«: Die Karte käme dort nicht an. Nach `blocked` geht es nicht per Ziehen, sondern über das Kartenmenü, das `blocked_by` abfragt. Der Fokus folgt der Karte; geht sie in eine Zelle, die nicht zu sehen ist (ausgeblendete Spalte `backlog`, eingeklappte Bahn), bekommt ihn die nächste Karte der alten Zelle, sonst die vorige, sonst deren `+`.
- **Schnell anlegen:** `+` am Fuß jeder Zelle legt ein Issue nur mit Titel an, State = Spalte, Mitgliedschaft = Bahn; das Titelfeld bleibt für das nächste offen. »Mehr …« übergibt den Titel an den Dialog aus §2.12, vorbelegt aus Spalte und Bahn; nach dem Dialog steht der Fokus wieder auf dem `+`.
- **Ohne Schreibrecht** gibt es weder Kartenmenü noch Tastenzüge noch ziehbare Karten, weder `+` noch »Neues Issue« (§2.12).
- **Große Zellen:** Ab 100 Karten rendert eine Zelle nur die Karten in Sichtweite, die übrigen nehmen ihren Platz ein (Scrollbalken und Länge der Zelle stimmen). Landet eine Karte nach einem Tastenzug außerhalb davon, holt die Zelle sie ins Bild, und der Fokus folgt ihr; fällt die fokussierte Karte beim Scrollen aus dem Bild, bleibt der Fokus bei ihrer Zelle. Hilfsmittel hören Platz und Zahl aller Karten der Zelle, nicht nur der gerenderten. Ziel beim Ziehen ist immer die ganze Zelle; die Einfügestelle in derselben Zelle ergibt sich aus der Mitte der gezogenen Kopie gegenüber den Karten, wie sie im Moment des Ablegens stehen, auch wenn das Board unterdessen gescrollt hat. Gezogen wird mit dem primären Zeiger und der linken Taste, immer nur eine Karte zur Zeit.

### 2.9 Tab Issue

Nach `issue-details.png`. Ein Issue-Tab zeigt Felder und Beziehungen aus dem Client-Store (§2.5, §3.5), Beschreibung und Zeitleiste aus `GET …/issues/<id>`, Anhänge aus `GET …/issues/<id>/attachments`. Beide lädt er neu, wenn ein Patch das Issue in `upsert` oder `touched` nennt, und nach jedem Neuladen von `/state`.

**Aufbau:** Oben über die ganze Breite ID, Titel und Aktionen. Darunter ab 1024 px Breite zwei Spalten: links Beschreibung, Anhänge, Abhängigkeiten (§2.9.5) und die Zeitleiste mit dem Composer; rechts eine Spalte von 24 rem mit Feldern, Entscheidung (§2.9.6), Beziehungen und Properties. Schmaler steht alles untereinander: Felder, Entscheidung, Beschreibung, Beziehungen, Properties, Anhänge, Abhängigkeiten, Zeitleiste. Das DOM hat dieselbe Reihenfolge wie das Bild, damit Tab-Taste und Screenreader ihm folgen: schmal die eben genannte, breit erst die rechte Spalte, dann die linke, je von oben nach unten. Ein Wechsel der Breite ordnet die Teile nur um; offene Entwürfe bleiben.

#### 2.9.1 Kopf und Felder

- **Kopf:** ID (kopierbar), Titel.
- **Felder** (rechte Spalte, oben): State samt jüngster Transition-Begründung (BK §2.6), Assignee, Creator, `created`, Rank, Projekte, Sprints, Repos (mit Ref; der lokale Pfad aus `repo_locate` zum Kopieren), Pfad der Parents bis zur Wurzel.
- **Beziehungen** (rechte Spalte, unter der Entscheidung): `blocked_by`, `depends_on` (je mit State), `dependents`, Sub-Issues mit Fortschritt (`3/5 erledigt`).
- **Properties** (rechte Spalte, zuletzt): gruppiert nach Namespace, dem Teil vor dem ersten Punkt (`backstube.phase` steht in der Gruppe »backstube« als `phase`); Properties ohne Punkt stehen in einer Gruppe ohne Namen vorn. Jede Gruppe ist einklappbar, ihr Zustand steht je Backlog im `localStorage`. Schlüssel und Werte werden nie abgeschnitten, sie brechen um; JSON-Werte stehen formatiert und sind ab drei Zeilen einklappbar.
- **Bearbeiten** direkt am Feld: Titel, State (mit `reason`, bei `blocked` mit `blocked_by`), Assignee (niemand, ich, ein User; die Wahlen sind übersetzt, gesendet wird `null` oder das Handle), Projekte, Sprints, Abhängigkeiten, Parent, Properties. Deklarierte Properties (BK §2.24) bekommen ein Eingabefeld passend zu ihrem Typ (Auswahl bei `enum`, Zahl, Schalter, JSON); ihre `description` steht als Hilfetext daneben. Deklarierte Properties ohne Wert stehen eingeklappt unter »Weitere Properties (n)«, damit sie die Felder mit Wert nicht verdrängen. Jede Feldänderung ist ein `issue_update`, `issue_move`, `issue_resume` oder `issue_reopen`.
- **Aktionen:** Übernehmen (`issue_claim`, synchron, mit Fortschrittsanzeige; nicht bei einer Entscheidung, `type: decision`, die sich nicht claimen lässt und die der Block aus §2.9.6 beantwortet, BK §2.6; in einem Backlog der Version `1` ebenso nicht bei `props.kind` `decision` oder `question`), Fortsetzen (`issue_resume`, bei `on_hold`), Wiedereröffnen, Löschen (Dialog; bei Sub-Issues Wahl zwischen `orphan` und `recursive`, bei Verweisen anderer Issues `force`).
- **State und `done`:** Ein Statuswechsel ohne weitere Angaben gilt sofort. Der State-Dialog öffnet sich für `blocked` (mit `blocked_by`), für einen Wechsel mit Begründung und nach einer Ablehnung: Lehnt der Server `done` mit `open_children` ab, öffnet sich der State-Dialog, nennt die offenen Sub-Issues und bietet »Trotzdem abschließen« (`force`). Das gilt für jede Stelle, die den State ändert.
- **Ohne Schreibrecht** zeigt der Tab keine Schreibaktion: weder Editoren noch Aktionen noch Composer noch den lokalen Repo-Pfad (`repo_locate` ist ein Tool und verlangt Schreibrecht, §2.3.2). Der lokale Repo-Pfad wird erst auf Klick geholt, nicht beim Öffnen des Tabs, damit Repos ohne lokalen Pfad keinen Fehler in die Ansicht bringen.

#### 2.9.2 Beschreibung: Markdown und Mermaid

- **Rendering** für Beschreibungen, Kommentare und die Beschreibungen von Projekten, Sprints und Repos gleich: CommonMark mit GFM (Tabellen, Task-Listen nur lesend, Durchstreichung, Autolinks), Code-Blöcke mit Syntax-Highlighting, Links, Bilder, Emojis (Unicode direkt, `:shortcode:` wie auf GitHub).
- **Rohes HTML** wird nach einer Allowlist im Stil von GitHub bereinigt (etwa `details`/`summary` bleiben, Skripte, Event-Handler, `iframe` und `style` fallen weg).
- **Issue-IDs** im Text (`bk-7f3k2`, voller Präfix des Backlogs) werden zu Links, die den Issue-Tab öffnen, sofern das Issue existiert.
- **Relative Bildpfade** gelten relativ zum Issue-Verzeichnis, wie auf einer Forge: `![trace](attachments/trace.png)` zeigt den Anhang über den Anhang-Endpunkt (§2.3.1).
- **Externe Bilder** (`http:`/`https:`) lädt der Browser, soweit die CSP es erlaubt (§2.15). Ist der Schalter in Settings aus (§2.10), steht an ihrer Stelle ein Link auf das Bild mit dem Hinweis »Externes Bild blockiert« und dem Alternativtext; steht das Bild selbst in einem Link (etwa ein Badge), nur der Hinweis, ohne zweiten Link.
- **Mermaid:** Code-Blöcke mit der Sprache `mermaid` werden als Diagramm gerendert. Mermaid lädt erst, wenn ein solcher Block sichtbar wird; es läuft mit `securityLevel: 'strict'` und folgt dem Theme. Ein Syntaxfehler zeigt den Quelltext und die Fehlermeldung.
- **Bearbeiten:** Editor mit Umschalter Text/Vorschau. Ein in den Editor eingefügtes oder gezogenes Bild wird als Anhang hochgeladen (§2.3.2) und als relativer Bildlink eingefügt. Den Anhangsnamen wählt der Client: gültig nach `ATTACHMENT_NAME_RE`, eindeutig im Issue und mit Endung, sodass Datei- und Anhangsname übereinstimmen (BK §2.8). Solange ein Bild hochlädt, sind Speichern und Absenden gesperrt: Sonst ginge der Text ohne seinen Link hinaus. Beim Anlegen (§2.12) gibt es noch kein Issue; der Body enthält sofort die endgültigen Links, und die Bilder laden nach dem `issue_create` hoch, ein Commit je Bild, nur wenn ihr Link dann noch im Body steht. Speichern ist ein `issue_update` mit `body`.
- **Paralleles Ändern:** Meldet ein Patch während des Bearbeitens einen neuen Body, zeigt der Editor das an und bietet »meine Fassung speichern« oder »verwerfen und neu laden«. Stillschweigend überschrieben wird nichts.

#### 2.9.3 Kommentare und Verlauf

- Chronologisch nach Dateiname (BK §2.7): Kommentare und Transitionen (`from → to` samt Begründung) in einer Zeitleiste, mit Autor und Zeitpunkt.
- Neuer Kommentar mit demselben Editor wie die Beschreibung (`comment_add`). Bearbeiten und Löschen nur bei eigenen Kommentaren (`comment_edit`, `comment_delete`; BK §2.7); Transitionen in der Zeitleiste sind keine bearbeitbaren Kommentare.
- Neue Kommentare anderer erscheinen live.

#### 2.9.4 Anhänge

- **Liste** mit Name, Größe und Art; Hochladen per Dateiauswahl oder Drag auf den Tab; Entfernen (`attachment_rm`). Eine Datei, die neben einer Drop-Fläche landet, bleibt folgenlos: Der Browser öffnet sie nicht und verlässt die App nicht.
- **Bilder** (`png`, `jpg`/`jpeg`, `gif`, `webp`, `avif`, `svg`) direkt als Vorschau, per Klick vergrößert. SVG wird nur als `<img>` eingebunden, nie als Dokument.
- **Text, Code und JSON** bis 262 144 Bytes und gültigem UTF-8 (dieselbe Grenze wie `attachment_get`, BK §2.19) direkt mit Highlighting, einklappbar; Markdown-Anhänge gerendert wie §2.9.2. Größere Dateien und alle anderen Arten: Download. Der Server liefert nur Bilder und gültiges UTF-8 bis zu dieser Grenze inline (§2.15); HTML-Endungen gehen immer als Download.
- **URL-Anhänge** als Link mit Hostname.
- **Nicht geladene LFS-Anhänge** (BK §2.8) zeigen den Hinweis `git -C <wc> lfs pull`.

#### 2.9.5 Abhängigkeiten und Graph

Hat das Issue mindestens eine Kante in `depends_on`, `blocked_by` oder eine in Gegenrichtung — Abhängige sind Issues, die es in `depends_on` oder `blocked_by` nennen — oder einen Parent oder Sub-Issues, zeigt der Tab nach den Anhängen den Abschnitt »Abhängigkeiten« (einklappbar, wie in der Skizze) mit zwei Darstellungen. Kanten laufen von der Voraussetzung zum Abhängigen; `parent`-Kanten vom Sub-Issue zum Parent, denn ein Parent schließt erst mit seinen Sub-Issues ab (BK §2.23).

- **Graph** (Default): ein geschichteter Graph von oben nach unten — Voraussetzungen oben, das Issue in der Mitte hervorgehoben, Abhängige darunter. Durchgezogene Kanten für `depends_on`, gestrichelte für `blocked_by`, gepunktete für `parent`, die »Parent-Kanten zeigen« ausblendet (Default an). Mit Parent-Kanten zeigt der Graph die Nachbarschaft wie der Graph des Tabs Loop (§2.18): Parent, Sub-Issues und über den Parent die Geschwister, dazu deren Voraussetzungen und offene Entscheidungen; eine Legende nennt die Muster. Knoten zeigen ID, gekürzten Titel und State-Icon samt State; erledigte Knoten sind abgeschwächt (gestrichelter Rand, gedämpfter Titel, Kontrast nach §2.13), offene Voraussetzungen stark umrandet. Eine ID ohne Issue ist ein Knoten »fehlt«, zählt als offen und ist kein Link. Default-Tiefe 2 in jede Richtung; ein Knoten mit verborgenen Nachbarn klappt sie per `+n` in beide Richtungen auf und per `−` wieder zu. Über 150 Knoten fasst ein Sammelknoten den Rest zusammen; solange er da ist, klappt kein Knoten weiter auf, weiter geht es über den Tab des Nachbarn. Schwenken per Ziehen, Zoomen mit Strg und Mausrad, Pinch oder den Knöpfen; das Mausrad allein scrollt die Seite. Die Ansicht passt den Graphen ein, solange er lesbar bleibt, sonst steht das Issue in der Mitte; ein per Tastatur fokussierter Knoten außerhalb des Ausschnitts rückt in die Mitte. Diese Startansicht setzt der Graph bei jeder neuen Struktur (Knoten oder Kanten) neu, denn ein anderer Ausschnitt ist hier ein anderes Bild um dasselbe Issue; anders als der Graph des Tabs Loop (§2.18, §3.13). Klick auf einen Knoten öffnet seinen Issue-Tab. Die Graph-Fläche kennt Knotenarten mit eigenem Renderer und eigener Größe (der Tab Loop nutzt sie, §2.18); dieser Abschnitt zeigt nur Issue-Knoten einer Größe.
- **Baum:** dieselben Beziehungen als eingerückte Liste mit Links und Klappknöpfen, zugänglich für Screenreader und Tastatur; je Zeile aufklappbar, offen bis Ebene 2, ein Zyklus erscheint einmal mit Marke statt endlos, dieselbe Grenze von 150 Zeilen.

Graph oder Baum, »Parent-Kanten zeigen« und der Klappzustand des Abschnitts stehen je Backlog im `localStorage` (§2.5); aufgeklappte Knoten gelten nur, solange das Issue im Tab offen ist. Der Graph rechnet auf dem Client-Store (§2.5) und aktualisiert sich live. Layout-Engine und Graph-Komponente laden als eigener Chunk erst, wenn der offene Abschnitt sichtbar wird.

#### 2.9.6 Entscheidung beantworten

Ein offenes Issue mit `type: decision` (BK §2.25) zeigt in der rechten Spalte direkt unter den Feldern den Block »Deine Entscheidung«, mit Rand und Titel in Bernstein (`--attention`, §2.13), denn hier ist der Mensch dran. Das gilt nur, wenn die Entscheidung dem eigenen Handle zugewiesen ist (BS §2.10.1); sonst heißt der Block »Entscheidung«, nennt ihren Assignee (oder »niemand«) und bleibt ohne Bernstein, beantworten lässt sie sich mit Schreibrecht trotzdem. Je Option eine Karte mit Schlüssel, Titel, Folge und dem Knopf »Wählen«; der Vorschlag steht vorn und trägt die Marke »Vorschlag«. Optionen und Vorschlag kommen aus `decision.options` und `decision.recommended`, nie aus dem Body. Das Feld »Eigene Antwort« steht nur bei `decision.own`; eine optionale Begründung gibt es immer. Bei `decision.multi` sind die Optionen eine Mehrfachauswahl, und ein Knopf »Wählen« schreibt die Auswahl (RF §2.8). »Wählen« schreibt `issue_decide`: die Antwort in `answer` und `done` in einem Commit (RF §2.11.3); das ist die Antwort aus BS §2.10.1, und die Backstube setzt danach fort. Die Antwort baut dieselbe Funktion wie für `backe issue decide` (BK §2.25), sodass UI und CLI dieselbe Antwort schreiben.

**Fragebogen** (RF §2.11.5): Gehört die Entscheidung zu einem Fragebogen (dieselbe `backstube.ask.run`), stehen im Block alle seine offenen Fragen (`todo` oder `on_hold`) untereinander, dazu die, die die Triage schon beantwortet hat, mit ihrer Antwort und dem Knopf Veto. Ein Knopf »Wählen« schreibt dann je beantworteter Frage ein `issue.decide` in einem `batch`; Fragen ohne Antwort bleiben offen.

**Entschieden:** Eine Entscheidung in `done` zeigt an derselben Stelle den Block »Antwort« mit Wahl bzw. eigener Antwort, `answer.by`, `answer.at` und `answer.reason`; hat die Triage sie beantwortet und steht kein Veto daran, trägt er den Knopf Veto (`issue_reopen`, BS §2.10.3).

In einem Backlog der Version `1` (BK §2.15.3) beantwortet der Block auch eine Entscheidung mit `props.kind: decision`: Optionen aus den Properties, ersatzweise aus dem Body, und »Wählen« schreibt denselben Batch aus Kommentar, `decision.chosen` und `done` wie `backe issue decide` (BK §2.25).

Die Beschreibung einer offenen Entscheidung trägt die Marke »Entscheidungsvorlage« und, wenn es die eigene ist, denselben Bernstein-Rand, denn dort stehen Frage, Auslöser und Kipp-Punkt; der Block verlinkt auf sie (»Vorlage lesen«). Ein Issue, das auf offene Entscheidungen wartet (in `blocked_by`), zeigt an derselben Stelle je offene Entscheidung denselben Block mit deren ID und Titel, sodass der Mensch auch vom Arbeits-Issue aus antwortet. Ohne Schreibrecht zeigt der Block die Optionen ohne Knöpfe und Felder.

### 2.10 Tab Settings

> **Siehe RP §2.10 (`repos.md`):** Inhalt des Abschnitts Project-Repos.

Nach `settings.png`: einklappbare Abschnitte, auf breiten Bildschirmen mit Navigation links.

| Abschnitt | Inhalt | Writes |
| --- | --- | --- |
| Project-Repos | Nick, `url`, `default_ref`, mit Schreibrecht der Pfad auf diesem Host (RP §2.4); Prüfung per `repo_check`, Ergebnis flüchtig | `repo_add` (Pfad oder URL), `repo_rm` |
| Projects | Baum mit Titel, `lead`, Anzahl offener Issues | `project_create`, `project_mv`, `project_rm` (Dialog für `reassign`/`detach`) |
| Sprints | offene zuerst, mit `start`, `end`, Ziel; geschlossene eingeklappt | `sprint_create`, `sprint_update`, `sprint_close` (mit `carry_over`) |
| Users & Agents | Handle, Name, Art, Operator, Key-Fingerprints, widerrufene Keys | `user_add` (Public Key einfügen), `user_create_agent` (Key entsteht auf diesem Rechner, BK §2.12), `user_revoke_key`, `user_rm` |
| Backlog | `backlog.jsonc` lesend: Name, ID-Präfix, Admins, Workflow, Sync, Anhänge, deklarierte Properties samt Beschreibung; Sync-Status und Konflikte (BK §2.16.4) | `sync_now`; Konflikte lösen bleibt im CLI (Hinweis `backe sync resolve`) |
| Oberfläche | Theme, Sprache, externe Bilder in Beschreibungen (§2.9.2), Browser-Benachrichtigungen, Default-Gruppierung des Boards | nur `localStorage` |

- **Aufbau:** Alle Abschnitte stehen untereinander, Slugs `repositories`, `projects`, `sprints`, `users`, `backlog`, `interface`. `/settings/<abschnitt>` und jeder Klick in der Navigation, auch auf den schon gewählten Abschnitt, klappt ihn auf, rückt ihn ins Bild und fokussiert seinen Kopf. Der Klappzustand steht je Backlog im `localStorage` (§2.5). Settings lädt als eigener Chunk.
- **Listen:** Projekte als Baum (Unterprojekte unter ihrem Parent), mit Titel, `lead` und offenen Issues rekursiv wie `project list`; Sprints offen zuerst, dann geschlossene eingeklappt, je nach `start` absteigend; Projekte, Sprints und Repos tragen ihre Beschreibung (§2.9.2) und verlinken auf den Tab Backlog mit dem passenden Filter. Alle Listen folgen Patches live; ein Dialog, dessen Entität verschwindet, schließt sich.
- **Sprint bearbeiten:** »Bearbeiten« steht an jedem Sprint, offen wie geschlossen, und öffnet das Formular des Anlegens, vorbelegt aus dem Sprint und mit gesperrtem Slug. Gesendet wird nur, was sich geändert hat: ein geleertes Datum als `null`, ein geleertes Ziel als leerer Body; ein geleerter Titel ändert nichts, denn ein Sprint hat immer einen. Ohne Änderung ist »Speichern« gesperrt, ebenso bei einem Ende vor dem Start.
- **Bestätigung:** Entfernen eines Repos, Projekts oder Users, Widerrufen eines Keys und Schließen eines Sprints fragen nach. Was der Service sicher ablehnt, bietet der Dialog nicht an: Ein Repo, auf das Issues verweisen, lässt sich nicht entfernen (der Dialog nennt sie); ein Projekt mit Verweisen verlangt `reassign` oder `detach`; ein Projekt mit Unterprojekten hat kein »Entfernen«; ein Sprint-Ende vor dem Start sperrt das Anlegen.
- **Policy-Ausblendung:** Aktionen, die die Policy (BK §2.13 Punkt 4) für die aktuelle Identität sicher ablehnt, blendet die UI aus: Menschen legt nur ein Admin an; ein Mitglied legt Agents nur mit sich als Operator an; ein Agent legt keine User an; Keys widerruft nur der User selbst, der menschliche Operator seines Agents oder ein Admin; entfernen darf nur ein Admin, und nie einen Admin, sich selbst oder den Operator von Agents. Admin ist, wer in `admins` steht und Mensch ist. Was dennoch scheitert, meldet die UI wie jeden Fehler.
- **Backlog:** `.backe/backlog.jsonc` nur lesend (Name, ID-Präfix, Admins, Workflow, Sync, `verify`, Anhänge, deklarierte Properties); Sync-Status wie `sync status` samt Konflikten mit dem Hinweis `backe sync resolve`; `sync_now` zeigt danach, was geholt, eingespielt und gepusht wurde. `repo_check` zeigt seine Befunde je Repo mit Stufe, bis zur nächsten Prüfung.
- **Oberfläche:** Theme wie der Umschalter der Kopfzeile. Sprache: Server-Sprache (Default), Englisch oder Deutsch (§2.14). Externe Bilder: ausgeschaltet steht an Stelle eines Bildes von `http(s)` ein Link mit Hinweis; Anhänge bleiben Bilder. Die Default-Gruppierung gilt für Boards ohne eigene, im Board gewählte Gruppierung.
- **Ohne Schreibrecht** zeigt Settings keine Schreibaktion: weder Anlegen, Entfernen, Verschieben, Schließen, Widerrufen noch `repo_check`, `sync_now` oder den lokalen Repo-Pfad. Die Einstellungen der Oberfläche bleiben bedienbar.
- **Browser-Benachrichtigungen** (nach Zustimmung im Browser, nur solange die UI offen ist): ein Issue wird mir zugewiesen; ein Issue mit Assignee = ich ändert oder löscht jemand anderes; ein neuer Sync-Konflikt.
  - **Wann:** Nur Patches zählen, nie das Laden von `/state` (auch nicht nach `reset`). Ein Issue zählt, wenn `actors[id]` (§2.4.3) einen anderen Handle als meinen nennt: zugewiesen, wenn der Assignee vorher nicht ich war und danach ich ist; gelöscht, wenn es verschwindet und vorher mir gehörte; sonst geändert, wenn es vorher oder nachher mir gehört (Felder, Body, Kommentare, Anhänge). Ein Konflikt zählt, wenn seine ID im Sync-Status steht und seit dem Start der Benachrichtigungen (Öffnen des Backlogs oder Einschalten) noch nicht stand; der erste gesehene Status ist die Grundlinie.
  - **Bündeln und Klick:** Mehr als drei Issue-Meldungen eines Patches werden eine Sammelmeldung; ihr Klick öffnet den Tab Backlog mit `?state=all&assignee=<ich>`, denn ein gezähltes Issue kann inzwischen geschlossen sein. Sonst öffnet der Klick den Tab des Issues, bei einem Konflikt `/b/<b>/settings/backlog`, und holt das Fenster nach vorn. `tag` ist `backe:<backlog>:<id>` (`summary` statt der ID bei der Sammelmeldung), damit ein zweites Ereignis desselben Issues das erste ersetzt. Handles, IDs und Konflikt-Subjects stehen roh in den Texten.
  - **Schalter:** Checkbox in »Oberfläche«, Default aus, `localStorage`-Key `backe-ui-notifications`. Einschalten fragt bei Erlaubnis `default` den Browser und schaltet nur bei `granted` ein. Bei `denied` oder fehlender Notification-API ist die Checkbox gesperrt, ein Hinweis nennt den Grund. Angezeigt wird sie eingeschaltet, solange Schalter und Erlaubnis (`granted`) beide gelten.
  - **Ohne Identität** (kein Handle) gibt es keine Benachrichtigungen; Schreibrecht brauchen sie nicht.

### 2.11 Suche

- Feld in der Tab-Leiste, `⌘K`/`Ctrl-K` fokussiert es und markiert den Text. Die Suche läuft auf dem Client-Store, ohne Roundtrip; ihren Index rechnet der Client nur, solange die Suche offen ist oder Text hat.
- **Treffer** gruppiert und je Gruppe auf 8 begrenzt, der Rest als Zahl: Issues (Kurzform-ID nach BK §2.5 mit und ohne Präfix, Wörter im Titel, unscharf), Projekte (Pfad, Titel), Sprints (Slug, Titel), Repos (Name, URL), User (Handle, Name). Ein exakter ID-Treffer steht ganz oben.
- **Regeln:** Groß- und Kleinschreibung und Akzente zählen nicht (`cafe` findet »Café«). Jedes Wort der Anfrage muss treffen: als ganzes Wort, als Wortanfang, als Teil eines Feldes oder ab 4 Zeichen mit einem Tippfehler (eine Einfügung, Auslassung, Ersetzung oder Vertauschung). Eine Kurzform-ID braucht mindestens 3 Zeichen des Zufallsteils; ein fremder Präfix trifft nie. Reihenfolge: exakter ID-Treffer, dann Güte (ID-Anfang vor ganzem Wort vor Wortanfang vor Teilwort vor Tippfehler), bei Issues dann offene vor erledigten und die Ordnung von BK §2.22.
- **Auswahl** per Pfeiltasten und Enter oder Klick: ein Issue öffnet seinen Tab; ein Projekt, Sprint oder Repo öffnet den Tab Backlog mit dem passenden Filter, ein User mit `assignee`. Danach ist das Feld leer. `Esc` schließt die Liste, ein zweites `Esc` leert das Feld.
- Der letzte Eintrag »In Beschreibungen suchen« ruft `GET …/search` auf und zeigt die Treffer als eigene Gruppe am Ende derselben Liste, ebenfalls höchstens 8. Eine neue Eingabe verwirft sie; eine Antwort auf eine ältere Anfrage zählt nicht. Die Suche, auch in Beschreibungen, geht ohne Schreibrecht.

### 2.12 Issue anlegen

Dialog (`c` oder Schaltfläche in Backlog und Board): Titel (Pflicht), Beschreibung (Editor aus §2.9.2), State (Default `backlog`), Projekte, Sprints, Repos, Assignee, Parent, Abhängigkeiten, deklarierte Properties. Vorbelegt aus dem aktuellen Filter bzw. der Board-Bahn; mit Parent gilt die Vorbelegung von BK §2.23. »Nach dem Anlegen öffnen« öffnet den neuen Issue-Tab. Projekte, Sprints und Repos gehen immer ausdrücklich mit `issue_create`, ohne Kontext-Default des Servers: Was der Dialog zeigt, ist, was angelegt wird. Ein Anlegen-Dialog sperrt »Anlegen«, solange eine Property ungültig ist. Ohne Schreibrecht fehlt der Knopf, und `c` tut nichts; `c` gilt ohne Modifier und nicht in `input`, `textarea`, `select`, `[contenteditable]` oder bei offenem Dialog oder Menü.

### 2.13 Design und Theme

- **Basis:** shadcn/ui auf Tailwind mit neutraler Grauskala und einer Akzentfarbe Lila (`--brand`). Lila tragen der gewählte Tab, der Fokusring und im Tab Loop alles, woran die Backstube gerade arbeitet. Bernstein (`--attention`) heißt »du bist dran«, Rot (destruktiv) Fehler und gescheiterte Phasen. Grün gibt es nicht, damit »arbeitet« und »erledigt« nicht verwechselt werden können.
- **Zustände** unterscheiden sich über Icon und Beschriftung (Icon-Set `lucide`); Farbe kommt hinzu, ersetzt sie aber nie. `blocked` zeigt zusätzlich eine kräftige Umrandung (Skizze).
- **Theme:** hell, dunkel oder System; Umschalter in der Kopfzeile, gespeichert im `localStorage`. `index.html` lädt vor allen Styles synchron `/theme.js`, das das Theme setzt, damit nichts aufblitzt; ein Inline-Skript verbietet die CSP (§2.15). Ebenso synchron vor dem ersten Modul setzt `/zod-config.js` Zod auf `jitless`: Sonst prüft Zod beim Anlegen jedes Objekt-Schemas per `eval`, ob es kompilieren darf, die CSP blockt das, und Firefox meldet es als Fehler in der Konsole.
- **Schrift:** System-Schrift, IDs und Code in Monospace.
- **Zugänglichkeit:** Kontrast WCAG AA in beiden Themes, sichtbarer Fokus, ARIA-Rollen für Tabs und Menüs, Tastaturalternative zu jedem Drag & Drop.

### 2.14 Sprache

Die UI ist wie das CLI englisch oder deutsch, nie gemischt. Default ist die Sprache des Servers (`lang` aus `/api/backlogs`, bestimmt nach BK §2.18), umstellbar in Settings; die Wahl gilt für alle Backlogs dieses Browsers (`localStorage`). Ein Wechsel rendert Kopfzeile und Ansicht neu, die Verbindung zum Server bleibt. Fehlertexte aus dem Service-Layer (`message`, `hint`) kommen in der Sprache des Servers. Weicht die UI-Sprache davon ab, bleiben sie in der Server-Sprache (§4.1). Backlog-Inhalte (Titel, Beschreibungen, Commit-Subjects) werden nie übersetzt.

### 2.15 Sicherheit

Die UI kann signierte Commits im Namen des Nutzers erzeugen. Jede Webseite im selben Browser kann Anfragen an `127.0.0.1` schicken; davor schützt Folgendes:

- **Nur lokal:** Bind auf `127.0.0.1`.
- **Sitzungs-Token:** 32 Zufallsbytes je Serverprozess (64 Hex-Zeichen), nur in der Start-URL auf stdout. Die erste Anfrage mit `?token=` setzt ein Cookie `backe_ui_<port>`, z. B. `backe_ui_8002` (`HttpOnly`, `SameSite=Strict`, `Path=/`), und antwortet mit 303 auf dieselbe URL ohne Token. Cookies gelten nicht je Port; der Port im Namen verhindert, dass zwei Instanzen auf verschiedenen Ports sich die Sitzung verdrängen. Jede Anfrage braucht das Cookie, nicht nur die API: Seiten und statische Dateien ebenso. Ohne gültiges Cookie antwortet die API mit 401 und dem Hinweis, die URL aus der Konsole zu öffnen, jeder andere Pfad mit einer HTML-Seite und 401. Schickt der Browser mehrere Cookies dieses Namens, genügt eines mit dem gültigen Token. Wer das Token hat, schreibt als die Identität der UI. Hingenommenes Risiko: Der Browser schickt das Cookie auch an andere Server auf `127.0.0.1`, denn Cookies trennen keine Ports und `SameSite` ebenso wenig; vor schreibenden Anfragen fremder Seiten schützt deshalb die `Origin`-Prüfung, die den Port einschließt.
- **DNS-Rebinding:** Der `Host`-Header muss `127.0.0.1:<port>` oder `localhost:<port>` sein, Groß- und Kleinschreibung zählt nicht, sonst 403 (API als Fehler-JSON, sonst als HTML-Seite). Auf Port 80 gilt für `Host` und `Origin` auch die Form ohne Port, denn Browser lassen den Default-Port weg.
- **CSRF:** Ein vorhandener `Origin` muss bei jeder Anfrage der eigene sein; jede Anfrage außer GET und HEAD braucht ihn. Schreibende Anfragen verlangen zusätzlich `Content-Type: application/json` (Upload: `application/octet-stream`), sonst 403, bevor ein Byte des Bodys gelesen wird (§2.3.2).
- **Referrer:** Jede Antwort trägt `Referrer-Policy: no-referrer`.
- **Content-Security-Policy** der App: `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' https: data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`. `unsafe-inline` bei Styles braucht Mermaid.
- **Anhänge** werden mit `X-Content-Type-Options: nosniff` und `Content-Security-Policy: sandbox` ausgeliefert. Inline (`Content-Disposition: inline`) gehen nur Bilder (`png`, `jpg`/`jpeg`, `gif`, `webp`, `avif`, `svg`) und gültiges UTF-8 bis 262 144 Bytes hinaus, Letzteres als `text/plain; charset=utf-8`; alles andere als `attachment`. Die HTML-Endungen `html`, `htm`, `xhtml` und `xht` gehen nie inline hinaus. Dateinamen stehen in `Content-Disposition` als `filename*=UTF-8''…` (RFC 8187).
- **Markdown** wird bereinigt (§2.9.2), Mermaid läuft strikt.
- **Uploads** bestimmen nie einen Pfad: Der Name ist ein Anhangsname nach BK §2.8 und wird geprüft, bevor ein Byte des Bodys gelesen wird. Die Bytes landen in einer Datei `upload-<uuid>` im Temp-Verzeichnis des Serverprozesses (`backe-ui-*` im Temp-Verzeichnis des Systems, Modus 0700, angelegt beim ersten Upload, entfernt beim Ende des Servers). Die Datei entsteht exklusiv mit Modus 0600 — ein vorhandener Pfad, auch ein Symlink, wird nie beschrieben — und verschwindet nach dem Upload in jedem Fall, auch nach einem Fehler oder Abbruch. Der Server schreibt nur bis zur Grenze `attachments.max_bytes` und bricht beim ersten Byte darüber ab (§2.3.2); geladen wird der Anhang nur aus diesem Verzeichnis.

### 2.16 Technik und Paket

- **Server:** `node:http` ohne Framework; SSE ohne Bibliothek; statische Auslieferung von `dist/ui/` mit `Cache-Control: public, max-age=31536000, immutable` unter `/assets/` und `no-cache` sonst; `index.html` ist Fallback für Pfade, deren letztes Segment keinen Punkt hat, und fehlt sie, kommt eine eingebaute Platzhalterseite. Keine neue Runtime-Abhängigkeit (BK §2.20).
- **Frontend** (alles `devDependencies`, gebündelt nach `dist/ui/`): Vite, React, TypeScript strict, Tailwind CSS, shadcn/ui (Radix), `lucide-react`, `@spearwolf/signalize`, `@spearwolf/eventize`, `react-markdown` mit `remark-gfm`, `rehype-raw` und `rehype-sanitize`, Syntax-Highlighting mit Sprachen auf Abruf, `mermaid`, Graph-Darstellung (§3.8: `@xyflow/react` mit `@dagrejs/dagre`), Drag & Drop mit `@dnd-kit`, Listen-Virtualisierung mit `@tanstack/react-virtual`. Versionen pflegt Renovate (BK §2.21).
- **Code-Splitting:** Mermaid, Board, Graph und Highlighting-Sprachen sind eigene Chunks und laden erst bei Bedarf. Lädt der Chunk von Board oder Graph nicht (etwa nach einem Update mit neuen Dateinamen), zeigt die Ansicht an seiner Stelle eine Meldung, der Rest der App bleibt bedienbar. Budget für den initialen Chunk: 300 KB gzip.
- **Build:** `pnpm build` baut CLI (tsdown) und Frontend (`vite build` → `dist/ui/`). Entwicklung: `pnpm dev:ui` startet den Vite-Dev-Server mit Proxy `/api` auf ein laufendes `backe ui`. Das Proxy-Ziel ist `BACKE_UI_PORT` (Default 8002). Dessen `Origin`-Prüfung erlaubt zusätzlich den Ursprung aus `BACKE_UI_DEV_ORIGIN`, sofern gesetzt. Cookies trennen keine Ports: Im Dev-Betrieb wird erst die Konsolen-URL von `backe ui` geöffnet (sie setzt das Sitzungs-Cookie), danach `http://127.0.0.1:5173/`.
- **Lint und Typen:** Biome und `tsc` decken `web/` mit ab (eigene `tsconfig` mit DOM-Typen).
- **Paket:** Der Tarball enthält zusätzlich `dist/ui/**`: `index.html`, `theme.js`, `zod-config.js`, `favicon.svg` (Graustufen, eigenes `prefers-color-scheme`) und `assets/`. `scripts/check-ui-build.ts` prüft nach jedem Build Reihenfolge und Vollständigkeit dieser Dateien sowie das Budget des initialen Chunks und meldet dessen gzip-Größe. Der Pack-Smoke-Test (BK §2.21) misst den Anteil von `dist/ui/` am Tarball gegen die Schwelle aus §3.9, startet `backe ui --port 0`, ruft die Start-URL samt Token und `/api/backlogs` ab und beendet den Server per SIGTERM. Gemessen mit Version 0.4.0: Tarball 2 312 037 B, davon `dist/ui/` 1 993 369 B (gzip -9, Differenz zweier Packläufe mit und ohne `dist/ui/`; unkomprimiert 6,9 MB), initialer Chunk 244 310 B gzip vom Budget 307 200 B. Über 500 kB roh liegen nur der Einstieg und der Lazy-Chunk des ELK-Layouts von Mermaid; die Warnschwelle von Vite steht darum auf 2 048 kB, das Budget prüft `check-ui-build.ts`.
- **Browser:** aktuelle Versionen von Chromium, Firefox und Safari.

### 2.17 Performance-Ziele

Prüfbar mit einem Benchmark-Backlog von 10⁴ Issues auf localhost:

| Messgröße | Ziel | gemessen |
| --- | --- | --- |
| `GET /state` (Server, ohne Netz) | ≤ 1 s | 779 ms kalt, 656 ms warm (Median) |
| Erste vollständige Darstellung des Tabs Backlog nach dem Laden | ≤ 1,5 s | 770 ms, mit CPU-Drosselung 4× 1 085 ms (Median) |
| Write im CLI bis zur sichtbaren Änderung in allen offenen Ansichten (Arbeitskopie des Hosts) | ≤ 300 ms | höchstens 6 ms nach dem Ende des CLI-Prozesses, 44 ms nach der Bewegung des Refs (Backlog, Board, Issue-Tab) |
| Board-Drag bis zur optimistischen Anzeige | im selben Frame | im ersten Frame nach dem Loslassen (16,4 ms), kein Frame über 17 ms bei Start und Ziehen, auch mit 7 600 Karten in einer Bahn |
| Scrollen durch die Liste | ohne Frame-Drops bei 60 Hz | 0 Drops in 4 s, auch mit CPU-Drosselung 4× |
| Commit in `state.db` bis zur sichtbaren Änderung im Tab Loop | ≤ 500 ms | 261 ms, mit CPU-Drosselung 4× 264 ms (Median); davon 250 ms Entprellung (§2.4.1 Punkt 6). Mit vollem Graphen (Schicht mit 150 Issues, 150 Merge-Kreisen und dem Start), gemessen am Knoten im Graphen: 263 ms, mit CPU-Drosselung 4× 278 ms (Median) |

Gemessen mit `scripts/bench-ui.ts` (§5 »Performance«): 10⁴ Issues, je fünf Läufe, Chromium headless auf einem Ryzen 9 7900X3D (24 Threads, 60 GB RAM, Linux), Node 26. »Im selben Frame« heißt: Im ersten `requestAnimationFrame` nach dem Loslassen steht die Karte in der Zielzelle, und dieser Frame kommt ohne Frame-Drop (≤ 25 ms); ein Frame-Drop ist ein Abstand zweier Frames über 25 ms. Der CLI-Prozess eines Writes selbst braucht in diesem Backlog rund 3,5 s; das ist der Schreibpfad von BK (Snapshot und Policy-Prüfung), nicht die UI. Der Tab Loop läuft gegen einen Fake-Loop ohne Engine (`config.jsonc` mit zwei Slots, eine lebende Instanz, kein Auftrag), für den vollen Graphen mit einer offenen Schicht aus den ersten 150 Issues, jedes mit einem gemergten Merge-Job, sodass der Graph 150 Issues, 150 Merge-Kreise und den Start zeigt: Je Lauf wechselt ein Slot sein Issue in einer Transaktion, gemessen wird vom Ende des `COMMIT` bis zu dem Moment, in dem der Knoten des neuen Issues im Graphen den Slot nennt (die beiden Werte ohne Graphen davor bis zu dem Moment, in dem die ID des neuen Issues im Tab stand).

Verfehlt die Umsetzung ein Ziel, ist das ein offener Punkt mit Messung, kein stilles Nachgeben.

### 2.18 Tab Loop

Der Tab zeigt den Zustand der Backstube (BS) für dieses Backlog, live: was läuft, worauf was wartet, was den Menschen braucht. Er erscheint, sobald `<BACKE_HOME>/loop/<backlog>/config.jsonc` existiert, und zeigt den Zustand auch dann, wenn `backe loop run` gerade nicht läuft, dann als letzten bekannten Stand mit der Marke »Loop läuft nicht«.

```
┌ Slots ────────────────┐ ┌ Graph ────────────────────────────────────────────┐
│ bs-w1  bk-7f3k  build │ │   [bk-1a2b  ✓ gemergt]                            │
│ bs-w2  bk-9c2e  spec  │ │          │                                        │
│ bs-rv  bk-4d1f  review│ │   [bk-7f3k  spec ✓ plan ✓ ▶ build · r1/3 · w1]    │
├ Merge-Queues ─────────┤ │        │                    │                     │
│ webapp → main         │ │   [bk-8e0c ⧗ wartet]   [bk-2b9a ⧗ wartet]         │
│ ▶ bk-4d1f  3/5 verify │ │                                                   │
│   bk-5aa0  wartet     │ └───────────────────────────────────────────────────┘
├ Braucht dich ─────────┤ ┌ Journal ──────────────────────────────────────────┐
│ ⚠ bk-3f07 eskaliert   │ │ 10:42:07  spawn   bk-9c2e spec   Dispatch 3.2  ✓  │
│ ? bk-6c11 Rückfrage   │ │ 10:41:55  verify  bk-4d1f        Merge 4       ✓  │
└───────────────────────┘ └───────────────────────────────────────────────────┘
 Loop läuft · letzter Tick vor 12 s · [⏸ Pause]
```

- **Statuszeile:** Loop läuft oder läuft nicht (Instanz, BS §2.9.1), Zeit seit dem letzten Tick, »Schicht« mit den ersten acht Zeichen der UUID, solange eine offen ist, pausiert (alles oder einzelne Repos), der Knopf Pause bzw. Weiter. Hat die Bremse bei systemischen Harness-Fehlern alles angehalten (BS §2.6.5), nennt die Statuszeile den Harness und die Zahl seiner Sessions ohne abgeschlossenen Turn. Sind nur einzelne Repos pausiert, stehen beide da: Pause hält alles an, Weiter hebt jede Pause auf, auch die eines Repos ohne eigene Queue.
- **Graph** (Hauptansicht): die Mitglieder der gezeigten Schicht (BS §2.14), offen wie erledigt, in der Standardansicht dazu die offenen Issues aus `scope` (offene Issues der Aufträge, BS §2.3.1, und alle, die ein Slot, der Reviewer oder die Triage hält), die noch kein Tick aufgenommen hat; ohne jede Schicht der `scope`. Entscheidungen in `blocked_by` eines Issues im Bereich sind Mitglieder (BS §2.9.3) und stehen so auch bei einem Issue-Auftrag im Bild, wenn sie direkt an den Menschen gehen, und bleiben es nach der Antwort. Erledigte direkte Voraussetzungen eines Mitglieds, die selbst keins sind, stehen abgeschwächt wie in §2.9.5 dabei. Kanten wie in §2.9.5: `depends_on` durchgezogen, `parent` gepunktet; ein aufgeteiltes Issue (BS §2.5.5) steht über seinen Teilen und zeigt ihren Fortschritt (`3/8`). Layout von oben nach unten mit derselben Graph-Komponente und demselben Chunk wie §2.9.5, ebenso Schwenken, Zoomen und die Grenze von 150 Knoten mit Sammelknoten; reicht sie nicht, stehen offene Issues zuerst, dann erledigte Mitglieder von neu nach alt, und der Sammelknoten nimmt die ältesten erledigten auf. Ein erledigtes Mitglied ohne `settled_at` zählt dabei als neuestes: Es ist eben erst erledigt und bekommt seine Zeit mit dem nächsten Tick. Ein Auswahlfeld beschränkt den Graphen auf einen Auftrag; »Nur aktiv« zeigt nur Issues mit laufender Phase, auch im laufenden Job einer Merge-Queue, und ihre direkten Nachbarn.
- **Knotenarten:** Neben Issues kennt der Graph drei Arten von Knoten. Der **Start** der gezeigten Schicht ist ein Kreis mit Icon, daneben die Startzeit; Datum, Aufträge der Schicht und UUID stehen im Titel, einen Klick hat er nicht. Von ihm führt eine dünne, lang gestrichelte Kante der Art `start` zu jedem Issue und jeder Entscheidung im Bild ohne eingehende Kante, nicht zu einer abgeschwächten Voraussetzung, die selbst nicht im Bild ist; unter einer beendeten Schicht nur zu ihren Mitgliedern, denn ein Issue, das ein neuer Auftrag in den Bereich bringt, gehört ihr nicht. Ohne Schicht (Rückfall auf `scope`), unter »Nur aktiv« und ohne jeden Knoten im Bild gibt es ihn nicht. Ein **Merge** gehört zu einem Issue im Bild, sobald es einen Merge-Job hat, der seine Arbeit mergt (jede Art außer `docs` und `revert`, BS §2.6.3), verbunden durch eine Kante der Art `merge`; ein Issue nur mit Doku-Merges oder Reverts hat keinen. Sein Stand kommt aus dem jüngsten dieser Jobs: in der Queue mit dem Platz dieses Jobs, läuft mit Schritt (`3/5 verify`), gemergt mit Ziel, Commit und Zeit, gescheitert (Konflikt, Verify rot, Push abgelehnt) mit Zeit, dazu die Zahl der Versuche (diese Jobs). Ist er gemergt und danach ein `revert` gemergt, steht der Merge auf »zurückgenommen« mit Commit und Zeit des Reverts; ein Revert, der aussteht, läuft oder scheitert, ändert nichts. Der Merge ist ein Kreis mit dem Icon seines Stands, daneben der Stand als Text (`Queue 2`, `3/5 verify`, `main · 3e1f9a2 · 10:20:07`, `Konflikt, Versuch 2 · 10:20:07`); wird es eng, kürzt der Name des Ziel-Branches, Commit und Zeit bleiben stehen, der volle Text steht im Titel. Mehr als ein Versuch steht als Zähler am Kreis, für Screenreader im Namen des Knopfs, nur einmal, wo der Text den Versuch schon nennt. Lila heißt läuft, Rot gescheitert, gemergt hat keinen Akzent, in der Queue und zurückgenommen sind gedämpft; zurückgenommen ist zudem gestrichelt und trägt ein eigenes Icon, damit es nie wie ein gelungener Merge aussieht. Ein Klick öffnet die Schnellansicht des Issues und filtert das Journal darauf. Die `depends_on`-Kanten eines Issues mit Merge beginnen an diesem: Erst der Merge erfüllt die Voraussetzung. `parent`- und `blocked_by`-Kanten bleiben am Issue. Jedes Issue vom Typ `decision` (in Formatversion 1 auch mit `props.kind: decision`, backe.md §2.25) ist eine **Entscheidung**, auch die Frage an die Triage; mit `backstube.asked_by` ist sie eine Rückfrage. Sie ist ein abgerundeter Knoten mit Fragezeichen, Art (»Rückfrage« bzw. »Entscheidung«), ID, Titel und der Zeile ihres Stands in Icon, Text und Farbe: Lila »Triage prüft«, Bernstein »von der Triage an dich« und »braucht deine Antwort«, jeder andere Stand gedämpft, ein erledigter dazu gestrichelt und abgeschwächt wie ein erledigtes Issue; prüft die Triage, bewegt sich das Icon wie beim laufenden Merge, außer bei `prefers-reduced-motion`. Ein Klick öffnet ihre Schnellansicht; die Zeile des Stands beschreibt den Knopf, so hört auch, wer per Tab durch den Graphen geht, wer dran ist, wie die Tonzeile beim Issue. Der Fokusring liegt bei Issue und Entscheidung innen am Rand. Ihr Stand, die erste zutreffende Regel gilt: offen an der Triage (ihr zugewiesen, Route weder `answered` noch `invalid`) mit laufendem Lauf der Triage an ihr oder an der ersten Frage ihres Bündels (die offenen Fragen an die Triage mit demselben `backstube.asked_by`, BS §2.10.3) »Triage prüft« mit Slot und Laufzeit des Laufs; offen mit `backstube.vetoed` oder mit Route `answered` bzw. `invalid` (wieder geöffnet, das Veto ist noch nicht gebucht) »Veto, wieder offen«; offen an der Triage (ihr zugewiesen, von ihr nicht schon entschieden) ohne laufenden Lauf für sie oder ihr Bündel »wartet auf die Triage« (wartet auf einen Slot, Triage pausiert, Fehlversuche erschöpft); offen an dich mit Route `escalated` »von der Triage an dich«; offen an dich »braucht deine Antwort«; offen sonst »Entscheidung für <Assignee>«; erledigt mit Route `answered` ohne Veto »Triage: <Option>«; erledigt mit Route `invalid` »Triage: ungültig«; erledigt ohne Antwort (weder `answer` noch, ohne Typ, `decision.chosen`) »abgebrochen«, etwa eine verwaiste Frage, deren Issue erledigt ist, oder eine abgelehnte Entscheidung; sonst beantwortet, mit wem und der gewählten Option bzw. der eigenen Antwort (ohne Typ `decision.chosen`). Die Zeit einer erledigten Entscheidung ist `settled_at` der Mitgliedschaft. Die Kante zum fragenden Issue ist die vorhandene `blocked_by`-Kante; der Ton »Triage prüft: <IDs>« am fragenden Issue bleibt. Die Grenze von 150 zählt Issues und Entscheidungen; Start und Merges kommen mit ihren Issues und zeigen nie auf eines, das im Sammelknoten liegt. Die Liste führt Entscheidungen weiter als Zeilen, die Schnellansicht mit ihrem Ton. Im Graphen entfallen am Issue die Marken »in der Merge-Queue« und »im Merge«, der Merge-Knoten zeigt sie; die Liste behält sie.
- **Ansicht:** Die Startansicht wie in §2.9.5 (eingepasst, solange lesbar, sonst das erste Issue mit laufender Phase in der Mitte) setzt der Graph nur beim Einhängen, beim Wechsel der Schicht und bei einem Filterwechsel (Auftrag, »Nur aktiv«), nicht bei jeder neuen Struktur (§3.13). Das Layout bekommt Knoten und Kanten in fester Reihenfolge (nach ID), nicht in der der Knotengrenze: Erledigen verschiebt darum keinen Knoten, der Knoten ändert nur sein Aussehen. Rechnet das Layout wegen neuer Knoten oder Kanten neu, hält der Graph den Knoten, dessen Mitte der Bildmitte am nächsten liegt und der vorher wie nachher dasteht, an seiner Bildschirmposition (Anker): Die Ansicht verschiebt sich um dessen Versatz, der Zoom bleibt; ohne gemeinsamen Knoten bleibt die Ansicht, wie sie ist. Die Knoten gleiten in 200 ms an ihren neuen Platz und die Ansicht im selben Takt mit, sodass der Anker stillsteht; sonst gleitet die Ansicht nicht, Schwenken und Zoomen folgen der Hand ohne Verzug. Die Kanten sind verborgen, solange die Knoten gleiten, und blenden danach ein; nie stehen Kanten getrennt von ihren Knoten. Eine Startansicht zeigt alles sofort an seinem Platz: Kein Knoten gleitet in sie hinein, keine Kante blendet ein. Bei `prefers-reduced-motion` springen Knoten und Ansicht, die Kanten sind sofort da, der Anker hält trotzdem.
- **Knoten:** ID, gekürzter Titel, der Ton des Knotens, ein Phasen-Stepper des Workflows aus `issue_workflows` des Lesemodells, ersatzweise aus `backstube.workflow`, Slot bzw. Reviewer, Laufzeit der Phase, Runde `r<round>/<limit>` ab der ersten Runde, Marken für eskaliert, `on_hold`, `blocked` und »in der Merge-Queue« mit Position, »im Merge« mit dem Schritt des laufenden Jobs (`3/5 verify`, wie unter Merge-Queues); die beiden letzten stehen nur in Liste und Schnellansicht, im Graphen zeigt sie der Merge-Knoten des Issues. Der Ton sagt in Icon, Text und Farbe des linken Rands (§2.13), wer dran ist: »arbeitet« (eine Phase läuft, auch die Phase `merge` als laufender Job ihrer Queue ohne Session, BS §2.6.3; Lila), »braucht deine Antwort« (eine offene Entscheidung an dich, Bernstein; sie durchläuft keinen Workflow und hat keinen Stepper), »Entscheidung für <Assignee>« (eine offene Entscheidung an jemand anderen oder niemanden, ohne Akzent, Rand in gedämpftem Grau), »braucht dich« (`on_hold` oder abgelehnte Kommandos an der Allowlist, Bernstein), »hängt« (die Phase hängt; die Backstube startet sie selbst neu oder eskaliert sie, darum ohne Akzent, Rand in gedämpftem Grau), »wartet auf deine Antwort: <IDs>« (blockiert auf offenen Entscheidungen an dich, nur diese IDs; Rand in schwachem Bernstein), »Triage prüft: <IDs>« (blockiert auf offenen Fragen an die Triage, BS §2.10.3, Lila, denn die Backstube arbeitet daran), »gescheitert« (Rot); erledigte und ruhende Knoten haben keinen. Hat das Issue einen Verlauf (BS §2.14), nennt die Tonzeile dahinter Phase und Durchgang des laufenden bzw. letzten Schritts (`arbeitet · build, Durchgang 3`). Der Stepper bleibt eine Zeile aus den Phasen des Workflows; jede trägt aus dem Verlauf ein Zeichen je Durchgang: `●` erledigt (beim Merge: gemergt), `↩` zurückgewiesen, `✕` gescheitert, hängt oder abgebrochen (beim Merge: Konflikt, Verify rot, Push abgelehnt), `?` Rückfrage offen, `◐` läuft (beim Merge auch: in der Queue), `○` steht aus. `build ●●◐ review ↩↩○ merge ○` liest sich: zwei Builds fertig, der dritte läuft, zwei Reviews haben zurückgewiesen, das dritte und der Merge stehen aus. Ab fünf Zeichen steht die Zahl und das letzte (`build 5×◐`). Für Screenreader steht je Phase ein Satz mit allen Ausgängen (`build: erledigt, erledigt, läuft`). Eine Phase ohne Zeichen, und ohne Läufe und Merge-Jobs jede, zeigt den Stand aus den Properties: erledigt mit Haken, die aktuelle mit dem Icon ihres `backstube.status` (läuft, wartet, hängt, gescheitert), offene gedämpft. Wird die Zeile eng, kürzen die anderen Phasen mit Auslassungszeichen, die aktuelle nie. Ein erledigter Knoten ist abgeschwächt wie in §2.9.5 und nennt seinen Ausgang aus dem State als Icon und Text (erledigt, abgebrochen, abgelehnt), dazu die Fertig-Zeit (`settled_at`, die volle Zeit im `title`); die laufende Nummer `#n` (Rang nach `settled_at` in der Schicht) tragen nur Arbeits-Issues, Entscheidungen und Rückfragen zeigen nur die Zeit. Eine erledigte Voraussetzung, die kein Mitglied der Schicht ist, zeigt nur den Ausgang, weder Nummer noch Zeit. Wird die Kopfzeile aus ID, Fortschritt und Ausgang eng, kürzt der Ausgang; Nummer und Zeit brechen nie um. Icon bzw. Zeichen einer laufenden Phase bewegen sich dezent, außer bei `prefers-reduced-motion`.
- **Schicht:** Die Auswahl »Schicht« vor der Wahl des Auftrags nennt die 50 neuesten Schichten (`shifts`, BS §2.14), neueste zuerst, je mit Startzeit (bei der offenen »läuft seit …«), ihren Aufträgen (`sprint w50`) und den ersten acht Zeichen der UUID; die Wahl navigiert auf `/b/<backlog>/loop/<uuid>`, die der neuesten auf `/b/<backlog>/loop`. `/b/<backlog>/loop` ist die Standardansicht: die offene Schicht, sonst die jüngste. Eine per UUID gewählte Schicht zeigt in Graph und Liste nur ihre Mitglieder. Ist sie die Schicht, die der Live-Zustand trägt (die offene bzw. jüngste), rechnet der Client aus dem Live-Zustand und die Ansicht bleibt live; jede andere, auch eine ältere, als die Auswahl nennt (dort steht sie dann gesperrt mit den ersten acht Zeichen ihrer UUID), holt er einmal je UUID über `GET …/loop?shift=<uuid>` und zeigt ihre Mitglieder mit dem heutigen Stand der Issues aus dem Store; Schicht (mit ihren Aufträgen aus `shifts` der Antwort), Läufe, Merge-Jobs, Runden und Workflows je Issue stammen aus dieser Antwort, Seitenleiste, Journal, Statuszeile und Aufträge bleiben der Ist-Zustand. Eine beendete Schicht ändert sich nicht mehr; ein Mitglied, das wieder bearbeitet wird, gehört einer späteren Schicht, und das Bild der vergangenen zeigt Verlauf und Merges so, wie sie beim Öffnen im Browser standen. Über Graph bzw. Liste jeder beendeten Schicht, auch der jüngsten, steht die Marke »Abgeschlossene Schicht, von – bis«; den Link »Zur aktuellen Schicht« (auf `/b/<backlog>/loop`) trägt sie nur, wenn es eine neuere gibt. Eine unbekannte UUID (404) zeigt statt Graph und Liste einen Hinweis und denselben Link, die Auswahl dann einen gesperrten Platzhalter statt einer echten Schicht; scheitert die Abfrage anders, steht dort »Schicht konnte nicht geladen werden« mit der Meldung des Servers.
- **Liste:** dieselben Issues als Tabelle (ID, Titel, Phase, Status, Slot, Runde, Erledigt, Marken), sortierbar; die Spalte »Phase« nennt mit einem Verlauf den Durchgang, sofern er zu dieser Phase gehört (`build 3`, für Screenreader »build, Durchgang 3«), »Status« bei einem erledigten Issue statt eines übrig gebliebenen `backstube.status` seinen Ausgang wie der Knoten (erledigt, abgebrochen, abgelehnt) und sortiert ihn hinter jeden Status, untereinander nach Ausgang (erledigt, abgebrochen, abgelehnt), dann nach ID; eine Entscheidung zeigt in der Liste weder Phase noch Workflow-Status, sondern unter »Status« ihren Stand mit Icon und Text wie ihr Knoten (auch erledigt) und sortiert offen hinter jeden Status und vor die Ausgänge, erledigt nach ihrem Ausgang; die Spalte »Erledigt« zeigt Nummer und Zeit wie der Knoten, Zeilen ohne Wert stehen beim Sortieren hinten, als zugängliche Alternative zum Graphen wie der Baum in §2.9.5. Graph oder Liste steht je Backlog im `localStorage`.
- **Seitenleiste:**
  - **Slots:** je Slot, Reviewer und Triage das gehaltene Issue mit Phase, Runtime, Laufzeit und Alter des letzten Heartbeats, dazu der Link zur Session (`backstube.session`); ein freier Slot heißt »frei«.
  - **Merge-Queues:** je Repo und Ziel-Branch der laufende Job mit seinem Schritt nach BS §2.6.3 (`3/5 verify`), Art (`issue`, `docs`, `sprint`, `revert`), Basis-Commit und Laufzeit des Verify; darunter die wartenden Jobs in Reihenfolge und der letzte Merge. Eine pausierte Queue trägt die Marke »pausiert«; hat die Backstube sie selbst angehalten, weil `verify` auf dem Ziel-Branch rot ist (BS §2.6.3), stehen darunter der Grund mit Ziel und Commit und der Pfad des Logs; eine nicht pausierte Queue hat einen eigenen Knopf Pause, eine durch ihr Repo pausierte einen Knopf Weiter (bei globaler Pause hebt die Statuszeile die Pause auf).
  - **Braucht dich:** was der Mensch anfassen muss. Wartet ein Issue auf eine Entscheidung (Rückfrage, Eskalation, Plansatz-Freigabe; `decision` im Lesemodell), steht die Entscheidung vorn: Art, ID und Titel, darunter »für« mit ID und Titel des wartenden Issues; ein Klick öffnet die Schnellansicht der Entscheidung. Jede Entscheidung erscheint einmal, auch wenn mehrere Issues auf sie warten. Danach Issues auf `on_hold` und an der Allowlist, je mit Art, Link und Titel. Eine hängende Phase steht nicht darin, denn der Mensch hat nichts zu tun: Die Backstube startet sie neu oder eskaliert sie, und erst die Eskalation erscheint hier als Entscheidung. Die Art steht in der Sprache der UI; den englischen Datentext `reason` zeigt die Leiste nicht. Die Leiste nennt Issues aus `scope`, die auf eine Entscheidung warten (`attention`); der Stand »braucht deine Antwort« am Knoten einer Entscheidung folgt dagegen ihrem Assignee. Beides weicht voneinander ab, wenn im Bereich niemand auf die Entscheidung wartet, etwa bei einer Entscheidung ohne fragendes Issue im Sprint oder wenn das fragende Issue erledigt ist oder den Bereich verlassen hat.
  - **Von der Triage entschieden:** dieselbe Liste wie `triaged` im Lesemodell (BS §2.14), aus dem Store gerechnet, damit ein Veto sofort sichtbar wird: die Fragen der letzten sieben Tage nach Anlagedatum, die die Triage mit `answered` oder `invalid` erledigt hat und an denen kein Veto steht (BS §2.10.3), neueste oben, höchstens zehn: ID, Titel, gewählte Option (bei Mehrfachauswahl alle) bzw. eigene Antwort oder »ungültig« und »für« mit dem fragenden Issue. Ein Klick öffnet die Schnellansicht; der Knopf Veto öffnet die Frage wieder (`issue_reopen`), die Backstube bucht das Veto, und die Frage geht an den Menschen.
- **Journal:** die Einträge aus BS §2.9.2, neueste oben, je Zeile Zeit, Aktion, Issue, Phase, auslösende Regel und Ergebnis. Ein Klick auf einen Knoten filtert das Journal auf dieses Issue. Der Server schickt nur neue Einträge (§2.4.1 Punkt 6); die erste Seite holt der Client über `GET …/loop/journal` beim Öffnen des Journals, beim Wechsel des Filters und nach einem Neubeginn (`restart`, Lücke nach dem Wiederverbinden). Er hält die neuesten 500 Einträge; lädt »Mehr« darüber hinaus, wächst diese Grenze bis zum nächsten Neubeginn auf die Zahl der geladenen Einträge, und jeder neue Eintrag verdrängt dann den ältesten. Neu beginnt das Journal auch ohne `restart`, wenn eine bekannte ID mit anderem `created_at` wiederkommt oder die neueste Seite ohne Filter unter dem neuesten bekannten Eintrag endet (eine ersetzte `state.db`, deren IDs sich mit den alten nicht überschneiden). Je Filter zeigt die Ansicht nur den lückenlos geladenen Teil: Ohne Filter fehlen ältere Einträge, die nur die Seiten eines Issues brachten, und schneidet ein neuer Eintrag die ältesten ab, lädt »Mehr« ab dem ältesten behaltenen weiter. Antworten auf Anfragen von vor einem Neubeginn verwirft der Client.
- **Schnellansicht** (Dialog): Ein Klick auf einen Knoten, eine Zeile der Liste oder einen Eintrag der Seitenleiste öffnet sie; der Klick auf einen Knoten filtert dazu das Journal. Sie zeigt ID, Titel, State, den Stand im Klartext mit dem Phasen-Stepper darunter (`build · Durchgang 3 · bs-w2 seit 11:04`; ein beendeter Schritt nennt sein Ende statt »seit«), Slot und Assignee, worauf das Issue wartet (offene Voraussetzungen aus `depends_on` und `blocked_by` und offene Sub-Issues, §3.12), bei einem Issue, das den Menschen ohne offene Entscheidung braucht, den Block »Was du tun kannst« in der Akzentfarbe (bei `on_hold` der Kommentar zum jüngsten Wechsel dorthin als Grund und der Knopf Fortsetzen, `issue_resume`; bei der Allowlist die abgelehnten Kommandos und `harnesses.<name>.allow` als Ort, sie zu erlauben), bei einer hängenden Phase ohne Akzent den Hinweis, dass die Backstube sie neu startet oder eskaliert, den Link »Im Issue-Tab öffnen« und für jede offene Entscheidung, um die es geht (das Issue selbst oder die in seinem `blocked_by`), den Block aus §2.9.6, die Fragen eines Fragebogens darin zusammen: Der Mensch antwortet dort, ohne den Tab zu wechseln. Bei einer Entscheidung steht über diesem Block ihr Verlauf, aus demselben Stand wie ihr Knoten: gestellt mit Zeit (`created`) und dem fragenden Issue verlinkt, bei einer Rückfrage mit Schritt und Durchgang, in dem der Lauf aus `backstube.ask.run` steht; der Lauf der Triage mit Slot, Zeitspanne und Ausgang: im Stand »Triage prüft« der laufende, sonst der erste erledigte Lauf an ihr oder an einer Frage desselben `backstube.asked_by`, die nicht vor ihrer Anlage endete (ohne erledigten der letzte; ein späteres Bündel desselben Issues gilt ihr nicht); das Ergebnis je Stand (`Triage: <Option>`, `Triage: ungültig`, von der Triage an dich, wartet auf die Triage, abgebrochen mit Zeit); ein Veto; die Antwort mit wer, Option und Zeit (`settled_at`). Jeder Eintrag trägt Icon und Text; eine Entscheidung durchläuft keinen Workflow und zeigt keinen Stepper, auch nicht als Frage an die Triage; einen Verlauf des Issues zeigt sie nur, wenn sie Läufe oder Merge-Jobs hat. Nach einer Antwort bleibt sie offen und zeigt den neuen Stand. Darunter folgt der **Verlauf** aufgeklappt (BS §2.14): je Durchgang eine Überschrift, je Schritt Zeichen mit Namen, Phase, Worker (Slot, der Harness als Titel), Zeitspanne, Dauer und Ausgang; ausstehende Schritte des laufenden Durchgangs stehen ohne Zeiten dabei. Hat ein Schritt mehrere Läufe, stehen sie eingerückt darunter, jeder mit dem Grund seines Endes: ein beendeter Lauf mit `waiting` heißt »Rückfrage gestellt«, mit `parked` »geparkt«, nie »wartet«, ein erledigter nach einer Rückfrage im selben Schritt »fortgesetzt, erledigt«; die Frage ist verlinkt, wo ein Issue mit `backstube.ask.run` auf den Lauf steht. Der Schritt `merge` nennt Ziel, Zahl der Versuche und bei Erfolg die ersten zwölf Zeichen des Commits; hat er mehrere Versuche, stehen sie eingerückt darunter, je mit Ausgang (Konflikt, Verify rot, Push abgelehnt, gemergt) und Zeit. Ein gescheiterter Versuch nennt die Runde, die er auslöste (`Runde 2`, aus `rounds[].merge_job`, BS §2.14), wie sie eingeklappt unter »Runden« steht. Ohne Läufe steht dort, dass es noch keinen Verlauf gibt. Knoten, Stepper und Verlauf rechnen auf dem Stand, den der Tab zeigt, bei einer vergangenen Schicht also auf ihren Läufen und Merge-Jobs, solange das Issue ihr Mitglied ist; sonst, und solange die Schicht lädt, auf dem Live-Zustand. Der Block »Was du tun kannst« liest immer den Live-Zustand. Eingeklappt darunter die Runden mit Art und Fingerprint, die Prozessfragen (`backstube.choices`), Links auf Session und Feedback-Anhänge (BS §2.7.1).
- **Rückfragen über Elicitation** (RF §2.4, §2.5): Eine Phase, deren Session auf eine Antwort wartet, trägt den Status `asking` mit eigenem Icon und Label in Phasen-Stepper, Liste und Schnellansicht; ein geparkter Lauf steht im Verlauf der Schnellansicht als »geparkt«. Das Ende des Live-Fensters (`asking_until`) liefert das Lesemodell schon (BS §2.14), der Tab zeigt es noch nicht.
- **Notbremse:** Pause in der Statuszeile wirkt sofort und ohne Rückfrage auf Dispatch und alle Merge-Queues; je Queue pausiert ein eigener Knopf nur dieses Repo. Weiter fragt nach. Beides ruft `loop_pause` bzw. `loop_resume` (§2.3.2) und damit dieselbe Funktion wie `backe loop pause|resume`. Ohne Schreibrecht gibt es keine Knöpfe. `revert` bleibt im CLI (§4.3).
- **Live:** Phase, Status, Runde und Assignee sind Properties der Issues und kommen mit den Patches (§2.4.2); Slots, Queues, Läufe und Journal kommen mit `loop` und `loop_journal`. Was sich ändert, hebt sich 1,5 s lang dezent ab wie in §2.7. Der Zustand des Tabs liegt wie alles andere in signalize, ein Signal je Slot, Queue und Lauf (ADR-002).
- **Chunk:** Der Tab lädt als eigener Chunk erst beim Öffnen; Backlog, Board und Issue-Tab tragen seinen Code nicht mit.

## 3. Designentscheidungen

### 3.1 Server-Sent Events plus HTTP statt WebSocket

Der Server muss nur in eine Richtung pushen; Writes sind ohnehin Anfrage und Antwort, jede mit eigenem Ergebnis oder Fehler. SSE bringt der Browser mit (`EventSource`, automatisches Wiederverbinden, `Last-Event-ID` für verpasste Patches), und der Server braucht dafür nur `node:http`. Ein WebSocket-Server bräuchte nach unserem Kenntnisstand eine Bibliothek wie `ws` als neue Runtime-Abhängigkeit (für Node 26 ungeprüft), dazu ein eigenes Protokoll für Anfrage-Antwort-Zuordnung, Wiederverbinden und Nachholen.

Preis: Unter HTTP/1.1 erlaubt ein Browser rund sechs gleichzeitige Verbindungen je Origin, und jede SSE-Verbindung belegt eine. Weil die UI ihre Issues in eigenen Tabs innerhalb einer Seite öffnet, reicht im Normalfall ein Browser-Tab. Wer viele Browser-Tabs öffnet, stößt an die Grenze; die Abhilfe — ein `SharedWorker`, der die Verbindung für alle Tabs hält — ist späterer Ausbau (§4.3).

Verworfen: WebSocket (siehe oben); Polling (Latenz oder Last, und widerspricht dem Hauptziel).

### 3.2 Ref-Watch statt Git-Hooks

`backe` committet per `commit-tree` und `update-ref`. Commit-Hooks laufen dabei nicht (BK §2.16.1, Schritt 4), ein `post-commit`- oder `post-merge`-Hook sähe also keinen einzigen `backe`-Write. Der `reference-transaction`-Hook sähe ihn, müsste aber in jede Arbeitskopie unter `BACKE_HOME` (RP §2.2) installiert werden, und dort greift BK bewusst nicht ein. Ein Hook auf einem anderen Rechner hilft der lokalen UI ohnehin nicht.

Das Beobachten der Ref-Dateien erfasst jeden Weg, der den Stand bewegt — CLI, MCP, UI, Sync, manuelles `git` —, ohne ein Repo anzufassen. Agents auf derselben Maschine schreiben in dieselbe Arbeitskopie (§2.4.1, Punkt 3); entfernte Änderungen holt der periodische Sync.

### 3.3 Die UI ist ein dritter Adapter

Die UI ruft dieselben Services wie CLI und MCP über denselben Tool-Katalog (`src/tools/`) und dieselbe Write-Warteschlange und liefert dasselbe JSON; so gibt es kein zweites Verhalten und kein Feature nur in der UI. ADR-001

### 3.4 Gesamtzustand im Client, Bodies auf Abruf

Filter, Board, Suche und Graph brauchen die Metadaten aller Issues. Liegen sie im Client, reagieren diese Ansichten ohne Roundtrip. Beschreibungen, Kommentare und Anhänge machen den Großteil der Daten aus und werden nur für offene Issue-Tabs gebraucht; sie kommen auf Abruf. Bei mehr als etwa 10⁴ Issues trägt das vermutlich nicht mehr, dann braucht es serverseitiges Paging (§4.3; Bedingung: das Ziel für `GET /state` aus §2.17 ist gerissen).

### 3.5 Abgeleitete Werte rechnet der Client mit dem Code von BK

Ein einziger State-Wechsel ändert Bereitschaft, offene Abhängigkeiten und Fortschritt vieler anderer Issues. Würde der Server diese Werte mitschicken, wüchse jeder Patch mit dem Graphen. Der Client rechnet sie stattdessen mit denselben reinen Modulen wie das CLI (`src/core/`, `src/ops/graph.ts`). Die Regeln existieren damit einmal, und Patches bleiben so klein wie die Änderung.

### 3.6 signalize als Store, React als View

Ein Signal je Entität und Memos für das Abgeleitete, damit ein Patch nur neu rendert, was sich geändert hat; `eventize` trägt die Ereignisse der Verbindung, React bleibt reine Darstellung. ADR-002

### 3.7 Board-Spalten aus der Hauptlinie

Die Hauptlinie ist der Arbeitsfluss, die Seitenzustände sind Unterbrechungen darin (BK §2.6). Eine Karte in `blocked` gehört weiter in die Spalte, in der sie hängen geblieben ist (`paused_from`). So bleibt das Board bei vier bis fünf Spalten, und »blockiert« ist dort sichtbar, wo es stört.

### 3.8 Graph mit `@xyflow/react` und `dagre`

Der Abhängigkeitsgraph ist ein gerichteter, meist kleiner DAG. `dagre` liefert ein geschichtetes Layout von oben nach unten, `@xyflow/react` Schwenken, Zoomen und React-Komponenten als Knoten. Verworfen: Mermaid für den Graphen (statisch, keine klickbaren Knoten ohne Umwege), `elkjs` (bessere Layouts bei großen Graphen, aber deutlich größer; Wechsel möglich, wenn Graphen über 150 Knoten häufig werden), eigenes SVG-Layout (Aufwand ohne Gewinn).

Die Fläche (`FlowGraph`) trägt Knoten verschiedener Art: Je Art gibt es einen Renderer und eine Größe, das Layout gibt dagre die Größe des jeweiligen Knotens und rechnet die Mitte, die dagre liefert, mit dieser Größe in die linke obere Ecke um, und Startansicht und Anker rechnen mit dem Rechteck des Knotens selbst, nicht mit einem Einheitsmaß. Die Fläche rendert die Arten `issue` und `more` selbst, Einträge dafür gelten nicht, und eine Art zählt nur als eigener Schlüssel, nie als geerbter. Die Kantenarten `start` und `merge` haben eigenes Linienmuster, Pfeil und Beschriftung für Screenreader, `start` ist zudem dünner als jede andere Kante, in der Legende wie im Bild; die Legende nennt sie nur, wenn der Graph solche Kanten hat. Die Marke `data-relayout` setzt der Rahmen erst, nachdem die erste Ansicht steht: Ein Layout davor gehört zur Startansicht, deren Kanten nicht einblenden.

### 3.9 Vorgebautes Frontend im npm-Paket

Vite, React und alle Frontend-Bibliotheken sind Werkzeuge zur Build-Zeit. Ausgeliefert werden statische Dateien, die `node:http` direkt serviert. Wer `backe` installiert, bekommt die UI ohne zusätzliches Installieren und ohne neue Runtime-Abhängigkeiten. Den Preis zahlt nur die Größe des Tarballs: Solange `dist/ui/` ihn um höchstens 3 MiB vergrößert, bleibt das Frontend im Hauptpaket `@spearwolf/backe` (gemessen in §2.16 »Paket«; der Pack-Smoke-Test bricht darüber ab). Darüber käme es in ein eigenes Paket `@spearwolf/backe-ui`, das `backe ui` bei Bedarf nachlädt.

### 3.10 Projekte, Sprints und Repos in den Settings

Verwaltet werden sie in den Settings (§2.10), gefunden über Suche und Filter. Eigene feste Tabs, wie die Skizze `backlog.png` sie zeigt, verdoppelten, was die Filter des Tabs Backlog schon leisten.

### 3.11 Loop-Zustand aus `state.db`, nicht vom Loop-Prozess

Der Server liest die Datenbank der Backstube über deren Lesemodell (BS §2.14) mit einer eigenen lesenden Verbindung; WAL erlaubt Leser neben dem schreibenden Loop. So zeigt der Tab auch den letzten Stand eines gestoppten Loops, zwischen den beiden Prozessen gibt es weder Port noch Protokoll, und `backe loop status` liest genau dasselbe. Verworfen: ein Endpunkt im Loop-Prozess, den die UI abfragt (ein zweiter Server, und ohne laufenden Loop bliebe der Tab leer); das Journal ins Backlog spiegeln (jeder Tick ein signierter Commit). Begründung und Folgen: ADR-003.

### 3.12 Graph statt Phasen-Spalten

Im Loop ist die wichtigste Frage nicht, wo ein Issue steht, sondern warum es nicht startet. Das zeigen die Kanten des Graphen; Spalten je Phase zeigen es nicht. Der Phasen-Stepper im Knoten trägt die Information, die Spalten gezeigt hätten. Die Liste bleibt als zugängliche Alternative.

### 3.13 Die Ansicht folgt dem Menschen, nicht der Struktur

Der Graph des Tabs Loop setzt seine Startansicht nur beim Einhängen, beim Wechsel der Schicht und bei einem Filterwechsel (Auftrag, »Nur aktiv«), wie §2.18 es sagt; das schließt die neue Schicht ein, die der Live-Zustand öffnet, und einen Auftrag, der wegfällt. Wächst der Graph, hält ein Anker die Ansicht, und die Knoten gleiten an ihren Platz (§2.18). Begründung: Im Loop ändert sich die Struktur ohne Zutun des Menschen, mit jedem neuen Mitglied der Schicht und jeder neuen Kante; setzte jede Änderung die Ansicht zurück, spränge das Bild unter dem Blick weg, gerade dann, wenn jemand hinschaut, was sich tut. Der Abschnitt Abhängigkeiten (§2.9.5) bleibt beim Zurücksetzen: Dort entsteht eine neue Struktur fast nur durch Aufklappen oder einen anderen Ausschnitt, also durch den Menschen selbst. Das Layout bekommt die Knoten in fester Reihenfolge statt in der der Knotengrenze, weil Erledigen sonst ohne neuen Knoten und ohne neue Kante neu layoutet: Das erledigte Issue wechselte dort seinen Platz, kommt mit dem Backlog-Patch und dem Zustand des Loops in zwei Schritten an und zöge einen Anker über ein Zwischenlayout mit; eine feste Reihenfolge nimmt den Anlass weg, statt einen Anker über mehrere Schritte festzuhalten. Die Kanten blenden erst nach dem Gleiten ein, weil sie als SVG-Pfade keinem Übergang der Knoten folgen können: Sie stünden sonst 200 ms lang im neuen Layout neben Knoten, die noch unterwegs sind. Zur Startansicht gleitet nichts, denn die alten Plätze in einer neuen Ansicht stiften keinen Zusammenhang, der Graph flöge nur zusammen. Verworfen: ein Layout mit festen Plätzen (dagre kennt keine, und ein eigenes Layout ist mehr, als das Springen verlangt; es ist der nächste Schritt, falls Anker und Gleiten im Betrieb nicht reichen); die Ansicht nach einer neuen Struktur gar nicht anzufassen (dagre schiebt die Nachbarn eines neuen Knotens um, das Bild liefe unter dem Blick weg); die Ansicht dauerhaft gleiten zu lassen statt nur mit dem Anker (Schwenken und Zoomen hinkten um 200 ms hinterher).

### 3.14 Start, Merge und Entscheidung als eigene Formen

Der Graph des Tabs Loop zeigt die Baugeschichte einer Schicht in einem Bild: wo sie begann, was gebaut, entschieden und gemergt wurde (§2.18). Start und Merge sind Kreise mit dem Text daneben, die Entscheidung ein abgerundeter Kasten mit Fragezeichen, das Issue bleibt der eckige Kasten. Begründung: Die Art eines Knotens liest sich so an seiner Form, ohne Farbe (§2.13) und ohne den Text zu lesen, und die Kreise sind kleiner als ein Issue, sie drängen die Arbeit nicht aus dem Bild. Der Merge-Kreis trägt die `depends_on`-Kanten seines Issues, denn erst der Merge erfüllt die Voraussetzung; so liest sich die Reihenfolge von oben nach unten. Eine zurückgenommene Arbeit ist gestrichelt und trägt ein eigenes Icon, weil das Icon des Merges an dieser Stelle einen Merge behauptete, den es nicht mehr gibt. Die Graph-Fläche bekommt Renderer und Größe je Art als Konstante, so behält sie Layout und Knoten über jeden Render (§3.8). Verworfen: die Marken »in der Merge-Queue« und »im Merge« am Issue (sie zeigen nur den Augenblick, nicht ob und wann gemergt wurde, und hängen die Abhängigen weiter ans Issue); Entscheidungen als Issue-Kasten mit eigenem Ton (sie sahen aus wie Arbeit, und die Frage an die Triage war nicht von einem gewöhnlichen Issue zu unterscheiden); Start und Merge als eigene Spalten oder Bänder (das Layout von oben nach unten trägt die Reihenfolge schon).

## 4. Was offen bleibt

### 4.1 Offene Entscheidungen

| Frage | Empfehlung |
| --- | --- |
| Darf die UI `.backe/backlog.jsonc` bearbeiten? | Erst, wenn BK dafür eine Operation hat (§4.2); bis dahin lesend. |
| Fehlertexte in der UI-Sprache statt der Server-Sprache (§2.14)? | Erst, wenn sich die Auswahl der Messages je Aufruf statt je Prozess treffen lässt; bis dahin Server-Sprache. |

### 4.2 Wünsche an BK

Verbindlich erst, wenn BK sie aufnimmt:

- Eine Operation zum Ändern von `.backe/backlog.jsonc` (heute nur Hand-Edit und `backe commit` als `manual`-Commit, BK §2.13), falls die UI die Backlog-Config bearbeiten soll (§4.1).

### 4.3 Späterer Ausbau

- `SharedWorker`, der eine Event-Verbindung für alle Browser-Tabs hält (§3.1).
- Serverseitiges Paging und Filtern bei sehr großen Backlogs (Bedingung in §3.4).
- Frontend als eigenes Paket `@spearwolf/backe-ui` (Bedingung in §3.9).
- Zugriff von anderen Rechnern mit echter Authentifizierung.
- `revert` im Tab Loop (BS §2.13), sobald die Notbremse nicht mehr genügt.

## 5. Tests

**Isolation** wie BK §5: eigenes `BACKE_HOME`, `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_NOSYSTEM=1`, Test-Keys per `ssh-keygen`. Verzögerungen (Debounce, Heartbeat, Watcher-Timeouts) über Fake Timers und Test-Hooks im Code, nie über Last oder echtes Warten.

**Kein Test hängt an Timing oder am Betriebssystem:**

- Datei-Ereignisse kommen in Tests aus dem injizierten Watcher (`deps.watch`, Test-Helfer `test/helpers/watch.ts`): Der Test schreibt oder committet, meldet die Änderung selbst und lässt die Entprellung per Fake Timers laufen. Der Helfer stellt die Profile `inotify`, `fsevents` (zusammengefasst, nur Verzeichnisnamen, umgekehrte Reihenfolge, ohne Temp-Namen) und `null` (keine Namen) nach, dazu verlorene und verspätete Ereignisse.
- Echtes `fs.watch` gibt es nur in den Vertragstests von `src/services/watch.ts`; sie verlangen nichts, was nur ein System liefert — keinen bestimmten Namen, keine Anzahl, keine Reihenfolge —, und warten auf das Ereignis selbst.
- Kein Test synchronisiert über Wartezeiten oder Fristen. Gewartet wird auf das Ereignis, das der Test auslöst: ein Promise (`LiveBacklog.idle`, `UiServer.idle`, ein Hook), einen SSE-Block, das Ende eines Prozesses über eine FIFO. Lazy-Chunks laden Frontend-Tests vorab, sodass `React.lazy` ohne Wartezeit auflöst. Teure echte Arbeit wird verkleinert, statt ihr eine längere Frist zu geben.

**Server** (`src/ui/`, gegen einen echten `node:http`-Server auf Port 0):

- Sitzung: Token-Tausch gegen Cookie, 401 ohne Cookie, 403 bei fremdem `Host` oder `Origin`, CSP- und Anhang-Header.
- API-Parität: Jedes Tool liefert dasselbe JSON wie das MCP-Tool bzw. der CLI-Befehl mit `--format json`; Fehler-Mapping Exit-Code → HTTP-Status.
- Upload: Größenlimit greift während des Uploads, Temp-Datei ist danach weg.
- Loop: `GET …/loop` und `…/loop/journal` liefern dasselbe JSON wie `backe loop status` bzw. `log` mit `--format json` auf Fixture-Datenbanken; ohne Loop-Config 404; `loop_pause` und `loop_resume` wirken wie im CLI; ein Commit in `state.db`, gemeldet über den injizierten Watcher, ergibt genau ein `loop`-Ereignis, ein Ereignis ohne geänderte `data_version` keins; tote Instanz → »läuft nicht«.

**Live-Updates** (echtes Git, Temp-Backlogs, Bare-Remote):

- Write per CLI in der Arbeitskopie der UI → genau ein `patch` mit den richtigen `upsert`/`remove`/`touched`.
- Hand-Edit im Arbeitsbaum → `patch`; `backe commit` danach → kein zweiter sichtbarer Patch.
- Write eines zweiten Handles in dieselbe Arbeitskopie → `patch` ohne Warten auf `pull_interval`.
- Wiederverbinden mit `Last-Event-ID` → verpasste Patches; zu alte oder fremde `rev` → `reset`.
- Verlorenes `fs.watch`-Ereignis (per Test-Hook unterdrückt) → Patch über das Sicherheitsnetz.
- CLI-Write, Hand-Edit mit `backe commit`, Kommentare und Anhänge (auch per Hand), kaputter Stand, Sync-Zustand, Burst samt Branch-Wechsel per Hand, Wiederverbinden laufen unter allen drei Profilen des Watcher-Helfers; dazu Ereignisse, die spät oder nur auf dem Verzeichnis selbst ankommen.

**Client** (Vitest, Testing Library, jsdom):

- Store: Patches anwenden, abgeleitete Werte gegen dieselben Fixtures wie die Unit-Tests von `src/ops/graph.ts`; ein Patch auf ein Issue rendert nur dessen Abonnenten neu.
- Filter-Parität: Client-Filter gegen `issue list --format json` auf Fixture-Backlogs.
- Markdown: Bereinigung (Skripte, Event-Handler, `javascript:`-Links fallen weg), relative Bildpfade, Issue-ID-Links.
- Tab Loop: Knoten und Kanten aus Store und Lesemodell gegen Fixtures, Bereich und »Nur aktiv«, Liste mit denselben Issues, Journal-Filter.

**E2E** (Playwright gegen das gebaute `backe ui`, `test/browser/*.spec.ts`, in Chromium, Firefox und WebKit; lokal `mise run e2e`, in der CI der Job `e2e`, BK §2.21): anlegen, bearbeiten, verschieben per Drag & Drop und per Tastatur, Live-Update nach parallelem CLI-Write, Theme-Wechsel ohne Aufblitzen, Mermaid-Rendering, Anhang hochladen und anzeigen, Backlog-Wechsel, Tab Loop gegen einen Fake-Loop, dessen Datenbank der Test schreibt (Slot wechselt, Job rückt vor, Notbremse greift). Jeder Test bekommt ein eigenes Zuhause (isoliert wie oben) mit zwei Backlogs und einen eigenen `backe ui --port 0`, wartet auf Zustände statt auf Zeit und endet ohne Konsolenfehler und ohne Antwort ≥ 400 der App.

**Performance:** `scripts/bench-ui.ts` prüft die Ziele aus §2.17 gegen ein generiertes Backlog mit 10⁴ Issues (`scripts/bench-backlog.ts`); es läuft auf Anfrage (`node scripts/bench-ui.ts`), nicht in jedem CI-Lauf. Gemessen wird im Browser über `requestAnimationFrame`, gedrosselt nur per CDP auf der Messseite.
