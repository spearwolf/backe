# Repos — Backlog-Repos und Project-Repos

> **Status: gebaut.** Verbindlicher Spec, beschreibt den gebauten Stand. Keine offenen Entscheidungen; späterer Ausbau in §4.3.
> Bezug: regelt die Abschnitte aus §4.1 in BK (`backe.md`), BS (`backstube.md`) und UI (`ui.md`); jeder davon verweist hierher. ADR-004, ADR-013, ADR-014.

## 0. Problem & Abgrenzung

### 0.1 Problem

`backe` hat mit zwei Arten von Git-Repositories zu tun: dem Repository, in dem das Backlog liegt, und den Repositories, in denen an den Issues gearbeitet wird. Die beiden haben nichts gemeinsam außer Git. Das eine ist die Datenbank von `backe`, angelegt und geführt vom Tool; die anderen gehören dem Menschen, liegen, wo er sie hingelegt hat, und `backe` kennt sie nur, um Issues zuzuordnen und der Backstube ein Arbeitsverzeichnis zu geben.

Steht das Wort »Repo« für beide, folgen drei Brüche mit der Absicht:

- Darf ein Backlog überall liegen, hat der Host keinen festen Ort für seine Backlogs, und jede Stelle, die eine Arbeitskopie braucht, muss verwaltete und fremde Orte kennen.
- Ist ein Project-Repo seine Remote-URL, lässt sich ein Clone ohne Remote nicht führen, der lokale Pfad hängt an der URL statt am Namen, und der Name folgt dem Hoster statt dem Verzeichnis, in dem der Mensch arbeitet.
- Muss der Mensch ein Repo erst registrieren und seinen Pfad eintragen, bevor ein Issue es nennen kann, wird ein unbekannter Clone nie von selbst bekannt.

### 0.2 Ziele

- **Zwei Begriffe, nie vermischt:** Backlog-Repo und Project-Repo (§2.1), in Spec, Hilfe, Meldungen und Code.
- **Backlog-Repos liegen ausschließlich unter `BACKE_HOME`.** Es gibt keinen anderen Ort und keine Ausnahme (§2.2).
- **Genau ein Backlog je Aufruf.** Ein Host hat einen Default, kann aber mehrere Backlogs führen (§2.3). Im Normalfall bedient ein Backlog alle Projekte des Hosts.
- **Project-Repos liegen, wo sie wollen,** und werden am aktuellen Verzeichnis erkannt, auf Wunsch per Projekt-Config festgelegt (§2.5).
- **Ein Project-Repo ist sein Nick.** Issues nennen den Nick (`twopoint5d`); wo das Repo auf diesem Host liegt, hält `backe` je Backlog fest (§2.4).
- **Niemand muss ein Repo von Hand anlegen.** Ein unbekanntes Project-Repo trägt `backe` beim ersten Write ein: Nick aus dem Verzeichnisnamen, Pfad aus der Wurzel des Clones (§2.6).

### 0.3 Nicht-Ziele

- Kein Umbenennen eines Nicks (§4.3).
- Kein Verzeichnis ohne Git als Project-Repo.
- Keine Änderung am Format von `repos` am Issue (`nick` oder `nick@ref`, BK §2.4) und an den Flags `--repo`.

### 0.4 Anti-Ziele

- Ein Lesebefehl schreibt etwas, weder ins Backlog noch in die User-Config.
- Ein Backlog-Repo wird als Project-Repo erkannt und registriert sich in einem anderen Backlog.
- Ein Worktree der Backstube gilt als eigenes Project-Repo.
- Ein lokaler Pfad landet in einer Datei, die der Sync an andere Hosts verteilt.

## 1. Ist-Zustand

Das Modell ist gebaut wie in §2 beschrieben: Erkennung und Kontext in `src/context/`, Eintragen, Binden und die Befehle `repo` und `backlog import` in `src/services/`, die Umstellung bestehender Hosts (§2.11) vor jedem Befehl der CLI. Die Abschnitte, die dieses Proposal in BK, BS und UI regelt (§4.1), verweisen hierher. Offen ist der spätere Ausbau in §4.3.

## 2. Soll-Zustand

### 2.1 Begriffe

| Begriff | Bedeutung | In der Oberfläche |
| --- | --- | --- |
| **Backlog-Repo** | Das Git-Repository, in dem ein Backlog liegt: Issues, Projekte, Sprints, User, die Liste der Project-Repos. Von `backe` angelegt und geführt. | »Backlog«: `backe backlog …`, `--backlog`, `BACKE_BACKLOG`, `backlog=` |
| **Project-Repo** | Ein Git-Repository, in dem an Issues gearbeitet wird. Gehört dem Menschen. | »Repo«: `backe repo …`, `--repo`, `repos:` am Issue, `repo=` |
| **Nick** | Der Name eines Project-Repos in einem Backlog (`twopoint5d`). | `<nick>` in allen Signaturen |
| **Bindung** | Der Pfad, unter dem ein Nick auf diesem Host liegt. | Spalte `path` in `repo list` |

Regeln für jede Stelle, die ein Mensch liest:

- In Prosa steht immer der volle Begriff. Ein nacktes »Repo« gibt es nur als Bezeichner (`repo`, `--repo`, `repos`), und dort meint es immer ein Project-Repo.
- Ein Backlog-Repo heißt in Befehlen, Flags, Feldern und Meldungen nie »repo«.
- Die Entität aus BK §2.1 heißt Project-Repo, nie »Code-Repo« oder »Repository«.

### 2.2 Backlog-Repos: Ort und Verwaltung

Die Arbeitskopie eines Backlogs liegt unter `<BACKE_HOME>/backlogs/<name>/clone/` und nirgends sonst. Geprüft wird physisch: Führt der Pfad über einen Symlink aus `BACKE_HOME` hinaus, ist das `validation`. Die Regel »eine Arbeitskopie je Backlog und Host« (BK §2.16.1) hat damit genau einen Ort.

```
backe init [--name <n>] [--prefix <p>] [--remote <url>]   legt ein Backlog unter BACKE_HOME an
backe backlog clone <url> [--name <n>]                    klont nach BACKE_HOME
backe backlog import <pfad>                               holt ein vorhandenes Backlog-Repo nach BACKE_HOME
backe backlog list | use | show | remove
```

- **`init`** nimmt keinen Pfad. Ohne `--name` heißt das Backlog `default`, ohne `--prefix` ist das ID-Präfix `bk`. Das erste Backlog eines Hosts wird `current` (BK §2.15.1). Ein Host kommt so mit `backe init` zu einem Backlog für alle seine Projekte.
- **`backlog import <pfad>`** verschiebt ein Backlog-Repo samt `.git/backe/` nach `<BACKE_HOME>/backlogs/<name>/clone/` und registriert es; `<name>` ist `name` aus dessen `.backe/backlog.jsonc`, `remote` das Git-Remote des Sync-Branches. Über Dateisystemgrenzen kopiert der Befehl, prüft die Kopie (`HEAD`, Sync-Branch und Arbeitsbaum gleich) und löscht dann die Quelle. Er verweigert mit `conflict`, wenn das Ziel schon existiert, ein Write-Lock gehalten ist oder eine Git-Operation läuft, und mit `validation`, wenn `<pfad>` kein Backlog-Repo oder ein verlinkter Worktree ist. Liegt das Verzeichnis schon am Zielort, registriert er nur.
- **Kein anderer Ort.** Keine Signatur bindet eine Arbeitskopie an einen anderen Pfad, und die User-Config kennt dafür keinen Key (§2.8, §2.11). `backlog show` nennt den Pfad unter `BACKE_HOME` und den Anker.
- **Kein Backlog-Repo außerhalb.** Liegt das aktuelle Verzeichnis in einem Git-Repo mit `.backe/backlog.jsonc`, das nicht unter `BACKE_HOME` liegt, und nennt weder Flag noch Env einen Backlog, bricht `backe` mit `validation` und dem Hinweis `backe backlog import <pfad>` ab. Ein Backlog-Repo ist nie Project-Repo, gleich wo es liegt (§2.5).

### 2.3 Auflösung des Backlogs

Jeder Aufruf hat genau einen Backlog. Erster Treffer gewinnt:

1. `--backlog <name>` (`-B`)
2. `BACKE_BACKLOG`
3. das aktuelle Verzeichnis liegt in der Arbeitskopie eines registrierten Backlogs dieses Hosts
4. nächste `.backlog.local.jsonc` / `.backlog.jsonc` vom aktuellen Verzeichnis aufwärts, Feld `backlog`
5. das Project-Repo des aktuellen Verzeichnisses (§2.5) ist auf diesem Host in genau einem Backlog gebunden
6. `current` in der User-Config
7. sonst Fehler (Exit-Code 2) mit dem Hinweis `backe init` bzw. `backe backlog use <name>`

Ein Backlog-Wert ist ein Name oder die Remote-URL eines registrierten Backlogs. Einen Pfad nehmen nur `--backlog` und `BACKE_BACKLOG`, und nur, wenn er physisch unter `<BACKE_HOME>/backlogs/` liegt: So bleibt ein Clone je Handle älterer Versionen erreichbar, den die Überführung aus BK §2.16.1 nicht übernehmen kann (`backe --backlog <clone> sync`). Jeder andere Pfad ist `validation` mit dem Hinweis `backe backlog import <pfad>`. Zwischen Stufe 3 und 4 greift »Kein Backlog-Repo außerhalb« aus §2.2: Ohne Flag und Env bricht ein Backlog-Repo außerhalb von `BACKE_HOME` die Auflösung ab, bevor eine Projekt-Config oder `current` einen anderen Backlog wählt. Stufe 5 hält ein Project-Repo bei dem Backlog, in dem es schon geführt wird: Wer mehrere Backlogs hat, nennt den abweichenden einmal (`backe -B work repo add`), danach folgt er aus dem Verzeichnis. Ist das Project-Repo in mehreren Backlogs gebunden, entscheidet Stufe 6. `backe context` nennt die Quelle (`binding`).

### 2.4 Project-Repos: Entität und Bindung

**Entität im Backlog** — `repos/<nick>.md`:

```markdown
---
url: git@github.com:spearwolf/twopoint5d.git
default_ref: main
---
2.5D-Rendering-Bibliothek.
```

- Der Nick ist der Dateiname und die Identität des Project-Repos im Backlog (`[a-z0-9][a-z0-9._-]{0,63}`).
- `url` ist optional. Ein Project-Repo ohne Remote ist ein vollwertiger Eintrag. Ist `url` gesetzt, gilt die Normalisierung aus BK §2.11, und zwei Einträge mit derselben kanonischen URL sind verboten.
- `default_ref` ist optional; für Worktrees der Backstube ist er Pflicht (BS §3.29).
- Die Entität trägt keinen Pfad.

**Bindung auf dem Host** — in der User-Config, je Backlog (§2.8):

```jsonc
"backlogs": {
  "default": {
    "repos": { "twopoint5d": "~/code/spearwolf/twopoint5d" }
  }
}
```

- Der Pfad ist die Wurzel des Clones. `backe` schreibt ihn als absoluten physischen Pfad. Von Hand gesetzte Werte (§2.8) expandieren `~` gegen das Home und relative Pfade gegen `BACKE_HOME` (BK §2.15.1).
- Je Backlog hat ein Nick höchstens einen Pfad und ein Pfad höchstens einen Nick.
- Zeigt eine Bindung auf einen Pfad, den es nicht mehr gibt, zählt der Nick als ungebunden.

Die Entität sagt allen Hosts, dass es das Project-Repo gibt und wie es heißt; die Bindung sagt diesem Host, wo es liegt.

### 2.5 Erkennung aus dem Arbeitsverzeichnis

**Wurzel.** Liegt das aktuelle Verzeichnis in einem Git-Arbeitsverzeichnis, ist dessen Clone-Wurzel der Ausgangspunkt. Sie folgt aus dem gemeinsamen Git-Verzeichnis: Ist das Repo bare (`core.bare = true` in dessen Config), ist sie das Git-Verzeichnis selbst; heißt es `.git`, ist sie dessen Elternverzeichnis; sonst ist sie das Toplevel. Ein Submodul und ein Clone mit `--separate-git-dir` haben so ihr Arbeitsverzeichnis als Wurzel, auch wenn ihr Git-Verzeichnis auf `.git` endet. In einem verlinkten Worktree ist das die Wurzel des Haupt-Clones, nicht die des Worktrees; ein verlinkter Worktree eines Submoduls oder eines Clones mit `--separate-git-dir` hat dagegen sein eigenes Toplevel als Wurzel, weil sich das Arbeitsverzeichnis des Haupt-Clones dort nicht ohne einen weiteren git-Aufruf bestimmen lässt. Ein Worktree der Backstube führt so auf das Project-Repo, aus dem er stammt. Ein Git-Repo mit `.backe/backlog.jsonc` ist ein Backlog-Repo und nie Project-Repo, ebenso alles unter `<BACKE_HOME>/backlogs/`. Außerhalb eines Git-Arbeitsverzeichnisses gibt es kein Project-Repo im Kontext.

**Kontextwert `repo`** — erster Treffer gewinnt:

1. `"repo"` in `.backlog.local.jsonc` / `.backlog.jsonc`: ein Nick legt es fest, `null` schaltet es ab. Einen Nick, den das Backlog kennt, nimmt `backe` ohne weiteren git-Aufruf; eine Wurzel bestimmt es dafür nicht, sein Pfad kommt allein aus der Bindung (§2.4).
2. **Bindung:** ein Nick des aktiven Backlogs, dessen Pfad die Wurzel ist.
3. **Remote:** ein Remote des Clones, dessen kanonische URL die `url` einer Entität ist; `origin` zuerst, dann die übrigen nach Name. So findet ein zweiter Host oder ein zweiter Clone den Nick.
4. **Kandidat:** sonst ist die Wurzel ein noch unbekanntes Project-Repo mit einem abgeleiteten Nick.

**Abgeleiteter Nick.** Der Verzeichnisname der Wurzel, kleingeschrieben, jedes Zeichen außerhalb `[a-z0-9._-]` als `-`, vorn bis zum ersten Buchstaben oder zur ersten Ziffer gekürzt, höchstens 64 Zeichen; bei einem Bare-Repo ohne die Endung `.git` (ein Arbeitsverzeichnis `tp.git` heißt `tp.git`); bleibt nichts, `repo`. Nennt die Projekt-Config in Stufe 1 einen Nick, den das Backlog nicht kennt, ist er in einem Clone der Nick des Kandidaten; außerhalb eines Clones ist das `not_found` mit dem Hinweis `backe repo list`.

**Derselbe Nick, dasselbe Repo?** Gibt es den abgeleiteten Nick schon, ist der Kandidat dieses Project-Repo, wenn der Eintrag auf diesem Host ungebunden ist und keine `url` trägt. Ist der Nick auf diesem Host an einen anderen, existierenden Pfad gebunden, ist er vergeben, auch ohne Eintrag (etwa nach einem `repo rm` auf einem anderen Host), denn ein Pfad hat höchstens einen Nick (§2.4). Sonst gehört der Nick einem anderen Project-Repo, und der Kandidat heißt `<elternverzeichnis>-<verzeichnis>`, nach derselben Regel gebildet. Ist auch der vergeben, bleibt der Kandidat ohne Nick: Lesebefehle laufen ohne Repo-Kontext, ein Write, der ihn bräuchte, ist `conflict` mit dem Hinweis `backe repo add --name <nick>`.

**Wirkung.** Der Kontextwert wirkt wie in BK §2.14: Filter für `issue list`, `next` und `sprint show`, Vorbelegung für `issue create`. Auch ein Kandidat filtert; die Kopfzeile nennt ihn als `repo=twopoint5d (new)`. Im JSON-Format bleibt `context.repo` der Nick als String, dazu kommt `context.repo_new: true`. `backe context --json` und `context_get` tragen `repo.new: true`. `backe context` nennt je Wert die Quelle mit den Namen, die auch `project` und `sprint` tragen: Stufe 1 als `project-local` bzw. `project`, dann `binding`, `remote` und `new`. Ein Nick aus der Projekt-Config, den das Backlog nicht kennt, hat die Quelle `new` mit der Datei als Detail.

### 2.6 Automatische Registrierung

Ein Write, der das Project-Repo des Kontexts an ein Issue schreibt, trägt einen Kandidaten vorher ein. Das sind `issue create` mit der Vorbelegung aus dem Kontext, `issue link <id>` ohne Ziel (verknüpft das Project-Repo des Kontexts), `issue link` und `--repo` mit dem Nick des Kandidaten, und `backe loop start` (§2.9). Über MCP gilt dasselbe für `issue_create`.

- **Ein Commit:** `repo.add` und die eigentliche Operation gehen als ein Batch (BK §2.16.6). Scheitert die Operation, ist auch das Project-Repo nicht eingetragen.
- **Inhalt:** Nick wie in §2.5; `url` aus dem ersten Remote mit kanonischer Form (`origin` zuerst), ohne Remote keine; `default_ref` der Branch, auf den `refs/remotes/<remote>/HEAD` zeigt, sonst der ausgecheckte Branch, sonst keiner.
- **Bindung:** Nach dem Commit trägt `backe` die Wurzel als Pfad des Nicks in die User-Config ein. Dasselbe geschieht ohne Commit, wenn ein Write ein Project-Repo nutzt, das über Stufe 3 aus §2.5 gefunden wurde und auf diesem Host ungebunden ist. Einen bekannten Nick aus der Projekt-Config (Stufe 1) bindet kein Write. Scheitert das Eintragen der Bindung, ist das eine Warnung und kein Fehler: Der Write steht, und der nächste Write im Clone bindet. Ist die Wurzel schon an einen anderen Nick gebunden (etwa weil die Projekt-Config einen unbekannten Nick nennt), nennt die Warnung diesen Nick, wie der Pfad frei wird (`backe repo rm <nick>`, solange der andere Nick eine Entität hat, sonst `backe config set backlogs.<name>.repos.<nick> --unset`) und dass danach `backe repo add <pfad> --name <nick>` bindet: Ein späterer Write bindet hier nicht, denn der Nick ist dann bekannt (§2.5, Stufe 1).
- **Sichtbar:** Das Ergebnis trägt den Hinweis `repo_registered` mit Nick und Pfad (Text auf stderr, JSON in `notices`). Trägt der Write ein Project-Repo ein, steht im JSON-Ergebnis `ops: [repo.add, …]` statt `op`; `id` bleibt das Issue.
- **Replay** (BK §2.16.4): Die Operation `repo.add` trägt Nick, `url` und `default_ref`. Gibt es den Nick beim Replay schon mit derselben kanonischen URL oder beide ohne, ist sie erfüllt. Trägt der Nick eine andere URL oder steht die URL unter einem anderen Nick, ist das ein Konflikt, und die Folgeoperationen gehen mit in die Ablage.
- **Rechte:** Jedes Mitglied darf ein Project-Repo eintragen, auch ein Agent; `verify` kennt dafür keine Regel (BK §2.13).

Lesebefehle tragen nichts ein, weder Entität noch Bindung. Allein die Umstellung aus §2.11 ändert vor einem Lesebefehl die User-Config.

### 2.7 Befehle

```
backe repo add [<pfad>] [--name <nick>] [--url <url>] [--ref <ref>] [-d <md|->] [--force]
backe repo list | where <nick> | rm <nick> | check [<nick>…] | scan <verzeichnis>
backe issue link <id> [<ziel>]
```

- **`repo add`** macht ein Project-Repo unter einem Nick bekannt. `<pfad>` ist ein Verzeichnis in einem Clone, Default das aktuelle; fehlt es, ist das `not_found`.
  - **Nick:** `--name`, sonst der Nick aus der Projekt-Config von `<pfad>` (§2.5, Stufe 1), sonst der Nick, an den die Wurzel gebunden ist, sonst der Nick der Entität, deren `url` zu einem Remote des Clones passt, zuletzt der abgeleitete Kandidat (§2.5). Bleibt der Kandidat ohne Nick, ist das `conflict` mit dem Hinweis `--name`.
  - **Entität:** Fehlt sie, legt der Befehl sie an (`url`, `default_ref` wie in §2.6, überschreibbar per `--url` und `--ref`). Eine vorhandene schreibt er nie um: Weichen `--url`, `--ref` oder `-d` von ihr ab, bleibt sie, wie sie ist, der Befehl bindet trotzdem und meldet den Hinweis `repo_entry_kept`; der zeigt auf das Bearbeiten von `repos/<nick>.md` in der Arbeitskopie (`backe backlog show`).
  - **Bindung:** Fehlt sie, trägt er sie ein. Ob sie frei ist (§2.4), prüft er vor dem Commit: Ist der Nick an einen anderen, existierenden Pfad gebunden, ist das `conflict`, und `--force` bindet um; ist die Wurzel an einen anderen Nick gebunden, bleibt es auch mit `--force` bei `conflict`. Scheitert das Binden nach dem Commit doch, ist das eine Warnung wie in §2.6.
  - **Ergebnis:** `added` (Entität angelegt), `bound` (nur Bindung neu), `rebound` (mit `--force` umgebunden) oder `unchanged`.
  - **Ohne Clone:** Liegt `<pfad>` in keinem Clone oder in einem Backlog-Repo, braucht der Befehl `--url` (sonst `usage`) und legt nur die Entität an, für ein Project-Repo, das auf diesem Host nicht liegt. Der Nick ist dann `--name`, sonst der einer Entität mit derselben kanonischen URL (dann `unchanged`), sonst aus der URL abgeleitet: ihr letzter Pfadteil, bei Kollision `<owner>-<repo>`, danach mit Zähler (`-2`, `-3`, …).
- **`repo list`** zeigt Nick, Pfad auf diesem Host, `url`, `default_ref`; in JSON fehlt `path` bei einem ungebundenen Nick.
- **`repo where <nick>`** gibt den Pfad der Bindung aus; JSON `{name, path, url?, canonical?, default_ref?}`. Ohne Bindung oder ohne Verzeichnis auf der Platte Exit-Code 3 mit dem Hinweis `backe repo add <pfad> --name <nick>`, bei einem Project-Repo mit `url` auch `backe repo scan <verzeichnis>`; lässt sich der Pfad nicht durchsuchen (etwa ohne Rechte im Elternverzeichnis), ist es `validation` mit demselben Hinweis.
- **`repo rm <nick>`** entfernt Entität und Bindung; verweisen Issues darauf, bleibt es bei Exit-Code 4.
- **`repo check`** (BK §2.11) prüft zusätzlich, dass jede Bindung auf die Wurzel eines Git-Clones zeigt: eine auf einen fehlenden Pfad ist eine Warnung, eine auf etwas anderes ein Fehler. Ein Eintrag ohne `url` besteht die lokalen Prüfungen; `--remote` überspringt ihn mit einem Hinweis.
- **`repo scan <verzeichnis>`** bindet gefundene Clones, deren Remote zu einer Entität des aktiven Backlogs passt: rekursiv bis Tiefe 4, ohne versteckte Verzeichnisse und `node_modules`, ohne Symlinks zu folgen und ohne in ein gefundenes Git-Repo abzusteigen; Pfade physisch, eine Änderung der User-Config je Lauf. Eine Bindung auf einen anderen, existierenden Pfad bleibt (`differs`), außer mit `--force` (`overwritten`); eine auf einen fehlenden Pfad zählt als ungebunden. Einen Clone, den schon ein anderer Nick bindet, lässt er, wie er ist (`taken`). Von mehreren Clones desselben Project-Repos gilt der erste nach Pfad. `--dry-run` schreibt nichts. Unbekannte Clones und Project-Repos ohne `url` trägt er nicht ein.
- **`issue link <id> [<ziel>]`** ohne Ziel verknüpft das Project-Repo des Kontexts; ohne Project-Repo im Kontext ist das `usage`. Ein Ziel `<nick>[@<ref>]` mit bekanntem Nick ist dieses Project-Repo. Sonst ist es eine URL; steht nach ihrem letzten `@` kein `:` und ist der Teil davor eine normalisierbare URL, ist der Rest der Ref. Eine URL, die keine Entität trägt, trägt im selben Commit ein Project-Repo ein, mit einem Nick wie bei `repo add --url`; eine Bindung entsteht dabei nicht.
- **MCP:** `repo_locate` nimmt `name` wie `repo where`; `url` und `canonical` im Ergebnis sind optional. `context_get` trägt Quelle und `new` des Kontextwerts.

### 2.8 Konfigurationsdateien

**User-Config** (BK §2.15.1):

- `backlogs.<name>.repos` ist ein Objekt Nick → Pfad (§2.4). `backe config set backlogs.<name>.repos.<nick> <pfad>` setzt eine Bindung von Hand; der ganze Rest nach `repos.` ist der Nick, auch mit Punkten (`backlogs.default.repos.three.js`).
- `repos` auf oberster Ebene (kanonische URL → Pfad) überträgt die Umstellung in die Bindungen; `backlogs.<name>.path` und `paths` machen die Config ungültig (§2.11).

**Projekt-Config** (BK §2.15.2): `backlog` nennt einen Namen oder eine Remote-URL; `repo` einen Nick oder `null` (§2.5, Stufe 1).

### 2.9 Backstube

- **Repo des Kontexts** (BS §2.3.1): `start` verknüpft Issues ohne Haupt-Repo mit dem Project-Repo des Kontexts. Ein Kandidat wird dabei nach §2.6 eingetragen: im Batch mit den `issue.link`, auch ohne Terminal, mit `--format json` und für einen Clone ohne Remote. `repo_registered` und eine gescheiterte Bindung meldet `start` gleich nach diesem Commit, nicht erst am Ende der Schleife; das Ergebnis trägt sie zusätzlich. `--dry-run` schreibt nichts und rechnet mit dem Kandidaten.
- **Einrichtung** (BS §2.3.2, Punkt 3): Sie erkennt je Project-Repo `verify`, `prepare` und `local_files`. Den Pfad nimmt sie aus der Bindung, für das Project-Repo des Kontexts ohne Bindung aus dessen Wurzel. Eintragen und Binden sind Sache des Writes (§2.6), nicht der Einrichtung.
- **Arbeitsverzeichnis** (BS §2.5.3, Punkt 1): Der lokale Pfad kommt aus der Bindung (`backe repo where <nick>`). Ein Project-Repo ohne Bindung bleibt ein Hindernis mit dem Hinweis aus §2.7.
- **Ohne `url`:** Ein Project-Repo ohne `url` hat keinen passenden Remote. Worktree-Basis und Merge arbeiten dann lokal wie bei einem Clone ohne Remote (BS §2.5.3, Punkt 2).
- **Sessions:** Eine Session im Worktree hat das Project-Repo ihres Haupt-Clones als Kontext (§2.5). `backe mcp` und `backe loop guard` bekommen den Backlog als Namen.
- **Host-Config:** `repos.<nick>` in `<BACKE_HOME>/loop/<backlog>/config.jsonc` (BS §2.3.5) ist nach dem Nick geschlüsselt.

### 2.10 UI

- Settings (UI §2.10): Der Abschnitt heißt »Project-Repos« und zeigt Nick, Pfad auf diesem Host, `url`, `default_ref`. Sein Slug ist `repositories`.
- `repo_add` (UI §2.3.2) nimmt `path?`, `name?`, `url?`, `ref?`, `description?`, `force?` wie `backe repo add`. Ohne `path` und ohne `url` ist es `usage`, ebenso mit einem relativen `path`: Der Server hat kein Arbeitsverzeichnis, das ein Project-Repo meinte oder gegen das ein relativer Pfad gälte.
- Der Zustand (`GET /state`) trägt je Project-Repo `path`, sofern gebunden, der Pfad vorhanden und die UI mit Schreibrecht läuft. In Patches folgt `path` den Bindungen: Der Watcher löst sie je Runde neu auf, eine Änderung der User-Config während der Sitzung erscheint so im nächsten Patch; ist die User-Config unlesbar, bleiben die zuletzt gelesenen Pfade stehen. Im Tab Issue holt `repo_locate` den Pfad auf Klick (UI §2.9.1).
- Ein Kontext der UI sucht nie ein Project-Repo: Ein `issue_create` über die UI trägt keins ein (§2.6).

### 2.11 Umstellung bestehender Hosts

- **Zeitpunkt:** Die Umstellung läuft vor jedem Befehl der CLI, auch vor einem Lesebefehl, und schreibt dann die User-Config; danach ist sie ein No-op (§2.6, »Lesebefehle«).
- **`repos` der User-Config:** Beim ersten Aufruf überträgt `backe` unter dem Config-Lock jeden Eintrag `kanonische URL → Pfad` in die Bindungen aller registrierten Backlogs, die eine Entität mit dieser URL führen, und entfernt den Key. Eine vorhandene Bindung bleibt, die des Nicks ebenso wie die eines anderen Nicks auf demselben Pfad (§2.4); der Eintrag wird für diesen Backlog übersprungen. Einträge ohne passende Entität und solche, deren Pfad sich nicht auflösen lässt, fallen weg; je Grund nennt ein Hinweis auf stderr sie, in beiden Ausgabeformaten. Scheitert die Config an etwas anderem, etwa an `backlogs.<name>.path`, wartet die Umstellung bis nach der Reparatur bzw. dem `backlog import`; bis dahin übergeht `backe` den Key.
- **`backlogs.<name>.path` und `paths`:** Eine Config mit einem dieser Keys ist ungültig; die Meldung nennt `datei:zeile` und den Befehl `backe backlog import <pfad>`. `backlog import` startet wie `config edit` auch mit dieser Config, verschiebt die Arbeitskopie und entfernt den Key.
- **Entitäten** brauchen keine Umstellung: `url` und `default_ref` bleiben, wo sie stehen.

## 3. Designentscheidungen

### 3.1 Der Pfad steht auf dem Host, nicht in der Entität

Die Bindung liegt in der User-Config je Backlog, nicht in `repos/<nick>.md`. Das Backlog-Repo wird signiert an jeden Host verteilt; ein Pfad darin wäre auf dem zweiten Host falsch, und zwei Hosts schrieben sich gegenseitig die Zeile um. Auf einem einzelnen Host macht es keinen Unterschied: Der Pfad ist je Backlog unter dem Nick abgelegt und wird genauso gefunden. Verworfen: Pfad im Frontmatter der Entität (falsch ab dem zweiten Host); Pfade je Host in der Entität (verteilt Verzeichnisstrukturen fremder Rechner und braucht eine Host-Identität, die es sonst nicht gibt); eigene Datei neben der Arbeitskopie (ein zweiter Ort für Host-Zustand, den die User-Config mit Lock und kommentarerhaltendem Schreiben schon bietet).

### 3.2 Identität ist der Nick, die URL ein Merkmal

Ein Project-Repo ohne Remote ist genauso echt wie eines mit. Mit der URL als Identität ließ es sich nicht führen, und der Name folgte dem Hoster statt dem Verzeichnis, in dem der Mensch arbeitet. Die URL bleibt als optionales Merkmal, weil sie das Einzige ist, woran ein zweiter Host oder ein zweiter Clone dasselbe Project-Repo erkennt. Verworfen: URL weiter als Pflicht (schließt lokale Projekte aus); Pfad als Identität (gilt nur auf einem Host).

### 3.3 Backlog-Repos nur unter `BACKE_HOME`

Ein fester Ort macht »eine Arbeitskopie je Backlog und Host« zu einer Eigenschaft des Layouts statt zu einer Prüfung, und Backstube, UI und Sync müssen keine gebundenen Fremdpfade kennen. Der Preis: Wer sein Backlog neben dem Code liegen haben will, bekommt es nicht; er erreicht es über `backe backlog show`. Verworfen: gebundene Pfade behalten (zwei Fälle an jeder Stelle, und ein Backlog-Repo im Arbeitsbereich ist die Verwechslung, die dieses Proposal beendet); Symlink nach außen erlauben (dieselbe Ausnahme in anderer Form).

### 3.4 Eintragen beim ersten Write, nicht beim ersten Blick

Ein unbekanntes Project-Repo entsteht im Backlog erst mit dem Issue, das es braucht, im selben Commit. `backe ls` in einem fremden Verzeichnis hinterlässt so weder einen signierten Commit noch eine Zeile in der Config, und eine Identität ohne Key kann weiter lesen. Verworfen: Eintragen bei jedem Aufruf (Lesen schreibt; jedes Verzeichnis, in dem einmal `backe` lief, stünde im Backlog).

### 3.5 Ein Kandidat filtert schon

In einem unbekannten Project-Repo zeigt `issue list` nichts statt alles, mit `repo=<nick> (new)` in der Kopfzeile. Das Project-Repo ist erkannt, also gilt sein Kontext; dass es noch keine Issues hat, ist die richtige Antwort. Verworfen: ohne Filter, bis das Repo eingetragen ist (derselbe Befehl im selben Verzeichnis änderte nach dem ersten `backe new` seine Bedeutung).

### 3.6 Die Bindung wählt den Backlog

Mit mehreren Backlogs müsste sonst jedes Project-Repo des Nicht-Defaults eine `.backlog.local.jsonc` tragen, oder der Mensch schaltete `current` hin und her; täte er es nicht, trüge sich das Project-Repo ein zweites Mal im Default ein. Die Bindung sagt schon, wohin es gehört. Sie steht nach der Projekt-Config, weil eine ausdrückliche Angabe im Verzeichnis vorgeht, und vor `current`, weil das Verzeichnis genauer ist als der Host-Default.

### 3.7 Der Worktree gehört zu seinem Clone

Die Erkennung geht über das gemeinsame `.git`, nicht über das Toplevel. Sonst wäre jeder Worktree der Backstube ein unbekanntes Project-Repo mit der Issue-ID als Nick.

### 3.8 `repo add` nimmt einen Pfad, die URL ist ein Flag

Der Normalfall ist ein Clone auf der Platte; die URL folgt aus seinem Remote. Ein Positionsargument, das Pfad oder URL sein kann, müsste raten (`a/b` ist nach BK §2.11 eine URL mit Host `a`).

Gründe und verworfene Alternativen zu §3.1 und §3.2: ADR-014; zu §3.3: ADR-013.

## 4. Was offen bleibt

### 4.1 Was dieses Proposal in BK, BS und UI regelt

Diese Stellen regelt dieses Proposal; jede trägt einen Verweis hierher:

| Stelle | Was hier gilt |
| --- | --- |
| BK §2.1, §2.2 | Entität heißt Project-Repo; `url` optional; Ort des Backlogs |
| BK §2.11 | Entität, Bindung, Befehle (§2.4, §2.7). Verweise per Nick, URL-Normalisierung, Ref-Regeln und `repo check` stehen in BK |
| BK §2.14 | Auflösung von backlog und repo, Backlog-Verwaltung (§2.2, §2.3, §2.5) |
| BK §2.15.1, §2.15.2 | Bindungen `backlogs.<name>.repos`; Auflösung von `backlog` und `repo` (§2.3, §2.5, §2.8) |
| BK §2.16.1 | Ort der Arbeitskopie (§2.2) |
| BK §2.16.4 | Operation `repo.add` und ihr Replay (§2.6) |
| BK §2.17, §2.19 | Signaturen von `init`, `backlog`, `repo`, `issue link`; Ergebnis von `repo_locate`, `context_get` |
| BK §3.9, ADR-004 | unberührt; der Verweis einer `.backlog.jsonc` auf ein Backlog bleibt |
| BS §2.3.1, §2.3.2, §2.5.3 | Registrierung und Pfad kommen aus diesem Proposal (§2.9) |
| UI §2.3.2, §2.10 | `repo_add`, Abschnitt Project-Repos (§2.10) |

### 4.2 Offene Entscheidungen

Keine.

### 4.3 Späterer Ausbau

- **Pfad als Backlog-Wert entfällt:** `--backlog` und `BACKE_BACKLOG` nehmen nur noch Name und Remote-URL (§2.3). Bedingung: Auf keinem Host liegt mehr ein Clone je Handle älterer Versionen; dann fallen auch die Überführung und ihr Hinweis aus BK §2.16.1 weg.
- **`backe repo mv <alt> <neu>`:** Ein Nick benennt außer der Entität und den Issues auch `backstube.repo`, die Host-Config der Backstube, Merge-Jobs, Queue-Schlüssel und Worktree-Pfade. Bis dahin wählt der Mensch den Nick vor dem ersten Write (`backe repo add --name`, `"repo"` in der Projekt-Config). Bedingung: Ein automatisch vergebener Nick muss im Betrieb geändert werden, nachdem Issues ihn tragen.

## 5. Tests

- **Erkennung tabellengetrieben:** Wurzel aus Clone, verlinktem Worktree, Bare-Repo mit Worktree, Unterverzeichnis, Symlink; Stufen 1 bis 4 aus §2.5 je mit Quelle; Backlog-Repo ist nie Project-Repo; Bindung auf fehlenden Pfad zählt als ungebunden.
- **Abgeleiteter Nick:** Property-Test, dass jedes Ergebnis die Nick-Grammatik erfüllt und die Ableitung auf einem gültigen Nick idempotent ist; Kollision mit gebundenem, mit ungebundenem und mit URL-tragendem Eintrag; Elternpräfix; beide vergeben.
- **Automatische Registrierung:** `issue create`, `issue link` ohne Ziel und `loop start` in einem Clone mit und ohne Remote ergeben je einen Commit mit `repo.add` und der Operation, danach die Bindung; eine gescheiterte Operation hinterlässt weder Entität noch Bindung; Lesebefehle ändern weder Backlog noch User-Config (Bytevergleich).
- **Replay:** gleiche Registrierung auf zwei Hosts ist erfüllt; gleicher Nick mit anderer URL und gleiche URL unter anderem Nick sind Konflikte samt Folgeoperationen.
- **Auflösung des Backlogs:** jede Stufe aus §2.3 einzeln und in Reihenfolge; ein Pfad als Wert gilt nur aus Flag oder Env und nur unter `<BACKE_HOME>/backlogs/`, jeder andere ist `validation` mit dem Hinweis auf `import`; Backlog-Repo außerhalb `BACKE_HOME` bricht mit dem Hinweis auf `import` ab; Project-Repo in zwei Backlogs gebunden fällt auf `current`.
- **`backlog import`:** gleiches und fremdes Dateisystem (Kopierpfad über eine eingeschobene Kopierfunktion, kein zweites Dateisystem im Test), Ziel vorhanden, gehaltener Lock, laufender Rebase, Worktree, schon am Zielort.
- **Umstellung:** Config mit `repos` wird einmal übertragen und ist danach byte-stabil; Config mit `path` meldet `datei:zeile` und `import` repariert sie.
- **Backstube:** ein Worker im Worktree legt ein Issue an und bekommt den Nick des Haupt-Clones; `start` ohne Terminal in einem Clone ohne Remote trägt das Project-Repo ein und läuft.
- **Sprache:** ein Test über die Hilfetexte und Meldungen, dass »repo« nie ein Backlog-Repo bezeichnet (Begriffsliste aus §2.1).
