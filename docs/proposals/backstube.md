# Backstube — Software-Factory auf `backe`

> **Status: gebaut.** Offen sind das Ziel `sprint` mit `gates.sprint` (§2.6.1), `merge.via: github-pr` (§2.6.5) und `backe loop stats` (§2.10.3), jedes hinter seiner Bedingung in §4.2, der weitere Ausbau in §4.2 und die Entscheidungen in §4.1.
> Ort: Befehl `backe loop` im Paket `@spearwolf/backe` (§2.14).
> Bezug: baut auf BK auf (`backe.md`), vor allem BK §2.6 (Zustandsmodell), §2.12 (Identität), §2.16.5 (Claim), §2.16.6 (Batch), §2.19 (MCP), §2.22–§2.24 (Bereitschaft, Sub-Issues, Properties) und §2.25 (Entscheidungen als Issues). RP (`repos.md`) regelt Eintragen und Pfad der Project-Repos; die betroffenen Abschnitte verweisen dorthin. RF (`rueckfragen.md`) spezifiziert den Entscheidungstyp (RF §2.11) und den Ablauf der Rückfragen (Elicitation, Live-Fenster, Parken und Fortsetzen) im Einzelnen; die betroffenen Abschnitte beschreiben ihn knapp und verweisen dorthin.

## 0. Problem & Abgrenzung

### 0.1 Problem

Ein `backe`-Backlog enthält Arbeit, die Coding-Agents erledigen können. Heute startet ein Mensch jede Session von Hand: Er wählt das Issue, öffnet den Worktree, ruft den passenden Skill auf und reicht den Kontext durch. Die Arbeit des Menschen besteht damit zum größten Teil aus Disposition, nicht aus Entscheidungen.

Die **Backstube** übernimmt die Disposition. Sie setzt um, was der Mensch ihr per Befehl aufträgt, am liebsten einen ganzen Sprint (`backe loop start sprint-a`), zieht daraus bereite Issues, lässt jedes davon phasenweise von Agent-Sessions bearbeiten (bei Superpowers: Spec → Plan → Build → Review) und merged das Ergebnis selbst in den Ziel-Branch, bevor abhängige Issues starten. So setzt sie ganze Sprints und Backlogs um, nicht einzelne Branches. Welcher Harness eine Phase bearbeitet (Claude Code, Codex CLI, Gemini CLI, OpenCode), ist Konfiguration. Den Menschen holt sie nur dort dazu, wo er gebraucht wird: bei Rückfragen, Freigaben und Eskalationen; und sie sagt ihm, wenn sein Auftrag erledigt ist oder hängt. Sie ist Teil von `backe` und läuft als `backe loop`; wer keine Fabrik betreibt, ruft den Befehl nie auf und merkt nichts von ihm.

Der Name: In der Backstube wird gebacken (BK, »Der Name«).

### 0.2 Ziele

- **Ein Befehl je Auftrag.** `backe loop start sprint-a` setzt einen Sprint um, `backe loop start <id>` ein Issue. Beim ersten Start richtet sich die Backstube selbst ein; keine Datei muss dafür von Hand bearbeitet werden (§2.3).
- **Das Ende wird gemeldet.** Ist ein Auftrag fertig, also alles gemergt, oder hängt er an Entscheidungen des Menschen, erfährt der Mensch es (§2.3.3, §2.3.4).
- **Ein deterministischer Orchestrator.** Welches Issue als Nächstes dran ist und welche Session läuft, entscheidet Code anhand des Backlog-Zustands, kein Sprachmodell (§3.1).
- **Zwei Zustandsebenen.** Was Menschen sehen und entscheiden, steht im Backlog (Macro-State). Wie die Backstube es gerade ausführt, steht in einer lokalen SQLite-Datenbank (Micro-State). Bei Widerspruch gewinnt das Backlog (§2.1, §3.17).
- **Durable Execution ohne Infrastruktur.** Jeder Schritt der Backstube steht vor und nach seiner Ausführung in SQLite (WAL). Nach einem Absturz setzt sie am letzten konsistenten Punkt fort, ohne Server, ohne Docker, als ein Node-Prozess (§2.9, §3.14).
- **Eine Phase je Session.** Jede Session bearbeitet genau eine Phase eines Issues und hinterlässt ihr Ergebnis in `backe` und im Branch. Sessions sind damit austauschbar, und ein Absturz kostet höchstens eine Phase (§3.4).
- **Harness- und modellagnostisch.** Die Backstube steuert Harnesses über das Agent Client Protocol (ACP) an und gibt ihnen Werkzeuge über MCP mit, allen voran den MCP-Server von `backe` (§2.11, §3.15). Referenz-Harness ist Claude Code mit Superpowers; weitere Harnesses kommen ohne Umbau dazu (§4.2).
- **Fertig heißt gemergt.** Ein Issue ist erst `done`, wenn sein Code im Ziel-Branch liegt und dort die Verifikation des Repos besteht. Die Backstube merged selbst, seriell über eine Merge-Queue je Ziel-Branch, in einem eigenen Merge-Worktree (§2.6). Abhängige Issues starten damit auf einem Stand, der ihre Abhängigkeiten enthält.
- **Keine Endlosschleifen.** Harte Rundengrenzen, Fingerprints von Fehlern und eine Oszillationserkennung beenden wirkungslose Fix-Runden früh und eskalieren sauber an den Menschen (§2.7).
- **Erst nachschlagen, dann fragen.** Was das Projekt schon entschieden hat, in einem Proposal, einer ADR oder einer Leitplanke, beantwortet die Triage und belegt es. Den Menschen erreicht nur, was keine bindende Quelle entscheidet oder ausdrücklich offen ist (§2.10.3, §2.10.4).
- **Fragen halten keine Arbeit auf.** Jede Rückfrage wird ein Issue und blockiert ihr Arbeits-Issue; einen Slot hält sie höchstens für das Live-Fenster, danach parkt die Session und setzt nach der Antwort fort (§2.10.2, RF §2.4, §2.5). Der Mensch erfährt von ihnen über eine Meldung und beantwortet sie per CLI oder im Tab Loop (§2.10.1); eine optionale Triage sortiert vor, was wirklich nur er entscheiden kann (§2.10.3).
- Jeder Write ist einer Rollen-Identität zurechenbar (BK §2.12): Orchestrator, Worker-Slot, Reviewer, Triage.
- Nicht jedes Issue braucht Superpowers. Ein Issue wählt per `backstube.workflow` seinen Workflow, also die Folge seiner Phasen, die Skills darin und den Harness je Phase (§2.5.1); ohne Angabe läuft ein Issue mit Proposal-Bezug mit `superpowers`, jedes andere mit `direct` (§2.3.5).
- **Proposals bleiben wahr.** Ein Issue, das ein Proposal umsetzt, startet nur auf einem spezifizierten Proposal und hinterlässt es als Beschreibung des Gebauten (§2.5.7).
- Superpowers wird unverändert genutzt. Die Anpassungen an den Factory-Betrieb liegen in einem eigenen Skill, der davor sitzt (§2.8).
- Jede Session startet im richtigen Verzeichnis des richtigen Repos, damit der Harness dessen Kontext lädt: Projekt-Anweisungen, repo-lokale Skills, Settings, Hooks und MCP-Konfiguration (§2.5.3). Ein Repo ist optional; Workflows ohne Code-Bezug laufen in einem Scratch-Verzeichnis.
- **Evolutionsfähig.** Die erste Version läuft auf einem Host. Claim und Merge sind so gebaut, dass mehrere Hosts später dieselben Git-Mechanismen als verteiltes Compare-and-Swap nutzen, ohne zentrale Workflow-Datenbank (§4.2).

### 0.3 Nicht-Ziele (erste Version)

- Kein Deploy. Auto-Merge in den Ziel-Branch gehört zum Fundament (§2.6); was danach ausgeliefert wird, entscheidet die Pipeline des Repos.
- Ein Host. Mehrere Backstuben auf demselben Backlog sind späterer Ausbau (§4.2).
- Keine Workflow-Engine als Server (Temporal, Restate) und kein Agent-Framework als Runtime, auch nicht Hermes (§3.2, §3.14).
- Keine Sandbox. Agents laufen als lokale Prozesse im Worktree; optionales Sandboxing ist ein möglicher späterer Ausbau (§4.2).
- Kein eigenes Paket und kein eigenes Repo. Die Backstube ist der Befehl `backe loop` in `@spearwolf/backe` und nutzt dessen Service-Layer direkt (§2.14, §3.3). Was sie darüber hinaus vom Kern braucht, steht als Wunsch an BK in §4.2.
- Keine eigene UI. Der Mensch arbeitet mit dem `backe`-CLI und dem Tab Loop in `backe ui` (UI §2.18), der den Zustand der Backstube live zeigt.

### 0.4 Anti-Ziele

Das Projekt ist gescheitert, auch wenn alles technisch funktioniert, wenn …

- … der Mensch Pull Requests einzeln mergen muss. Die Backstube ist keine PR-Factory; ein PR pro Issue ist kein Ergebnis, sondern liegen gebliebene Arbeit;
- … ein Issue `done` ist, dessen Code nicht im Ziel-Branch liegt, oder ein Issue auf einem Stand startet, der seine erledigten Abhängigkeiten nicht enthält;
- … ein Merge den Checkout verändert, in dem ein Mensch arbeitet;
- … ein Agent denselben Fehler ein drittes Mal zu fixen versucht oder zwischen zwei Fehlern hin- und herpendelt, statt zu eskalieren;
- … der Mensch täglich mehr als eine Handvoll Pings bekommt, die er ohne Nachdenken beantwortet. Solche Fragen gehören in die Triage, in eine Regel oder in die Permission-Allowlist;
- … eine Triage-Antwort oder eine Vorab-Entscheidung des Workers Arbeit in eine Richtung lenkt, ohne dass das samt Beleg im Backlog nachvollziehbar ist;
- … der Mensch eine Frage beantworten muss, deren Antwort in einem spezifizierten Proposal oder einer ADR des Repos steht;
- … man das Log eines Sprachmodells lesen muss, um zu verstehen, warum die Backstube Issue X gestartet hat;
- … ein Issue nach einem Absturz still auf `in_progress` liegen bleibt;
- … der Mensch eine Datei bearbeiten muss, um einen Sprint umzusetzen;
- … ein Sprint fertig ist oder seit Stunden hängt, ohne dass der Mensch davon erfährt;
- … ein umgesetztes Proposal weiter als Soll dasteht.

## 1. Ist-Zustand

- **`backe` 0.5** liefert die Bausteine: synchroner Claim mit genau einem Gewinner unter synchronisierenden Clients (BK §2.16.5), `next --ready`-Semantik samt `depends_on` und Sub-Issues (BK §2.22, §2.23), `blocked`/`resume` und `issue list --unblockable` (BK §2.6), deklarierte Properties (BK §2.24), atomare Batches (BK §2.16.6), Anhänge (BK §2.8) und das Muster »Entscheidungen sind Issues« (BK §2.25). `backe mcp` stellt dieselben Operationen als MCP-Server über stdio bereit, mit der Identität aus `--as` oder `BACKE_USER` (BK §2.14, §2.19). Einen Daemon hat `backe` bewusst nicht (BK §3.8). `backe loop start` und `backe loop run` ändern daran nichts: Es sind Vordergrundprozesse wie `backe mcp` und `backe ui`, die der Mensch startet, `run` auf Wunsch als systemd-User-Unit.
- **Superpowers** bringt die Skills mit, die die Backstube braucht: `brainstorming`, `writing-plans`, `using-git-worktrees`, `subagent-driven-development`, `test-driven-development`, `systematic-debugging`, `requesting-code-review`, `verification-before-completion` und `finishing-a-development-branch`. Sie sind **interaktiv** ausgelegt: `brainstorming` stellt dem Menschen Frage für Frage und reicht am Ende selbst an `writing-plans` weiter; `finishing-a-development-branch` fragt, ob gemergt, ein PR geöffnet, der Branch behalten oder verworfen werden soll. Spec und Plan landen als Dateien im Project-Repo (`docs/superpowers/specs/`, `docs/superpowers/plans/`). Superpowers liefert neben Claude Code auch Anpassungen für weitere Harnesses mit, darunter Codex.
- **Claude Code** läuft interaktiv oder headless (`claude -p`). Über Remote Control ist eine lokale interaktive Session in der Claude-App erreichbar, auch auf dem Handy, mitsamt Benachrichtigung, sobald sie auf Eingabe wartet. Eine Headless-Session hat keinen Rückkanal zum Menschen. Den Projektkontext lädt Claude Code aus dem Arbeitsverzeichnis: `CLAUDE.md` (auch aus übergeordneten Verzeichnissen) und `CLAUDE.local.md`, unter `.claude/` Skills, Subagents, Settings und Hooks, dazu projektbezogene MCP-Server aus `.mcp.json`. Neue Verzeichnisse verlangen beim ersten Start eine Vertrauensbestätigung, Projekt-MCP-Server eine Freigabe.
- **Agent Client Protocol (ACP)** ist ein offenes JSON-RPC-Protokoll über stdio zwischen einem Client (ursprünglich Editoren, hier die Backstube) und einem Agent-Prozess: Der Client legt eine Session mit Arbeitsverzeichnis und MCP-Servern an, schickt Prompts, empfängt Fortschritts-Updates und beantwortet Permission-Anfragen. Native Unterstützung oder Adapter gibt es nach Angaben der Hersteller für Claude Code, Gemini CLI, Codex CLI und OpenCode; gegen eine konkrete Version geprüft ist davon der ACP-Adapter von Claude Code (§3.23), die übrigen nicht (§4.2).
- **`backe loop`** ist gebaut wie in §2 beschrieben, samt Tab Loop in `backe ui` (UI §2.18). Was offen bleibt, steht in §4.
- **SQLite in Node:** Node 26.13.1 lädt `node:sqlite` (SQLite 3.54.1) ohne Flag und ohne Warnung (geprüft per `node -e`). Eine eingebettete Datenbank im WAL-Modus kostet damit keine native Abhängigkeit.
- **Projektkontext je Harness:** Jeder Harness liest seine eigenen Dateien. Claude Code `CLAUDE.md`, Codex CLI und OpenCode nach eigener Doku `AGENTS.md`, Gemini CLI `GEMINI.md` (für die drei letzten ungeprüft). Wo eine Session startet, entscheidet also bei jedem Harness, was sie kann und weiß.

## 2. Soll-Zustand

### 2.1 Überblick

```mermaid
flowchart TB
  human(["Mensch<br/>backe CLI · Tab Loop"])
  subgraph bl["Backlog · Macro-State"]
    issues[("Issues · Properties · Kommentare<br/>Entscheidungen · Anhänge")]
  end
  subgraph lp["backe loop"]
    direction LR
    tick["Tick<br/>Reconcile → Dispatch"] <--> db[("state.db<br/>SQLite WAL · Micro-State")]
    tick --> queue["Merge-Queue<br/>je Repo und Ziel-Branch"]
  end
  subgraph ss["Worker-Sessions"]
    sess["Worker<br/>Claude Code über ACP"]
  end
  subgraph repo["Project-Repo"]
    direction LR
    wt["Issue-Worktrees<br/>backstube/&lt;id&gt;"] ~~~ mwt["Merge-Worktree"]
    mwt -->|"CAS-Push"| target["Ziel-Branch"]
  end
  human <-->|"Fragen · Freigaben · Notbremse"| issues
  human -->|"backe loop start"| tick
  tick -.->|"Meldungen"| human
  tick <-->|"Service-Layer"| issues
  tick -->|"spawn · kill · Reaper"| sess
  sess -->|"backe mcp · signierte Writes"| issues
  sess -->|"Commits"| wt
  queue -->|"squash · verify"| mwt
```

**Macro-State im Backlog.** Phase, Status, Versuche, Session-Link, Ergebnisse, Rückfragen, Eskalationen und der Merge-Commit stehen als `backe`-Writes am Issue. Worker melden ihr Ergebnis ausschließlich darüber und über den Branch. Die Backstube wertet von einer Session nur technische Signale aus: lebt der Prozess, wie endete der Prompt-Turn, und stellt sie eine Rückfrage über das Fragewerkzeug ihres Harness (§2.10). Den Inhalt einer Session deutet sie nie; den Text vor einer Rückfrage reicht sie unverändert als Kontext an die Frage weiter (RF §2.3).

**Micro-State in SQLite.** `<BACKE_HOME>/loop/<backlog>/state.db` hält, was nur die Ausführung auf diesem Host betrifft: laufende Runs mit Prozess-Handles und Heartbeat, das Journal aller Schritte (`step_events`), die Merge-Jobs samt Basis- und Ergebnis-Commit, und die Fingerprints früherer Fehler. Geht die Datenbank verloren, baut die Backstube Runs und Queues aus Backlog und Runtime wieder auf (§2.9.4); verloren ist dann nur die Fehlerhistorie, nicht die Arbeit.

**Ein Issue im Durchlauf** (Workflow `superpowers`, ohne Rückfragen):

```mermaid
sequenceDiagram
  autonumber
  actor M as Mensch
  participant B as backe-Backlog
  participant L as backe loop
  participant W as Slot bs-w1
  participant R as bs-review
  participant Q as Merge-Queue
  participant G as Ziel-Branch
  M->>B: Issues anlegen, Sprint zuordnen
  M->>L: backe loop start <sprint>
  L->>B: next --claim als bs-w1
  L->>L: Worktree vom Ziel-Branch anlegen
  loop je Phase spec, plan, build
    L->>W: Session starten
    W->>B: Ergebnis als Batch, nächste Phase
    L->>W: Session beenden
  end
  L->>R: Review-Session starten
  alt changes
    R->>B: Urteil changes, zurück zu build
  else approve
    R->>B: Urteil approve, Phase merge
  end
  L->>Q: Job einstellen
  Q->>G: squash, verify, CAS-Push
  Q->>B: Merge-Commit eintragen, done
  Note over B,L: abhängige Issues sind jetzt bereit
```

### 2.2 Rollen und Identitäten

Alle Rollen sind Agent-Identitäten mit dem Menschen als `operator`, angelegt per `backe user create-agent` (BK §2.12).

| Handle | Rolle | Schreibt |
| --- | --- | --- |
| `backstube` | Orchestrator und Merge-Queue | Split in Sub-Issues und Abschluss `close` (§2.5.5), `resume`, Recovery-Moves, Zähler und Status bei Abstürzen, Eskalationen als Entscheidung an den Menschen (§2.7.4), Feedback-Anhänge, `done` nach dem Merge, `sprint close` am Ende eines Auftrags (§2.3.3) |
| `bs-w1` … `bs-wN` | Worker-Slots | Claim (`next --claim --as bs-wK`), Ergebnisse aller Phasen, die der Workflow nicht dem Reviewer zuweist |
| `bs-review` | Reviewer | Urteil der Phasen mit `role: reviewer` |
| `bs-triage` | Triage (§2.10.3; aus mit `triage: null`) | Entscheidungen auf Fragen oder ihre Aufbereitung für den Menschen |
| `bs-ask` | Rückfrage-Sessions über Remote Control, sobald es sie gibt (§4.2); die Einrichtung legt die Identität schon an | Antworten des Menschen auf Entscheidungen, mit Herkunft |

**Slot gleich Identität.** Der Assignee eines Issues sagt, welcher Slot es hält. Darüber gleicht die Backstube Issues mit laufenden Sessions ab, ohne Lease in `backe` (§3.5). Die Zahl der Keys bleibt dadurch auf die Zahl der Slots begrenzt. Ein Slot kann mehrere Issues halten (eins in Arbeit, weitere in `review`, `blocked` oder in der Merge-Queue), aber nur eine Session gleichzeitig. Die Kapazität zählt Sessions, nicht Issues. Dass `backe next` das eigene laufende Issue zuerst liefert (BK §2.22), passt zur Regel »erst fertig machen, dann neu anfangen« (§2.9.3).

**Eine Arbeitskopie für alle Rollen.** Alle Rollen lesen und schreiben in der Arbeitskopie des Backlogs auf diesem Host (BK §2.16.1), jede mit dem Key ihrer Identität. Engine und Sessions schreiben nebenläufig; der Write-Lock der Arbeitskopie serialisiert sie (BK §2.16.1, Schritt 1), und jeder Write prüft seine Vorbedingungen gegen den Stand unter dem Lock. Was eine Session schreibt, sieht die Backstube im nächsten Tick ohne Sync.

**Harness ist keine Identität.** Mit welchem Harness `bs-w1` gerade läuft, ändert nichts an der Zurechnung: Signiert wird mit dem Key des Slots, den die Backstube der Session über `BACKE_USER` und den mitgegebenen `backe mcp` setzt (§2.11.3). Welcher Harness eine Phase bearbeitet hat, steht in `runs.harness` der Ausführungsdatenbank und im Ergebnis-Kommentar; `backstube.harness` setzt nur der Mensch (§2.4).

### 2.3 Aufträge und Konfiguration

#### 2.3.1 Aufträge

> **Siehe RP §2.6, §2.9 (`repos.md`):** Eintragen eines noch unbekannten Project-Repos beim Verknüpfen (Punkt »Repo des Kontexts«).

Was die Backstube umsetzt, sagt ihr der Mensch mit einem Befehl:

```
backe loop start [<sprint> | <issue>] [-p <projekt>] [--level top] [--workflow <w>] [--target default|sprint] [--no-close] [--dry-run]
backe loop stop  [<sprint> | <issue>] [-p <projekt>]
```

- **Ziel:** Ein Sprint-Slug beauftragt alle Issues des Sprints, eine Issue-ID das Issue samt Sub-Issues, `-p` ein Projekt; `--level` wirkt wie bei `backe next` (BK §2.23). Ohne Ziel gilt der Sprint aus dem Kontext (BK §2.14); fehlt auch der, bricht `start` mit einem Hinweis ab. Passt ein Argument zugleich auf einen Sprint und ein Issue, auch als eindeutiger Anfang einer Issue-ID (BK §2.5), zählt es als beides, und `start` verlangt die Angabe per `--sprint` bzw. `--issue`. Ein genanntes Ziel, ob als Argument oder per `--sprint`, `--issue` oder `-p`, das es nicht gibt, ist `not_found`.
- **Vorschau:** Bevor `start` den Auftrag annimmt, zeigt der Befehl, was geschehen wird: die Issues in der Reihenfolge, in der `backe next` sie liefert, je mit Workflow samt Herkunft (§2.3.5), Repo (mit der Herkunft `context`, wenn es aus dem Kontext stammt) und Abhängigkeiten, dazu jedes Hindernis, das ein Issue anhalten würde: ein Proposal-Bezug auf ein Proposal, das nicht umsetzbar ist oder erst freigegeben werden muss (§2.5.7), ein Repo ohne lokalen Pfad oder ohne `verify`, im Modus `worktree` ein Repo ohne `default_ref` (§3.29), ein Issue mit `backstube.target: sprint` in einem Workflow mit Merge-Phase (§2.6.1), ein unbekannter Workflow. Bereit ist ein Issue, wenn `backe next` es dem ersten Slot liefern würde; Issues, die der Claim auslässt (Phase `close`, ein von der Notbremse pausiertes Repo, §2.6.5), zeigt die Vorschau als nicht bereit mit dem Grund, und greift die Notbremse für alles, sagt sie das einmal für den ganzen Auftrag. Hindernisse sind keine Fehler: Das betroffene Issue geht mit demselben Hinweis auf `on_hold`, eines mit Proposal im Entwurf wartet stattdessen auf die Freigabe (§2.5.7); der Rest läuft. Issues, die jemandem außerhalb der Rollen gehören, etwa Entscheidungen an den Menschen, zeigt die Vorschau nicht: Die Backstube bearbeitet sie nicht. Nach Hindernissen fragt `start` nicht: Die Vorschau nennt sie, und der Auftrag läuft; wer erst schauen will, nimmt `--dry-run`. Läuft für das Ziel schon ein Auftrag, ist er angenommen: `start` setzt ihn fort. Ein unbekannter `--workflow` dagegen ist ein Fehler, kein Hindernis, denn er beträfe jedes Issue des Auftrags.
- **Repo des Kontexts:** Ein Issue ohne Haupt-Repo (§2.5.3, Punkt 1), dessen Workflow eines verlangt (`repo: required`), bekommt bei `start` das Project-Repo des Kontexts (RP §2.5): `start` verknüpft es am Issue (`issue.link`, als der Mensch), nach der Vorschau und bevor der Auftrag angenommen ist, auch ohne Terminal und für einen Auftrag, der schon läuft. Die Vorschau rechnet schon damit; `--dry-run` verknüpft nichts. Wer `start` in einem Clone aufruft, muss das Repo also an keinem Issue nennen. Ist das Project-Repo im Backlog noch nicht eingetragen, trägt `start` es im selben Batch ein und bindet danach die Wurzel, auch mit `--format json` und für einen Clone ohne Remote; `repo_registered` oder eine gescheiterte Bindung meldet es gleich nach diesem Commit (RP §2.6, §2.9). Ohne Project-Repo im Kontext, etwa außerhalb eines Clones, mit `"repo": null` in `.backlog.jsonc` oder bei einem Kandidaten ohne freien Nick (RP §2.5), bleibt es beim Hindernis. Ein Workflow mit `repo: optional` bekommt keins, er läuft ohne Repo im Modus `scratch`. Der Auftrag merkt sich das Repo nicht (§3.34): Ein Issue, das später ohne Repo dazukommt, geht auf `on_hold`, bis ein `start` im Clone es verknüpft und der Mensch es fortsetzt.
- **Auftrag statt Datei:** `start` legt den Auftrag in `state.db` ab (Tabelle `orders`, §2.9.1). Die Reihenfolge der Aufträge ist ihre Priorität beim Dispatch; `--workflow` und `--target` sind Defaults dieses Auftrags. Läuft für dasselbe Ziel schon ein Auftrag (`active` oder `stuck`), legt `start` keinen zweiten an und nennt den vorhandenen; auch zwei gleichzeitige `start` legen nur einen an. Die Vorschau rechnet dann mit den Optionen des laufenden Auftrags, und weichen angegebene Optionen (`--level`, `--workflow`, `--target`, `--no-close`) davon ab, gelten sie nicht: `start` nennt sie als ignoriert, auch bei `--dry-run`. `--target sprint` weist `start` ab, bis das Ziel `sprint` (§2.6.1) gebaut ist. `stop` zieht den Auftrag zurück: Die Backstube zieht keine neuen Issues mehr daraus, laufende Phasen und Merge-Jobs enden regulär. Läuft keine Instanz, prüft `stop` danach selbst, ob die Schicht endet (§2.9.1), denn ohne Instanz kommt kein Tick, der es täte; sonst bliebe sie offen, und der nächste `start` setzte sie Tage später fort. Läuft eine, prüft deren nächster Tick, damit ein Tick, der gerade eine Phase startet, die Schicht nicht in zwei teilt. Sofort anhalten ist Sache der Notbremse (§2.6.5).
- **Vordergrund oder Dienst:** Läuft für das Backlog keine Instanz (§2.9.1), führt `start` die Schleife selbst im Vordergrund aus, zeigt den Fortschritt (je Tick die Aktionen, die gewirkt haben; ein Claim ohne Kandidat nicht) und endet, sobald alle Aufträge beendet sind (§2.3.3): wenn kein Auftrag mehr `active` oder `stuck` ist und keine Phase und kein Merge-Job mehr läuft. Das ist dieselbe Bedingung, an der die Schicht endet (§2.9.1); endet `start`, ist die Schicht geschlossen, auch wenn ein Merge-Job oder ein `stop` erst nach dem letzten Tick gewirkt hat. So enden nach `stop` laufende Phasen auch im Vordergrund regulär. Ein Merge-Job auf `pending` läuft nicht und hält `start` nicht auf; der nächste `start` oder `run` nimmt ihn auf. Läuft schon eine, etwa `backe loop run` als systemd-User-Unit, übergibt `start` den Auftrag und kehrt zurück; die Instanz greift ihn im nächsten Tick auf. Das gilt auch für eine Instanz, die erst startet, nachdem `start` den Auftrag angenommen hat. `run` arbeitet alle Aufträge ab und endet nie von selbst. Beendet der Mensch die Schleife (Ctrl-C, Stopp der Unit), enden die Worker-Sessions mit ihr: Die Schleife wartet nach dem `SIGTERM` an ihre Prozessgruppen die Frist bis zum `SIGKILL` ab (§2.9.4), längstens 30 s, damit keine Gruppe, die `SIGTERM` ignoriert, den Prozess überlebt; die Aufträge bleiben, und der nächste `start` oder `run` setzt fort (§2.9.3, Punkt 2.8).
- **Verlust:** Geht `state.db` verloren, gehen die Aufträge mit. Issues, die ein Slot hält, werden trotzdem fertig (§2.9.4); neue zieht die Backstube erst nach einem neuen `start`. `backe loop status` weist darauf hin.

#### 2.3.2 Einrichtung beim ersten Start

> **Siehe RP §2.9 (`repos.md`):** In Punkt 3 der lokale Pfad; Eintragen und Binden sind Sache des Writes, nicht der Einrichtung.

Fehlt die Konfiguration des Backlogs, richtet der erste `start` die Backstube ein, bevor er den Auftrag annimmt; `backe loop init` tut dasselbe ohne Auftrag. Jeder Schritt zeigt, was er erkannt hat, und fragt nur, was er nicht erkennen kann. Erst prüft die Einrichtung die Rollen und stellt alle Fragen (Repos, Harness), dann schreibt sie Identitäten und Properties: Ein Abbruch bei einer Frage hinterlässt nichts im Backlog. Passen Identität und User einer Rolle nicht zusammen, weil sie User des Backlogs ohne Identität auf diesem Host ist oder hier eine Identität hat, aber kein User ist, bricht die Einrichtung mit `conflict` ab, bevor sie fragt oder schreibt; der Hinweis nennt die Rolle.

1. **Identitäten:** `backstube`, `bs-w1`, `bs-w2`, `bs-review`, `bs-ask` und, außer mit `triage: null`, `bs-triage` per `backe user create-agent` (BK §2.12), mit dem aufgelösten User als `operator` und als `human`.
2. **Properties:** die noch fehlenden Deklarationen aus §2.4 per `props.declare` (BK §2.24); ist der Mensch kein Admin, bleibt es bei einer Warnung, denn nicht deklarierte Properties bleiben frei. Ein anders deklarierter Key ist ein Hand-Edit und bleibt mit seinem Namen eine Warnung. Auch mit vorhandener Konfiguration holt jeder weitere Lauf fehlende Properties nach: Nimmt ein Admin den Menschen in `admins` auf, deklariert sein nächstes `backe loop init` sie.
3. **Project-Repos**, die die Issues des Auftrags brauchen: lokaler Pfad aus der Bindung (`backe repo where`, RP §2.7), für das Project-Repo des Kontexts (§2.3.1) ohne Bindung die Wurzel seines Clones; `verify` und `prepare` aus dem Repo erkannt, etwa die Skripte `lint`, `typecheck` und `test` aus `package.json` mit dem Paketmanager des Lockfiles und dessen Install mit dem Lockfile als `when_changed`; `local_files` aus den vorhandenen, nicht eingecheckten Kontextdateien des Clones (§2.5.3, Punkt 4). Ohne lokalen Pfad bekommt das Project-Repo keinen Eintrag, und der Schritt warnt mit dem Hinweis aus RP §2.7. Eingetragen und gebunden wird das Project-Repo des Kontexts erst beim Verknüpfen (§2.3.1).
4. **Harness, Skills und Meldungen:** der ACP-Adapter von Claude Code im Modus `auto` (§3.32) und die Skills aus §2.14. Fehlende Skills installiert die Einrichtung ohne Frage, denn sie überschreiben nichts; eine abweichende Fassung ersetzt sie nur nach Bestätigung, denn sie kann ein Hand-Edit sein. Für Meldungen (§2.3.4) nimmt sie den ersten Desktop-Notifier, den sie auf dem `PATH` findet (`notify-send`, `terminal-notifier`); gefragt wird nicht, und ohne einen bleibt `notify` weg, der Schritt nennt dann `notify.command`. Für die Triage (§3.33) schreibt sie, wenn `opencode` auf dem `PATH` liegt, den Harness `opencode-triage` mit Permission-Config, Modus `plan`, dem Modell `openrouter/moonshotai/kimi-k3.1-pro` und `skills_dir` `~/.claude/skills` und setzt `triage_harness` darauf; gefragt wird nicht. Ohne `opencode` bleibt `triage_harness` weg, die Triage läuft auf `harness`, und der Schritt nennt das.

Danach schreibt die Einrichtung `config.jsonc` (§2.3.5); ihre Commits pusht der Sync des ersten Ticks. Braucht ein späterer Auftrag ein neues Repo, fragt `start` nur dessen Werte nach. Ebenso holt `start` ohne Frage nach, was die Einrichtung sonst angelegt hätte: Identitäten für Rollen, die erst mit einem Update dazukamen (etwa die Triage), Skills, die im Skill-Verzeichnis ganz fehlen, und die Properties; ausgelöst wird das nur, wenn es nötig ist, bei den Properties nur mit `props_strict`. Fehlt ohne Terminal eine Identität, bricht `start` mit dem Hinweis auf `backe loop init` ab, denn jeder Write unter dieser Rolle scheiterte. Ohne Terminal richtet nichts ein, und `start` mit `--format json` richtet auch im Terminal nicht ein: Ohne Konfiguration bricht `start` dann mit dem Hinweis auf `backe loop init` ab, ebenso `run`, das nie einrichtet. `--dry-run` richtet nie ein; ohne Konfiguration rechnet seine Vorschau mit den Defaults und dem Harness, den die Einrichtung auf dem `PATH` fände, und für das Project-Repo des Kontexts mit dem, was `start` eintragen würde. `backe loop doctor` prüft dieselben Punkte jederzeit.

#### 2.3.3 Ende eines Auftrags

Ein Auftrag ist **fertig**, sobald keins seiner Issues mehr offen ist, also jedes auf `done`, `cancelled` oder `rejected` steht. Dazu zählen die Sub-Issues eines Splits und die Rückfragen, denn beide erben Sprints und Projekte des Arbeits-Issues (§2.5.5, §2.10.2). Weil `done` bei Workflows mit Code erst nach dem Merge fällt (§2.6), liegt bei einem fertigen Sprint alles im Ziel-Branch; mit Ziel `sprint` folgt vorher der Sprint-Merge (§2.6.1). Fertig ist er erst, wenn auch kein Run eines seiner Issues mehr auf `running` steht und kein Merge-Job dazu offen ist; ein Auftrag ohne Issues ist sofort fertig.

- **Abschluss** (§2.9.3, Punkt 2.11): Bei einem Sprint folgt `sprint close` als `backstube` (BK §2.10), außer der Auftrag trägt `--no-close`. Der Bericht nennt je Repo die Issues mit ihrem Merge-Commit (dem `new_sha` des jüngsten gemergten Issue- oder Doku-Jobs; ein Revert ist kein Merge-Commit des Issues), erledigte Issues ohne Commit gesondert, abgebrochene (`cancelled`, `rejected`) gesondert, die Zahl der Rückfragen (Issues mit `type: decision` und `backstube.asked_by` auf ein Issue im Umfang, rueckfragen.md §2.11.4; sie stehen nur als Zahl im Bericht), davon gesondert die Zahl, die die Triage ohne Veto entschieden hat (`backstube.route` `answered` oder `invalid`, §2.10.3), denn diese erreichten den Menschen nicht, und der vorab entschiedenen Fragen (Summe von `backstube.predecided` im Umfang) sowie die Dauer seit `orders.created_at`. Er geht als Meldung `done` hinaus (§2.3.4) und steht im Journal; `start` im Vordergrund gibt ihn aus, bevor er endet. Bei einem Issue-Auftrag steht er zusätzlich als Kommentar am Issue. Danach ist der Auftrag `done` und zieht nichts mehr. Die Reihenfolge: `sprint close`, dann in einer Transaktion `orders.state = done` mit `ended_at` und ohne `stuck_seen`, dann Kommentar und Meldung; der Bericht steht als Ergebnis der Aktion im Journal. Bricht der Abschluss vor der Transaktion ab, wiederholt ihn der nächste Tick, und `sprint close` wirkt kein zweites Mal; Kommentar und Meldung gehen höchstens einmal hinaus.
- **Hängt:** Der Auftrag ist nicht fertig, aber nichts darin kann weiter: keine Session, kein Merge-Job außer einem, den die Queue hinter einem angehaltenen Issue nicht startet, kein bereites Issue. Offen sind nur Issues, die auf den Menschen warten oder ihm gehören: `on_hold`, `blocked` auf Entscheidungen samt Freigaben, eskaliert, an der Allowlist hängend (§2.11.2), mit `backstube.skip` oder mit einem Assignee außerhalb der Rollen; dazu Issues, die nur auf solche Issues warten (`depends_on`, `blocked_by` auf Issues, die keine Entscheidungen sind, offene Teile eines Splits, ein Vorfahr auf `on_hold` oder `blocked`), auch im Kreis. Ein Ziel außerhalb des Umfangs zählt dabei als hängend, wenn es selbst aus einem dieser Gründe wartet oder in keinem Auftrag liegt und keine Rolle es hält. Dann geht die Meldung `stuck` mit jedem dieser Issues und seinem Grund in der Sprache der Meldung hinaus (die Arten wie `attention` im Lesemodell, §2.14, ergänzt um `skip`, `assigned` und `waiting`; im Journal steht der Grund als fester englischer Text samt den Issues oder dem Assignee, auf die er wartet); eine Entscheidung, auf die ein anderes hängendes Issue wartet, steht nur in dessen Grund und macht die Menge nicht neu. Gemeldet wird nur, was neu hängt: Die Backstube merkt sich die sortierten IDs der zuletzt gesehenen Menge in `kv` (`stuck_seen:<order>`, eine JSON-Liste) und meldet, sobald ein Issue hängt, das nicht darin steht und dessen Grund keine andere Meldung schon nannte; Entscheidungen samt Freigaben und Eskalationen haben ihre Meldung `question` bzw. `escalated` schon bekommen. Eine Menge, die nur schrumpft, weil der Mensch antwortet, meldet nichts. Der Schlüssel fällt mit dem Ende oder `stop` des Auftrags weg. Solange er hängt, steht der Auftrag auf `stuck`, danach wieder auf `active`; der Dispatch zieht aus beiden, damit eine Antwort im selben Tick wirkt. Jeder Wechsel gilt nur aus `active` oder `stuck`: Ein `stop`, das zwischen Plan und Ausführung kommt, gewinnt, und der Abschluss endet dann ohne Bericht und Meldung. Der Auftrag bleibt bestehen, denn jede Antwort setzt die Arbeit fort.

#### 2.3.4 Meldungen

Was den Menschen braucht oder was er wissen will, meldet die Backstube über ein Kommando seiner Wahl, etwa `ntfy`, ein Mail-Skript oder ein Messenger-CLI. Ohne `notify` meldet sie nichts; was den Menschen braucht, zeigen dann `backe loop status` und `backe ui`:

```jsonc
"notify": {
  "command": ["ntfy", "publish", "backstube"],
  "events": ["question", "escalated", "stalled", "stuck", "paused", "done"]   // Default: alle
}
```

Das Kommando bekommt den Text auf stdin, dazu `BACKE_LOOP_EVENT`, `BACKE_LOOP_ISSUE` und `BACKE_LOOP_ORDER` als Env, und läuft in einer eigenen Prozessgruppe; nach 10 s geht `SIGKILL` an die Gruppe. `BACKE_LOOP_ISSUE` fehlt, wenn es kein Issue zum Ereignis gibt, `BACKE_LOOP_ORDER`, wenn es keinen Auftrag gibt; gemeint ist der Auftrag mit der kleinsten ID unter den aktiven und hängenden Aufträgen, deren Umfang das Issue enthält. Jede Meldung steht im Journal: `action: notify`, die Regel der auslösenden Aktion, Status `succeeded` oder `failed` mit `{event, exit_code | error}`; ein Fehler hält die Schleife nie auf. Die Ereignisse: `question` für neue Rückfragen an den Menschen, gebündelt je Arbeits-Issue (§2.10.2; Eskalationen melden sich als `escalated`, nicht als `question`, §2.9.3 Punkt 2.12), `escalated` (§2.7.4), `stalled` (§2.9.3, Punkt 2.7), `stuck` und `done` (§2.3.3) und `paused`, wenn die Backstube ein Repo selbst anhält (§2.6.3, »Roter Ziel-Branch«) oder alles wegen eines ausgefallenen Harness (§2.6.5, »Bremse bei systemischen Harness-Fehlern«); diese Meldung nennt Repo, Ziel-Branch, Commit, die Datei mit der Ausgabe und den Befehl zum Fortsetzen bzw. Harness, Runs und den Befehl zum Fortsetzen und hat weder Issue noch Auftrag. Der Text folgt der Sprache des CLI (BK §2.18) und nennt Gründe in Worten, etwa den Grund einer Eskalation statt seines Codes aus §2.7.4. Die Meldung `question` ist der einzige Weg, auf dem Rückfragen den Menschen von sich aus erreichen (§2.10.1). Ohne `notify` bleiben `backe loop status` und der Tab Loop; `doctor` warnt.

#### 2.3.5 Konfigurationsdatei

Die Einrichtung (§2.3.2) schreibt die Betriebsparameter des Hosts nach `<BACKE_HOME>/loop/<backlog>/config.jsonc` (§3.9). Von Hand angefasst wird die Datei nur für Abweichungen; zum Umsetzen braucht der Mensch nur die Befehle aus §2.3.1. Welches Backlog gemeint ist, löst `backe loop` wie jeder Befehl auf (`-B`, Kontext, BK §2.14); daneben liegen `state.db`, `worktrees/` und `scratch/`. Ein JSON Schema entsteht wie bei den übrigen Configs aus dem zod-Schema (BK §2.20).

```jsonc
{
  "target": "default",                // default (default_ref des Repos) | sprint; je Auftrag per --target (§2.6.1)
  "merge": { "strategy": "squash", "via": "git" },  // §2.6.3, §2.6.5
  "workflow": "direct",               // Default ohne Angabe am Issue, ohne Proposal-Bezug und ohne --workflow
  "workflows": { /* eigene Workflows und Overrides der eingebauten, §2.5.1 */ },
  "harness": "claude-acp",            // Default-Harness für Phasen ohne eigene Angabe
  "harnesses": {                      // §2.11
    "claude-acp": {
      "runtime": "acp",
      "command": ["npx", "--yes", "--package", "@agentclientprotocol/claude-agent-acp@0.113.0",
                  "--", "env", "-u", "npm_config_package", "claude-agent-acp"],  // geprüft nach §3.23
      "mode": "auto",                 // ACP-Modus der Session; ohne Angabe "default". "auto" läuft mit der Sperrliste als Hook (§2.11.2, §3.32)
      "session_meta": { "claudeCode": { "options": { "settings": { "remoteControlAtStartup": false } } } },
      "skills_dir": "~/.claude/skills" // User-Skill-Verzeichnis des Harness (§2.14)
    },
    "opencode-triage": {              // Triage über OpenCode (§3.33)
      "runtime": "acp",
      "command": ["env", "OPENCODE_CONFIG_CONTENT={\"permission\":{\"*\":\"deny\",\"read\":\"allow\",\"glob\":\"allow\",\"grep\":\"allow\",\"list\":\"allow\",\"skill\":\"allow\",\"execute\":\"allow\",\"backe_*\":\"allow\",\"bash\":\"ask\"}}",
                  "opencode", "acp"],
      "mode": "plan",
      "model": "openrouter/moonshotai/kimi-k3.1-pro",  // Default der Einrichtung (§2.3.2); feste Version statt Alias (§3.33)
      "skills_dir": "~/.claude/skills"  // OpenCode lädt die Skills von Claude Code (§3.33)
    }
  },
  "repos": {                          // je Nick eines Project-Repos, von der Einrichtung erkannt (§2.3.2, §2.5.3, §2.6.2)
    "webapp": {
      "local_files": ["CLAUDE.local.md", ".claude/settings.local.json"],
      "prepare": { "run": ["pnpm install --frozen-lockfile"], "when_changed": ["pnpm-lock.yaml"] },
      "verify": ["pnpm lint", "pnpm test"],  // Pflicht für Auto-Merge
      "keep": ["node_modules", ".cache"],    // bleibt beim Reset des Merge-Worktrees liegen; Muster wie git clean -e (§2.6.2)
      "add_dirs": [],
      "worktrees": null                      // eigener Ort für Worktrees dieses Repos, etwa auf dessen Dateisystem
    }
  },
  "slots": ["bs-w1", "bs-w2"],          // jeder Slot fährt eigene Test-Suites (§2.12)
  "reviewer": "bs-review",
  "triage": "bs-triage",              // null: Fragen gehen direkt an den Menschen (§2.10.3)
  "triage_harness": "opencode-triage", // Harness der Triage; fehlt er, gilt harness (§2.10.3, §3.33)
  "triage_targets": { "relief_min": 0.3, "veto_max": 0.1 },  // Zielwerte für backe loop stats (§2.10.3)
  "questions": {                      // §2.10.1; remote-control kommt mit §4.2, bis dahin weist das Laden der Config es mit validation ab
    "via": "backlog", "as": "bs-ask",
    "live_wait_min": 120              // Live-Fenster einer Rückfrage in ganzen Minuten; 0 parkt sofort (RF §2.4, §2.10)
  },
  "notify": { "command": ["ntfy", "publish", "backstube"] },  // §2.3.4
  "human": "spw",                     // Empfänger von Entscheidungen
  "gates": {
    "plan": false,                    // Plan-Freigabe im Workflow superpowers (§2.5.2)
    "split": true,                    // Freigabe jedes Plansatzes vor dem Split (§2.5.5)
    "sprint": false                   // Freigabe je Sprint-Merge (§2.6.1)
  },
  "worktrees": "<BACKE_HOME>/loop/<backlog>/worktrees",  // Default, je Repo überschreibbar
  "ports": { "base": 41000, "span": 100 },   // §2.12
  "limits": {
    "attempts": 2,                    // gescheiterte Versuche je Phase (Absturz, failed)
    "review_rounds": 3,               // Rückweisungen im Review je Issue
    "integrate_rounds": 3,            // Fix-Runden nach Konflikt oder rotem Verify je Issue
    "push_retries": 3,                // abgelehnte Pushes je Merge-Job
    "plan_tasks": 15,                 // mehr Tasks in einem Plan → Plansatz (§2.5.5, Startwert §4.1)
    "split_parts": 12,                // höchstens so viele Sub-Issues je Split (§2.5.5)
    "phase_timeout_min": 240,
    "verify_timeout_min": 30,
    "verify_concurrency": 1,          // gleichzeitige Verify-Läufe über alle Queues
    "tick_s": 60                      // Sicherheitsnetz; Änderungen wecken die Schleife früher (§2.9.3)
  },
  "session_title": "{id} · {phase} · {title}"
}
```

**Umfang:** Die Backstube fasst nur Issues an, die zu einem Auftrag gehören (§2.3.1). Ob ein Repo nötig ist, sagt der Workflow (§2.5.1): Fehlt es bei einem Workflow mit `repo: required` oder liefert `backe repo where` keinen lokalen Pfad, bekommt das Issue einen Kommentar mit dem Hinweis aus RP §2.7 (`backe repo add <pfad> --name <nick>`, bei einem Project-Repo mit `url` auch `backe repo scan`) und geht auf `on_hold`. Einzelne Issues lassen sich per `backstube.skip: true` ausnehmen.

**Workflow eines Issues:** `backstube.workflow` am Issue; sonst `superpowers`, wenn das Issue einen Proposal-Bezug hat (§2.5.7); sonst `--workflow` des Auftrags; sonst der globale `workflow`, Default `direct` (§3.10).

**Harness einer Phase:** `backstube.harness` am Issue, sonst `harness` der Phase im Workflow, sonst der globale `harness`.

**Modell einer Session:** `model` der Phase, solange die Phase mit dem Harness aus ihrem Workflow läuft (§2.5.1); sonst `harnesses.<name>.model` des Harness, mit dem die Session läuft; sonst das Default-Modell, das der Harness selbst wählt. Die Triage hat keine Phase im Workflow und nimmt das Modell ihres Harness (§2.10.3).

**Harness der Triage:** `triage_harness`, sonst der globale `harness` (§2.10.3). Ein `triage_harness`, der nicht in `harnesses` steht, weist das Laden der Config mit `validation` ab: Die Triage hat kein Issue, an dem sie halten könnte, und jeder Start schiede vor dem Run aus, ohne Fehlversuch.

**Skills je Harness:** `harnesses.<name>.skills_dir` ist das User-Skill-Verzeichnis des Harness, in das die Einrichtung und `backe loop doctor --fix` die Skills aus §2.14 kopieren, fehlende ohne Frage, abweichende Fassungen nach Bestätigung (§2.3.2); `~` steht für das Home-Verzeichnis. Für den ACP-Adapter von Claude Code (§3.23) setzt die Einrichtung `~/.claude/skills` zusammen mit `session_meta`. Für einen Harness, dessen Kommando die Einrichtung nicht kennt, bleibt es ungesetzt, und `backe loop doctor` warnt, bis es in der Config steht. Der Pfad ist absolut oder beginnt mit `~/`; einen relativen weisen Einrichtung und `doctor` mit einem Hinweis ab. Symlinks im Pfad bleiben, wie sie liegen: Geschrieben wird durch sie hindurch.

### 2.4 Properties

Deklariert in `backlog.jsonc` (BK §2.24), alle unter dem Präfix `backstube.`:

| Property | Typ | Bedeutung | Setzt |
| --- | --- | --- | --- |
| `backstube.workflow` | string | Workflow des Issues (§2.5.1); fehlt sie, gilt die Auflösung aus §2.3.5 | Mensch, beim Anlegen oder später |
| `backstube.phase` | string | aktuelle Phase, gültig sind die Phasen des Workflows sowie `integrate` und `close`; fehlt sie, gilt dessen erste Phase | Worker beim Abschluss, auch beim Rücksprung nach »changes« auf die Phase aus dem Start-Prompt (§2.8); Backstube bei `integrate`, `close` und übrigen Rücksprüngen; Mensch, um später einzusteigen (ein Bug mit klarem Repro startet in `superpowers` bei `plan`) |
| `backstube.harness` | string | Harness für alle Phasen dieses Issues, überschreibt Workflow und Config | Mensch |
| `backstube.choices` | json | Antworten auf Prozessfragen, je Frage ein Wert (`{"execution": "subagent"}`, §2.5.6) | Worker beim Abschluss der fragenden Phase; Mensch vorab; Backstube beim Split |
| `backstube.plan` | string | repo-relativer Pfad des Plans, den dieses Issue umsetzt; fehlt sie, sucht die Session den Plan im Branch | Backstube beim Split (§2.5.5); Mensch |
| `backstube.proposal` | string | repo-relativer Pfad des Proposals, das dieses Issue umsetzt; an einer Freigabe der Backstube das Proposal, das sie freigibt (§2.5.7) | Mensch beim Anlegen; Backstube beim Split und an der Freigabe |
| `backstube.repo` | string | Haupt-Repo, wenn `repos` mehrere Einträge hat; sonst gilt der erste (§2.5.3) | Mensch |
| `backstube.dir` | string | Unterverzeichnis im Repo als Arbeitsverzeichnis, etwa ein Paket im Monorepo (§2.5.3) | Mensch |
| `backstube.status` | enum `running`, `asking`, `waiting`, `done`, `failed`, `stalled` | Zustand der Phase; `asking`: die Session wartet im Live-Fenster auf ihre Rückfrage (RF §2.4) | `running`: Backstube beim Start und bei einer Antwort im Live-Fenster; `asking`: Backstube beim Eingang einer Rückfrage, mit dem Key des Slots (RF §2.3); `waiting`: Backstube beim Parken (RF §2.5), Worker ohne Fragewerkzeug (§2.10.2); `done`, `failed`: Worker; `stalled`: Backstube bei Timeout |
| `backstube.attempts` | integer | gescheiterte Versuche der aktuellen Phase | Backstube |
| `backstube.round` | integer | Zähler der laufenden Schleife: Rückweisungen im Review bzw. Fix-Runden in `integrate` | Backstube |
| `backstube.session` | string | Session-Name des Workers | Backstube |
| `backstube.target` | enum `default`, `sprint` | Ziel-Branch dieses Issues, überschreibt die Config (§2.6.1) | Mensch |
| `backstube.pr` | string | URL des PRs, nur bei `merge.via: github-pr` | Backstube |
| `backstube.gate` | enum `none`, `plan` | überschreibt `gates.plan` für dieses Issue | Mensch |
| `backstube.skip` | boolean | Issue nicht anfassen | Mensch |
| `backstube.predecided` | integer | Fragen, die Worker dieses Issues per Vorab-Klärung selbst beantwortet haben; seit die Vorab-Klärung nur in der Triage läuft (§2.10.4), wächst sie nicht mehr, und der Bericht (§2.3.3) zählt frühere Werte | Worker früherer Fassungen des Vertrags |
| `backstube.asked_by` | string | Issue, dessen Arbeit die Frage gestellt hat | Backstube beim Eingang einer Rückfrage mit dem Key des Slots (RF §2.3) und bei Freigaben (§2.5.5); Worker ohne Fragewerkzeug (§2.10.2) |
| `backstube.ask` | json | Rückfrage über das Fragewerkzeug: der Run, der sie gestellt hat, und ihr Feld im Formular, `{"run": "<run>", "field": "question_<n>"}` (RF §2.3) | Backstube beim Eingang einer Rückfrage, mit dem Key des Slots |
| `backstube.route` | enum `answered`, `escalated`, `invalid` | Ergebnis der Triage (§2.10.3) | Triage; Backstube beim Veto |
| `backstube.vetoed` | boolean | Der Mensch hat die Antwort der Triage verworfen; bleibt gesetzt, was auch danach mit der Frage geschieht (§2.10.3) | Backstube |

`backstube.workflow`, `backstube.phase` und `backstube.harness` sind bewusst `string` statt `enum`: Welche Workflows und Harnesses es gibt, steht in der Host-Config, nicht im Backlog (§3.10). Die Backstube prüft die Werte beim Dispatch: Ein unbekannter Workflow oder Harness führt zu `on_hold` mit Begründung, eine unbekannte Phase setzt sie ohne Fehlversuch auf die erste Phase des Workflows zurück und schreibt das als Kommentar (§2.5.1); `integrate` und `close` gelten als bekannt. Den Branch trägt das eingebaute Feld `repos` (`webapp@backstube/bk-7f3k2`), nach dem Merge den Merge-Commit (`webapp@3e1f9a2`, wie in BK §2.25). Optionen, Vorschlag und Antwort einer Entscheidung sind keine Properties, sondern die Felder `decision` und `answer` des Typs `decision` (BK §2.4, RF §2.11.1); Rückfragen, Freigaben und Eskalationen erkennt die Backstube an diesem Typ, am Assignee und an den Properties `backstube.*` (§2.10.1).

### 2.5 Workflows und Lebenszyklus

#### 2.5.1 Workflows

Ein Workflow ist eine benannte, geordnete Liste von Phasen. Er legt fest, welche Phasen ein Issue durchläuft, wer sie ausführt, mit welchem Harness, welche Skills die Session nutzen soll und wo sie startet. Superpowers ist ein guter Workflow für Feature-Arbeit mit offenem Design, für einen Dependency-Bump oder eine Textkorrektur aber reine Zeremonie.

```jsonc
"workflows": {
  "direct": {
    "repo": "required",               // required | optional | none
    "cwd": "worktree",                // worktree | repo | scratch (§2.5.3)
    "phases": [
      { "name": "build",  "skills": [], "state_after": "review" },
      { "name": "review", "role": "reviewer", "skills": [], "model": "<stärkstes Modell>" },
      { "name": "merge",  "role": "backstube" }
    ]
  }
}
```

Je Phase: `name`, `role` (`slot`, Default; `reviewer`; `backstube` für die Merge-Phase, die ohne Session und ohne Sprachmodell läuft, §2.6.3), `skills` (Namen, die der Start-Prompt der Session nennt; leer heißt, die Session nutzt, was Repo und Host mitbringen), optional `skills_from` (Prozessfrage, deren Wahl weitere Skills beisteuert, §2.5.6), `proposal_skills` (Skills, die der Start-Prompt nur bei Proposal-Bezug nennt, §2.5.7), `fresh_base` (vor jedem Start dieser Phase ohne früheren Run den Ziel-Branch in den Issue-Branch mergen, §2.6.1), `harness`, `model`, `state_after` (backe-State nach erfolgreichem Abschluss) und `gate` (Rückfrage zur Freigabe am Ende, §3.8). `model` wählt die Backstube über die ACP-Config-Option der Kategorie `model`; bietet der Harness den Wert nicht an, scheitert der Start der Session mit dem Angebot im Journal, statt still auf dem Default-Modell zu laufen. Es gehört zum Harness der Phase: Setzt `backstube.harness` am Issue einen anderen, läuft dessen Modell aus `harnesses.<name>.model`, sonst sein eigenes Default (§2.3.5). `superpowers` setzt an `plan` `gate: "plan"`, an `build` `proposal_skills: ["project-harness-dev-docs"]` und `fresh_base: true` (§2.5.2). Bei »changes« eines Reviewers springt das Issue in die Phase davor zurück. Jeder Workflow, der Code ändert, endet mit `merge`; die Backstube lehnt Workflows mit `cwd: worktree` ohne `merge`-Phase ab. Auf Workflow-Ebene deklariert `choices` die Prozessfragen (§2.5.6).

Zwei Phasen gibt es in jedem Workflow, ohne dass er sie nennt: `integrate` (Rückkopplung aus der Merge-Queue, §2.6.4) und `close` (Abschluss eines aufgeteilten Issues, §2.5.5). `close` ist in jedem Workflow mit `merge`-Phase auflösbar; als Session im Slot nennt sie den Skill `project-harness-dev-docs` und führt zu `merge` mit State `review`.

**Eingebaute Workflows.** Die Backstube bringt drei mit, die Config kann sie überschreiben oder eigene hinzufügen:

| Workflow | Phasen | `repo` | `cwd` | Wofür |
| --- | --- | --- | --- | --- |
| `superpowers` | `spec` → `plan` → `build` → `review` → `merge` | required | worktree | Features und Änderungen mit offenem Design (§2.5.2) |
| `direct` | `build` → `review` → `merge` | required | worktree | kleine, klar umrissene Änderungen: Chores, Bugs mit klarem Repro, Bumps. Arbeitet nach den Konventionen des Repos, ohne Superpowers. Das Review bleibt, weil es ohne PR das einzige zweite Augenpaar ist |
| `task` | `run` | optional | repo bzw. scratch | Arbeit ohne Branch und ohne Merge: Recherche, Analysen, ein Audit mit einem repo-lokalen Skill, Text im Backlog. Ergebnis als Kommentar, danach `done` |

Jedem Workflow lässt sich `intake` als erste Phase voranstellen (§2.5.4). Ein eigener Workflow für die Audit-Skills aus BK §2.25 wäre etwa `audit` mit einer Phase `run`, `skills: ["js-ts-project-audit"]` und `cwd: repo`. Der Skill liegt im Project-Repo unter `.claude/skills/` und ist deshalb nur in einer Session verfügbar, die dort startet (§2.5.3).

**Workflow wechseln:** Der Mensch ändert `backstube.workflow`, solange keine Session für das Issue läuft. Gibt es die aktuelle Phase im neuen Workflow nicht, setzt die Backstube auf dessen erste Phase zurück und schreibt das als Kommentar. Dasselbe gilt für jede Phase, die der Workflow nicht kennt, auch ohne Wechsel (§2.4); `integrate` und `close` kennt jeder Workflow. Der Rücksetzer bucht keinen Fehlversuch.

#### 2.5.2 Workflow `superpowers`

| Phase | Identität | Superpowers-Skills | Artefakt | Erfolg → |
| --- | --- | --- | --- | --- |
| `spec` | Slot | `brainstorming`, `backstube-clarify` | Spec unter `docs/superpowers/specs/` im Branch mit dem Abschnitt »Vorgaben« (§2.10.4), bei Proposal-Bezug nur mit dem, was das Proposal offen lässt (§2.5.7); Kurzfassung als Kommentar | `plan` |
| `plan` | Slot | `writing-plans`; beantwortet die Prozessfrage `execution` | ein Plan oder, nach dem Split-Kriterium, ein Plansatz unter `docs/superpowers/plans/` im Branch; bei einem Plansatz das Manifest `split.json` als Anhang | ein Plan: `build`, bei aktivem Plan-Gate nach dessen Freigabe; Plansatz: Split nach der Freigabe des Satzes (§2.5.5) |
| `build` | Slot | je nach Prozessfrage `execution` (§2.5.6) `subagent-driven-development` oder `executing-plans`, dazu `test-driven-development`, `systematic-debugging`, `verification-before-completion`, bei Proposal-Bezug `project-harness-dev-docs` | Commits im Branch, bei Proposal-Bezug samt nachgezogenem Proposal (§2.5.7) | `review`; State → `review` |
| `review` | `bs-review` | `requesting-code-review`, `verification-before-completion` | Urteil als Kommentar | »approve« → `merge`; »changes« → `build`, State → `in_progress`, `round + 1` |
| `merge` | `backstube` | keine, Merge-Queue (§2.6.3) | Squash-Commit im Ziel-Branch | `done`; bei Konflikt oder rotem Verify → `integrate` (§2.6.4), State → `in_progress` |

```mermaid
stateDiagram-v2
  direction LR
  state "Eskalation: on_hold bzw. Entscheidung an den Menschen" as esc
  state "Split: Doku mergen, Sub-Issues anlegen, Parent auf todo" as split
  [*] --> spec: next --claim
  state in_progress {
    spec --> plan
    plan --> build: Plan freigegeben
    integrate
  }
  state review {
    rev: review
    merge
  }
  build --> rev
  rev --> build: changes, round + 1
  rev --> merge: approve
  merge --> integrate: Konflikt oder Verify rot
  integrate --> rev: integriert, lokal grün
  integrate --> build: nach Konflikt beim frischen Stand
  merge --> done: Squash-Commit im Ziel-Branch
  plan --> split: Plansatz freigegeben
  split --> close: alle Teile erledigt
  close --> done
  rev --> esc: review_rounds erreicht
  integrate --> esc: Wiederholung, Oszillation, Grenze
  done --> [*]
```

Die äußeren Kästen sind die `backe`-States, die inneren die Phasen. Ein Plansatz verlässt die Hauptlinie über den Split; jedes Sub-Issue durchläuft danach selbst `build` → `review` → `merge` (§2.5.5).

- **States:** Der Claim setzt `in_progress` (BK §2.16.5); `spec`, `plan` und `build` laufen darin. `build` endet mit `review`. Eine Rückweisung im Review geht zurück auf `in_progress`, das erlaubt die Hauptlinie ohne `workflow.strict` (BK §2.6). Während `merge` bleibt das Issue auf `review`; scheitert der Merge, geht es mit `integrate` zurück auf `in_progress`. `done` setzt die Backstube im selben Batch, der den Merge-Commit einträgt.
- **`workflow.strict`:** Alle Übergänge von `superpowers` gehen zum direkten Nachbarn der Hauptlinie und sind damit auch im strikten Modus erlaubt (BK §2.6). Wo ein Workflow springt (`task` von `in_progress` nach `done`, `close` ebenso), schreibt die Backstube im strikten Modus jeden Zwischenschritt als eigenen `issue.move` im selben Batch; auch der Worker-Vertrag tut das (§2.8, Punkt 4).
- **Worktree:** `superpowers` arbeitet mit `cwd: worktree` (§2.5.3). Spec und Plan liegen dort als Dateien; jede neue Session findet so die Arbeit der vorigen.
- **Overrides:** Was `using-git-worktrees` und `finishing-a-development-branch` fragen würden, beantworten die Prozessfragen `worktree` und `finish` fest: Der Worktree existiert schon, und gemergt wird ausschließlich über die Merge-Queue (§2.5.6). Eine Regel bleibt ohne Prozessfrage: `brainstorming` reicht nicht von sich aus an `writing-plans` weiter, die Phase endet mit der committeten Spec.
- **Vorgaben vor dem Brainstorming:** Bevor `brainstorming` die erste Frage stellt, sammelt die `spec`-Session die bindenden Vorgaben für das Issue aus den Quellen nach §2.10.4 und stellt sie als Abschnitt »Vorgaben« (englisch »Constraints«) mit Verweis je Punkt (Datei und Abschnitt, ADR-Nummer, Entscheidungs-ID, Sprint-Slug) an den Anfang der Spec. `brainstorming` fragt danach nur, was die Vorgaben nicht entscheiden; was eine Quelle ausdrücklich offen lässt, wird eine Rückfrage, keine Vorgabe.
- **Review-Unabhängigkeit:** Der Reviewer ist eine eigene Identität in einer frischen Session, wahlweise mit einem anderen Modell als der Build. Er sieht Spec, Plan und Diff, aber nicht den Verlauf der Build-Session. Er prüft auch die Belege der »Vorgaben« und jeder Vorab-Entscheidung (§2.10.4), auch gegen einen Widerspruch des Menschen am Issue, der erst danach entstanden ist, und bei Proposal-Bezug, ob das nachgezogene Ist dem Diff entspricht (§2.5.7); ein Beleg, der die Antwort nicht trägt, ist ein Befund wie ein Fehler im Code.
- **Review-Schleife:** Erreicht `round` den Wert `limits.review_rounds`, eskaliert die Backstube statt eines weiteren Builds (§2.7.4).
- **Plan-Gate:** Ist das Gate aktiv (`backstube.gate`, sonst `gates.plan`), stellt die `plan`-Session am Ende eines einzelnen Plans die Frage »Plan freigeben?« als Entscheidung (`type: decision`) mit den Optionen `approve` (Vorschlag), `revise` (mit Hinweis) und `cancel` und ohne `decision.own` (RF §2.11.4). Beim Wiedereinstieg liest sie die Antwort aus `answer.chosen`: Bei `approve` schließt sie mit `build` ab, bei `revise` überarbeitet sie den Plan nach dem Hinweis in `answer.reason` und fragt erneut, bei `cancel` bewegt sie das Issue im Abschluss-Batch nach `on_hold` mit Kommentar, lässt `backstube.phase` auf `plan` und entfernt `backstube.status`, sodass ein späteres `resume` wieder in `plan` einsteigt. Bei einem Plansatz fragt sie nicht; die Backstube fragt einmal für den ganzen Satz (§2.5.5). Das Gate ist eine gewöhnliche Entscheidung an den Menschen (§2.10.1, §3.8), auch mit Triage: Eine Freigabe gibt nur der Mensch (§2.10.3). Unabhängig davon braucht jeder Plansatz per Default eine Freigabe (`gates.split`, §2.5.5).
- **Plansatz:** Verlangt das Split-Kriterium mehr als einen Plan (§2.5.5), schreibt die Session mehrere aufeinander aufbauende Pläne, und jeder wird ein eigenes Sub-Issue mit eigenem Build, Review und Merge (§2.5.5). Ein Issue setzt höchstens einen Plan um.

#### 2.5.3 Arbeitsverzeichnis und Projektkontext

> **Siehe RP §2.9 (`repos.md`):** In Punkt 1 der lokale Pfad aus der Bindung, in Punkt 2 ein Project-Repo ohne `url`.

Jeder Harness lädt seinen Projektkontext aus dem Arbeitsverzeichnis (§1). Die Backstube bestimmt es deshalb ausdrücklich, statt es der Session zu überlassen:

1. **Haupt-Repo:** `backstube.repo`, sonst der erste Eintrag in `repos`. Fehlt beides, verknüpft `start` das Repo des Kontexts, sofern der Workflow eines verlangt (§2.3.1). Lokaler Pfad aus der Bindung (`backe repo where <nick>`, RP §2.7); ohne Bindung bleibt das Issue beim Hindernis aus §2.3.1.
2. **Modus** aus dem Workflow (`cwd`):
   - **`worktree`** (Workflows, die Code ändern): `git worktree add <worktrees>/<repo>/<id> -b backstube/<id> <basis>` im lokalen Clone, abgezweigt vom aktuellen Stand des Ziel-Branches (§2.6.1). `<basis>` ist bei einem Repo mit Remote `<remote>/<ziel>` direkt nach einem `git fetch`, ohne Remote `refs/heads/<ziel>`; ein Project-Repo ohne `url` hat keinen passenden Remote und zählt als ohne (RP §2.9); der lokale Branch des Menschen ist mit Remote nie die Basis, weil die Merge-Queue nur den Remote fortschreibt (§2.6.3, Schritt 4). `<worktrees>` ist `repos.<name>.worktrees`, sonst der globale Wert; der Branch wird per `backe issue link` am Issue verknüpft. Der Pfad ist je Issue stabil, alle Phasen arbeiten im selben Worktree. Ohne `default_ref` hat das Repo keinen Ziel-Branch, und das Issue geht mit einem Kommentar auf `on_hold`; ebenso, wenn `git worktree add` scheitert, mit der Meldung von Git. Ein gescheiterter Fetch hält nichts an, der nächste Tick versucht es neu; scheitert das Vorbereiten des Arbeitsverzeichnisses mindestens so oft in Folge, wie `limits.attempts` erlaubt, und liegt der erste dieser Fehlschläge mindestens `10 × limits.tick_s` zurück, geht das Issue mit der letzten Meldung auf `on_hold`; eine Serie gilt als unterbrochen, wenn zwischen zwei Fehlern mehr als diese Frist liegt. Die Zeitgrenze braucht es, weil nach einer Änderung im Backlog Ticks unmittelbar aufeinander folgen; eine kurze Netzstörung hält so nichts an. Nach `done`, `cancelled` oder `rejected` räumt die Backstube Worktree und Branch ab; ein abgebrochener Branch bleibt bis zum Ende des Sprints erhalten, damit nichts verloren geht, bei einem Issue ohne Sprint ganz.
   - **`repo`** (lesende Arbeit): direkt im lokalen Clone. Weil dort auch der Mensch arbeitet, läuft je Repo höchstens eine Session im Modus `repo` gleichzeitig, und der Workflow-Vertrag verbietet ihr Commits und Branch-Wechsel.
   - **`scratch`**: `<scratch>/<id>`, für Issues ohne Repo (`repo: optional` ohne Eintrag oder `repo: none`). Bleibt bis `done` erhalten, damit Wiedereinstiege den Stand finden.
3. **Unterverzeichnis:** `backstube.dir` macht ein Verzeichnis im Repo zum Arbeitsverzeichnis, etwa `packages/web` im Monorepo. Führt der Pfad aus dem Repo hinaus, auch über einen Symlink, oder fehlt das Verzeichnis, geht das Issue mit einem Kommentar auf `on_hold`. Kontextdateien aus übergeordneten Verzeichnissen bis zur Repo-Wurzel lädt Claude Code dabei mit; für andere Harnesses wird das mit ihrer Aufnahme geprüft (§4.2).
4. **Lokale Dateien:** Ein Worktree enthält nur, was eingecheckt ist. Projekt-Settings, Skills, Hooks und ein eingechecktes `.mcp.json` sind damit da; `CLAUDE.local.md`, `.claude/settings.local.json` oder ein nicht eingechecktes `.mcp.json` fehlen. Die Backstube kopiert die Dateien aus `repos.<name>.local_files` beim Anlegen des Worktrees und frisch vor jeder Phase aus dem Clone. Kopie statt Symlink, damit eine Session die Konfiguration des Menschen nicht verändert; eine Datei, die im Clone fehlt, entfällt, ein Eintrag, der aus dem Worktree hinausführt, auch über ein verlinktes Elternverzeichnis, hält das Issue an, ohne etwas zu schreiben. Dateien mit Secrets (`.env`) gehören nur bewusst in die Liste.
5. **Kontext je Harness:** Ein Harness, der andere Kontextdateien liest als Claude Code, nennt sie unter `harnesses.<name>.context`. Fehlt im Repo jede davon, meldet `backe loop doctor` eine Warnung: Die Session liefe ohne Projektkonventionen. Die Backstube erzeugt solche Dateien nicht.
6. **Weitere Repos** des Issues (alle Einträge in `repos` außer dem Haupt-Repo) und `repos.<name>.add_dirs` gibt die Backstube der Session als zusätzliche Verzeichnisse mit (ACP `additionalDirectories`, bei Claude Code `--add-dir`): lesbar, aber ohne eigenen Worktree. Claude Code lädt aus ihnen von sich aus nur die Skills unter `.claude/skills/`, `CLAUDE.md` erst mit `CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD=1` in der Env der Session und die MCP-Server aus `.mcp.json` gar nicht (geprüft am 2026-12-15 mit dem Adapter 0.113.0, Skript `scripts/loop-probes/add-dirs.ts`). Die Backstube setzt die Variable, sobald eine Session zusätzliche Verzeichnisse hat, und gibt deren stdio-Server per `session/new` mit (§2.11.3); so kommt der Kontext der Neben-Repos vollständig an. Wer in zwei Repos schreiben muss, schneidet das Issue in Sub-Issues je Repo (BK §2.23).
7. **Vertrauen und MCP-Freigabe:** Ein neues Worktree-Verzeichnis ist für Claude Code ein unbekanntes Projekt. Über ACP fragt Claude Code dort weder nach Vertrauen noch nach der Freigabe der Projekt-MCP-Server aus `.mcp.json` (§3.24); die Backstube muss für Worker-Sessions nichts vorbereiten. Soll eine Session die Projekt-MCP-Server unabhängig von den Settings des Hosts bekommen, gibt die Backstube sie mit `harnesses.<name>.project_mcp` ausdrücklich in der Session mit (§2.11.3).

#### 2.5.4 Eingangsprüfung `intake`

Die optionale Phase `intake` prüft ein Issue, bevor Arbeit hineinfließt. Sie läuft im Slot, nutzt den mitgelieferten Skill `backstube-intake` und kennt drei Ergebnisse:

| Ergebnis | Wann | Write |
| --- | --- | --- |
| `proceed` | Ziel, Scope und prüfbare Akzeptanzkriterien sind erkennbar | Kommentar mit den Akzeptanzkriterien, wie die Session sie versteht; nächste Phase |
| `split` | Das Issue ist für eine Session zu groß oder berührt mehrere Repos | Manifest `split.json` mit den Teilen (Titel, Body, optional Repo, Workflow, Abhängigkeiten) als Anhang; den Split führt die Backstube aus (§2.5.5) |
| `ask` | Anforderungen sind unklar oder widersprüchlich, und das Issue sagt nichts dazu; in den Quellen sucht die Eingangsprüfung keine Antwort, das tut die Triage (§2.10.3) | Rückfrage (§2.10.2) |

Ein aufgeteiltes Issue trägt selbst keinen Code; es endet mit `close`, sobald seine Sub-Issues erledigt sind (§2.5.5).

Die Eingangsprüfung ist keine Triage im Sinne von §2.10.3: Sie prüft Arbeit, die Triage beantwortet Fragen. `intake` lohnt sich vor allem vor Workflows ohne `spec`-Phase; in `superpowers` klärt die `spec`-Phase dasselbe ohnehin.

#### 2.5.5 Aufteilen in Sub-Issues

Zwei Phasen können ein Issue in Sub-Issues zerlegen: `intake` mit dem Ergebnis `split` (§2.5.4) und `plan`, wenn `writing-plans` einen Plansatz statt eines einzelnen Plans schreibt (§2.5.2). Beide nutzen denselben Mechanismus. Wie viele Issues entstehen und wie sie voneinander abhängen, ist eine Strukturentscheidung. Deshalb liefert das Modell nur den Inhalt als Manifest, und die Backstube legt die Sub-Issues deterministisch an.

**Wann aufgeteilt wird.** Die `plan`-Session schreibt einen Plansatz statt eines Plans, wenn die Spec mehr als ein Inkrement enthält, das für sich `verify` besteht und für sich im Ziel-Branch stehen kann, oder wenn ein einzelner Plan mehr als `limits.plan_tasks` Tasks bräuchte. Jeder Plan des Satzes ist ein solches Inkrement und für eine Build-Session bemessen. Das Kriterium steht im Worker-Vertrag (§2.8, Punkt 9) und gilt unabhängig davon, wie `writing-plans` von sich aus schneidet. Wie viele Teile es werden, entscheidet damit das Modell nach einer festen Regel; die Freigabe des Satzes liegt beim Menschen.

**Manifest.** Der Worker hängt `split.json` mit `attachment_add` (Parameter `json`) an das Issue und schließt seine Phase danach wie gewohnt mit dem Abschluss-Batch ab. Der Anhang ist ein eigener Aufruf vor dem Batch, weil ein Batch keine Datei- oder JSON-Anhänge trägt (BK §2.16.6, §2.19):

```jsonc
{
  "source": "plans",                  // plans | intake
  "parts": [
    { "key": "p1", "title": "Datenmodell für Sessions",
      "plan": "docs/superpowers/plans/2026-11-28-auth-1-datenmodell.md" },
    { "key": "p2", "title": "Session-API",
      "plan": "docs/superpowers/plans/2026-11-28-auth-2-session-api.md", "depends_on": ["p1"] },
    { "key": "p3", "title": "Login-Formular",
      "plan": "docs/superpowers/plans/2026-11-28-auth-3-login.md", "depends_on": ["p2"] }
  ]
}
```

Je Teil: `key`, `title`, bei `plans` der Pfad `plan`, bei `intake` ein `body`, optional `depends_on` (Keys anderer Teile), `repo` und `workflow`. Trägt kein Teil eines Plansatzes `depends_on`, gilt die Reihenfolge der Liste als Kette. Die Backstube prüft das Manifest, bevor sie etwas schreibt: Keys eindeutig, Abhängigkeiten nur auf vorhandene Keys und ohne Zyklus, jeder Plan liegt im Branch, höchstens `limits.split_parts` Teile. Ein Manifest mit genau einem Teil ist kein Split; die Arbeit geht im selben Issue weiter, bei `plans` mit dessen Plan in `backstube.plan`. Ein ungültiges Manifest setzt die teilende Phase mit `attempts + 1` auf `failed`, mit der Begründung als Kommentar.

**Manifest verbrauchen.** Die Backstube entfernt `split.json` (`attach.rm`) im Batch, der darauf handelt: Split, Teil-Anzahl eins, ungültiges Manifest, `revise`. Startet eine Phase, während `split.json` am Issue hängt, ist der Anhang veraltet und fällt im Start-Batch weg; sonst scheiterte das nächste `attachment_add` am vergebenen Namen (BK §2.8). Das gilt nicht, solange der jüngste Merge-Job des Issues ein nicht gemergter Doku-Job ist (die Doku-Merge-Schleife, Schritt 2): Dann gehört das Manifest diesem Job, auch durch `integrate` und das folgende Review. Ein gemergter Doku-Job geht erst nach seinem Abschluss-Batch auf `merged` und hält eine neue Runde nicht auf.

**Ablauf.**

1. **Freigabe:** Mit `gates.split` (Default `true`) oder bei einem Plansatz mit aktivem Plan-Gate wartet der Split auf die Entscheidung »Plansatz freigeben?« an den Menschen (§2.10.1): im Body die Teile mit Titel, Abhängigkeiten und je einem Satz Inhalt, als `decision.options` `approve` (Vorschlag), `revise` (mit Hinweis) und `cancel`, ohne `decision.own` (RF §2.11.4). Sie trägt `backstube.asked_by: <id>`, das Issue geht nach `blocked` mit `blocked_by` darauf, und `kv` `split_gate:<issue>` hält ihre ID. Die Freigabe gilt für den ganzen Satz. `revise`: Phase zurück auf die teilende Phase, `backstube.status` entfernt; `cancel`: `on_hold` mit Kommentar. Eine Entscheidung, die auf `cancelled` oder `rejected` endet, zählt als `cancel`. `split_gate:<issue>` fällt weg, sobald die Backstube auf die Antwort handelt, auch bei `approve`, und spätestens mit dem Split-Batch; ein neues Manifest fragt erneut.
2. **Doku zuerst:** Trägt der Branch des Issues Commits über dem Ziel-Branch (bei `plans` immer: Spec und Pläne), setzt die Backstube die Phase auf `merge`. Die Merge-Phase eines Issues mit `split.json` stellt einen Doku-Job in die Merge-Queue, ebenso nach einer `close`-Session (der jüngste Run außerhalb von `integrate` ist ein `close`-Run) und bei jedem erneuten Merge, solange der jüngste Merge-Job ein nicht gemergter Doku-Job ist (`merge_jobs.kind = docs`, §2.6.3); Sub-Issues allein machen keinen Doku-Job, und ohne `state.db` merged das Ergebnis einer `close`-Session als gewöhnlicher Issue-Job. Er läuft wie jeder Merge-Job mit Verify und CAS und hat als Commit-Titel »Spec und Pläne: <Titel>« (vor dem Split) bzw. »Doku: <Titel>« (aus `close`) mit dem Trailer `Backe-Issue: <id>`. Erst danach liegen Spec und Pläne im Ziel-Branch, und jeder Worktree eines Sub-Issues findet sie. Scheitert der Doku-Job, gilt §2.6.4 wie bei jedem Merge. Verlangt das Review danach Änderungen, startet kein Build: Regel 3.1 setzt ein Issue mit Kommentar auf `on_hold`, wenn sein jüngster Merge-Job ein nicht gemergter Doku-Job ist (die Doku-Merge-Schleife) und seine Phase eine Slot-Phase (`role: slot`) außer `integrate` und `close` ist, etwa `build` nach »changes«; `review` und `merge` haben keine Slot-Rolle und lösen den Hold nicht aus. Der Mensch korrigiert die Doku, setzt dann `backstube.phase` zurück auf `review` und setzt das Issue fort, oder er bricht es ab; ein `resume` ohne die neue Phase hält es erneut an. Ohne Commits im Branch entfällt der Doku-Job ganz, und der Split-Batch folgt direkt.
3. **Split als ein Batch** von `backstube`; mit Doku-Job ist es dessen Abschluss-Batch, der zugleich den Merge-Commit verlinkt, sodass zwischen Merge und Split kein Zwischenstand existiert:
   - je Teil ein `issue.create` mit `parent`, den Projekten, Sprints und Repos des Issues (wie `issue create --parent`, BK §2.23), `rank` in Manifest-Reihenfolge, `depends_on` laut Manifest (über Platzhalter), `backstube.workflow` des Issues bzw. des Teils, `backstube.repo` des Issues bzw. das `repo` des Teils, dazu vom Issue, soweit gesetzt, `backstube.choices`, `backstube.target`, `backstube.harness`, `backstube.dir` und `backstube.proposal`; bei `plans` zusätzlich `backstube.phase: build` und `backstube.plan`;
   - für das Issue selbst: Assignee entfernen, `todo`, `backstube.phase: close`, `backstube.status: done`, `split.json` entfernen und ein Kommentar mit der Liste der Teile.
   
   Branch und Worktree des Issues räumt die Backstube danach ab; ihr Inhalt liegt im Ziel-Branch. Findet der Abschluss eines Doku-Jobs am Issue weder `split.json` noch Sub-Issues, verlinkt er den Merge-Commit, schreibt den Merge-Kommentar und setzt das Issue mit einem Hinweis auf `on_hold`, nicht auf `done`. Hat das Issue noch offene Sub-Issues, etwa während der `close`-Session von Hand angelegte oder wieder geöffnete, endet sein Doku-Job im selben Wartezustand wie nach dem Split: `todo` ohne Assignee, `backstube.phase: close`, `backstube.status: done` und ein Kommentar, der die offenen Teile nennt; Regel 2.6 schließt das Issue ab, sobald sie erledigt sind. Ist ein Teil `cancelled` oder `rejected`, setzt der Abschluss das Issue wie Regel 2.6 auf `on_hold` (Punkt 5). Beide Holds des Abschlusses gehen vom Wartezustand aus: Derselbe Batch bringt das Issue erst in den Wartezustand und dann auf `on_hold`, und `resume` führt dorthin zurück, wo Regel 2.6 es abschließt, sobald es Teile hat und alle `done` sind (Punkt 5); Branch und Worktree sind dann schon abgeräumt. Der Hinweis ohne Teile nennt die Wege weiter: Sub-Issues anlegen und das Issue fortsetzen, `backstube.phase` auf eine Phase vor `review` und `merge` setzen (etwa `plan` oder `build`) und fortsetzen, oder es von Hand schließen. `merge` taugt dafür nicht: Regel 3.1 würde einen Merge-Job auf dem abgeräumten Branch einstellen. Der Abschluss eines Doku-Jobs schreibt nur, solange das Issue auf seiner Merge-Phase (der Phase mit `role: backstube` seines Workflows, §2.6.3) und nicht auf `done` steht, denn jeder seiner Batches führt es aus dieser Phase heraus, außer dem Batch eines angehaltenen oder blockierten Issues, der nur Link und Merge-Kommentar schreibt. Steht es anders da, nach einem Abbruch zwischen Batch und Ende des Jobs oder weil der Mensch es inzwischen auf eine andere Phase gesetzt und fortgesetzt hat, schreibt der Abschluss nichts, auch keinen Link, und der Job endet auf `merged`; stellt der Job das beim Start fest und ist sein Commit noch nicht veröffentlicht, wendet er nichts an und endet ohne Commit, ändert sich die Phase erst während Anwenden oder Verify, veröffentlicht er noch. Worktree und Branch räumt er ohne geschriebenen Batch nur ab, wenn das Issue so dasteht, wie ein Abschluss-Batch es hinterlässt (`done` oder der Wartezustand, auch daraus angehalten), denn sonst gehören sie womöglich schon einer neuen Phase. Steht das Issue beim Abschluss auf `on_hold` oder `blocked` (die Phase bleibt `merge`), gewinnt dieser Stand, und nichts setzt das Issue nach `done`. Beim Split, ohne Teile, mit offenen oder mit einem gestoppten Teil schreibt der Batch Link, Kommentare und gegebenenfalls die Teile, bringt das Issue in den Wartezustand und von dort wieder in denselben Stand (im strikten Modus über `paused_from` und die Nachbarn; fehlt dort `paused_from`, bleibt das Issue unberührt), sodass ein `resume` in den Wartezustand führt; ein `blocked` Issue endet ohne Teile und mit einem gestoppten Teil auf `on_hold` mit dem Hinweis (`blocked_by` entfällt), denn der Hinweis wäre sonst nach dem Ende des Blockers unbeachtet geblieben. Sind alle Teile erledigt (nur nach einer `close`-Runde erreichbar) oder ist es der Abschluss eines Issue-Jobs, schreibt der Batch nur Link und Merge-Kommentar und lässt Phase `merge`, Worktree und Branch stehen; nach einem `resume` stellt Regel 3.1 einen neuen Merge-Job ein, der den Commit im Ziel findet und mit dem gewöhnlichen Abschluss-Batch abschließt.
4. **Die Teile sind gewöhnliche Issues.** Jedes Sub-Issue wird bereit, sobald seine Abhängigkeiten `done` sind, also im Ziel-Branch liegen. Ein freier Slot claimt es, es bekommt einen eigenen Worktree vom aktuellen Ziel-Branch und durchläuft `build` → `review` → `merge`. Eine Kette läuft so nacheinander, unabhängige Teile eines Plansatzes laufen parallel in mehreren Slots. Scheitert ein Teil und eskaliert (§2.7.4), bleiben alle Teile, die von ihm abhängen, über `depends_on` von selbst stehen.
5. **`close`:** Mit offenen Sub-Issues ist das Issue nicht bereit (BK §2.22). Sind alle erledigt, schließt die Backstube es ab. Ohne Proposal-Bezug claimt sie es als `backstube` und schreibt ohne Session einen Kommentar mit jedem Teil und seinem Merge-Commit, dann `done`. Mit Proposal-Bezug claimt ein freier Slot es für eine `close`-Session, die die Doku-Nachpflege erledigt (§2.5.7) und zu `merge` führt; ihr Ergebnis geht als Doku-Job durch die Merge-Queue, dessen Abschluss-Batch den Merge-Commit verlinkt und denselben Kommentar samt `done` schreibt. Ob alle Teile erledigt sind, prüft sie vor dem Claim und im Abschluss-Batch an allen Sub-Issues im Backlog, nicht nur an denen im Umfang des Auftrags; ein Teil, den der Mensch in einen anderen Sprint oder ein anderes Projekt verschoben hat, hält den Abschluss so ebenfalls auf. Hat die Backstube das Issue selbst schon geclaimt (`in_progress`, Assignee `backstube`; ein Tick brach zwischen Claim und Abschluss-Batch ab) und ist inzwischen ein Teil offen, gibt sie den Claim unter dem Write-Lock zurück und bringt das Issue in den Wartezustand nach dem Split (§2.5.5, Schritt 3). Ist ein Teil `cancelled` oder `rejected`, schließt sie nicht stillschweigend, sondern setzt das Issue auf `on_hold` mit dem Hinweis auf diesen Teil, und der Mensch entscheidet: Er öffnet den Teil wieder und setzt das Issue fort, oder er schließt es selbst. Ein `resume`, solange der Teil noch `cancelled` oder `rejected` ist, hält das Issue erneut an. Setzt der Mensch das Issue zwischen Claim und Abschluss-Batch auf `on_hold` oder `blocked`, gewinnt dieser Stand wie beim Abschluss eines Merge-Jobs: Der Batch schreibt weder `done` noch einen Hold, das Issue behält Assignee und `blocked_by`, und nach `resume` schließt Regel 2.6 es über den eigenen Claim ab.

**Warum `todo` ohne Assignee.** Ein Parent auf `in_progress` mit Assignee belegt seinen Teilbaum für alle anderen Slots (BK §2.23, »Arbeitseinheit Teilbaum«), und ein Parent auf `blocked` oder `on_hold` macht alle seine Sub-Issues unbereit (BK §2.22). Beides würde den Split blockieren. Ein Parent auf `todo` mit offenen Kindern ist dagegen nur selbst nicht bereit, und BK schlägt ihn von sich aus wieder vor, sobald die Kinder erledigt sind.

**Aufträge mit `level: top`.** Dort ist ein oberstes Issue samt Teilbaum die Einheit (BK §2.23). Ein aufgeteiltes Issue dispatcht die Backstube in so einem Auftrag nicht als Einheit, sondern claimt seine Sub-Issues gezielt per `issue claim <id>` in der Reihenfolge von `issue list --parent <id> --ready`.

**Zwischenstände im Ziel-Branch.** Mit Ziel `default` landet jeder Teil einzeln im Hauptzweig. Die Merge-Queue stellt sicher, dass jeder Zwischenstand `verify` besteht; dass er auch fachlich vorzeigbar ist, ist Sache des Plansatzes. Wer halbe Features nie im Hauptzweig sehen will, nutzt Ziel `sprint` (§2.6.1); ein Integrations-Branch je aufgeteiltem Issue steht in §4.2.

```mermaid
flowchart TD
  plan["Phase plan<br/>Plansatz + split.json"] --> gate{"gates.split oder<br/>Plan-Gate aktiv?"}
  gate -->|"ja"| ok["Freigabe für den<br/>ganzen Plansatz"]
  gate -->|"nein"| docs
  ok --> docs["Phase merge: Doku-Job in der Merge-Queue<br/>Spec und Pläne in den Ziel-Branch"]
  docs --> batch["Abschluss-Batch als backstube<br/>Merge-Commit, Sub-Issues mit depends_on-Kette<br/>Parent: todo, ohne Assignee, Phase close"]
  batch --> p1["Teil 1<br/>build → review → merge"]
  p1 -->|"im Ziel-Branch"| p2["Teil 2<br/>build → review → merge"]
  p2 -->|"im Ziel-Branch"| pn["… Teil n"]
  pn --> close["Parent bereit<br/>close: Kommentar, bei Proposal-Bezug<br/>Doku-Nachpflege als Doku-Job, done"]
```

#### 2.5.6 Prozessfragen

Skills fragen nicht nur, was entstehen soll, sondern auch, wie der Agent arbeiten soll: ob ein Plan mit frischen Subagents je Task oder inline umgesetzt wird, wo ein Worktree hingehört, was mit dem fertigen Branch passiert. Solche **Prozessfragen** beantwortet in der Fabrik kein Mensch. Es sind genau die Pings, die man ohne Nachdenken beantwortet (§0.4), und ihre Antwort bestimmt, welche Skills die nächste Phase lädt. Deshalb gehören sie in die Konfiguration und ans Issue, nicht in einen Dialog.

Ein Workflow deklariert seine Prozessfragen unter `choices`. Eingebaut für `superpowers`:

```jsonc
"choices": {
  "execution": {                       // Umsetzung eines Plans
    "asked_by": "writing-plans",
    "policy": "recommended",           // recommended | fixed | ask
    "default": "subagent",
    "values": {
      "subagent": { "skills": ["subagent-driven-development"] },
      "inline":   { "skills": ["executing-plans"] }
    }
  },
  "worktree": {
    "asked_by": "using-git-worktrees",
    "policy": "fixed",
    "default": "existing",
    "values": { "existing": { "note": "The worktree exists already; do not create another one." } }
  },
  "finish": {
    "asked_by": "finishing-a-development-branch",
    "policy": "fixed",
    "default": "keep",
    "values": { "keep": { "note": "Keep the branch; merging happens only through the merge queue." } }
  }
}
```

Die Phase `build` von `superpowers` nennt dazu `"skills_from": "execution"` und als feste Skills `test-driven-development`, `systematic-debugging` und `verification-before-completion`.

- **Wer antwortet:** Steht in `backstube.choices` schon ein Wert für die Frage, gilt er, ob ihn der Mensch vorab gesetzt hat oder das Issue ihn aus einem Split geerbt hat (§2.5.5). Sonst entscheidet `policy`: `recommended` folgt der Option, die der Skill als Empfehlung markiert, ohne Empfehlung gilt `default`; `fixed` nimmt immer `default`; `ask` stellt die Frage wie jede andere Rückfrage (§2.10).
- **Festhalten:** Die Session schreibt die Wahl im Abschluss-Batch nach `backstube.choices` und nennt im Ergebnis-Kommentar Frage, Wahl und Herkunft (Empfehlung des Skills, Default oder Wert am Issue). So bleibt nachvollziehbar, warum ein Build inline lief.
- **Wirkung:** Nennt eine Phase `skills_from`, ergänzt die Backstube beim Start deren `skills` um die Skills des gewählten Werts. Das ist eine Tabellenauflösung im Orchestrator, kein Urteil. Fehlt der Wert noch, etwa weil der Mensch das Issue direkt bei `build` einsteigen ließ, gilt `default`.
- **Im Prompt:** Welche Phase eine Frage stellt, lässt sich nicht aus der Config ablesen, weil Skills einander aufrufen (`subagent-driven-development` ruft `using-git-worktrees`). Deshalb nennt der Start-Prompt jeder Phase mit `role: slot` außer `integrate` alle Prozessfragen des Workflows samt `note` (§2.8), und wo die Session oder der Mensch wählt (`recommended`, `ask`), die Werte mit ihren Skills. Skills benennen ihre Optionen mit eigenen Worten (`writing-plans` etwa »Native« für die Umsetzung in der Session); die Session wählt den Wert, dessen Skills die Option lädt, nie das Etikett des Skills. Die `note`-Texte sind englisch wie der Prompt.
- **Prüfung:** Ein Wert, den `values` nicht kennt, führt wie ein unbekannter Workflow zu `on_hold` mit Begründung (§2.4).
- **Abgrenzung:** Prozessfragen sind nur die deklarierten. Alles andere, insbesondere jede Designfrage aus `brainstorming`, bleibt eine Rückfrage nach §2.10, auch wenn der Skill eine Empfehlung markiert (§3.18).

#### 2.5.7 Proposal-Bezug

Setzt ein Issue ein Proposal des Repos um, trägt es dessen repo-relativen Pfad in `backstube.proposal` (`docs/proposals/sessions.md`). Der Text des Issues mag dasselbe sagen, aber nur die Property sieht der Orchestrator. Sie wirkt an vier Stellen:

1. **Workflow:** Ohne `backstube.workflow` läuft das Issue mit `superpowers` (§2.3.5).
2. **Prüfung vor dem Start:** In der Vorschau von `start` (§2.3.1) und beim ersten Start eines Issues (kein früherer Run in `runs`) liest die Backstube den Status aus dem Kopf des Proposals im Ziel-Branch; spätere Phasen prüfen nicht erneut. Der Pfad kommt aus `backstube.proposal`. Der Status steht in der ersten Zeile des Kopfs, die `Status:` enthält; verglichen wird das erste Wort danach bzw. `Pre-Proposal` und `in Umsetzung`, ohne Groß-/Kleinschreibung. Das ist ein Textabgleich, kein Urteil. `spezifiziert` und `in Umsetzung` sind umsetzbar. `Pre-Proposal` und `Entwurf` brauchen die Freigabe des Menschen, denn die Vorab-Klärung behandelt solche Proposals als nicht bindend und schickte jede Frage zum Menschen (§2.10.4). Die Backstube fragt sie als Entscheidung an (§2.10.1): ein Issue `type: decision` mit `backstube.proposal` auf denselben Pfad, Assignee `human`, dem Haupt-Repo des Issues als `repos`, Projekten und Sprints wie das Arbeits-Issue; das Arbeits-Issue geht nach `blocked` mit `blocked_by` darauf und bekommt einen Kommentar mit ihrer ID. Sie bietet als `decision.options` `approve` (Vorschlag) und `decline`, ohne `decision.own` (RF §2.11.4). Wartet schon eine offene Freigabe für dasselbe Proposal im selben Repo, blockiert das Issue auf ihr, statt eine zweite anzulegen. `done` gibt das Proposal frei, außer mit `answer.chosen: decline`: Regel 2.5 setzt das Issue fort, und vor der ersten Session setzt die Backstube im Arbeitsverzeichnis des Issues (Modus `worktree`) die Status-Zeile auf `spezifiziert` und committet das als `backstube`; der Merge bringt es in den Ziel-Branch, Git braucht der Mensch dafür nicht. Eine erledigte Freigabe gilt für jedes Issue auf dasselbe Proposal. Wählt der Mensch `decline` oder bricht er die Freigabe ab (`cancelled`, `rejected`), geht das Issue auf `on_hold` mit diesem Grund; setzt er es danach fort, fragt die Backstube neu (`kv` `proposal_declined:<issue>` hält die abgelehnte Freigabe, mit der es angehalten wurde). `gebaut` (»für eine Erweiterung erst das Soll ergänzen«), `verworfen`, eine fehlende Datei oder ein unlesbarer Status führen ebenso zu `on_hold` mit Begründung.
3. **Spec ohne Doppelung:** Das Proposal ist schon die Spezifikation. Die `spec`-Phase schreibt deshalb keine zweite, sondern eine Spec, die auf die Abschnitte des Proposals verweist, die das Issue umsetzt, und nur enthält, was dort fehlt: den Zuschnitt des Issues, Vorgaben aus weiteren Quellen (§2.10.4) und die Antworten auf das, was das Proposal offen lässt. Offene Entscheidungen des Proposals werden Rückfragen, keine Vorgaben.
4. **Doku-Nachpflege:** Die Docs des Repos beschreiben danach die Gegenwart.
   - Jeder Build eines Issues mit Proposal-Bezug zieht im selben Branch das Ist des Proposals für das Gebaute nach und setzt den Status auf `in Umsetzung` mit einem Status-Satz, der nennt, was steht. Das Review prüft das wie Code (§2.5.2).
   - Am Ende der Einheit folgt der Abschluss: Status `gebaut`, wenn das Proposal damit vollständig umgesetzt ist, sonst ein Status-Satz; erledigte Einträge der Roadmap abhaken; was aus Spec und Plänen trägt, ins Proposal übernehmen und die Ablage dieses Issues unter `docs/superpowers/` löschen. Bei einem Issue mit einem einzigen Plan erledigt das sein Build. Bei einem aufgeteilten Issue erledigt es die Phase `close` des Parents, die dann eine Session im Slot ist (§2.5.5).
   - Grenzen: ADRs, Masterplan, Zuständigkeiten und die Vorrangregel des Proposal-Index ändert keine Session, und den Status `spezifiziert` setzt keine Session: Er folgt allein der Freigabe des Menschen (Punkt 2). Braucht es dort eine Änderung, wird daraus eine Entscheidung an den Menschen mit dem Entwurf als Vorlage (§2.10.2). Konsolidieren bleibt ein eigener Auftrag.

Für die Nachpflege lädt der Build die `proposal_skills` seiner Phase, `close` ihren festen Skill (§2.5.1); in `superpowers` ist es beide Male `project-harness-dev-docs`.

### 2.6 Integration und Auto-Merge

Issues bauen aufeinander auf (`depends_on`, Sub-Issues, schlicht dieselben Dateien). Zweigen alle Branches eines Sprints vom selben Stand ab und warten auf einen Menschen, der sie einzeln merged, entstehen genau die Konflikte, die die Fabrik vermeiden soll, und ein abhängiges Issue baut auf Code, den es im Ziel-Branch noch gar nicht gibt. Deshalb gilt: **Fertig heißt gemergt.** `backe next` reicht ein abhängiges Issue erst weiter, wenn seine Abhängigkeiten `done` sind (BK §2.22), und `done` setzt die Backstube erst, wenn der Code im Ziel-Branch liegt.

Zwei Branches können jeder für sich grün testen und gemeinsam trotzdem den Build brechen, ohne dass Git einen Textkonflikt meldet. Deshalb läuft jede Integration seriell und wird auf der aktuellen Spitze des Ziel-Branches verifiziert.

#### 2.6.1 Ziel-Branch

- **`default`** (Default): der `default_ref` des Repos, also Trunk-based. Jedes Issue landet direkt im Hauptzweig.
- **`sprint`**: ein Integrations-Branch `backstube/sprint/<slug>` je Sprint und Repo, beim ersten Issue vom `default_ref` abgezweigt. Issues mergen dort hinein. Hat der Sprint in diesem Repo keine offenen Issues mehr, merged die Backstube den Sprint-Branch über dieselbe Queue in den `default_ref`. Mit `gates.sprint: true` ist das eine Rückfrage: eine Freigabe pro Sprint und Repo statt eines Merges pro Issue. Dieses Ziel ist noch nicht gebaut (Bedingung in §4.2): Bis dahin weist das Laden der Config `target: "sprint"` mit `validation` ab, `start` weist `--target sprint` ab (§2.3.1), und ein Issue mit `backstube.target: sprint` ist ein Hindernis, das der Dispatch auf `on_hold` hält, statt es still in den `default_ref` zu mergen.
- Auflösung: `backstube.target` am Issue, sonst `--target` des Auftrags, sonst der globale `target`. Ein Issue ohne Sprint hat immer `default`.
- **Frischer Stand vor dem Build:** Spec und Plan ändern nur Doku. Vor jedem Start einer Phase mit `fresh_base` (§2.5.1, in `superpowers` `build`), die noch keinen Run hatte, merged die Backstube den aktuellen Ziel-Branch (`<basis>` nach §2.5.3, Punkt 2) in den Issue-Branch, damit der Build die inzwischen gemergten Issues sieht. Merge statt Rebase, weil die Session danach mit einer unveränderten Historie weiterarbeitet und der Squash im Ziel-Branch die Merge-Commits ohnehin verschluckt. Ein Konflikt an dieser Stelle wird eine anstehende Zeile in `failures` ohne Merge-Job (§2.7.1); `kv` `integrate_return:<issue>` hält die unterbrochene Phase, und `integrate` führt dorthin zurück (State `in_progress`) statt zum Review, denn es gibt noch keinen Code, den ein Reviewer prüfen könnte. Die Rückkehr merged deshalb erneut; das ist harmlos, und ein neuer Konflikt ist eine weitere `integrate`-Runde. Scheitert der Fetch, merged die Backstube den zuletzt geholten Stand des Remote-Tracking-Refs (ohne Remote wie immer den lokalen Ziel-Branch); ein gescheiterter Fetch hält nichts an (§2.5.3). Stehen im Worktree Dateien, die der Merge überschriebe (unversioniert oder lokal geändert), merged die Backstube nichts und setzt das Issue mit ihren Namen als Kommentar auf `on_hold` wie in §2.6.4, Punkt 1. Scheitert der Merge sonst unerwartet, etwa an einem Hook, startet die Phase nicht, und der nächste Tick versucht es neu; die Fehler in Folge zählt `kv` als `fresh_base_errors:<issue>`, und nach `limits.attempts` Fehlern in Folge geht das Issue mit der ersten Zeile des Fehlers als Kommentar auf `on_hold`.

#### 2.6.2 Merge-Worktree

Merge und Verify laufen weder im Checkout des Menschen noch im Worktree des Issues, sondern in genau einem persistenten Merge-Worktree je Repo:

```
git worktree add --detach <worktrees>/<repo>/_merge <basis>
```

- **Caches bleiben:** Vor jedem Job setzt die Backstube den Merge-Worktree hart zurück (`git reset --hard <baseSha>`, dann `git clean -ffdx` mit je einem `-e <muster>` für jeden Eintrag aus `repos.<name>.keep`). Die Einträge gehen unverändert an Git und haben dessen Ignore-Semantik: `node_modules` schützt jedes Verzeichnis dieses Namens, auch `packages/web/node_modules`, `/node_modules` nur das an der Wurzel. `node_modules` und Build-Caches überleben so von Job zu Job.
- **Vorbereitung nur bei Bedarf:** `repos.<name>.prepare.run` läuft, wenn sich eine Datei aus `when_changed` oder die Kommandoliste `prepare.run` selbst gegenüber dem letzten Lauf geändert hat, beim ersten Job und nach jedem Wegwerfen der Caches. Der Hash über Kommandos und Dateien steht in SQLite.
- **Isolation:** Der Merge-Worktree hat einen eigenen Port-Bereich (§2.12) und läuft nie gleichzeitig mit einem zweiten Job derselben Queue.
- **Wegwerfbar:** `backe loop doctor --fix` und jeder Job, dessen Reset scheitert oder der im Merge-Worktree den Rest einer abgebrochenen Operation findet (Rebase, Merge, Revert, Cherry-Pick, die `git reset --hard` stehen lässt), entfernen den Merge-Worktree und legen ihn neu an.

#### 2.6.3 Merge-Queue

Die Phase `merge` läuft ohne Session und ohne Sprachmodell, als Hintergrundjob der Backstube. Je Paar aus Repo und Ziel-Branch gibt es eine Queue, streng seriell, in der Reihenfolge des Eintritts; Jobs stehen in der Tabelle `merge_jobs` (§2.9.1). Ein Job:

1. **Basis festhalten:** `git fetch` (Frist 60 s wie der Fetch eines Syncs, BK §2.16.2), dann `baseSha` = Spitze des Ziel-Branches auf dem Remote (ohne Remote: `refs/heads/<ziel>` im Clone). Merge-Worktree auf `baseSha` zurücksetzen (§2.6.2), Job-Zeile mit `baseSha` schreiben.
2. **Anwenden:** nach `merge.strategy`, Default `squash`: `git merge --squash backstube/<id>` und ein Commit mit dem Titel des Issues als Message, bei einem Doku-Job mit dessen Titel (§2.5.5), und dem Trailer `Backe-Issue: <id>` (in BK §2.25 als zulässig genannt). Die Alternative ist `merge` (Merge-Commit); `rebase` weist das Laden der Config mit `validation` ab (§4.2). Ein Git-Konflikt bricht ab: Status `conflict`, weiter mit `integrate`. Bringt der Branch nichts mit, was der Ziel-Branch nicht hat, entsteht kein Commit: Hat der Workflow direkt vor seiner Merge-Phase ein Review (`role: reviewer`), hat das den Stand freigegeben, und der Job schließt mit Schritt 5 ab, ohne `issue.link` und mit einem Kommentar, der das sagt; ohne Review hat niemand bestätigt, dass nichts fehlt, und das Issue geht mit Begründung auf `on_hold`.
3. **Verify:** `prepare` nach Bedarf, dann die Kommandos aus `repos.<name>.verify` im Merge-Worktree, jedes in einer eigenen Prozessgruppe, die mit dem Ende des Kommandos ganz beendet wird (ein zurückgelassener Hintergrundprozess überlebt Verify nicht), mit hartem Timeout `limits.verify_timeout_min`; Verify-Läufe aller Queues teilen sich den Semaphor `limits.verify_concurrency` (§2.12); der Job hält ihn von seinem Start bis zu seinem Ende, nicht erst ab diesem Schritt. Rot oder Timeout heißt Status `verify_failed`, das gekürzte Log wird Anhang am Issue, weiter mit `integrate`; vorher prüft der Job, ob `verify` ohne die Arbeit des Issues grün ist (»Roter Ziel-Branch«, unten). Verify ist deterministisch; das Urteil »Tests sehen gut aus« eines Sprachmodells ersetzt es nicht. Ein Repo ohne `verify` bekommt keinen Auto-Merge: `backe loop doctor` warnt, und Issues bleiben mit einem Hinweis vor der Queue stehen.
4. **Veröffentlichen per Compare-and-Swap:** `newSha` ist der Commit aus Schritt 2.
   - **Mit Remote:** `git push <remote> <newSha>:refs/heads/<ziel>` ohne Force, Frist 120 s wie der Push eines Syncs (BK §2.16.2). Hat inzwischen jemand anderes gepusht, auch ein Mensch, lehnt der Remote den Non-Fast-Forward ab. Verweigert der Remote den Push dagegen (`[remote rejected]` durch einen Hook oder eine Branch-Protection, fehlende Rechte), behebt keine Wiederholung das: `on_hold` sofort, mit der Zeile von Git und dem Hinweis auf `merge.via: github-pr` (§2.6.5, §4.2) als Kommentar. Ein Push, der trotz abgelaufener Frist ankam, findet die Wiederaufnahme über den Trailer.
   - **Ohne Remote:** `git update-ref refs/heads/<ziel> <newSha> <baseSha>`. Das gelingt nur, wenn der Branch noch auf `baseSha` steht. Ist der Ziel-Branch in irgendeinem Worktree des Clones ausgecheckt, verweigert die Backstube den Auto-Merge, denn ein Ref-Update unter einem Checkout ließe dessen Arbeitsverzeichnis scheinbar rückwärts geändert zurück (Anti-Ziel aus §0.4); `backe loop doctor` prüft das.
   
   Schlägt der CAS fehl, geht der Job zurück an Schritt 1 und die Queue-Position bleibt; nach `limits.push_retries` Runden `on_hold` mit Begründung.
5. **Abschluss als ein Batch** über den Service-Layer: `issue.link` auf `<repo>@<newSha>` (ersetzt den Eintrag mit dem Branch, BK §2.4), Kommentar mit Commit und Verify-Ergebnis, `done`. `issue.link` gibt es im Batch des Service-Layers, nicht im MCP-`batch` (BK §2.19); diesen Schritt schreibt deshalb immer die Backstube, nie ein Worker. Danach Worktree und Branch des Issues abräumen. Bei einem Doku-Job (`kind: docs`) legt derselbe Batch statt `done` die Sub-Issues an (Split) bzw. schreibt nach `close` dessen Kommentar und `done` (§2.5.5). Ein Doku-Job ohne Änderungen endet ohne Commit mit demselben Abschluss-Batch, ein Issue-Job ohne Änderungen nach einem Review ebenso (Schritt 2).

```mermaid
flowchart TD
  start(["Job pending"]) --> base["1 · fetch, baseSha festhalten<br/>Merge-Worktree hart zurücksetzen"]
  base --> apply["2 · git merge --squash<br/>Commit mit Trailer Backe-Issue"]
  apply -->|"Konflikt"| conflict["Status conflict"] --> integ[["Phase integrate"]]
  apply --> verify["3 · prepare nach Bedarf<br/>verify mit Timeout und Semaphor<br/>(Semaphor ab Jobstart, §2.12)"]
  verify -->|"rot oder Timeout"| basecheck{"Basis als grün bekannt<br/>oder verify auf baseSha grün?"}
  basecheck -->|"ja"| vfail["Status verify_failed<br/>Log als Anhang"] --> integ
  basecheck -->|"nein"| red["Repo pausiert mit Grund<br/>Meldung paused, Job pending"]
  verify -->|"grün"| cas{"4 · Compare-and-Swap<br/>Push ohne Force bzw. update-ref"}
  cas -->|"abgelehnt, Runden übrig"| base
  cas -->|"abgelehnt, push_retries erschöpft"| hold["on_hold"]
  cas -->|"ok"| fin["5 · Batch: repos, Kommentar, done<br/>Worktree und Branch abräumen"]
  fin --> merged(["merged"])
```

Weil die Queue seriell ist und jeder Job auf der aktuellen Spitze verifiziert, ist der Ziel-Branch nach jedem Merge grün, soweit `verify` reicht.

**Roter Ziel-Branch:** Ein rotes `verify` belastet ein Issue nur, wenn `verify` ohne seine Arbeit grün ist. `kv` hält je Queue unter `verify_green:<repo>:<ziel>` die letzte Basis, auf der `verify` grün war, samt einem Hash über `prepare.run` und `verify`: den Commit, den die Queue zuletzt veröffentlicht hat (Schritt 4), oder eine geprüfte Basis. Ist `verify` in Schritt 3 rot oder im Timeout und `baseSha` nicht diese Basis, weil jemand an der Queue vorbei gepusht hat, die Kommandos geändert wurden oder die Queue zum ersten Mal läuft, setzt der Job den Merge-Worktree auf `baseSha` zurück und fährt `prepare` und `verify` dort noch einmal (Journal: `verify_base`). Grün: Die Basis ist als grün gemerkt, und das Issue geht wie beschrieben nach `integrate`. Rot oder Timeout: Der Fehler liegt am Ziel-Branch, an den Kommandos oder am Host, nicht am Issue, und keine `integrate`-Session könnte ihn in ihrem Worktree beheben. Der Job bucht dann keinen Fehlversuch, schreibt keine Zeile in `failures` und lässt das Issue, wie es ist; die Backstube zieht für das Repo die Notbremse (§2.6.5), legt die Ausgabe unter `logs/verify-base-<repo>.log` im Verzeichnis der Backstube ab, hält den Grund in `kv` als `paused_reason:<repo>` (`{kind: "verify_base", target, sha, log}`) fest und meldet `paused` (§2.3.4). Der Job wartet auf `pending`. `backe loop status` und `backe loop queue` zeigen Grund, Log und den Befehl zum Fortsetzen, der Tab Loop Grund und Log neben dem Knopf Weiter (§2.14, UI §2.18); `backe loop resume` hebt die Pause auf und löscht den Grund, und der Job läuft neu. Ist der Ziel-Branch dann immer noch rot, hält die Backstube das Repo wieder an. Dasselbe gilt für einen Revert-Job. Ein abgebrochener Lauf auf der Basis zählt nicht (§3.35).

**Wiederaufnahme:** Beim Start der Backstube gehen alle Jobs im Status `running` zurück auf `pending`. Weil jeder Job mit Fetch und hartem Reset beginnt und nur per CAS veröffentlicht, ist das gefahrlos. Ein schon veröffentlichter Commit wird über den Trailer `Backe-Issue` im Ziel-Branch erkannt; dann schreibt die Backstube nur noch den Abschluss-Batch. Ein Treffer zählt nur, wenn der Commit alles trägt, was der Branch des Jobs jetzt bringt: Auf den Elternteil des Commits zusammengeführt wie in Schritt 2 ergibt der Branch denselben Baum wie der Commit (`git merge-tree`, ohne Commit); fehlt der Branch, gibt es nichts, was verloren ginge. Hat der Branch seither neue Arbeit, etwa weil der Mensch den Abschluss vor `done` angehalten und das Issue über eine frühere Phase zurück auf seine Merge-Phase (`role: backstube`) gebracht hat, läuft der Job weiter wie ohne Treffer, statt mit dem alten Commit abzuschließen und beim Abräumen die neue Arbeit zu löschen. Den Abschluss-Batch eines Issue- oder Doku-Jobs schreibt die Backstube nur, solange sein Issue nicht `done` ist und auf der Phase mit `role: backstube` seines Workflows steht (§2.5.1; Workflow wie in Regel 3.1 aus Issue, Proposal-Bezug, Auftrag oder Host-Config), denn dort hat Regel 3.1 den Job eingestellt, und ihr Name muss nicht `merge` sein. Steht es anders da, nach einem Abbruch zwischen Batch und Ende des Jobs oder weil der Mensch es wieder geöffnet und auf eine andere Phase gesetzt hat, schreibt der Abschluss nichts, und der Job endet auf `merged`; Worktree und Branch räumt er dann nur ab, wenn das Issue `done` ist, bei einem Doku-Job wie in §2.5.5, Schritt 3, denn sonst gehören sie womöglich schon einer neuen Phase. Dasselbe Kriterium prüft Schritt 1: Steht das Issue beim Start nicht mehr auf seiner Merge-Phase und zählt im Ziel kein Treffer über den Trailer (siehe oben), wendet der Job nichts an und endet ohne Commit auf `merged`. So veröffentlicht ein Job, den ein Hold (leerer Branch, ausgecheckter Ziel-Branch, Fehlergrenze) auf `pending` gelassen hat, keine unfertige Arbeit, wenn der Mensch das Issue auf eine andere Phase gesetzt und fortgesetzt hat; setzt er es auf der Merge-Phase fort, läuft der Job wie gewohnt. Ebenso hält ein Hindernis vor Schritt 1 (kein `verify`, kein `default_ref`) oder der Fehler, der `limits.attempts` erreicht, nur ein Issue auf seiner Merge-Phase an; sonst endet der Job ohne Hold, denn ein Hold beendete die Session der neuen Phase (§2.9.3, Punkt 2.1). Die Merge-Phase löst die Backstube bei jeder Prüfung neu aus dem aktuellen Workflow und Auftrag des Issues auf: Ist der Auftrag beendet und kennt der Workflow, der dann gilt, die Phase nicht, endet der Job wie bei einem Issue, das die Merge-Phase verlassen hat, so wie Regel 3.1 die Phase dann auf die erste zurücksetzt (§2.5.1). Ändert sich die Phase erst nach Schritt 1, während Anwenden oder Verify, veröffentlicht ein Issue-Job noch, und sein Abschluss schreibt nichts, weder Link noch `done`, wie bei einem Doku-Job (§2.5.5, Schritt 3).

**Unerwartete Fehler:** Wirft ein Schritt unerwartet (ein Fetch oder Push, der an seiner Frist scheitert, ein Git-Fehler ohne Konflikt), steht der Fehler im Journal, der Job geht zurück auf `pending`, und der nächste reguläre Tick startet ihn neu. Die Fehler in Folge zählt `kv` als `job_errors:<job>`; nach `limits.attempts` Fehlern in Folge setzt die Backstube das Issue mit der ersten Zeile des Fehlers als Kommentar auf `on_hold` (ein Revert-Job endet wie an einem Hindernis, §2.6.5). Ein Lauf, der regulär endet, und ein Hold setzen den Zähler zurück; ein abgebrochener Job zählt nicht.

#### 2.6.4 Phase `integrate`

Bei einem Konflikt oder rotem Verify geht das Issue zurück auf `in_progress`, und die Backstube startet eine Session im Worktree des Issues, im Slot, der es hält:

1. **Worktree synchronisieren:** Vorher merged die Backstube den aktuellen Ziel-Branch in den Issue-Branch. Konfliktmarker oder der semantische Bruch sind damit lokal reproduzierbar. Konfliktmarker bleiben für die Session im Arbeitsverzeichnis stehen. Die Spitze des Issue-Branches vor diesem Sync steht in `kv` als `integrate_head:<issue>`; sie ist der Bezugspunkt für den Diff des Reviewers (Punkt 4). Stehen im Worktree Dateien, die der Merge überschriebe (unversioniert oder lokal geändert), merged die Backstube nichts und setzt das Issue mit ihren Namen als Kommentar auf `on_hold`. Scheitert der Sync sonst unerwartet, versucht der nächste Tick es neu; die Fehler in Folge zählt `kv` als `integrate_errors:<failure-id>`, und nach `limits.attempts` Fehlern in Folge geht das Issue mit der ersten Zeile des Fehlers als Kommentar auf `on_hold`.
2. **Feedback statt Log:** Die Session bekommt das Feedback-Objekt aus §2.7.1 als Anhang am Issue und die Specs beider Seiten: das eigene Issue und die Issues, deren Commits seit dem Abzweigen in den Ziel-Branch gekommen sind (über den Trailer `Backe-Issue`).
3. **Arbeit:** Im Workflow `superpowers` nutzt sie `systematic-debugging` und `verification-before-completion`, unter den Leitplanken aus §2.7.3.
4. **Danach:** Ist der Stand integriert und das lokale Verify grün, geht das Issue zurück in `review`, weil neuer Code entstanden ist; nach einem Konflikt beim frischen Stand dagegen in die Phase aus `integrate_return:<issue>` (§2.6.1). Der Reviewer sieht wie in jeder Runde Spec, Plan und den Gesamt-Diff gegen die aktuelle Spitze des Ziel-Branches; zusätzlich nennt ihm der Start-Prompt das Feedback-Objekt dieser Runde und den Diff seit `integrate_head:<issue>` (§2.8). So prüft er gezielt die Leitplanken aus §2.7.3, ohne zu übersehen, ob die Konfliktlösung eine Anforderung der Spec bricht. Danach folgt wieder `merge`.

Jede `integrate`-Runde erhöht `backstube.round`. Grenze, Wiederholung und Pendeln regelt §2.7.

#### 2.6.5 Wo der Mensch bleibt

- **Kein Gate vor dem Merge:** Ein Issue auf seiner Merge-Phase merged ohne Rückfrage an den Menschen. Kriterium ist das Ergebnis der Queue: Lässt sich der Branch sauber auf die aktuelle Spitze anwenden und ist Verify grün, veröffentlicht sie; ein Konflikt oder rotes Verify führt in die Phase `integrate` (§2.6.4), deren Grenzen §2.7 regelt (§3.30).
- **Freigabe je Sprint:** `gates.sprint` mit Ziel `sprint` (§2.6.1).
- **Notbremse:** `backe loop pause [--repo <name>]` hält Queues und Dispatch an; laufende Jobs enden vor dem Veröffentlichen. Mit `--repo` gilt sie für die Queues dieses Repos und den Dispatch seiner Issues, gemessen am Haupt-Repo des Issues (§2.5.3, Punkt 1); ein Issue ohne Repo hält nur die Pause ohne `--repo` an. Reconcile läuft weiter: Laufende Sessions enden regulär, Abstürze, Timeouts und Eingriffe des Menschen werden weiter gebucht. Ein Neustart nach Punkt 2.8 der Schleife ist neue Arbeit: Er wartet wie ein Start auf das Ende der Pause, ohne dass ein Absturz gebucht wird. `--repo` nimmt einen Nick nach RP §2.4 (sonst `validation`); nennt die Host-Config `repos`, muss es einer davon sein, außer beim Fortsetzen eines schon pausierten Repos. Der Pause-Zustand steht in `kv` der Datenbank (§2.9.1), die Schleife liest ihn vor jedem Dispatch und vor jedem Veröffentlichen. Er wirkt damit auch, wenn `backe loop run` gerade nicht läuft, und dieselbe Funktion bedient den Knopf im Tab Loop (UI §2.18). Die Backstube zieht die Notbremse für ein Repo auch selbst, wenn `verify` auf dem Ziel-Branch ohne die Arbeit eines Issues rot ist (§2.6.3, »Roter Ziel-Branch«); der Grund steht dann neben der Pause, und Fortsetzen löscht ihn.
- **Bremse bei systemischen Harness-Fehlern:** Fällt ein Harness als Ganzes aus (Start scheitert, Anmeldung abgelaufen, Nutzungslimit erreicht), buchte die Schleife sonst Fehlversuch um Fehlversuch auf Issue um Issue, bis jedes eskaliert. Darum zählt die Backstube je Harness die Sessions, die gescheitert enden (Run `failed` oder `stalled`: Absturz, gescheiterter Start, Timeout, gemeldetes `failed`, auch bei der Triage), ohne dass ein Prompt-Turn abgeschlossen wurde; abgeschlossen ist ein Turn, sobald der Start-Prompt einer Session beantwortet ist (Journal: `turn`, §2.11.2). Die Runs stehen in `kv` unter `harness_dry:<harness>`; ein abgeschlossener Turn des Harness löscht den Eintrag, eine gescheiterte Session mit Turn ebenso. Die dritte gescheiterte Session in Folge zieht die Notbremse ohne `--repo`, hält den Grund in `kv` als `paused_harness` (`{harness, runs}`) fest, journalt `pause` mit der Regel der auslösenden Aktion und meldet `paused` (§2.3.4). Der Fehlversuch dieser Session ist schon gebucht, weitere entstehen nicht, denn es startet nichts mehr. `backe loop status` und die Statuszeile des Tabs Loop zeigen Harness und Runs (§2.14, UI §2.18); `backe loop resume` ohne `--repo` hebt die Pause auf und löscht Grund und alle Zählungen, mit `--repo` bleiben beide.
- **Rückgängig:** `backe loop revert <id>` erzeugt über dieselbe Queue einen Revert-Commit des Squash-Commits und öffnet das Issue danach in einem Batch wieder. Der Revert ist ein Job mit `merge_jobs.kind = revert`; `branch` trägt den Squash-Commit des Issues, aus `repos` des Issues, sonst über den Trailer `Backe-Issue` im Ziel-Branch gesucht. Die Schritte 1 bis 4 laufen wie bei einem Issue-Job; in Schritt 2 steht an Stelle des Squash ein `git revert --no-commit <sha>` und ein Commit mit dem Subject `Revert "<Titel>"`, `This reverts commit <sha>.` und dem Trailer `Backe-Revert: <id>`. Schritt 5 ist der Reopen-Batch. Rückgängig macht die Backstube nur Issues, die mit `merge.strategy: squash` gemergt wurden: Unter einer anderen Strategie und bei einem Commit, der nicht genau einen Elternteil hat, weist `backe loop revert` mit `validation` ab, und ein Commit, den `git revert` trotzdem nicht nimmt, beendet den Job wie ein Konflikt. Die Wiederaufnahme sucht in Schritt 1 den Trailer `Backe-Revert: <id>` im Ziel-Branch ab `base_sha` des letzten Versuchs, ohne ihn ab dem Squash-Commit; ein Treffer heißt, der Revert ist schon veröffentlicht, und es folgt nur noch der Reopen-Batch. Ohne Treffer und mit einem Issue, das nicht mehr auf `done` steht, hat der Mensch es inzwischen selbst geöffnet: Der Job endet mit Kommentar auf `conflict`, ohne etwas anzuwenden. Ein Konflikt oder rotes Verify bei einem Revert geht nicht nach `integrate` und öffnet nichts, denn es gibt keinen Issue-Code, den eine Session anpassen könnte: Das Issue bleibt `done`, weil sein Code weiter im Ziel steht, und bekommt die Begründung als Kommentar, bei rotem Verify mit dem Namen des Log-Anhangs; der Job endet auf `conflict` bzw. `verify_failed`, ohne Zeile in `failures`. Ebenso endet ein Revert-Job an den Hindernissen, die einen Issue-Job auf `on_hold` setzen: kein `verify`, ohne Remote ausgecheckter Ziel-Branch oder ein Squash-Commit, dessen Änderungen im Ziel schon fehlen, auf `conflict`, erschöpfte `limits.push_retries` auf `push_rejected`. Ein erneutes `backe loop revert` stellt einen neuen Job ein. Der Reopen-Batch: `issue.reopen`, gleich weiter nach `on_hold` mit Begründung, `backstube.phase` und `backstube.status` entfernt, `backstube.round` und `backstube.attempts` auf 0. Ein wieder geöffnetes Issue stünde sonst auf `backlog` und damit bereit (BK §2.22), und der nächste Tick nähme es sofort wieder auf. Steht das Issue nicht mehr auf `done`, schreibt der Batch nichts. Danach räumt die Backstube einen noch stehenden Branch `backstube/<id>` ab, damit ein späterer Build von einem frischen Branch ausgeht und die Wiederaufnahme nicht den alten Commit findet; aber nur, wenn der Batch geschrieben hat oder das Issue so dasteht, wie er es hinterlässt (`on_hold` ohne `backstube.phase`), denn sonst gehören Worktree und Branch womöglich schon einem neuen Build. Der Mensch setzt es mit `backe issue resume` fort; es beginnt in der ersten Phase seines Workflows, oder er setzt vorher `backstube.phase`, um später einzusteigen (§2.4). Die Queue übergeht einen Revert-Job nur, wenn sein Issue `cancelled` oder `rejected` ist, `backstube.skip` trägt oder fehlt. Punkt 2.1 der Schleife bricht einen laufenden Revert-Job ab, sobald sein Issue weder `done` noch `on_hold` ist, `backstube.skip` trägt oder fehlt; `on_hold` zählt nicht, denn dorthin setzt ihn sein eigener Reopen-Batch. Hängen erledigte Issues per `depends_on` daran, auch über Zwischenglieder, nennt die Backstube sie, beendet sich mit `validation` und revertiert nichts ohne `--cascade`; mit `--cascade` stellt sie je Issue einen Revert-Job ein, in umgekehrter Merge-Reihenfolge (jüngster Squash-Commit im Ziel zuerst). Die Reihenfolge gilt je Queue, und ein gescheiterter Revert hält die übrigen Jobs der Kaskade nicht an: Sicherheitsnetz ist das Verify jedes Jobs auf der aktuellen Spitze, und der Kommentar am Issue zeigt dem Menschen, welcher Revert stehen blieb. Lässt sich ein Abhängiger nicht rückgängig machen, nennt die Ablehnung ihn. Ein Issue, das nicht `done` ist oder keinen Squash-Commit im Ziel hat, weist `backe loop revert` mit `validation` ab. Wie `pause` schreibt es nur in `state.db` (`merge_jobs`) und wirkt auch, wenn `backe loop run` gerade nicht läuft; ein schon offener Revert-Job eines Issues wird nicht verdoppelt.
- **PR nur als Transportmittel:** Verbietet eine Branch-Protection Pushes auf den Ziel-Branch, öffnet die Backstube mit `merge.via: "github-pr"` einen PR und aktiviert GitHubs Auto-Merge. Die Status-Checks ersetzen dann Schritt 3 oder ergänzen ihn, und `done` folgt erst auf den Merge. Der PR ist kein Arbeitsauftrag an den Menschen. Noch nicht gebaut (Bedingung in §4.2): Bis dahin weist das Laden der Config `merge.via: "github-pr"` mit `validation` ab.

### 2.7 Fehler-Rückkopplung und Circuit Breaker

Ein Fehler aus der Merge-Queue geht nicht als ungekürztes Log zurück an einen Agent, sondern als strukturiertes Paket, und jede Rückkopplungsschleife hat eine harte Grenze.

#### 2.7.1 Feedback-Objekt

Die Backstube hängt vor jeder `integrate`-Runde `integrate-<round>.json` per `backe attach add` an das Issue. Damit steht das Feedback im Backlog, nicht nur in der Session. Trägt nach einem Fortsetzen mit `backstube.round: 0` (§2.7.4) schon eine frühere Zeile in `failures` diesen Namen, heißt der Anhang `integrate-<round>-<failure-id>.json`; `base` ist der gekürzte `base_sha` (7 Zeichen):

```jsonc
{
  "kind": "verify_failed",            // conflict | verify_failed
  "round": 2,
  "base": "3e1f9a2",                  // baseSha des gescheiterten Jobs; ohne Job (§2.6.1) die Spitze des Ziel-Branches
  "files": ["src/auth/session.ts"],   // Konfliktdateien bzw. Dateien aus den Fehlermeldungen
  "summary": "…",                     // gekürzte Ausgabe: fehlgeschlagene Kommandos, Testnamen, erste Fehlerzeilen
  "fingerprint": "sha256:…",
  "history": [                        // frühere Runden dieses Issues
    { "round": 1, "kind": "conflict", "fingerprint": "sha256:…" }
  ],
  "since": ["bk-2m9qx", "bk-7a1df"]   // Issues, deren Commits seit dem Abzweigen in den Ziel-Branch kamen
}
```

Die vollständige Verify-Ausgabe liegt als eigener Anhang daneben; das Objekt verweist auf sie, statt sie zu kopieren.

Scheitert ein Job mit `conflict` oder `verify_failed`, schreibt der Runner die Zeile in `failures` mit `round = backstube.round + 1` und ohne `feedback`. Eine Zeile ohne `feedback` ist eine anstehende `integrate`-Runde: Regel 2.4 vergleicht ihren Fingerprint mit den früheren Zeilen (§2.7.4), und erst Regel 3.1 setzt `feedback` beim Start der Runde. `backstube.round` zählt Review-Rückweisungen und Fix-Runden gemeinsam (§2.4). Der Status `push_rejected` nach `limits.push_retries` Runden schreibt keine Zeile, sondern setzt das Issue auf `on_hold` (§2.6.3, Schritt 4).

#### 2.7.2 Error-Fingerprint

Ein Fingerprint ist SHA-256 über eine normalisierte Fassung des Fehlers:

- **`conflict`:** die sortierte Liste der Konfliktdateien.
- **`verify_failed`:** je fehlgeschlagenem Kommando dessen Index in `verify` und die normalisierten Fehlerzeilen; bei einem Timeout statt der Fehlerzeilen nur die Zeile `verify timed out after <n> min`, denn die Ausgabe bis zum Abbruch hängt davon ab, wie weit das Kommando kam. Normalisiert heißt: ANSI-Sequenzen, Zeitstempel, Dauern, Zeilen- und Spaltennummern (auch in der Randspalte eines Code-Frames), Speicheradressen und absolute Pfade (auf repo-relative gekürzt) fallen weg, Leerraum wird zusammengefasst.

Die Fingerprints stehen in der Tabelle `failures` (§2.9.1) und im Feedback-Objekt.

#### 2.7.3 Leitplanken im Fix-Auftrag

Der Worker-Vertrag (§2.8) gibt jeder `integrate`-Session drei Regeln mit:

- Tests nicht löschen, nicht abschwächen und nicht überspringen (`skip`, `only`, auskommentierte Assertions).
- Bei Konflikten beide Seiten erhalten: die eigene Änderung und die neuen Änderungen aus dem Ziel-Branch. Was sich nicht vereinen lässt, ist eine Rückfrage, keine Wahl der Session.
- Sauber abbrechen, wenn der Fix den Scope des Issues verlässt: `backstube.status: failed` mit Begründung statt eines halben Umbaus.

Der Reviewer der folgenden `review`-Phase prüft den Integrations-Diff ausdrücklich gegen diese drei Regeln.

#### 2.7.4 Schutz vor Endlosschleifen

| Mechanismus | Funktionsweise | Verhindert |
| --- | --- | --- |
| **Harte Rundengrenzen** | `limits.review_rounds` Rückweisungen im Review, `limits.integrate_rounds` Fix-Runden, `limits.attempts` gescheiterte Versuche je Phase und unerwartete Fehler in Folge je Merge-Job bzw. `integrate`-Sync (§2.6.3, §2.6.4), `limits.push_retries` abgelehnte Pushes je Job | unbegrenzten Token-Verbrauch und blockierte Slots |
| **Wiederholung** | Der neue Fingerprint gleicht dem der vorigen Runde | einen Fix, der wirkungslos wiederholt wird |
| **Oszillation** | Der neue Fingerprint gleicht einem früheren, aber nicht dem der vorigen Runde (A → B → A) | Ping-Pong zwischen zwei Tests oder zwei Seiten eines Konflikts |

Wiederholung und Oszillation eskalieren sofort, ohne das Rundenbudget auszuschöpfen. Die drei Grenzen prüft Regel 2.4 an der anstehenden Zeile in `failures` (§2.7.1); ihr Grund heißt `integrate_rounds`, `repeated` oder `oscillation`. Die Grenze `integrate_rounds` greift, wenn die `round` der anstehenden Zeile größer ist als `limits.integrate_rounds`, gleichbedeutend mit `backstube.round ≥ limits.integrate_rounds`.

```mermaid
flowchart TD
  fail["Merge-Job scheitert<br/>conflict oder verify_failed"] --> fp["Fingerprint bilden<br/>SHA-256 über den normalisierten Fehler"]
  fp --> same{"gleich der<br/>vorigen Runde?"}
  same -->|"ja: Wiederholung"| esc["Eskalation"]
  same -->|"nein"| osc{"gleich einer<br/>früheren Runde?"}
  osc -->|"ja: A → B → A"| esc
  osc -->|"nein"| lim{"round der Zeile ><br/>integrate_rounds?"}
  lim -->|"ja"| esc
  lim -->|"nein"| fb["Feedback-Objekt als Anhang<br/>Ziel-Branch in den Issue-Branch mergen"]
  fb --> integ[["integrate, round + 1"]]
  esc --> s["Entscheidung an human<br/>Arbeits-Issue blocked"]
```

**Eskalation:** ein Batch als `backstube`: Kommentar mit Grund, Runde, letztem Fingerprint und Verweis auf die Anhänge, eine Entscheidung (`type: decision`) »Issue X kommt nicht weiter« an `human` (ohne `backstube.asked_by`, woran Regel 2.12 sie von Rückfragen unterscheidet) und `blocked` mit `blocked_by` darauf; dazu die Meldung `escalated` (§2.3.4). Branch und Worktree bleiben stehen, die Zwischenergebnisse gehen nicht verloren. Der Assignee bleibt, damit der Wiedereinstieg im selben Slot und Worktree erfolgt.

**Fortsetzen nach der Antwort:** Ist die Entscheidung erledigt und setzt die Backstube das Issue fort (§2.9.3, Punkt 2.5), schreibt sie im selben Batch `backstube.attempts: 0` und, war eine Rundengrenze, eine Wiederholung oder eine Oszillation der Grund, `backstube.round: 0`. Die Entscheidung bietet als `decision.options` `continue` (Vorschlag) und `hold`, ohne `decision.own` (RF §2.11.4). `continue` heißt »weiter«; ohne Rücksetzung eskalierte dieselbe Grenze im nächsten Tick erneut. `hold` setzt das Issue statt `resume` auf `on_hold` mit Verweis auf die Entscheidung und setzt die Zähler im selben Batch zurück; ein späteres `resume` des Menschen setzt damit fort, ohne dass dieselbe Grenze sofort wieder eskaliert. Eine Eskalation wegen `integrate_rounds`, `repeated` oder `oscillation` markiert die Zeile in `failures` als eskaliert (`kv`-Schlüssel `failure_escalated:<failure-id>`); Regel 2.4 eskaliert diese Zeile nicht noch einmal, und nach der Antwort des Menschen startet die Backstube die `integrate`-Runde für genau diesen Fehler. Ein späterer neuer Fehler wird weiter gegen die vollständige Fingerprint-Historie verglichen, damit derselbe Fehler danach wieder sofort als Wiederholung eskaliert. Will der Mensch nicht weiter, setzt er das Issue auf `cancelled` oder `on_hold`.

### 2.8 Der Worker-Vertrag: Skill `backstube-worker`

Die Backstube startet jede Session mit einem minimalen Prompt: »Backstube worker. Issue `<id>`, workflow `<workflow>`, mode `<mode>`, phase `<phase>`, next phase `<next>`, state after `<state_after>`, human `<handle>`, triage `<handle>` (nur mit Triage), sprint `<slug>` (nur unter einem Sprint-Auftrag, dessen Sprint ein Ziel hat). Skills for this phase: `<skills>`. Load the skill `backstube-worker`.« `mode` ist der Modus des Arbeitsverzeichnisses (`worktree`, `repo` oder `scratch`, §2.5.3), wie die Backstube ihn für diese Session aufgelöst hat; an ihm hängt das Commit-Verbot im Modus `repo` (Punkt 3). `next phase` ist die folgende Phase des Workflows (`none` nach der letzten), `state after` der `state_after` der Phase (`unchanged` ohne), `human` der `human` der Host-Config: Der Worker weist Entscheidungen diesem Menschen zu (§2.10.2), und `backe mcp` liefert ihm den Operator seiner Identität nicht. `sprint` nennt den Sprint des Auftrags, zu dem das Issue gehört (liegt es im Umfang mehrerer Aufträge, zählt der mit der kleinsten ID, wie in §2.3.4), wenn der Auftrag ein Sprint-Auftrag ist und der Sprint ein Ziel hat (Body nicht leer, BK §2.10); die Session lädt das Ziel per `sprint_get` und nutzt es als Quelle 6 der Vorab-Klärung (§2.10.4). Ein Sprint, dem das Issue nur angehört, wird nicht genannt. Eine Phase mit `role: reviewer` nennt zusätzlich den Rücksprung nach »changes«: `, on changes: phase <vorherige Phase>, state in_progress`; folgt sie auf eine `integrate`-Runde, dazu `, after integrate: feedback <anhang>, diff since <sha>`. `<anhang>` ist das Feedback-Objekt der Runde (§2.7.1), `<sha>` die Spitze des Issue-Branches vor dem Sync aus §2.6.4, Punkt 1 (`kv`: `integrate_head:<issue>`). `integrate` führt zu `review` mit State `review`, nach einem Konflikt beim frischen Stand zur Phase aus `kv` `integrate_return:<issue>` mit State `in_progress` (§2.6.1); `close` führt zu `merge` mit State `review`. So kennt der Worker die Übergänge seines Abschluss-Batches (Punkt 4), ohne die Host-Config zu sehen. Aus demselben Grund bekommen Phasen namens `plan` und `intake` `, split: at most <plan_tasks> tasks per plan, at most <split_parts> parts` und eine Phase mit `gate`, deren Gate für das Issue aktiv ist (`backstube.gate`, sonst `gates.plan`), `, gate <gate>`; ohne diese Angaben könnte der Worker das Split-Kriterium nicht anwenden. Jede Phase mit `role: slot` außer `integrate` nennt nach den Skills alle Prozessfragen des Workflows (§2.5.6) als `Process choices: <liste>`: je Frage `<q> = <v> (issue)` für einen Wert am Issue, `<q> = <v> (fixed)` bei `policy: fixed`, sonst `<q> recommended, values <values>, default <d>` bzw. `<q> ask, values <values>` mit `<values>` als `<v> (<skills>) / <v> (<skills>)`, jeweils mit `, note: <note>` des geltenden bzw. des Default-Werts, getrennt durch ` | `, weil Notes selbst `;` enthalten. Der Prompt ist fest und locale-unabhängig englisch, wie die Ausgaben von `backe mcp`. Den eigentlichen Vertrag trägt der Skill. So bleibt er versioniert und testbar, und Prompts in der Backstube bleiben dünn. Der Skill liegt im Format `SKILL.md` vor und wird für jeden konfigurierten Harness auf User-Ebene installiert; welche Harnesses das Format lesen, wird je Harness geprüft (§4.2).

Der Vertrag setzt den Skill `backe` voraus, den `backe mcp` jeder Session anbietet (BK §2.19), und geht ihm vor: Dessen Arbeitsablauf (nächstes Issue holen, claimen, nach `review` oder `done` bewegen, von vorn) gilt in einer Worker-Session nicht. Das Issue hat die Backstube schon geclaimt; die Session bearbeitet nur dieses, bewegt es nur im Abschluss-Batch (Punkt 4) und endet nach dem Abschluss.

1. **Kontext laden:** `issue_get` mit Kommentaren über `backe mcp`, das Ziel des Sprints aus dem Start-Prompt (`sprint_get`), dazu die Artefakte früherer Phasen im Arbeitsverzeichnis (bei `superpowers` Spec und Plan; ist `backstube.plan` gesetzt, genau dieser Plan) und in `integrate` das jüngste Feedback-Objekt. Nach einer Rückfrage kommt die Antwort als Ergebnis des Fragewerkzeugs, solange die Session wartet, oder im Fortsetzungs-Prompt der wieder aufgenommenen Session (RF §2.4, §2.5); nur wenn die Phase danach frisch startet (Rückfallweg, Plan-Gate, Harness ohne Fragewerkzeug), liest der Worker die Antworten (`answer`) seiner Fragen aus dem Backlog, gefunden über `backstube.asked_by`, denn `blocked_by` ist nach dem `resume` leer.
2. **Genau eine Phase.** Kein Vorgreifen, auch wenn ein Skill von sich aus weiterreichen will.
3. **Workflow-Overrides beachten:** Regeln, die ein Workflow für seine Skills mitbringt, gehen den Skills vor (für `superpowers` §2.5.2, für `integrate` §2.7.3). Unabhängig vom Workflow: Der Ziel-Branch wird nie angefasst, und im Modus `repo` gibt es weder Commits noch Branch-Wechsel (§2.5.3).
4. **Abschluss als ein Batch** (BK §2.16.6): Ergebnis-Kommentar mit Harness und Modell, `backstube.phase` = nächste Phase, `backstube.status: done`, gegebenenfalls der State-Move (bei `workflow.strict` als Folge von Nachbar-Schritten, §2.5.2). Anhänge wie `split.json` kommen vorher als eigener Aufruf, denn ein Batch trägt nur Links, keine Dateien und keine Inhalte (BK §2.19, §2.5.5). Atomar, damit die Backstube nie einen halben Abschluss sieht.
5. **Scheitern:** `backstube.status: failed` plus Kommentar mit Grund und letztem Stand. Kein State-Move, die Wiederholung entscheidet die Backstube.
6. **Nie:** fremde Issues claimen oder ändern, Sub-Issues selbst anlegen (aufgeteilt wird nur per Manifest, §2.5.5), mergen oder auf den Ziel-Branch pushen (das macht allein die Merge-Queue, §2.6.3), eigene Phasen überspringen, Tests abschalten. Neue Issues anlegen darf der Worker: Fragen (§2.10.2) und Folge-Issues, etwa für einen Fehler, den er nebenbei findet. Ein Folge-Issue bekommt weder Assignee noch Sprint und hängt unter keinem Issue des Auftrags, denn ob die Arbeit in den Auftrag gehört, entscheidet der Mensch (Scope, §2.10.4).
7. **Rückfragen** stellt die Session mit dem Fragewerkzeug ihres Harness (`AskUserQuestion`), auch dort, wo ein Skill von sich aus im Dialog fragen würde: höchstens vier Fragen je Aufruf, vorher den Zwischenstand committet, unmittelbar davor zwei bis fünf Sätze Kontext (RF §2.9). Offene Fragen entscheidet sie nicht selbst; was das Projekt schon entschieden hat, findet die Triage (§2.10.3, §2.10.4). Ohne Fragewerkzeug gehen die Fragen als Batch ins Backlog (§2.10.2). Freigaben stellt sie nie über das Fragewerkzeug.
8. **Prozessfragen** (§2.5.6) beantwortet die Session selbst nach den `Process choices` aus dem Prompt und schreibt die Wahl nach `backstube.choices`. Sie gelten nicht als Rückfrage.
9. **Split-Kriterium und Proposal-Bezug:** In der Phase `plan` entscheidet das Kriterium aus §2.5.5 mit den Grenzen aus dem Prompt zwischen Plan und Plansatz. Hat das Issue einen Proposal-Bezug, pflegt die Session die Docs nach §2.5.7 nach und ändert dabei nichts, was dort dem Menschen vorbehalten ist.

### 2.9 Workflow-Engine

Die Backstube ist ein einzelner Node-Prozess mit einer eingebetteten SQLite-Datenbank. Sie hält keine Workflow-Historie zum Nachspielen, sondern gleicht in jedem Tick Soll und Ist ab: Der Zustand steht in Backlog und Datenbank, eine reine Funktion leitet daraus die Aktionen ab, und jede Aktion ist idempotent oder prüft vor der Ausführung, ob ihr Effekt schon eingetreten ist (§3.14).

#### 2.9.1 SQLite-Datenmodell

`<BACKE_HOME>/loop/<backlog>/state.db` über `node:sqlite`, beim Öffnen mit `journal_mode = WAL`, `synchronous = FULL` und `foreign_keys = ON`. Die Schreiblast ist klein (einige Zeilen je Tick), deshalb kostet die volle Synchronisation nichts Messbares.

```mermaid
erDiagram
  ISSUE_IM_BACKLOG ||--o{ runs : "eine Zeile je Phasenlauf"
  ISSUE_IM_BACKLOG ||--o{ merge_jobs : "Merge-Versuche"
  ISSUE_IM_BACKLOG ||--o{ failures : "Fingerprint-Historie"
  runs ||--o{ step_events : "Journal"
```

`ISSUE_IM_BACKLOG` ist keine Tabelle: Die Datenbank verweist per `issue_id` auf das Issue in `backe`.

```sql
CREATE TABLE runs (               -- eine Zeile je Phase eines Issues, die gerade läuft oder lief
  id            TEXT PRIMARY KEY, -- bs-<issue>-<phase>-<n>
  issue_id      TEXT NOT NULL,
  phase         TEXT NOT NULL,    -- Phase des Workflows
  slot          TEXT NOT NULL,
  harness       TEXT,             -- NULL bei role: backstube
  cwd           TEXT NOT NULL,
  handle        TEXT,             -- Prozessgruppe des ACP-Agents mit Startzeit (§3.28)
  status        TEXT NOT NULL,    -- running | done | failed | waiting | stalled | killed
  started_at    TEXT NOT NULL,
  heartbeat_at  TEXT NOT NULL,    -- letzter Tick, in dem alive(handle) wahr war
  ended_at      TEXT
);

CREATE TABLE step_events (        -- Journal: jede Aktion vor und nach der Ausführung
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tick          INTEGER NOT NULL,
  issue_id      TEXT,             -- NULL bei Aktionen ohne Issue (Reaper, Doctor)
  run_id        TEXT REFERENCES runs(id),
  action        TEXT NOT NULL,    -- spawn | kill | backe.batch | git.merge | verify | publish | …
  rule          TEXT NOT NULL,    -- Reconcile-Regel, die die Aktion ausgelöst hat (§2.9.3)
  status        TEXT NOT NULL,    -- started | succeeded | failed | skipped
  payload_json  TEXT,
  created_at    TEXT NOT NULL
);

CREATE TABLE merge_jobs (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  issue_id      TEXT NOT NULL,
  kind          TEXT NOT NULL DEFAULT 'issue', -- issue | docs | sprint | revert
  repo          TEXT NOT NULL,
  target        TEXT NOT NULL,
  branch        TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'pending', -- pending | running | merged | conflict | verify_failed | push_rejected
  step          TEXT,             -- bei running: base | apply | verify | publish | finish (Schritte 1–5 in §2.6.3)
  started_at    TEXT,             -- Beginn des laufenden Versuchs
  verify_started_at TEXT,
  base_sha      TEXT,
  new_sha       TEXT,
  push_attempts INTEGER NOT NULL DEFAULT 0,
  log_ref       TEXT,             -- Name des Anhangs mit der Verify-Ausgabe
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);

CREATE TABLE failures (           -- Fingerprint-Historie je Issue (§2.7.2)
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  issue_id      TEXT NOT NULL,
  round         INTEGER NOT NULL,
  kind          TEXT NOT NULL,    -- conflict | verify_failed
  fingerprint   TEXT NOT NULL,
  merge_job_id  INTEGER REFERENCES merge_jobs(id),
  feedback      TEXT,             -- Name des Feedback-Anhangs, integrate-<round>.json (§2.7.1)
  created_at    TEXT NOT NULL
);

CREATE TABLE kv (                 -- Instanz, letzter Tick, Pause-Zustand, Schema-Version, Hashes für prepare (§2.6.2), gemeldete hängende Issues (§2.3.3)
  key           TEXT PRIMARY KEY,
  value         TEXT NOT NULL
);

CREATE TABLE orders (             -- Aufträge aus backe loop start (§2.3.1); Reihenfolge der id = Priorität
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  kind          TEXT NOT NULL,    -- sprint | issue | project
  ref           TEXT NOT NULL,    -- Sprint-Slug, Issue-ID bzw. Projektpfad
  level         TEXT,             -- leaf | top wie bei backe next (backe.md §2.23)
  workflow      TEXT,             -- Default-Workflow des Auftrags
  target        TEXT,             -- default | sprint
  close         INTEGER NOT NULL DEFAULT 1, -- Sprint am Ende schließen; 0 bei --no-close
  state         TEXT NOT NULL DEFAULT 'active', -- active | stuck | done | stopped
  created_at    TEXT NOT NULL,
  ended_at      TEXT
);
```

`failures.feedback` ohne Wert (`NULL`) ist eine anstehende `integrate`-Runde (§2.7.1). Neben den im Kommentar genannten Einträgen hält `kv` die Schlüssel `prepare_hash:<repo>` (Hash über `prepare.run` und die `when_changed`-Dateien, §2.6.2), `failure_escalated:<failure-id>` (eskalierte Zeile in `failures`, §2.7.4), `integrate_head:<issue>` (Spitze des Issue-Branches vor dem Sync, §2.6.4), `integrate_return:<issue>` (Phase, in die `integrate` nach einem Konflikt beim frischen Stand zurückführt, §2.6.1), `split_gate:<issue>` (Entscheidung »Plansatz freigeben?«, §2.5.5), `proposal_declined:<issue>` (abgelehnte Freigabe eines Proposals, mit der das Issue angehalten wurde, §2.5.7), `ask_call:<run>` (Fragen des offenen `AskUserQuestion`-Aufrufs eines Runs, RF §2.3), `asked_ms:<run>` (abgeschlossene Wartezeiten eines Runs im Live-Fenster, die nicht zu `phase_timeout_min` zählen, RF §2.4), `resume_vetoes:<issue>` (Vetos bis zur Fortsetzung der Session, RF §2.7), `job_errors:<job>` (unerwartete Fehler eines Merge-Jobs in Folge, §2.6.3), `integrate_errors:<failure-id>` (unerwartete Fehler beim Sync einer `integrate`-Runde in Folge, §2.6.4), `fresh_base_errors:<issue>` (unerwartete Fehler beim Merge des frischen Stands in Folge, §2.6.1), `verify_green:<repo>:<ziel>` (letzte Basis, auf der `verify` grün war, mit dem Hash der Kommandos, §2.6.3), `paused_reason:<repo>` (Grund einer Pause, die die Backstube selbst gesetzt hat, §2.6.3), `harness_dry:<harness>` (Runs des Harness, die seit seinem letzten abgeschlossenen Turn ohne Turn gescheitert sind, §2.6.5), `paused_harness` (Grund einer Pause durch die Bremse bei systemischen Harness-Fehlern, §2.6.5) und `ask_seen:<issue>` (sortierte IDs der offenen Entscheidungen, die die letzte Meldung `question` abgedeckt hat, §2.9.3 Punkt 2.12; fällt weg, sobald das Issue nicht mehr `blocked` ist).

Zeitstempel sind ISO 8601 in UTC. Das Schema trägt eine Version in `kv`; Migrationen laufen beim Start in einer Transaktion. Jede Verbindung wartet bis zu 5 s auf die Schreibsperre, wie `backe` auf `config.lock` (BK §2.15.1).

Das DDL oben ist Version 1, wörtlich wie in `src/loop/db/schema.ts`. Version 2 ergänzt `runs` für Rückfragen (RF §2.10), und `runs.status` kennt seitdem zusätzlich `parked`: Der Run hat seine Session für eine Rückfrage abgestellt, und eine Fortsetzung kann sie wieder aufnehmen (RF §2.5):

```sql
ALTER TABLE runs ADD COLUMN acp_session TEXT;   -- ACP-Session-ID des Workers, zum Wiederaufnehmen
ALTER TABLE runs ADD COLUMN resumed_from TEXT REFERENCES runs(id); -- der geparkte Run, den dieser fortsetzt
ALTER TABLE runs ADD COLUMN asking_since TEXT;  -- Beginn der offenen Rückfrage, sonst NULL
```

Version 3 führt die Schicht ein. Eine **Schicht** ist die Zeitspanne, in der die Backstube durchgehend etwas zu tun hat: solange ein Auftrag `active` oder `stuck` ist oder ein Run oder Merge-Job auf `running` steht. Es gibt höchstens eine offene Schicht; ein Neustart des Prozesses setzt sie fort. `shift_issues` hält die Issues, die in der Schicht offen im Bereich der Backstube standen, mit dem Tick, in dem sie zuerst offen (`seen_at`) und zuerst erledigt gesehen wurden (`settled_at`). Zeilen werden nie gelöscht, und die Migration füllt nichts zurück:

```sql
CREATE TABLE shifts (             -- eine Zeile je Schicht (§2.9.1); höchstens eine offen
  id          TEXT PRIMARY KEY,   -- UUID
  started_at  TEXT NOT NULL,
  ended_at    TEXT                -- NULL: offen
);
CREATE UNIQUE INDEX shifts_open ON shifts ((1)) WHERE ended_at IS NULL;

CREATE TABLE shift_issues (       -- Issues, die in der Schicht offen im Bereich standen
  shift_id    TEXT NOT NULL REFERENCES shifts(id),
  issue_id    TEXT NOT NULL,
  seen_at     TEXT NOT NULL,      -- Tick, in dem das Issue zuerst offen im Bereich stand
  settled_at  TEXT,               -- Tick, in dem es zuerst erledigt gesehen wurde
  PRIMARY KEY (shift_id, issue_id)
);
```

**Eine Instanz je Host:** Beim Start schreibt die Backstube Host, PID und Startzeit in `kv` (`instance`). Als lebend gilt der Eintrag nach derselben Regel wie der Write-Lock von `backe` (BK §2.16.1): derselbe Host, der Prozess lebt, und der Eintrag entstand nach dem letzten Boot. Eine nach einem Reboot wiedervergebene PID hält die Backstube so nicht auf. Lebt die Instanz, bricht der zweite Start mit Hinweis ab. Dieselbe Prüfung liefert `instance.running` im Lesemodell (§2.14).

#### 2.9.2 Journal

Jede Aktion steht vor der Ausführung als `started` und danach als `succeeded`, `failed` oder `skipped` im Journal, zusammen mit der Reconcile-Regel, die sie ausgelöst hat. `backe loop log <id>` zeigt daraus, warum die Backstube ein Issue gestartet, beendet, zurückgesetzt oder eskaliert hat, ohne dass jemand das Log eines Sprachmodells lesen muss (§0.4). Das Journal ist Erklärung, nicht Wiederherstellungsquelle: Ein `started` ohne Abschluss nach einem Absturz wird nicht nachgespielt, sondern im nächsten Tick neu bewertet (§2.9.4).

Ereignisse einer Runtime zwischen zwei Ticks stehen mit der Regel `runtime`, der Run-ID und dem zuletzt gezählten Tick im Journal: Session angelegt, Permission abgelehnt, Folge-Prompt und Turn-Ende ohne Abschluss (§2.11.2). Sie sind keine Aktionen und haben darum nur einen Eintrag, ohne `started`; sein Status ist `succeeded`, `skipped` oder `failed`.

Einträge älter als 90 Tage räumt der Reaper ab; die Fingerprints in `failures` bleiben, solange das Issue offen ist.

#### 2.9.3 Die Schleife

```mermaid
flowchart LR
  sync["Sync des Backlogs"] --> snap["Snapshot<br/>Issues · runs · merge_jobs<br/>failures · Runtimes"]
  snap --> rec["Reconcile<br/>reine Funktion<br/>Snapshot, jetzt → Aktionen"]
  rec --> disp["Dispatch<br/>erst fertig machen,<br/>dann neu anfangen"]
  disp --> exec["Aktionen ausführen<br/>Journal: started → succeeded · failed"]
  exec --> wait(["warten: Änderung im Backlog<br/>oder spätestens tick_s"])
  wait --> sync
  rec -.->|"backe loop plan"| show["nur anzeigen"]
```

**Wann ein Tick läuft.** Die Schleife schläft bis zum ersten von drei Anlässen: ein fremder Commit in der Arbeitskopie, beobachtet am Ref wie in `backe ui` (UI §2.4.1, Punkt 1) und über 500 ms entprellt — fremd ist jeder Commit, dessen Akteur nicht `backstube` ist: der einer Session ebenso wie eine Antwort oder Freigabe des Menschen per CLI, MCP oder `backe ui`. Eigene Commits wecken nicht, sonst folgte auf jeden Tick, der schreibt, ein zweiter; bringt der Sync eines Ticks fremde Commits mit, folgt höchstens ein weiterer Tick; ein Ereignis der Backstube selbst (Session beendet, Merge-Job fertig); spätestens `tick_s`. `tick_s` ist damit das Sicherheitsnetz für Timeouts, Heartbeats und verlorene Ereignisse, nicht die Reaktionszeit. Ein Phasenabschluss oder eine Freigabe per CLI oder im Tab Loop wirkt so binnen Sekunden.

Je Tick:

1. Sync der Arbeitskopie als `backstube`, einmal je Tick (BK §2.16.2), dann ein **Snapshot** aus ihr: die beauftragten Issues (Semantik von `issue list` je Auftrag, dazu alle Issues mit Assignee aus `slots`, `reviewer` und `triage` und die Issues offener Revert-Jobs, §2.6.5), die Tabellen `orders`, `runs`, `merge_jobs` und `failures`, die laufenden Sessions der Runtimes. Zum Umfang eines Auftrags gehören auch seine erledigten Issues, denn ob er fertig ist (§2.3.3), entscheiden sie mit; die Regeln filtern nach State. Aus dem Snapshot schreibt der Tick die Schicht fort (§2.9.1, §3.36): Hat die Backstube zu tun und ist keine Schicht offen, beginnt eine mit UUID und `started_at`. Jedes offene Issue des Snapshots wird Mitglied der offenen Schicht, falls es noch keins ist; ein Mitglied, das erledigt dasteht, bekommt beim ersten Mal `settled_at`, eines, das wieder offen ist, verliert es (§3.17). Was schon vor der Schicht erledigt war, wird kein Mitglied; ein Mitglied bleibt eines, auch wenn es den Snapshot verlässt. Dazu zählen die Entscheidungen (`type: decision`) in `blocked_by` eines Issues des Snapshots, offen wie beantwortet: Eine Rückfrage, Eskalation oder Split-Freigabe an den Menschen hat keinen Parent und läge bei einem Issue-Auftrag sonst außerhalb des Bereichs; so wird sie Mitglied, solange sie offen ist, und bekommt mit ihrer Antwort `settled_at`, solange das fragende Issue noch auf sie zeigt. Ohne offene Schicht und ohne Arbeit nimmt der Schritt keine Schreibsperre. Die Schicht ist Aufzeichnung, keine Steuerung: Scheitert ihr Fortschreiben oder die Prüfung auf ihr Ende, steht der Fehler im Journal (Regel `recovery`, Aktion `record_shift` bzw. `close_shift`), und der Tick geht weiter. Reconcile und Dispatch sehen die Schicht nicht.
2. **Reconcile.** Eine reine Funktion `(Snapshot, jetzt) → Aktionen`:
   1. **Mensch hat Vorrang:** Ein Issue mit laufender Session, Run auf `running` oder laufendem Merge-Job steht auf `on_hold`, `cancelled` oder `rejected` oder hat `backstube.skip`, sein Assignee ist kein Slot aus `slots` mehr bzw. ein anderer Slot als der, in dem eine Phase mit `role: slot` läuft, oder `backstube.phase` nennt bei `backstube.status: running` eine andere Phase als die des Runs → Session beenden bzw. Job vor dem Veröffentlichen abbrechen (einen Revert-Job, sobald sein Issue weder `done` noch `on_hold` ist, `skip` trägt oder fehlt, §2.6.5). Jeder Run auf `running` eines solchen Issues oder eines Issues, das nicht mehr im Backlog steht, wird `killed`, auch ohne lebende Session; nur einen toten Run einer schon beendeten Phase schließt Punkt 2.2. Kehrt das Issue nach einem so beendeten Run zu einem Slot zurück, startet die Phase neu wie nach Punkt 2.8, ohne einen Fehlversuch zu buchen. Wartet die Session auf eine Rückfrage (`asking`), parkt die Backstube sie aus jedem dieser Gründe, statt sie zu beenden, solange das Issue noch im Backlog steht; ein `resume` des Menschen setzt sie fort (RF §2.4, §2.5). Ein Triage-Run, dessen Bündel keine offene Frage an der Triage mehr hat, endet ebenso (§2.10.3).
   2. **Phase beendet:** `backstube.status` ist `done`, `failed` oder `waiting`, die Session lebt noch → Session beenden. `waiting` an einem Issue, das nicht auf `blocked` steht, ist ein Fehlversuch der Phase: Run `failed`, `attempts + 1`, `backstube.status: failed`. Geschlossen wird so jede Run-Zeile auf `running` einer beendeten Phase: mit lebender Session per `kill`, sonst nur die Zeile. Meldet der Worker `failed`, bucht die Backstube `attempts + 1` genau einmal je gestartetem Run. Eine Session mit offener Rückfrage beendet dieser Punkt nie; sie endet nur mit Antwort oder Parken (RF §2.4).
   3. **Absturz:** `backstube.status: running`, aber keine lebende Session → `attempts + 1`, `status: failed`. Den Neustart erledigt Schritt 3.
   4. **Budget erschöpft:** `status: failed` oder `stalled` mit `attempts ≥ limits.attempts`, eine Rundengrenze erreicht, eine Wiederholung oder Oszillation an einer anstehenden, noch nicht eskalierten Zeile in `failures` erkannt (§2.7.1) → Eskalation nach §2.7.4.
   5. **Entsperrt:** Ein beobachtetes Issue steht in `issue list --unblockable` → `backe issue resume <id>` als `backstube`; war der Blocker eine Eskalation, im selben Batch mit den Zählern nach §2.7.4; hat der Mensch dort `hold` gewählt, geht das Issue statt `resume` auf `on_hold` (§2.7.4). Steht das Issue auf `backstube.status: waiting` (oder auf `asking` ohne lebende Session), entfernt `resume` im selben Batch `backstube.status`, damit Punkt 3.1 die Phase aus `backstube.phase` startet, ohne einen Fehlversuch zu buchen. Wartet dagegen eine lebende Session im Live-Fenster, setzt `resume` `backstube.status: running`, und die Backstube antwortet der Session mit den Antworten, ohne sie zu beenden; ist live nichts mehr zu beantworten, parkt sie die Session sofort (RF §2.4).
   6. **Abschlussreif:** Ein Issue steht auf Phase `close`, alle Sub-Issues sind erledigt → abschließen nach §2.5.5: ohne Proposal-Bezug als `backstube` und ohne Slot, mit Proposal-Bezug über eine `close`-Session in einem freien Slot. Ist ein Teil `cancelled` oder `rejected`, geht das Issue stattdessen auf `on_hold` mit Hinweis auf diesen Teil; nach einem `resume` bewertet die Regel es neu. Ein eigener Claim der Backstube mit inzwischen offenem Teil geht zurück in den Wartezustand (§2.5.5, Punkt 5).
   7. **Timeout:** `status: running` länger als `phase_timeout_min` → Prozessgruppe beenden, `status: stalled`, `attempts + 1`, Meldung `stalled` (§2.3.4). Die Zeit, die der Run im Live-Fenster auf Antworten wartete, zählt nicht mit (`started_at + phase_timeout_min + asked_ms`). Bei `asking` ruht die Frist; stattdessen parkt die Backstube die Session, sobald das Live-Fenster `questions.live_wait_min` abgelaufen ist (RF §2.4).
   8. **Neustart der Backstube** (geht Punkt 3 vor): Ein Run auf `running` stammt von einer früheren Instanz → ein ACP-Agent ist mit ihr geendet, denn sein stdio hing an ihr; verbliebene Prozessgruppen beendet der Reaper. Der Run wird `killed`, die Phase startet neu, ohne `attempts` zu erhöhen, denn der Neustart der Backstube ist kein Fehlversuch der Phase. Ebenso startet ein Run auf `running` ohne Handle neu: Seine Session wurde nie gestartet. Hält die Notbremse den Dispatch für das Issue an (§2.6.5), wartet der Neustart. Ein Run mit offener Rückfrage, dessen Session nicht mehr lebt (frühere Instanz, ohne Handle oder Prozess geendet), geht stattdessen ohne Fehlversuch auf `parked`, das Issue auf `waiting`; nach der Antwort setzt Punkt 3.1 die Session fort (RF §2.5).
   9. **Merge-Job abgebrochen:** Ein Job steht auf `running` ohne lebenden Ausführungsstrang → zurück auf `pending` (§2.6.3, Wiederaufnahme).
   10. **Veto:** Eine Frage mit `backstube.route` `answered` steht nicht mehr auf `done`, eine mit `invalid` nicht mehr auf `rejected` → Veto buchen (§2.10.3). Die Frage bekommt in diesem Tick keine Triage-Session. Ebenso: Eine gebuchte Veto-Entscheidung (`backstube.vetoed: true`) ist offen, und ihr Arbeits-Issue ist weder erledigt noch auf `on_hold` und wartet nicht auf sie → auf `blocked` mit ihr in `blocked_by`. Im selben Tick plant keine spätere Regel das Arbeits-Issue.
   11. **Ende eines Auftrags:** Ein Auftrag ist fertig oder hängt (§2.3.3) → Abschluss bzw. Auftrag auf `stuck` und Meldung `stuck`, diese nur bei geänderter Menge hängender Issues; hängt ein Auftrag auf `stuck` nicht mehr, geht er auf `active` zurück.
   12. **Rückfrage offen:** Ein Arbeits-Issue wartet auf `blocked` auf Entscheidungen (`type: decision`) mit Assignee `human` → Meldung `question` einmal je neuem Bündel (§2.3.4, §2.10.1). `kv` `ask_seen:<issue>` hält die sortierten IDs der offenen Entscheidungen (§2.10.1), die die letzte Meldung abgedeckt hat; neu ist ein Bündel, sobald die offenen Entscheidungen eine ID außerhalb davon enthalten. Die Meldung geht nur hinaus, wenn unter den neuen Entscheidungen eine ist, die keine Eskalation ist: eine Rückfrage, eine Split-Freigabe (beide mit `backstube.asked_by`) oder eine Proposal-Freigabe (mit `backstube.proposal`, §2.5.7); Eskalationen melden sich als `escalated` (§2.7.4). `ask_seen` wird auch ohne Meldung fortgeschrieben, damit eine Eskalation kein späteres `question` auslöst. Ist das Issue nicht mehr `blocked`, fällt der Schlüssel weg.
   13. **Triage beendet:** Ein Triage-Run auf `running` ohne lebende Session → Run schließen; steht noch eine Frage seines Bündels offen an der Triage, `triage_attempts:<erste Frage> + 1`, nach `limits.attempts` Fehlversuchen die übrigen Fragen an den Menschen (§2.10.3). Ein Bündel ohne offene Frage verliert seinen Zähler. Punkt 2.1 (Bündel ohne offene Frage), 2.7 (Timeout) und 2.8 (frühere Instanz, ohne Handle) gelten für Triage-Runs wie für Phasen; die übrigen Punkte, die Phasen und `backstube.status` betreffen, übergehen sie, denn die Frage hat keine Phase. Ebenso: Eine offene Frage eines Workers (eine Entscheidung mit `backstube.asked_by`, die nicht `backstube` angelegt hat, ohne `backstube.route` und nicht an `human`), deren Arbeits-Issue erledigt ist → `cancelled` mit Begründung; die sonst nicht offen an der Triage steht (Triage aus, andere Identität, von Hand übernommen) → unverändert an den Menschen wie nach den Fehlversuchen. Fragen eines laufenden Triage-Runs warten auf sein Ende.
3. **Dispatch.** Erst fertig machen, dann neu anfangen; die Notbremse (§2.6.5) hält ihn an, für alles oder für die Issues eines Repos:
   1. Issues in Arbeit, deren Phase `done`, `failed` oder `stalled` (die beiden letzten mit Restbudget) ist und die keine Session haben → nächste bzw. dieselbe Phase im selben Slot starten. Ohne `backstube.status` startet dasselbe die Phase aus `backstube.phase` ohne Fehlversuch (Wiedereinstieg nach Punkt 2.5). Ebenso startet sie bei `backstube.status: waiting` an einem Issue in Arbeit ohne Run auf `running` die Phase aus `backstube.phase` ohne Fehlversuch: Der Mensch hat es selbst fortgesetzt. Nennt `backstube.session` dabei einen geparkten Run derselben Phase, nimmt der Start dessen Session wieder auf, statt frisch anzufangen, und fällt mit Grund im Journal auf den frischen Start zurück, wenn das nicht geht (RF §2.5). Hat die nächste Phase `role: reviewer`, übernimmt `bs-review`, sofern frei. Ist die nächste Phase `merge`, wird ein Job in `merge_jobs` eingestellt, `kind = docs` unter den Bedingungen aus §2.5.5, Schritt 2. Vor jedem Start einer Phase mit `fresh_base` ohne früheren Run dieser Phase merged die Backstube den Ziel-Branch in den Issue-Branch (§2.6.1). Steht ein Issue in der Doku-Merge-Schleife (§2.5.5, Schritt 2) auf einer Slot-Phase außer `integrate` und `close`, startet statt der Phase der Hold nach §2.5.5. Hat ein Job mit `conflict` oder `verify_failed` geendet oder steht nach einem Konflikt beim frischen Stand eine Zeile in `failures` ohne Merge-Job an (§2.6.1), und besteht Restbudget, startet `integrate`: Regel 3.1 setzt `feedback` der anstehenden Zeile (§2.7.1), hängt das Feedback-Objekt an und merged den Ziel-Branch in den Issue-Branch (§2.6.4). Hängt `split.json` an einem Issue mit `backstube.status: done`, dessen Phase nicht `merge`, `integrate` oder `close` ist, und ist kein Merge-Job offen, handelt stattdessen der Split darauf (§2.5.5): Manifest prüfen, Freigabe, dann Phase `merge` bzw. Split-Batch.
   2. Freie Slots → `backe next --claim --as <slot>` je aktivem Auftrag in Reihenfolge, gefiltert um `backstube.skip` und um Issues auf Phase `close`; in Aufträgen mit `level: top` Sub-Issues aufgeteilter Issues nach §2.5.5; Workflow, Harness und Skills (§2.5.6) bestimmen, Proposal-Bezug prüfen (§2.5.7), Arbeitsverzeichnis vorbereiten (§2.5.3), Phase aus `backstube.phase` starten. Ein Issue, dessen Workflow `cwd: repo` verlangt, wartet, solange im selben Repo schon eine solche Session läuft. Der Claim der Backstube synct blockierend mit Push, auch unter `sync.mode: manual`, denn »Slot gleich Identität« (§2.2) braucht genau einen Gewinner (BK §2.16.5).
   3. **Merge-Queues:** je Queue ohne laufenden Job den ältesten Job auf `pending` starten, sofern die Queue nicht pausiert ist und der Verify-Semaphor frei ist; eine Rückfrage an den Menschen gibt es dabei nicht (§3.30). Ist das Issue eines Issue- oder Doku-Jobs `done` oder steht es nicht mehr auf der Phase mit `role: backstube` seines Workflows, endet der Job in Schritt 1, ohne zu veröffentlichen (§2.6.3, Wiederaufnahme). Ein laufender Job belegt den Semaphor vom Start bis zum Ende, nicht nur in Schritt 3 (§2.12). Merge-Jobs belegen keinen Slot.
   4. **Sprint-Merge:** Ziel `sprint`, keine offenen Issues des Sprints im Repo mehr → Sprint-Branch in die Queue des `default_ref` stellen, mit `gates.sprint` erst nach der Freigabe.
   5. **Triage:** Die Triage-Identität hat keinen Run auf `running`, und es gibt offene Fragen an sie → Triage-Session für das Bündel mit der ältesten offenen Frage starten (§2.10.3), auch während die fragende Session im Live-Fenster wartet (RF §2.7). Eine Frage, an der in diesem Tick ein Veto gebucht wird, zählt nicht (Punkt 2.10).
4. Aktionen ausführen, jede mit Journal-Eintrag davor und danach; `heartbeat_at` der lebenden Runs fortschreiben. Zuletzt endet die offene Schicht, wenn die Backstube nichts mehr zu tun hat (`ended_at`). Geprüft wird erst nach den Aktionen: Der Tick, der den letzten Auftrag abschließt, ist im Vordergrund auch der letzte der Schleife (§2.3.1), und sein Snapshot kennt das Ende noch nicht. Beide Schritte zur Schicht laufen je in einer Transaktion und schreiben nur, was sich ändert.

Jede Aktion trägt den Stand des Issues, gegen den sie geplant wurde (State, `backstube.status`, `attempts`, `round`, nach den Buchungen früherer Aktionen desselben Ticks). Steht das Issue beim Schreiben anders da, schreibt sie nichts, und der nächste Tick bewertet neu (§3.17). Eine Session startet, sobald `backstube.status: running` und `backstube.session` in der Arbeitskopie stehen: Sie liest und schreibt in derselben, findet ihr Issue also so vor, und ihr Abschluss-Batch (§2.8, Punkt 4) scheitert nicht an der Vorbedingung. Gepusht wird beides mit dem Sync eines späteren Ticks. Bricht der Start vor dem Spawn ab, bleibt der Run ohne Handle auf `running`, und Punkt 2.8 startet die Phase in einem späteren Tick neu, ohne einen Fehlversuch zu buchen. Bleiben so viele Starts derselben Phase in Folge ohne Session, wie `limits.attempts` erlaubt, bucht Punkt 2.8 statt des nächsten Neustarts einen Fehlversuch; ist das Budget erschöpft, eskaliert Punkt 2.4 an den Menschen.

`backe loop plan` führt Schritte 1 und 2 aus und zeigt die Aktionen, ohne sie auszuführen, dazu eine Zeile, solange die Notbremse den Dispatch anhält.

#### 2.9.4 Wiederaufnahme und Reaper

- **Neustart:** Merge-Jobs auf `running` gehen auf `pending` und schließen nur ab, solange ihr Issue auf seiner Merge-Phase steht (§2.6.3, Wiederaufnahme); Runs auf `running` gleicht Punkt 2.8 der Schleife mit der Runtime ab. Danach läuft ein normaler Tick.
- **Datenbank verloren oder beschädigt:** Die Backstube legt sie neu an und rekonstruiert `runs` aus Issues mit Slot-Assignee und laufenden Sessions, `merge_jobs` aus Issues in Phase `merge`. Verloren sind Aufträge, Fingerprints und Journal (§2.3.1); `backstube.round` und `backstube.attempts` im Backlog bleiben, und damit greifen die Rundengrenzen weiter. Bis die Rekonstruktion gelungen ist, steht sie in `kv` als ausstehend (`reconstruct_runs`), und ein späterer Start holt sie nach. Ein rekonstruierter Run trägt die ID aus `backstube.session` und eine Startzeit vor jeder Instanz; so startet Punkt 2.8 der Schleife die Phase neu, ohne einen Fehlversuch zu buchen.
- **Reaper**, beim Start und alle zehn Ticks:
  - Prozessgruppen von ACP-Agents, deren Run beendet ist oder deren Issue keine Phase mehr in Arbeit hat, werden beendet (`SIGTERM`, nach 30 s `SIGKILL`). Gefunden werden sie über den gespeicherten Handle des Runs, nicht über die Sessions der Runtime, die nach einem Neustart keine kennt: bei Runs, die in den letzten 24 Stunden endeten, und bei Runs auf `running` einer früheren Instanz (Punkt 2.8 aus §2.9.3). Ein solcher Handle gilt nur als lebend, solange der Gruppenführer laut `ps` zur Startzeit im Handle passt oder fort ist und die Gruppe noch Mitglieder hat; eine wiederverwendete PID wird so praktisch nie signalisiert. Offen bleiben zwei Fälle: Springt die Uhr um mehr als 10 s, gilt eine echte Gruppe als tot; ist der neue Führer einer wiederverwendeten PID schon beendet, während seine Gruppe weiterlebt, gilt sie als die alte. Arbeitsverzeichnisse eines Issues mit laufendem Run oder lebender Session bleiben stehen. Jeder ACP-Agent startet in einer eigenen Prozessgruppe, damit seine Kindprozesse (Test-Runner, Dev-Server) mit verschwinden.
  - Worktrees unter `<worktrees>` ohne offenes Issue werden nach der Regel aus §2.5.3 abgeräumt; `git worktree prune` folgt. Ein Issue, das die Arbeitskopie von `backstube` nicht kennt, bleibt unberührt. Jeden Branch, den das Abräumen löscht, hält das Journal mit Repo und Commit fest (`branches: [{repo, branch, sha}]`); `git branch <branch> <sha>` stellt ihn wieder her, solange der Commit nicht aufgeräumt ist.
  - Session-Logs (`<BACKE_HOME>/loop/<backlog>/logs/<run>.log`, dort landet der stderr eines ACP-Agents), die älter als 90 Tage sind, fallen weg, wie das Journal.
  - Merge-Worktrees, deren Reset scheitert, werden neu angelegt (§2.6.2).

### 2.10 Rückfragen

Ein Worker fragt mit dem Fragewerkzeug seines Harness (`AskUserQuestion`). Die Backstube nimmt die Frage als ACP-Elicitation an und schreibt sie als Entscheidung ins Backlog (§2.10.2); die Session wartet derweil im Live-Fenster. Mit Triage prüft diese die Frage zuerst (§2.10.3); was sie eskaliert oder was ohne Triage kommt, erfährt der Mensch über die Meldung `question` und beantwortet es per CLI oder im Tab Loop (§2.10.1). Kommt die Antwort im Fenster, geht sie live an die Session; sonst parkt die Backstube die Session und nimmt sie nach der Antwort per `session/resume` wieder auf. Ablauf und Einzelheiten stehen in RF §2.1 bis §2.7. Ohne Fragewerkzeug gehen die Fragen als Batch des Workers ins Backlog, und die Phase startet nach der Antwort neu (§2.10.2).

#### 2.10.1 Antworten im Backlog

Alles, was die Backstube vom Menschen braucht, ist eine Entscheidung an ihn: Rückfragen aus den Phasen, Freigaben von Plan, Plansatz und Sprint (§3.8) und von Proposals im Entwurf (§2.5.7) und Eskalationen (§2.7.4). Sie stehen als Issues im Backlog (§2.10.2), und dort beantwortet der Mensch sie (`questions.via: "backlog"`, §3.31):

Offen ist eine Entscheidung eines Arbeits-Issues, wenn sie in dessen `blocked_by` steht, `type: decision` hat, dem Assignee `human` zugewiesen ist und weder auf `done` noch auf `cancelled` oder `rejected` steht; das umfasst Rückfragen, Freigaben und Eskalationen.

- **Erfahren:** über die Meldung `question`, einmal je neuem Bündel eines Arbeits-Issues (§2.3.4, §2.9.3 Punkt 2.12), über den Tab Loop und `backe loop status`.
- **Antworten:** per CLI (`backe issue decide`), in der Schnellansicht des Tabs Loop oder im Issue-Tab (UI §2.18, §2.9.6), jeweils als `issue.decide`: die Antwort in `answer` und `done` in einem Commit (BK §2.25, RF §2.11.3). Der Mensch schreibt die Entscheidung selbst; `answer.by` nennt ihn. Eine Regel für spätere Fragen ist seine Antwort nicht (§3.7).
- **Optionen:** Jede Entscheidung trägt ihre Optionen mit Folge und Vorschlag in `decision.options` und `decision.recommended` (BK §2.25), damit CLI und UI sie ohne Deutung des Bodys zeigen. Rückfragen schreiben Backstube, Worker bzw. Triage so (§2.10.2, §2.10.3); die Entscheidungen der Backstube haben feste Werte: Plansatz `approve`/`revise`/`cancel` (§2.5.5), Proposal-Freigabe `approve`/`decline` (§2.5.7), Eskalation `continue`/`hold` (§2.7.4). Eine eigene Antwort statt einer Option nehmen nur Rückfragen an (`decision.own: true`); die Entscheidungen der Backstube und das Plan-Gate (§2.5.2) haben kein `decision.own` (RF §2.11.4).
- **Weiter:** Sind alle Entscheidungen eines Arbeits-Issues erledigt, setzt die Backstube es per `resume` fort (§2.9.3, Punkt 2.5). Wartet die fragende Session noch im Live-Fenster, bekommt sie die Antworten und arbeitet im selben Turn weiter; ist sie geparkt, nimmt der nächste Start sie mit den Antworten im Fortsetzungs-Prompt wieder auf (RF §2.4, §2.5). Neu startet die Phase nur ohne Fragewerkzeug, auf dem Rückfallweg und nach Freigaben und Eskalationen (§2.10.2).

Rückfrage-Sessions über Remote Control, in denen der Mensch im Dialog antwortet, sind späterer Ausbau (§4.2).

#### 2.10.2 Rückfragen als Issues

Jede Rückfrage wird ein Issue: je Frage eine Entscheidung (`type: decision`) mit `backstube.asked_by: <id>`, Projekten und Sprints des Arbeits-Issues, mit Triage an die Triage-Identität (§2.10.3), ohne Triage an `human`; das Arbeits-Issue wartet auf `blocked` mit `blocked_by` auf ihnen. `backstube-worker` übersteuert jede Stelle, an der ein Skill den Menschen im Dialog fragen würde, und sammelt, was die Phase gerade blockiert, statt Fragen einzeln zu stellen (§2.8, Punkt 7). Zwei Wege:

1. **Über das Fragewerkzeug** (Harness mit Elicitation, gebaut für Claude Code): Der Worker sichert seinen Zwischenstand, schreibt den Kontext und ruft `AskUserQuestion` auf (RF §2.9). Beim Eingang der Elicitation schreibt die Backstube den Batch selbst, mit dem Key des Slots: Titel, Body und `decision.options` aus dem Formular, `decision.own: true`, `backstube.ask` je Frage und `backstube.status: asking` (RF §2.3). Die Session lebt weiter. Antwortet der Mensch oder die Triage im Live-Fenster, geht die Antwort live an die Session (RF §2.4); sonst parkt die Backstube sie, gibt den Slot frei und nimmt sie nach der Antwort wieder auf (RF §2.5). Scheitert die Wiederaufnahme, startet die Phase wie im zweiten Weg neu.
2. **Ohne Fragewerkzeug** (ein Harness ohne Elicitation): Der Worker schreibt jede Frage im Format der Entscheidungsvorlage aus BK §2.25 (im Body Frage, Auslöser, Kipp-Punkt und Geprüft/Angenommen, in `decision.options` zwei bis drei Optionen mit Folge, `decision.recommended` und `decision.own: true`), committet den Zwischenstand und schreibt einen Batch mit den Fragen und dem Move nach `blocked` samt `backstube.status: waiting`. Die Backstube beendet die Session (§2.9.3, Punkt 2.2) und gibt den Slot frei. Sind alle Fragen erledigt, findet sie das Issue über `--unblockable`, setzt es per `resume` fort und startet dieselbe Phase neu; der Worker liest Zwischenstand und Antworten (§2.8, Punkt 1). Diesen Weg nehmen auf jedem Harness auch Freigaben und Änderungen, die dem Menschen vorbehalten sind (RF §2.9).

Erst als Issue ist eine Frage adressierbar: Sie blockiert ihr Issue und höchstens für das Live-Fenster ihren Slot, zwischen Frage und Mensch lässt sich die Triage schalten, und jeder Harness kann über ACP arbeiten (§3.6).

#### 2.10.3 Triage

Die Triage ist eine eigene Session, die Fragen der Worker entscheidet oder für den Menschen aufbereitet; den Menschen erreicht nur, was sie eskaliert (§2.10.1). Sie ist Default (`triage: "bs-triage"`); mit `triage: null` gehen Fragen direkt an den Menschen (§2.10.2). Fragen, die beim Abschalten oder bei einer neuen Identität noch offen an der alten stehen, gibt die Backstube an den Menschen weiter (§2.9.3, Punkt 2.13). Der Worker urteilt in eigener Sache und entscheidet darum keine offene Frage selbst (RF §2.9, §3.4). Die Triage prüft unabhängig, in einer frischen Session ohne den Verlauf des Workers, mit Lesezugriff auf Branch und Quellen und dem Kontext des Workers aus dem Body jeder Frage, und hat Spielraum, weil jede ihrer Entscheidungen sichtbar bleibt und per Veto zurückgeht. Einzelheiten zu Auslöser, Kontext und Aufbereitung stehen in RF §2.6 und §2.7.

**Ablauf.**

- **Bündel:** Offene Fragen (Entscheidungen mit der Triage-Identität als Assignee, weder `done` noch `cancelled` oder `rejected`) bündelt die Backstube nach `backstube.asked_by`; eine Frage ohne diese Property ist ihr eigenes Bündel. Eine Session bearbeitet ein Bündel, denn die Fragen einer Phase hängen meist zusammen. Eine Frage mit `backstube.route` `answered` oder `invalid` ist nie offen an der Triage, auch wieder geöffnet nicht: Sie gehört dem Veto. Die Fragen eines Bündels stehen nach Anlagedatum, dann nach ID; erste Frage ist die älteste.
- **Start (§2.9.3, Punkt 3.5):** Die Triage-Identität hält höchstens eine Session. Ist sie frei, startet die Session für das Bündel mit der ältesten offenen Frage, also im Tick nach dem Eingang einer Frage, während die fragende Session noch im Live-Fenster wartet (RF §2.7). Arbeitsverzeichnis ist das des fragenden Issues (§2.5.3), sonst ein Scratch-Verzeichnis; die Session liest dort und committet nichts. Start-Prompt: »Backstube triage. Questions `<ids>` asked by `<issue>`, human `<handle>`, sprint `<slug>` (nur unter einem Sprint-Auftrag, dessen Sprint ein Ziel hat). Load the skill `backstube-triage`.« Welcher Sprint gilt, regelt §2.8; maßgeblich ist der Auftrag des fragenden Issues, ohne `backstube.asked_by` der der ersten Frage. Harness ist `triage_harness`, sonst `config.harness`, mit dem Modell aus `harnesses.<name>.model` (§2.3.5, §3.33); steht dieser Harness im Modus `auto`, läuft die Triage-Session trotzdem im Modus `default`, denn ihr Schreibschutz ist die Allowlist ohne schreibende Arten, und im Modus `auto` gäbe es keine Anfrage, die sie ablehnen könnte (§2.11.2); die Notbremse (§2.6.5) hält auch diesen Start an, geprüft am fragenden Issue, ohne `backstube.asked_by` an der ersten Frage. Der Run trägt die erste offene Frage als Issue, Phase `triage` und die Triage-Identität als Slot. Der Prompt nennt die Fragen, die beim Start noch offen sind, und `asked by none` für eine Frage ohne `backstube.asked_by`. Das Arbeitsverzeichnis des fragenden Issues ist das seines jüngsten Runs, solange es steht, im Modus `repo`, dessen Sperrliste schreibendes git verbietet (§2.11.2); so sieht die Triage auch nicht committete Zwischenstände der wartenden Session. Sonst `scratch/<erste Frage>`. Ohne eigenes `allow` des Harness bekommt die Session statt `*` eine Lese-Vorgabe (`read`, `search`, `think`, `fetch`, `execute:git *`, `mcp:*`), eine eigene Liste verliert `edit`, `delete` und `move`: Die Triage arbeitet im Verzeichnis des Workers, der auf ihre Antwort wartet, und schreibt nur über `backe mcp`; `add_dirs` und einen Port-Bereich (§2.12) bekommt sie nicht.
- **Ende (§2.9.3, Punkt 2.13):** Endet die Session, während noch eine Frage des Bündels offen an der Triage steht, ist das ein Fehlversuch des Bündels (`kv` `triage_attempts:<erste Frage>`). Der nächste Tick startet neu; nach `limits.attempts` Fehlversuchen gibt die Backstube die übrigen Fragen unverändert an den Menschen (Assignee `human`, `backstube.route: escalated`, Kommentar mit dem Grund; der Typ bleibt). `phase_timeout_min` gilt wie für eine Phase. Fehlversuche sind auch ein gescheiterter Start und ein Timeout; ein Run einer früheren Instanz oder ohne Handle (§2.9.3, Punkt 2.8) ist keiner und schließt nur. Hat ein Bündel die Grenze erreicht, startet Punkt 3.5 es nicht mehr, und die Abgabe an den Menschen wiederholt sich je Tick, bis sie geschrieben ist; danach fällt der Zähler weg. Beantwortet der Mensch eine Frage selbst, ist sie erledigt; hat das Bündel keine offene Frage mehr, beendet die Backstube die Session (§2.9.3, Punkt 2.1). Der Zähler fällt weg, sobald seine Frage nicht mehr offen an der Triage steht; beantwortet der Mensch die erste Frage, zählt das übrige Bündel unter seiner neuen ersten Frage von vorn.

**Spielraum.** Die Quellen sind die der Vorab-Klärung (§2.10.4); die Session lädt dafür `backstube-clarify` und für ihre Ergebnisse den Skill `backstube-triage`.

| Ergebnis | Wann | Write |
| --- | --- | --- |
| `answered` | Ein Vorschlag ist aus den Quellen begründet, und die Entscheidung lässt sich später umkehren | `issue.decide` als Triage-Identität: `answer.chosen` auf die gewählte Option (eine eigene Antwort in `answer.own`, wo `decision.own` sie erlaubt), Begründung und Belege (Pfad und Abschnitt, Entscheidungs-ID, Sprint-Slug) in `answer.reason`; dazu `backstube.route: answered` |
| `invalid` | Die Frage beruht auf einem Missverständnis oder liegt außerhalb des Issue-Scopes | Kommentar mit Begründung, `backstube.route: invalid`, `rejected`. Der Worker bekommt die Begründung als »Not answered: …« in der Antwort bzw. im Fortsetzungs-Prompt (RF §2.4, §2.5), sonst beim Wiedereinstieg |
| `escalated` | Es gibt keinen begründeten Vorschlag; eine Quelle lässt es ausdrücklich offen (offene Entscheidung eines Proposals oder der Roadmap); bindende Quellen widersprechen sich; Arbeits-Issue und Sprint-Ziel widersprechen sich; die Antwort widerspräche einer Antwort des Menschen zum Arbeits-Issue, erweiterte sie oder änderte den Scope des Issues; oder sie ist schwer umkehrbar: öffentliche APIs, Datenformate und Migrationen, Löschen von Daten, Sicherheit, Lizenzen, Kosten, Dependencies und externe Dienste | Body als aufbereitete Entscheidungsvorlage, die der Mensch ohne Vorwissen beantworten kann (RF §2.6: Frage, Hintergrund, warum zum Menschen, Optionen mit Impact, Empfehlung mit Kipp-Punkt), `decision` präzisiert (`set.decision`: Folge jeder Option, `decision.recommended` mit dem Vorschlag der Triage), Assignee `human`, `backstube.route: escalated`; der Typ bleibt. Den Body schreibt die Session vor dem Batch neu, denn ein Body-Edit im Batch setzt den Hash des alten voraus |

**Begründet** heißt: Der Vorschlag folgt aus einer Quelle (Proposal im Status `spezifiziert`, `in Umsetzung` oder `gebaut`, ADR, Leitplanke, Konvention im Code, Ziel des Arbeits-Issues, Ziel des Sprints aus dem Start-Prompt), und die Begründung nennt sie; »klingt vernünftig« ohne Quelle reicht nicht. **Umkehrbar** heißt: Eine spätere Entscheidung kann es ändern, ohne Daten, Nutzer oder Verträge nach außen zu beschädigen. Produkt-, UX- und Naming-Fragen innerhalb des Projekts sind es in der Regel; Wortlaut und Ton eines Texts, den Nutzer lesen, begründet ein Text im Projekt, der sie schon festlegt. Die strengen Kriterien der Vorab-Klärung, »Vorab entschieden« und »Immer offen« (§2.10.4), binden die »Vorgaben«, die der Worker in der Phase `spec` in eigener Sache sammelt (§2.5.2), nicht die Triage: Sie sucht in denselben Quellen, entscheidet aber nach dieser Tabelle, und Zweifel allein ist kein Grund zu eskalieren. Für den Scope zählt nur die Antwort, die sie gäbe: Hält die begründete Antwort den Scope, beantwortet sie die Frage und nennt, was sie auslässt, als Folgearbeit im Kommentar.

**Sichtbar** bleibt jede Entscheidung der Triage: im Kommentar an der Frage, im Tab Loop unter »Von der Triage entschieden« mit Knopf Veto (UI §2.18) und in `backe loop status`.

**Veto.** Jede Triage-Antwort ist abfragbar (`backe issue list --type decision --state done --prop backstube.route=answered`, ebenso `--state rejected` mit `invalid`). Öffnet der Mensch eine solche Frage wieder (`backe issue reopen`), erkennt die Backstube das im nächsten Tick an der Route, die nicht mehr zum State passt (§2.9.3, Punkt 2.10), und bucht das Veto in einem Batch:

- `backstube.vetoed: true` an der Frage. Die Property bleibt stehen, wenn die Route danach wechselt; damit ist jedes Veto zählbar, ohne Git-History und ohne `state.db`.
- Die Frage geht direkt an den Menschen und nie wieder an die Triage: Assignee `human`, `backstube.route: escalated`. Die verworfene Antwort steht als Kontext im Transition-Kommentar des Reopens (Feld `answer`, RF §2.11.2), ein verworfenes `invalid` im Kommentar der Triage.
- Ist das Arbeits-Issue aus `backstube.asked_by` noch nicht erledigt und nicht vom Menschen zurückgestellt, geht es zurück auf `blocked` mit `blocked_by` auf die Entscheidung; steht es schon auf `blocked`, kommt die Entscheidung zu `blocked_by` hinzu. Läuft dort gerade eine Phase (`backstube.status: running`), steht es danach auf `waiting`. Ist die Session des Issues die, die die vetierte Frage gestellt hat, oder deren Fortsetzung, und lebt sie (auch wartend auf eine weitere Rückfrage), parkt die Backstube sie und setzt sie nach der Antwort des Menschen mit dem Veto im Fortsetzungs-Prompt fort; eine schon geparkte bekommt das Veto ebenso mit (RF §2.7). Sonst beendet Punkt 2.2 eine laufende Session, und der Wiedereinstieg startet die Phase ohne Fehlversuch neu. Steht es auf `on_hold`, bleibt es dort, denn der Hold des Menschen gewinnt; setzt er es fort, solange die Entscheidung offen ist, geht es im nächsten Tick auf `blocked` mit der Entscheidung in `blocked_by` (Punkt 2.10). Ist es schon erledigt (`done`, `cancelled` oder `rejected`), nennt die Entscheidung im Body das Arbeits-Issue als »Nacharbeit nach Veto«: Die Antwort löst dort nichts mehr aus, Nacharbeit braucht ein eigenes Issue. Solange das Arbeits-Issue nicht auf die vetierte Entscheidung wartet (erledigt oder angehalten), steht sie in `attention` als `decision` am Arbeits-Issue, auch außerhalb des Umfangs eines Auftrags (§2.14); eine Meldung nach Punkt 2.12 bekommt sie nicht, denn der Mensch hat sie mit dem Veto selbst geöffnet.
- Passen Route und State beim Schreiben wieder zusammen, weil der Mensch die Frage inzwischen selbst erledigt hat, bucht die Backstube nichts.

**Kennzahlen.** `backe loop stats` (§2.13; noch nicht gebaut, Bedingung in §4.2) zählt sie aus dem Backlog, je Zeitraum nach Anlagedatum der Frage und wahlweise je Projekt:

- **Fragen:** alle Issues mit `backstube.asked_by`, aufgeteilt nach Route und Vetos.
- **Entlastungsquote:** Anteil der Fragen, die ohne den Menschen erledigt sind, also `answered` oder `invalid` ohne `backstube.vetoed`.
- **Veto-Quote:** Anteil der Vetos an allen Fragen, die die Triage selbst erledigt hat (`answered`, `invalid` oder `backstube.vetoed`).
- **Vorab entschieden:** Summe von `backstube.predecided` über die Arbeits-Issues. Diese Fragen wurden nie ein Issue; seit die Vorab-Klärung nur in der Triage läuft (§2.10.4), zählt die Zahl nur noch frühere Läufe.

`triage_targets` in der Config (§2.3) setzt die Zielwerte: `relief_min` für die Entlastungsquote, `veto_max` für die Veto-Quote. Die Vorgaben sind ein Startpunkt, die Werte legt der Mensch fest. `stats` markiert eine verfehlte Zielmarke; das Verhalten der Backstube ändert sich dadurch nicht, denn die Abhilfe sind Regeln in Proposals und ADRs, und die setzt der Mensch.

#### 2.10.4 Vorab-Klärung

Viele Fragen eines Agents hat das Projekt längst beantwortet: in einem Proposal, einer ADR, einer Leitplanke. Die Vorab-Klärung macht daraus eine Antwort mit Beleg, bevor jemand den Menschen fragt. Sie läuft in der Triage (§2.10.3), nicht im Worker: Der urteilte in eigener Sache, und seine Fragen erreichen die Triage ohnehin (RF §2.9, §3.4). Ohne Triage geht jede Frage an den Menschen. Die Triage sucht in den Quellen unten in deren Reihenfolge und entscheidet im Spielraum aus §2.10.3 (begründet und umkehrbar). Im Worker bleiben die »Vorgaben« der Phase `spec`, die er vor dem Brainstorming aus denselben Quellen sammelt (§2.5.2); für sie gelten die strengen Kriterien unten, »Vorab entschieden« und »Immer offen«. Beide nutzen die Regeln aus dem mitgelieferten Skill `backstube-clarify` (§2.14).

**Quellen, in dieser Reihenfolge gesucht:**

1. Proposals mit Status `spezifiziert`, `in Umsetzung` oder `gebaut`; welches für eine Aussage gilt, entscheiden Zuständigkeit und Vorrangregel aus dem Proposal-Index.
2. ADRs mit Status `akzeptiert`, nur in ihrem Geltungsbereich.
3. Ziele, Nicht-Ziele und Leitplanken des Masterplans.
4. Spec und Plan im Branch, Kontextdateien und README, Konventionen im Code.
5. Das Arbeits-Issue samt Kommentaren.
6. Das Ziel des Sprints, den der Start-Prompt nennt (§2.8), geladen per `sprint_get`. Ohne Sprint im Prompt gibt es diese Quelle nicht, gleich welchen Sprints das Issue angehört.

Die Ablage folgt dem Layout des Projekt-Harness (`docs/proposals/` mit Index, `docs/adr/`, `docs/masterplan/`, `ROADMAP.md`); ein Repo mit anderer Ablage nennt sie in seinen Kontextdateien (`CLAUDE.md`, `AGENTS.md`) oder im README, die jede Session im Repo ohnehin lädt. Die Backstube kennt die Ablage nicht und reicht sie nicht weiter: Sie ist Sache des Projekts, nicht der Host-Config. Fehlt ein Harness, bleiben die Quellen 4 bis 6. Die Reihenfolge ist eine Suchreihenfolge, keine Vorrangregel: Widersprechen sich zwei bindende Quellen (1 bis 3), wählt die Vorab-Klärung nicht aus, sie eskaliert. Das Sprint-Ziel nennt die Richtung des Sprints, nicht die Aufgabe: Es begründet einen Vorschlag wie das Ziel des Arbeits-Issues, ist keine bindende Quelle (bindend sind 1 bis 3) und erweitert den Scope des Issues nie; was der Sprint darüber hinaus will, ist Arbeit für ein anderes Issue. Was zwingend aus ihm folgt, ist in der Phase `spec` dennoch eine Vorgabe (§2.5.2). Widersprechen sich Issue und Sprint-Ziel, fragt der Worker, und die Triage eskaliert (§2.10.3).

**Vorab entschieden** ist eine Frage nur, wenn die Antwort zwingend aus einer Quelle folgt und sich belegen lässt: Datei und Abschnitt, ADR-Nummer, Entscheidungs-ID oder, für das Sprint-Ziel, der Sprint-Slug. »Naheliegend« oder »so macht es der Code meistens« reicht nicht. Eine selbst gemeldete Konfidenz des Modells ist als Schwelle schwach; die Regeln hier tragen die Last, die Konfidenz ist höchstens ein zusätzlicher Filter.

**Immer offen, also Rückfrage:**

- Was eine Quelle ausdrücklich offen lässt: offene Entscheidungen eines Proposals, die offenen Entscheidungen der Roadmap, ein Vorschlag mit Kipp-Punkt, der noch nicht entschieden ist.
- Was nur ein Proposal im Status `Pre-Proposal` oder `Entwurf` sagt: Es stützt einen Vorschlag in der Entscheidungsvorlage, keine Antwort.
- Widersprüche zwischen bindenden Quellen, die Zuständigkeit und Vorrangregel nicht auflösen, und jede Antwort, die einer ADR in ihrem Geltungsbereich widerspräche.
- **Pflicht-Eskalation**, unabhängig von den Quellen: Fragen, die den Scope des Issues ändern, einer Antwort des Menschen zum Arbeits-Issue widersprechen oder sie erweitern oder Geschmack ohne Grundlage in Proposal oder ADR verlangen (Produkt, UX, Naming nach außen).
- **Pflicht-Eskalation, wo keine bindende Quelle entscheidet:** öffentliche APIs, Datenformate und Migrationen; Sicherheit, Lizenzen, Kosten, Dependencies und externe Dienste. Legt ein spezifiziertes Proposal oder eine ADR das schon fest, ist die Antwort Umsetzung, keine neue Festlegung.

**Festhalten und widersprechen.** Die Triage hält ihre Antwort mit Beleg in `answer.reason` fest (§2.10.3), der Worker die »Vorgaben« (englisch »Constraints«) am Anfang der Spec, mit Beleg je Punkt; das Review prüft die Belege (§2.5.2). Ein Block »Vorab entschieden« im Ergebnis-Kommentar stammt aus früheren Läufen und gilt wie eine Vorgabe. Einer Triage-Antwort widerspricht der Mensch per Veto (§2.10.3). Wer einer Vorgabe oder Vorab-Entscheidung widerspricht, schreibt das als Kommentar an das Arbeits-Issue; der Widerspruch des Menschen geht der Vorab-Entscheidung vor und gilt ab der nächsten Phase. Soll er über das Issue hinaus gelten, gehört er als Regel in ein Proposal oder eine ADR (§3.7). Ist die Arbeit darauf schon gebaut, findet das Review den Widerspruch: Es prüft »Vorgaben« und Vorab-Entscheidungen auch gegen Widersprüche am Issue, die erst danach entstanden sind (§2.5.2), und ein Widerspruch ist ein Befund wie ein Fehler im Code. Der Rücksprung nach »changes« führt in `build`, das Vorgaben, Spec und Plan im Branch nach dem Widerspruch nachzieht, bevor es weiterbaut. Welche Arbeit betroffen ist, beurteilt so der Agent mit dem Kontext des Issues, nicht der Mensch. Ist das Issue schon gemergt, bleibt `backe loop revert` (§2.6.5). Ein Workflow ohne Review (`task`) nimmt den Widerspruch erst in einem späteren Issue auf.

### 2.11 Harness-Runtime

Schnittstelle je Runtime: `spawn(run, prompt, cwd, add_dirs, env, mcp_servers) → handle`, `alive(handle)`, `kill(handle)`, `link(handle)`.

#### 2.11.1 `remote-control` (späterer Ausbau)

Eine Runtime für Rückfrage-Sessions über Remote Control ist späterer Ausbau (§4.2). Kein Worker nutzt sie; die Backstube startet jede Session über `acp` (§2.11.2).

#### 2.11.2 `acp` (Worker, beliebiger Harness)

Die Backstube ist ACP-Client. Je Run startet sie den Agent-Prozess aus `harnesses.<name>.command` in einer eigenen Prozessgruppe mit stdio als Transport, initialisiert die Verbindung, legt eine Session mit Arbeitsverzeichnis und MCP-Servern an und schickt den Start-Prompt aus §2.8. Beim `initialize` meldet sie für jede Session mit Run außer der Triage die Client-Capability `elicitation: { form: {} }`, damit der Harness sein Fragewerkzeug anbietet (RF §2.2). Setzt der Start eine geparkte Session fort, öffnet sie die gespeicherte Session per `session/resume` (ersatzweise `session/load`) mit denselben Angaben wie `session/new` und schickt statt des Start-Prompts den Fortsetzungs-Prompt; geht das nicht, legt derselbe Prozess eine neue Session an, und das Ereignis `session` nennt den Grund (RF §2.5).

- **Permission-Anfragen** beantwortet die Backstube selbst nach der Allowlist aus `harnesses.<name>.allow` (Tests, Git im Worktree, `backe`). Ein Harness im Modus `auto` stellt keine; dort gilt die Sperrliste als Hook (unten), und die Allowlist entscheidet nur, was trotzdem als Anfrage kommt. Was nicht auf der Liste steht, wird abgelehnt und im Journal vermerkt, nie an den Menschen weitergereicht; scheitert die Phase daran, ist das ein Hinweis für die Allowlist, kein Ping. Genauer: Endet eine Phase mit `failed`, und hat die Allowlist in ihrem Lauf eine Anfrage abgelehnt, weil sie nicht auf der Liste stand (Grund `not_listed`; Denylist und Pfade außerhalb des Arbeitsverzeichnisses zählen nicht), bucht Regel 2.2 keinen Fehlversuch, und nichts eskaliert. Das Issue hängt an der Allowlist, solange die Allowlist, mit der Regel 3.1 die Phase jetzt starten würde, eine dieser Anfragen noch ablehnt; erlaubt sie alle, startet die Phase neu. Das Lesemodell zeigt es als `attention` der Art `allowlist` mit den abgelehnten Kommandos (§2.14), `loop status` und der Tab Loop nennen sie. Eine eigene Meldung gibt es nicht, nur `stuck`, wenn der Auftrag daran hängt (§2.3.3). Die Allowlist ändert der Mensch in `harnesses.<name>.allow` oder über `verify`; die Instanz liest die Config bei ihrem Start. Geantwortet wird stets mit der einmaligen Option der Anfrage (`allow_once` bzw. `reject_once`), nie mit einer dauerhaften; bietet die Anfrage keine an, lautet die Antwort `cancelled` (§3.23).
  - **Format der Allowlist:** Ein Eintrag ist `<kind>` (`read`, `search`, `edit`, `delete`, `move`, `fetch`, `think`), `execute:<muster>` oder `mcp:<server>`. Im Muster passt `*` auf beliebige Zeichen, alles andere gilt wörtlich, und verglichen wird mit dem ganzen Teilkommando. `mcp:<server>` erlaubt jedes Tool dieses Servers, wenn Name und Server-Angabe des Harness übereinstimmen; Claude Code meldet solche Aufrufe unter der `kind` `other`. `*` erlaubt alles, was die Sperrliste durchlässt, und `mcp:<muster>` passt auf den Servernamen. Pfade prüft die Allowlist nicht: Lesen schadet nirgends, und wo eine Session schreibt, regelt der Worker-Vertrag (§2.8). Vor jeder Allowlist gilt die feste Sperrliste, auch im Modus `worktree`, denn der Ziel-Branch wird nie angefasst (§2.8 Punkt 3): Push, Branch-Wechsel, Verschieben und Löschen von Branches und Refs, `git config` (außer lesend), `git worktree` (außer `git worktree list`) sowie `git fetch` und `git pull` mit Refspec. Ebenso gesperrt ist, was der Worktree mit dem Clone und damit mit jeder anderen Session teilt: `git stash` (außer `stash list` und `stash show`), `git remote` (außer `remote`, `remote -v`, `remote show` und `remote get-url`) und `filter-branch` und `filter-repo`, die die Historie aller Branches des Clones umschreiben. Die Sperrliste schützt diesen Vertrag, nicht vor einem Agenten, der sie umgehen will: `git -C`, `--git-dir`, `--work-tree`, `-c`- und `--config-env`-Schlüssel, `GIT_*`-Variablen, `sudo` und git-Subkommandos, die Programme starten, sperrt sie nicht. Im Modus `repo` arbeitet die Session im Clone des Menschen, dort sperrt die Sperrliste zusätzlich jedes git-Subkommando, das Arbeitsbaum, Index, Historie, Branches oder Remote-Stände ändert: `commit`, `add`, `reset`, `restore`, `checkout`, `switch`, `clean`, `stash`, `merge`, `rebase`, `cherry-pick`, `revert`, `am`, `apply`, `rm`, `mv`, `tag`, `worktree`, `pull`, `fetch`, `push` und `branch` außer in listender Form. Ein Kommando wird quote-bewusst an `;`, `&`, `&&`, `|`, `||` und Zeilenumbruch zerlegt (in einfachen Quotes ist alles wörtlich, in doppelten alles außer Substitutionen), und jedes Teilkommando muss die Sperrliste bestehen und auf ein `execute:`-Muster passen; geprüft wird die Normalform mit einzelnen Leerzeichen, ohne Anführungszeichen, ohne führende `VAR=wert` und `env`, bei git ohne globale Optionen vor dem Subkommando. Setzt ein Teilkommando `PATH`, `LD_*` oder `NODE_OPTIONS` oder trägt es eine andere `env`-Option als `-i`, `-u` und `--`, ist es nicht gelistet. Substitutionen (Backtick, `$(`, `<(`, `>(`), `$'` und `$"`, Klammern, geschweifte Klammern und Umleitungen außer `2>&1` und der Ausgabe nach `/dev/null` (`>`, `1>`, `2>`, `&>`) lassen sich nicht verlässlich gegen ein Muster prüfen; eine Liste ohne `*` lehnt sie ab, ebenso offene Anführungszeichen. Die Allowlist ist eine Leitplanke für einen kooperativen Agenten, keine Sandbox: Symlinks und Konstrukte, die der Parser nicht sieht, bleiben ein Restrisiko (optionales Sandboxing, §4.2). Ohne `allow` gilt `*`, in jedem Modus: Die Session darf alles, was die Sperrliste durchlässt; im Modus `repo` sperrt sie zusätzlich jedes schreibende git. Eine eigene Liste fasst ein Mensch, der einen Harness bewusst enger halten will.
- **Rückfragen:** Eine `elicitation/create` zu einem `AskUserQuestion`-Tool-Call wird eine Rückfrage (RF §2.3); jede andere Elicitation, eine zweite gleichzeitige und eine ungültige bekommen sofort `decline`, im Journal als `runtime`-Ereignis `elicitation` mit Grund (RF §2.2). Die Antwort geht als `accept` mit den Feldern des Formulars an die Session (RF §2.4). Geparkt wird per `session/cancel`, danach endet die Prozessgruppe; die zurückgezogene Elicitation bekommt keine Antwort (RF §2.5).
- **Ende des Turns:** Endet der Prompt-Turn, ohne dass der Worker seine Phase abgeschlossen hat (`backstube.status` noch `running`), schickt die Backstube genau einen Folge-Prompt »Schließe die Phase nach dem Vertrag ab oder melde `failed`.« Endet auch dieser ohne Abschluss, gilt die Phase als `failed`. Lässt sich `backstube.status` nach einem Turn nicht aus der Arbeitskopie der Identität lesen, endet die Session ohne Folge-Prompt, und das Journal vermerkt `turn_end` mit `status_unreadable`; über den Run entscheidet der nächste Tick. Ist der Start-Prompt beantwortet, vermerkt das Journal `turn`, außer die Session wird gerade geparkt; darauf zählt die Bremse bei systemischen Harness-Fehlern (§2.6.5). Eine Session, die gerade geparkt wird, bekommt keinen Prompt mehr; ihr Turn endet ohne Bewertung.
- **Fortschritt:** Lebenszeichen einer Session ist allein `alive(handle)`; Updates der Session (`session/update`) zählen nur über `alive`, also insofern der Agent läuft, während er sie schickt. Inhalt und Zeitpunkt der Updates wertet die Backstube nicht aus; einzig den Text seit dem letzten Tool-Call puffert sie, um ihn einer Rückfrage als Kontext mitzugeben (RF §2.3), und das Replay von `session/load` übergeht sie. `heartbeat_at` ist die Tick-Zeit, solange `alive(handle)` wahr ist.
- **Modus und Settings der Session:** Ein Agent kann Settings des Hosts erben, die ohne Rückfrage handeln lassen. Bietet die Session den Modus aus `harnesses.<name>.mode` an und ist er nicht schon aktiv, setzt die Backstube ihn per `session/set_mode`, bevor der Start-Prompt geht; fehlt er im Angebot, vermerkt der Journal-Eintrag der Session das. Angeboten ist ein Modus, wenn er unter `modes.availableModes` steht oder als Wert der Config-Option der Kategorie `mode`; so bietet OpenCode seine Modi an, und `session/set_mode` wirkt dort ebenso (§3.33). `harnesses.<name>.session_meta` geht unverändert als `_meta` an `session/new`; für Claude Code schaltet es Remote Control in Worker-Sessions ab, denn sonst erschiene jeder Worker in der Claude-App des Menschen (§3.23). Fehlt beim bekannten Kommando des Adapters `remoteControlAtStartup: false`, warnt `backe loop doctor`, und `--fix` setzt den Schlüssel nach Bestätigung; ebenso ersetzt `--fix` eine frühere Fassung des bekannten Kommandos durch die aktuelle (§3.23).
- **Sperrliste als Hook:** Ein Harness im Modus `auto` stellt keine Permission-Anfragen, die Allowlist greift dort nicht (§3.32). Für eine Session mit Run auf einem solchen Harness ergänzt die Backstube darum in `_meta.claudeCode.options.settings.hooks` einen PreToolUse-Hook für `Bash`, neben dem, was `session_meta` dort schon trägt: `backe loop guard --backlog <name> --mode <modus> --run <run>` mit dem Kommando der laufenden Backstube. Das Kommando liest die Eingabe des Hooks von stdin (`tool_input.command`), prüft das Shell-Kommando gegen die feste Sperrliste aus dem Format der Allowlist (Zerlegung, Normalform, Sperren je Modus `worktree` oder `repo`; Substitutionen durchsucht es mit) und endet bei einem Treffer mit Exit 2 und dem Grund auf stderr, englisch wie die Prompts (§3.27). Der Agent bekommt das als Fehler des Tool-Calls und nimmt einen anderen Weg; das Journal vermerkt den Treffer als `runtime`-Ereignis `permission` mit `skipped` und dem Grund `denylist` am Run und Issue der Session. Alles, was die Sperrliste nicht nennt, geht ohne Ausgabe durch: Build-Skripte, Umleitungen, Pfade außerhalb des Worktrees, Werkzeuge des Hosts. Der Hook sperrt auch, wenn er nicht prüfen kann: Unlesbare Eingabe oder ein Fehler beim Auflösen des Backlogs endet ebenfalls mit Exit 2, denn jeder andere Exit-Code ließe das Kommando durch. Eine Triage-Session bekommt keinen Hook und läuft nie im Modus `auto` (§2.10.3). Läuft der bekannte Adapter von Claude Code in einem anderen Modus als `auto`, warnt `backe loop doctor` (`loop.mode.<harness>`), und `--fix` setzt `harnesses.<name>.mode` nach Bestätigung.
- **Referenz-Harness** ist Claude Code über seinen ACP-Adapter; was er trägt und unter welchen Feldnamen er Permission-Anfragen stellt, steht in §3.23. Weitere Harnesses stehen in §4.2.

```mermaid
sequenceDiagram
  participant L as backe loop
  participant A as ACP-Agent Claude Code
  participant X as backe mcp als Slot
  L->>A: Prozess in eigener Prozessgruppe starten, initialize
  L->>A: session/new mit cwd und MCP-Servern
  L->>A: session/prompt mit dem Start-Prompt
  loop Arbeit an der Phase
    A-->>L: session/update, nicht ausgewertet
    A->>L: session/request_permission
    L-->>A: Allowlist erlaubt oder lehnt ab
    A->>X: issue_get, batch und weitere Tools
    opt Rückfrage
      A->>L: elicitation/create (AskUserQuestion)
      L-->>A: accept mit den Antworten, sonst Parken (RF §2.4, §2.5)
    end
  end
  A-->>L: Turn endet
  opt backstube.status noch running
    L->>A: ein Folge-Prompt: Phase abschließen oder failed melden
  end
  L->>A: Session und Prozessgruppe beenden
```

#### 2.11.3 Werkzeuge über MCP

Jede Session bekommt `backe mcp` als MCP-Server mit `BACKE_USER=<slot>` bzw. `<reviewer>` (BK §2.19). Damit spricht jeder Harness dieselbe Tür zum Backlog, signiert mit dem Key der Rolle, und der Worker-Vertrag (§2.8) ist unabhängig davon, ob ein Harness eine Shell hat. Projekt-MCP-Server des Repos lädt der Harness aus dessen Konfiguration; über ACP gibt die Backstube sie zusätzlich ausdrücklich mit, wenn `harnesses.<name>.project_mcp` sie aus `.mcp.json` im Arbeitsverzeichnis übernehmen soll. Die Server aus der `.mcp.json` jedes zusätzlichen Verzeichnisses (§2.8 Punkt 6) gibt sie immer so mit, denn die lädt Claude Code dort nicht; nach denen des Arbeitsverzeichnisses und je Name nur der erste. Übernommen werden nur stdio-Einträge (`command`, `args`, `env`), mit `${VAR}` und `${VAR:-default}` darin aus der Env der Backstube expandiert wie bei Claude Code; eine Variable ohne Wert und ohne Default lässt den Start scheitern wie eine kaputte `.mcp.json`; HTTP- und SSE-Einträge bleiben dem Harness. ACP verlangt ein absolutes Kommando: Ein Kommando ohne Pfad löst die Backstube über den `PATH` auf, ein relatives gegen das Arbeitsverzeichnis; ein unauflösbares geht unverändert mit, und der Agent meldet den Fehler. Ein Eintrag namens `backe` wird übergangen, denn der Name gehört `backe mcp`.

Die Backstube selbst ruft den Service-Layer im Prozess auf (§3.3); MCP ist die Tür der Worker.

#### 2.11.4 Voraussetzungen auf dem Host

`backstube-worker`, `backstube-intake`, `backstube-clarify`, `backstube-triage` und die Skills der benutzten Workflows sind für jeden konfigurierten Harness auf User-Ebene installiert (Superpowers als Plugin bzw. in der Fassung des jeweiligen Harness); repo-lokale Skills bringt das Arbeitsverzeichnis mit. Die Sessions laufen lokal, weil ihre `backe`-Writes mit dem privaten Key des Slots signiert werden, der auf dem Host liegt (BK §2.12) und in keinen Cloud-Container gehört.

### 2.12 Ressourcen und Budgets

- **Getrennte Semaphoren:** Sessions belegen Slots (`slots`, typisch zwei bis drei). Merge-Jobs teilen sich `limits.verify_concurrency` (Default 1), unabhängig von der Zahl der Queues; ein laufender Job belegt den Semaphor vom Start bis zum Ende, nicht nur in Schritt 3, denn Fetch und Anwenden kosten Sekunden, und nur so prüft der Planer die Grenze ohne Zustand aus dem Runner. CPU- und speicherhungrige Test-Suites laufen damit nie parallel zueinander, auch wenn mehrere Repos Jobs haben. Die lokalen Tests der Worker in ihren Worktrees zählen nicht dazu: Bei drei Slots in `build` laufen bis zu drei Suites plus ein Verify gleichzeitig. Wer dort Engpässe sieht, senkt die Zahl der Slots; ein gemeinsamer Lock für Worker-Tests steht in §4.2.
- **Port- und Umgebungsisolation:** Jede Session und jeder Merge-Job bekommt Env-Variablen: `BACKE_LOOP=1`, `BACKE_LOOP_ISSUE`, `BACKE_LOOP_PHASE` und `BACKE_LOOP_PORT_BASE`, eine Session dazu `BACKE_LOOP_SLOT` und `BACKE_USER` mit ihrer Identität. Der Merge-Job gehört keinem Slot; die Triage bekommt keinen Port-Bereich, denn sie startet nichts (§2.10.3). Weitere `BACKE_*`-Variablen erbt sie nicht aus der Shell der Backstube; ein gesetztes `BACKE_HOME` bekommt sie absolut. Ein Port-Bereich beginnt bei `ports.base + k · ports.span` und ist `ports.span` Ports breit; `k` zählt ab 0 in dieser Reihenfolge: die Slots aus `slots`, dann der Reviewer, dann die Merge-Worktrees in der Reihenfolge von `repos` der Host-Config (`k = |slots| + 1 + i`, `i` der Index des Repos). Ob Dev-Server und Integrationstests eines Repos diese Variable lesen, entscheidet das Repo; `backe loop doctor` weist auf Repos hin, deren `verify` feste Ports nutzt, sofern es das erkennt: eine Portnummer nach `--port`, `PORT=` oder einem lokalen Host; was ein Skript des Repos intern bindet, sieht es nicht. Container je Worktree sind eine spätere Option (§4.2).
- **Lease lokal:** `heartbeat_at` in `runs` ist die Lease einer Session auf diesem Host. Läuft sie ab, ohne dass `alive(handle)` wahr war, greift die Absturz-Regel (§2.9.3, Punkt 2.3). Eine Lease im Backlog gibt es erst mit mehreren Hosts (§3.5).
- **Zeitbudget:** jede Phase `limits.phase_timeout_min`, jedes Verify `limits.verify_timeout_min`, beide hart. Ein Token- oder Kostenbudget gibt es in der ersten Version nicht (§4.2).

### 2.13 Kommandos

| Kommando | Zweck |
| --- | --- |
| `backe loop start [<sprint> \| <issue>] […]` | Auftrag erteilen: Vorschau, Einrichtung beim ersten Start, dann die Schleife im Vordergrund bis zum Ende aller Aufträge oder Übergabe an die laufende Instanz (§2.3.1) |
| `backe loop stop [<sprint> \| <issue>]` | Auftrag zurückziehen; Laufendes endet regulär |
| `backe loop run` | die Schleife für alle Aufträge, endet nicht von selbst; Betrieb als systemd-User-Unit |
| `backe loop init` | Einrichtung ohne Auftrag (§2.3.2) |
| `backe loop tick` | genau ein Durchlauf, für Tests und Cron; danach wartet er, bis die Sessions und Merge-Jobs dieser Instanz geendet haben, und tickt nur noch, wenn eine von ihnen `limits.phase_timeout_min` erreicht: ohne Dispatch, wie unter der Notbremse (§2.6.5), sodass Regel 2.7 genau diese beendet und keine neue Session startet; so endet er spätestens `phase_timeout_min` nach seinem Durchlauf. Ctrl-C beendet die übrigen. Solange er wartet, hält er die Instanz: Das Cron-Intervall muss länger sein als das Warten, oder Cron startet ihn über `flock` |
| `backe loop plan` | Trockenlauf: die Aktionen des nächsten Ticks samt auslösender Regel, ohne sie auszuführen |
| `backe loop status` | die Schicht in einer Zeile nach der Instanz (UUID, seit wann, bei einer beendeten auch bis wann; ohne Schicht keine Zeile); Aufträge, Slots, Sessions, Harnesses, Phasen, Runden, Links, Queues; an Runs mit offener Rückfrage das Ende des Live-Fensters, an geparkten `parked` (RF §2.10); unter »Braucht dich« je Issue die Entscheidung mit Titel und `backe issue decide <id>`, unter »Von der Triage entschieden« Antwort, fragendes Issue und `backe issue reopen <id>` als Veto; mit `--format json` das Lesemodell aus §2.14 |
| `backe loop stats [--since <dauer>] [-p <projekt>]` | Kennzahlen der Rückfragen aus dem Backlog: vorab entschiedene Fragen, Fragen je Route, Vetos, Entlastungs- und Veto-Quote gegen `triage_targets` (§2.10.3); mit `--format json` dieselben Zahlen. Noch nicht gebaut (Bedingung in §4.2) |
| `backe loop log <id>` | Journal eines Issues: welche Regel welche Aktion ausgelöst hat, mit Ergebnis (§2.9.2) |
| `backe loop queue [--repo <name>]` | Merge-Queues: wartende Jobs, laufender Job mit `baseSha`, letzter Merge; bei einer Pause der Backstube Grund, Log und der Befehl zum Fortsetzen (§2.6.3), ebenso in `backe loop status` |
| `backe loop pause` / `resume [--repo <name>]` | Notbremse für Merge-Queues und Dispatch (§2.6.5); `resume` löscht auch den Grund einer Pause, die die Backstube selbst gesetzt hat (§2.6.3) |
| `backe loop guard --mode <modus> [--run <id>]` | PreToolUse-Hook der Sessions im Modus `auto`: prüft das Shell-Kommando von stdin gegen die feste Sperrliste, Exit 2 bei einem Treffer (§2.11.2); kein Kommando für den Menschen |
| `backe loop revert <id> [--cascade]` | Merge eines Issues über die Queue rückgängig machen und das Issue wieder öffnen |
| `backe loop workflows` | eingebaute und konfigurierte Workflows mit Phasen, Skills, Prozessfragen, Harness und `cwd` |
| `backe loop doctor [--fix]` | **Einrichtung:** Identitäten und Keys, deklarierte Properties, Datenbank und Schema-Version, Harnesses und ihre ACP-Befehle, beim ACP-Adapter von Claude Code `remoteControlAtStartup: false` in `session_meta` und der Modus `auto` (§2.11.2), Skills je Harness samt Fassung (§2.14), Kommando für Meldungen, lokale Pfade der Repos, ihre `local_files`, Kontextdateien, `verify` und Merge-Worktrees, Push-Rechte auf die Ziel-Branches, ausgecheckte Ziel-Branches bei Repos ohne Remote. `--fix` legt fehlende oder kaputte Merge-Worktrees neu an, installiert fehlende Skills, ersetzt abweichende Fassungen, setzt den fehlenden Schlüssel in `session_meta` und den Modus `auto`, die drei letzten nach Bestätigung. **Zustand** (§2.15): Befunde am Stand von `state.db` und Backlog; `--fix` schließt dort, was ohne Instanz nicht mehr laufen kann |
| `backe loop doctor --reset <issue \| sprint> [--discard] [--yes]` | Issues aus der Backstube zurückgeben: `todo`, ohne Rolle als Assignee und ohne Laufzustand; Branch und Worktree bleiben, außer mit `--discard` (§2.15) |
| `backe loop doctor --clear [--discard] [--yes]` | alle Aufträge zurückziehen und jedes Issue zurückgeben, das die Backstube hält (§2.15) |

### 2.14 Einbettung in `backe`

- **Schicht:** Der Code liegt unter `src/loop/`, über `services/` und unter `cli/`. Er nutzt die Use-Cases des Service-Layers und die Git-Bausteine aus `git/`, aber nie `store/` oder `ops/` direkt, damit jeder Write durch dieselben Prüfungen geht wie bei CLI und MCP. Die Befehle unter `backe loop` sind ein dünner Teil des CLI-Adapters. MCP-Tools für den Loop gibt es nicht.
- **Lesemodell:** Ein Modul in `src/loop/` öffnet `state.db` lesend und setzt zusammen mit dem Backlog den Zustand zusammen, den `backe loop status`, `queue` und `log` mit `--format json` ausgeben und den der Tab Loop zeigt (UI §2.18):
  `{instance: {running, host, pid, last_tick}, paused: {all, repos, harness?: {harness, runs}}, shift?: {id, started_at, ended_at?, issues: [{id, seen_at, settled_at?}]}, shifts: [{id, started_at, ended_at?, issues, orders: [id]}], orders: [{id, kind, ref, state, open, done, issues: [id]}], workflows: {<name>: [phase]}, integrate_targets: {<name>: phase}, integrate_returns: {<id>: phase}, issue_workflows: {<id>: <name>}, limits: {review_rounds, integrate_rounds}, scope: [id], slots: [{handle, role, issue?, phase?, run?}], runs: [{id, issue, phase, slot, harness, status, started_at, heartbeat_at, ended_at?, asking_until?, resumed_from?}], merges: [{id, issue, kind, repo, target, status, step?, started_at?, new_sha?, created_at, updated_at}], rounds: [{issue, round, kind, fingerprint, feedback?, merge_job?, created_at}], queues: [{repo, target, paused, paused_reason?: {kind, target, sha, log}, running?: {issue, kind, step, base_sha, started_at, verify_started_at?}, pending: [{id, issue, kind}], last_merge?}], attention: [{issue, kind, reason, decision?, decision_title?, commands?}], triaged: [{id, title, route, chosen?, chosen_title?, own?, asked_by?, created}]}`. `paused.harness` steht nur, solange die Bremse bei systemischen Harness-Fehlern alles angehalten hat (§2.6.5). `runs` und `rounds` umfassen alle Läufe und Runden der Issues in `scope` und der Mitglieder von `shift`, auch beendete; so behält ein erledigtes Mitglied seine Läufe, wenn sein Auftrag längst fertig ist; `merge_job` ist der Merge-Job, dessen gescheiterter Versuch die Runde auslöste (`failures.merge_job_id`), und fehlt bei einem Konflikt beim frischen Stand (§2.6.1); `merges` führt alle Merge-Jobs derselben Issues, auch beendete, nach ID; `step`, `started_at` und `new_sha` fehlen, solange `merge_jobs` sie nicht gesetzt hat (§2.9.1); `asking_until` ist das Ende des Live-Fensters eines Runs mit offener Rückfrage (`asking_since` plus `questions.live_wait_min`, RF §2.4), `resumed_from` der geparkte Run, den ein Run fortsetzt (RF §2.5); `last_merge` ist `{issue, new_sha, updated_at}` des jüngsten gemergten Jobs der Queue mit Commit (ein Job ohne `new_sha` hat nichts gemergt, etwa ein Doku-Job ohne Änderungen, §2.5.5); `step` ist der Schritt aus `merge_jobs` (§2.9.1). `workflows` (Phasennamen je aufgelöstem Workflow, in Reihenfolge) und `limits` kommen aus der Host-Config, damit die UI Stepper und Rundengrenze ohne eigene Config-Kenntnis zeigt; `integrate_targets` nennt je Workflow mit Phase `merge` die Phase, zu der `integrate` führt (die letzte mit `role: reviewer` vor `merge`, ohne eine solche `merge`, §2.6.4), ein Workflow ohne `merge` fehlt; `integrate_returns` nennt je Issue in `scope` und je Mitglied von `shift` die Phase, in die `integrate` nach einem Konflikt beim frischen Stand zurückführt (`kv` `integrate_return:<issue>`, §2.6.1), solange sie ansteht, und gilt für dieses Issue vor `integrate_targets`; `issue_workflows` nennt je Issue in `scope` und je Mitglied von `shift`, das im Backlog steht, den Workflow nach der Auflösung aus §2.3.5 (Issue, Proposal-Bezug, Auftrag mit der kleinsten ID unter den aktiven und hängenden, Host-Config), aus Backlog und `orders` ohne weiteres Lesen; ein Issue, dessen Workflow nicht in `workflows` steht und das die Engine darum anhält, fehlt; `pending` nennt zu jedem wartenden Merge-Job sein Issue und seine Art in Queue-Reihenfolge. `shift` ist die Schicht (§2.9.1): die mit der ID aus `readLoopState`, sonst die offene, sonst die jüngste, mit ihren Mitgliedern nach `seen_at`; `ended_at` und `settled_at` fehlen, solange sie nicht gesetzt sind, und ohne jede Schicht fehlt `shift`. Ein Mitglied, das im Backlog nicht mehr steht, bleibt in `shift.issues`. Eine unbekannte Schicht-ID ist `not_found`. `shifts` listet die 50 neuesten Schichten, neueste zuerst, und ist die gewählte älter, dahinter sie; jede ältere bleibt über ihre ID erreichbar. Bei gleichem `started_at` steht die zuletzt angelegte vorn. `issues` ist die Zahl ihrer Mitglieder, `orders` die IDs der Aufträge, deren Laufzeit die der Schicht schneidet (`created_at` höchstens das Ende der Schicht, `ended_at` mindestens ihr Beginn, offene Enden zählen als unendlich). `scope`, `attention`, `slots` und `queues` bleiben der Ist-Zustand, unabhängig von der gewählten Schicht. Eine `state.db` der Schema-Version 2 hat die Tabellen der Schicht nicht, und das Lesemodell migriert nicht; es liefert dann `shifts: []` ohne `shift`, bis eine Engine die Datei migriert hat. `orders[].issues` ist der Umfang des Auftrags (alle seine Issues, auch erledigte, sortiert), damit die UI einen Auftrag filtern kann, ohne die Zuordnung eines Auftrags zu seinen Issues selbst nachzurechnen. `attention.kind` ist `escalated`, `stalled`, `decision`, `on_hold` oder `allowlist` (§2.11.2); `escalated` steht nur für Eskalationen (§2.7.4), Freigaben von Plansatz und Proposal sind `decision`; bei `allowlist` nennt `attention.commands` die abgelehnten Anfragen. Wartet das Issue auf eine offene Entscheidung aus `blocked_by` (`type: decision`, nicht offen an der Triage, RF §2.11.4), nennt `attention.decision` deren ID und `attention.decision_title` ihren Titel; ebenso steht eine vetierte offene Entscheidung, auf die ihr fragendes Issue nicht wartet, als `decision` an diesem Issue, auch wenn es erledigt ist oder außerhalb von `scope` liegt (§2.10.3). Den Grund eines `on_hold` trägt das Lesemodell nicht: Die Backstube schreibt ihn als Begründung des Wechsels nach `on_hold` (Kommentar mit `to: on_hold`), dort liest ihn die UI. `triaged` ist die Liste »Von der Triage entschieden« (UI §2.18): Fragen der letzten sieben Tage nach Anlagedatum, die die Triage mit `answered` (`done`) oder `invalid` (`rejected`) erledigt hat, ohne `backstube.vetoed`, neueste oben, höchstens zehn; `chosen` ist `answer.chosen` einer beantworteten Frage (bei Mehrfachauswahl die Liste), `chosen_title` der Titel dieser Option aus `decision.options`, wenn er sich vom Schlüssel unterscheidet (bei Mehrfachauswahl die Liste der Titel), `own` ihre eigene Antwort aus `answer.own`, `asked_by` das fragende Arbeits-Issue. Der Kommentar-JSON eines Reopens trägt die alte Antwort als Feld `answer` (RF §2.11.2). Das Journal liefert dasselbe Modul seitenweise (§2.9.2). Was das Schema der Datenbank bedeutet, steht damit an genau einer Stelle; CLI und UI lesen nie selbst SQL.
- **Verlauf eines Issues:** Grundlage sind die Läufe des Issues aus `runs` ohne die der Triage, und seine Merge-Jobs, in einer Zeitfolge (`started_at` bzw. `created_at`, bei Gleichstand nach ID).
  - **Schritt:** eine ununterbrochene Folge von Läufen derselben Phase. Ein Neuversuch nach einem Fehlschlag und die Fortsetzung nach einer Rückfrage gehören zum selben Schritt; ein Build, der mit `waiting` endet, und der Build, der nach der Antwort weitermacht, sind ein Schritt. Aufeinanderfolgende Merge-Jobs sind der Schritt `merge`, jeder Job ein Versuch. Ein Job der Art `revert` (`backe loop revert`) ist ein eigener Schritt `revert` mit dem Ausgang wie bei einem Merge-Job.
  - **Ausgang eines Schritts**, aus seinem letzten Lauf bzw. Job: läuft, Rückfrage offen (`asking`, oder `waiting`/`parked` ohne späteren Lauf an einem offenen Issue), erledigt, gescheitert, hängt, abgebrochen; beim Merge in der Queue, läuft mit Schritt (`3/5 verify`), gemergt, Konflikt, Verify rot, Push abgelehnt. Ein erledigtes Review, auf das ein Rücksprung folgt, ist **zurückgewiesen**; das Urteil steht in keiner Tabelle und ergibt sich aus der Folge. Das gilt für jeden erledigten Schritt vor einem Rücksprung, denn welche Phase ein Review ist, weiß der Verlauf nicht; vor `integrate` und vor einem Revert bleibt ein erledigter Schritt erledigt, denn beide sind kein Urteil eines Reviewers. Eine Rückfrage, auf die ein Schritt einer anderen Phase folgt oder deren Issue erledigt ist, ist abgebrochen.
  - **Durchgang:** Der erste Schritt beginnt Durchgang 1. Ein neuer beginnt mit jedem Rücksprung: einem Schritt, dessen Phase im Workflow nicht hinter der des vorigen Schritts liegt (`review` → `build`), mit jedem `integrate` (§2.6.4) und mit jedem Revert. Die Reihenfolge ist die der Phasen in `workflows`; `merge` ohne Eintrag liegt hinter allen, `close` noch dahinter, jede andere unbekannte Phase vor allen. Der Schritt direkt nach `integrate` oder `close` beginnt nie einen neuen Durchgang, denn beiden folgt der Weg zum Merge: nach `close` der Doku-Job eines aufgeteilten Issues (§2.5.5). Ist der Workflow unbekannt, gibt es genau einen Durchgang.
  - **Ausstehend:** Solange das Issue offen ist, hängen die Phasen des Workflows hinter der aktuellen als ausstehende Schritte am laufenden Durchgang. Hinter `integrate` stehen die Phasen ab seinem Ziel aus: nach einem Konflikt beim frischen Stand die Phase aus `integrate_returns`, sonst die aus `integrate_targets`; fehlt das Ziel, nur `merge`. Hinter `close` steht nichts aus, denn ob ein Doku-Merge folgt, hängt am Proposal-Bezug des Issues; hinter einem Revert ebenso wenig, denn was ihm folgt, lässt sich nicht ableiten; nach `merged` steht nichts aus. Ein Issue ohne Läufe hat einen Durchgang mit den Phasen ab `backstube.phase`, ohne sie ab der ersten; steht es auf `integrate` oder `close`, steht diese Phase selbst aus und dahinter, was nach einem solchen Schritt aussteht. Hat der letzte Schritt geendet (er läuft nicht, fragt nicht, kein Merge-Job wartet oder läuft) und steht `backstube.phase` auf einer anderen bekannten Phase, hat die Session sie beim Abschluss weitergesetzt, nach »changes« auf den Rücksprung: Diese Phase steht als nächster Schritt aus, als folgte sie wirklich, mit denselben Regeln für einen neuen Durchgang, ein zurückgewiesenes Review davor und das, was dahinter aussteht; als laufender Schritt des Issues gilt dann sie (`build`, Durchgang 3, solange der Build auf einen Slot wartet).

  Die Regel ist eine reine Funktion in `src/loop/course.ts` ohne `node:`-Importe, wie `issue-view.ts`; Client und CLI nutzen dieselbe. Das Lesemodell liefert nur die Rohdaten. Der Zähler `backstube.round` bleibt, was er ist: die Grenze der Schleife (`r2/3`, §2.5.2). Der Durchgang zählt aus den Läufen; nach einem verlorenen `state.db` beginnt er darum neu, `round` nicht.
- **Steuerung von außen:** `pause` und `resume` sind eine Funktion des Moduls, die nur den Pause-Zustand in `kv` schreibt (§2.6.5). Die UI ruft sie als Tools `loop_pause` und `loop_resume` auf (UI §2.3.2); weitere Endpunkte für den Loop hat sie nicht.
- **Anhänge** sind eigene Writes vor dem Batch, der auf sie verweist, bei der Backstube wie beim Worker (BK §2.16.6).
- **Identitäten im Prozess:** Jede Operation löst ihren Kontext mit der Rolle auf, als die sie schreibt, wie `--as <handle>` (BK §2.14). Alle Rollen schreiben in die eine Arbeitskopie des Hosts (BK §2.16.1); der Prozess hält keine eigenen Keys, sondern nutzt die `identities` der User-Config.
- **Kosten für alle anderen:** Der Loop ist ein eigener Chunk im Bundle, den nur `backe loop` und `backe ui` laden, die UI für Tab Loop und Live-Sicht (UI §3.11). Andere Befehle starten nicht langsamer, und `node:sqlite` wird nur von diesen beiden geöffnet. Neue Runtime-Abhängigkeiten kommen nur, wo Node keine Bordmittel hat; ACP spricht ein schlanker eigener JSON-RPC-Client über stdio (§3.25), nach BK §2.20 (»klein halten«).
- **Skills im Paket:** `backstube-worker`, `backstube-intake`, `backstube-clarify` (Regeln der Vorab-Klärung, §2.10.4) und `backstube-triage` (Ergebnisse der Triage, §2.10.3) liegen im Paket unter `skills/`. Daneben liegt dort der Skill `backe` (BK §2.19), den der MCP-Server ausliefert; die Skills der Backstube setzen ihn voraus, statt sein Arbeitsmodell zu wiederholen. `backe loop doctor` prüft, ob die installierte Fassung je Harness zur Paketversion passt; `--fix` kopiert sie nur nach ausdrücklicher Bestätigung in das Skill-Verzeichnis des Harness, denn das ist Konfiguration des Menschen.
- **Sprache und Ausgabe:** Texte, JSON-Ausgaben und Exit-Codes folgen den Regeln des CLI (BK §2.18).
- **Reine Hülle unberührt:** `src/loop/` nutzt `node:`-Module und gehört nicht zur Hülle, die das Web-Bundle importiert (BK §2.20).

### 2.15 Zustand prüfen und zurücksetzen

`backe loop doctor` prüft neben der Einrichtung (§2.3.2) den Zustand der Backstube: was in `state.db` und im Backlog steht, ohne dass es weitergeht. Die Schleife heilt sich selbst, sobald sie läuft (§2.9.3, §2.9.4); der Doctor ist für den Fall davor und danach: Der Mensch will sehen, woran ein Lauf hängt, und ihn ohne Handarbeit in SQLite und Backlog aufräumen.

**Befunde.** Ohne Option schreibt der Zustandsteil nichts. Er liest das Lesemodell (§2.14) und meldet je Befund eine Zeile wie die der Einrichtung, mit dem Befehl, der ihn behebt. Ein Befund am Zustand ist eine Warnung, nie ein Fehler: Der Exit-Code hängt weiter nur an der Einrichtung. Ohne `state.db` oder mit einer, die das Lesemodell nicht lesen kann, gibt es eine Zeile `loop.state` und keine weitere.

| Check | Warnung, wenn |
| --- | --- |
| `loop.state.instance` | nie; nennt die laufende Instanz oder den letzten Tick |
| `loop.state.orders` | Aufträge auf `active` oder `stuck` stehen und keine Instanz läuft |
| `loop.state.runs` | Runs auf `running` stehen und keine Instanz läuft: Ihre Sessions sind mit ihr geendet (§2.9.3, Punkt 2.8) |
| `loop.state.merges` | Merge-Jobs auf `running` stehen und keine Instanz läuft |
| `loop.state.shift` | eine Schicht offen ist, obwohl die Backstube nichts mehr zu tun hat (§2.9.1) |
| `loop.state.paused` | die Notbremse greift, für alles, ein Repo oder einen Harness (§2.6.5) |
| `loop.state.held` | eine Rolle ein offenes Issue hält, das in keinem Auftrag auf `active` oder `stuck` liegt |
| `loop.state.issue.<id>` | das Issue unter »Braucht dich« steht (`attention` im Lesemodell); der Hinweis nennt je Art den nächsten Schritt: bei `allowlist` die abgelehnten Anfragen und `harnesses.<name>.allow`, bei `escalated` und `decision` `backe issue decide <id>`, bei `on_hold` und `stalled` `backe issue resume <id>`, und in jedem Fall `--reset <id>` |

**`--fix`** behebt am Zustand nur, was die Schleife beim nächsten Start ebenso täte, und fasst kein Issue im Backlog an. Läuft eine Instanz, lässt es den Zustand in Ruhe. Sonst gehen Runs auf `running` mit Handle auf `killed`, denn ihre Session lebt nicht mehr, und Punkt 2.8 startet die Phase danach wie nach einem Run, den der Mensch überstimmt hat, ohne Fehlversuch; ein Run ohne Handle bleibt stehen, weil Punkt 2.8 ihn nur auf `running` als nie gestartet erkennt. Merge-Jobs auf `running` gehen auf `pending` (§2.6.3, Wiederaufnahme), und eine offene Schicht ohne Arbeit endet. Jeder geschlossene Run steht im Journal (Regel `doctor`, Aktion `close_run`).

**`--reset <ziel>`** gibt Issues an den Menschen zurück. Das Ziel ist ein Issue (dann mit seinen Sub-Issues) oder ein Sprint, aufgelöst wie bei `start` (§2.3.1); passt das Argument auf beides, ist es `ambiguous`, und die volle Issue-ID entscheidet. Zurückgesetzt wird jedes offene Issue des Ziels, das keine Entscheidung ist und Spuren der Backstube trägt: eine Rolle als Assignee, eine der Properties `backstube.phase`, `backstube.status`, `backstube.session`, `backstube.attempts` und `backstube.round`, einen Run auf `running`, `parked` oder `waiting`, einen offenen Merge-Job oder eine Zeile in `failures`. Ein Issue ohne solche Spuren bleibt, wie es ist.

Für diese Issues, in dieser Reihenfolge:

1. **Arbeitsverzeichnis:** Branch `backstube/<id>` und Worktree bleiben stehen; der nächste Auftrag setzt auf dem Branch auf (§2.5.3), die Arbeit geht nicht verloren. Nur mit `--discard` räumt der Reset beides und das Scratch-Verzeichnis ab, und zwar zuerst: Das Journal hält je Issue sofort einen Eintrag (Regel `doctor`, Aktion `discard`) mit jedem gelöschten Branch samt Repo und Commit wie beim Reaper (§2.9.4), damit der Commit auch dann nachzulesen ist, wenn ein späterer Schritt scheitert.
2. **Backlog**, ein Batch für alle Issues, geschrieben als der Mensch, der den Befehl aufruft: Die fünf Properties fallen weg, ein Assignee, der eine Rolle ist, ebenso, und ein Issue auf `in_progress`, `review`, `blocked` oder `on_hold` geht auf `todo` mit dem Reset als Begründung, im strikten Workflow über die Zwischenschritte. Offene Entscheidungen, die eine Rolle angelegt hat (Rückfragen, Eskalationen, Freigaben) und die in seinem `blocked_by` stehen oder es als `backstube.asked_by` nennen, gehen auf `cancelled`. Was der Mensch am Issue eingestellt hat (`backstube.workflow`, `backstube.harness`, `backstube.skip` und die übrigen), bleibt, ebenso `backstube.predecided`.
3. **`state.db`**, eine Transaktion: Runs des Issues auf `running`, `parked` und `waiting` werden `killed`; seine Zeilen in `failures` und seine offenen Merge-Jobs fallen weg, mit ihnen die Schlüssel in `kv`, die an Issue, Run, Job oder Zeile hängen (§2.9.1). Beendete Runs und Merge-Jobs bleiben als Verlauf (§2.14). Das Journal hält je Issue einen Eintrag (Regel `doctor`, Aktion `reset`) mit dem State davor und danach, dem Assignee und den abgebrochenen Entscheidungen.

Die Reihenfolge macht den Reset wiederholbar: Bricht er nach Schritt 1 ab, trägt das Issue seine Spuren noch; bricht er nach Schritt 2 ab, findet ein zweiter Aufruf die Reste in `state.db` und räumt sie ab.

**`--clear`** ist der Reset für alles: Jeder Auftrag auf `active` oder `stuck` geht auf `stopped` wie bei `stop` (§2.3.1), jedes Issue des Backlogs mit Spuren wird zurückgesetzt wie oben, alle übrigen Runs auf `running`, `parked` und `waiting` (etwa die der Triage) werden `killed`, alle übrigen offenen Merge-Jobs fallen weg, und die offene Schicht endet. `state.db` bleibt mit Journal, Schichten und beendeten Läufen bestehen. Die Notbremse fasst `--clear` nicht an; `loop.state.paused` nennt sie.

**Schutz.** `--reset` und `--clear` laufen nur, solange keine Instanz lebt, sonst `conflict` mit dem Hinweis, die Schleife zu beenden; für die Dauer des Schreibens tragen sie sich selbst als Instanz ein (§2.9.1), damit kein `start` dazwischenkommt. Vorher zeigen sie, was geschehen wird: je Issue den Wechsel des States, Assignee, abzubrechende Entscheidungen und Reste in `state.db`, bei `--clear` die Aufträge und die Zahl der übrigen offenen Runs und Merge-Jobs, dazu den Hinweis, ob Branch und Worktree bleiben oder mit `--discard` fallen. Danach fragen sie im Terminal nach; `--yes` überspringt die Frage. Ohne Terminal und mit `--format json`, das wie bei `start` nie fragt, ist `--yes` Pflicht (`usage`). Ist nichts zurückzusetzen, sagt der Befehl das und schreibt nichts. `--reset` und `--clear` schließen einander und `--fix` aus; `--discard` und `--yes` gelten nur mit einem von beiden. Mit `--format json` ist das Ergebnis `{applied, orders: [id], issues: [{id, from, to, assignee?, cancelled: [id], residue: {runs, jobs, failures}, branches?: [{repo, branch, sha}]}]}`; `applied` ist `false`, wenn nichts zurückzusetzen war oder der Mensch Nein gesagt hat, `residue` zählt die Reste in `state.db` vor dem Reset.

## 3. Designentscheidungen

### 3.1 Deterministischer Orchestrator statt Agent

Ob ein Issue bereit ist, steht in `backe next`; ob eine Session lebt, sagt die Runtime; ob eine Phase fertig ist, steht in `backstube.status`. Keine dieser Fragen braucht Urteilsvermögen, also ist der Orchestrator deterministischer Code ohne Sprachmodell. Urteil braucht es in den Phasen selbst und in der Triage, genau dort sitzen die Sessions (ADR-010).

### 3.2 Kein Hermes

Hermes Agent ist keine Runtime der Backstube (ADR-010): Scheduler und Always-on erledigen systemd und eine Schleife, das Gedächtnis der Fabrik ist das Backlog. Sein Messaging-Gateway bleibt ein mögliches Ziel des Kommandos für Meldungen (§2.3.4).

### 3.3 Teil von `backe`: Service-Layer für den Orchestrator, MCP für die Worker

Die Backstube ist der Befehl `backe loop` im Repo und Paket von `backe` und ruft die Use-Cases des Service-Layers direkt auf, so wie CLI, MCP und UI es tun (BK §3.7): dieselben Operationen, Vorbedingungen und signierten Commits, ohne Kindprozess und ohne JSON zu parsen (ADR-010). Befehle wie `backe issue resume` bezeichnen in diesem Proposal die Operation, nicht einen Prozessaufruf.

Die Worker nutzen `backe mcp`, das dieselben Operationen mit demselben JSON liefert (BK §2.19) und in jedem Harness ohne Shell-Freigaben funktioniert. Wer `backe loop` nie aufruft, lädt den Code nie (§2.14).

### 3.4 Eine Session pro Phase

Frischer Kontext je Phase (Superpowers setzt mit `subagent-driven-development` selbst auf frische Subagents), ein Absturz kostet eine Phase, Harness und Modell sind je Phase wählbar, und der Reviewer ist echt unabhängig. Der Preis ist ein Start pro Phase und das Neu-Einlesen des Kontexts. Ihn begrenzen die Artefakte im Branch: Spec und Plan sind genau die Übergabe, für die Superpowers sie ohnehin schreibt. Verworfen: eine Session für den ganzen Lebenszyklus (Kontext läuft voll, ein Absturz kostet alles, Review durch denselben Kontext).

### 3.5 Keine Lease in `backe`, solange es einen Host gibt

Ein abgestürzter Worker hinterlässt ein Issue auf `in_progress`. Auf einem Host erkennt die Backstube das ohne Hilfe von `backe`: Der Assignee ist ein Slot, `runs.heartbeat_at` ist die lokale Lease, und die Runtime weiß, ob die Session lebt (§2.9.3, Punkte 2.3 und 2.8). Eine Lease im Backlog braucht es erst, wenn mehrere Backstuben dasselbe Backlog bedienen und keine die Sessions der anderen sieht. Das ist ein Wunsch an BK für später (§4.2).

### 3.6 Rückfragen sind Issues, das Backlog ist der Antwortkanal

Eine Frage, die nur in einer Session existiert, ist nicht adressierbar: Niemand kann sie abfangen, bündeln oder vorbeantworten. Sie hält ihren Slot, solange der Mensch nicht antwortet, und ein Hänger sieht aus wie ein Mensch, der noch nachdenkt. Deshalb wird jede Rückfrage ein Issue, von Anfang an und für jeden Harness, auch wenn der Worker sie mit dem Fragewerkzeug seines Harness stellt: Die Backstube fängt sie an der Protokollgrenze ab (RF §3.1). Beantwortet wird sie, wo sie steht: im Backlog, per CLI oder im Tab Loop; die Meldung `question` holt den Menschen dazu (§2.10.1). Die Triage (§2.10.3) sitzt davor und entscheidet nur, ob eine Frage den Menschen überhaupt erreicht. Den Dialog, der `brainstorming` dabei verloren ginge, bringt die Fortsetzung derselben Session zurück: Sie wartet eine begrenzte Zeit live und wird danach geparkt statt beendet, sodass ihr Kontext die Antwort überdauert, ohne dass ein Mensch, der nicht antwortet, einen Slot hält (RF §3.2, §3.3). Rückfrage-Sessions über Remote Control auf der Seite des Menschen bleiben späterer Ausbau (§4.2, §3.31). Verworfen: Worker-Sessions interaktiv über Remote Control als erste Ausbaustufe (ein wartender Mensch legt Slots und damit ganze Sprints still, Antworten stünden nur über den Ergebnis-Kommentar im Backlog, und die Fabrik wäre an Claude Code gebunden).

### 3.7 Antworten sind keine Regeln

Invariante: Eine beantwortete Entscheidung gilt für ihre Frage und die Arbeit, die an ihr hängt, nie als Regel für spätere Fragen, gleich ob ein Mensch oder die Triage sie gegeben hat. Was im Projekt gilt, steht in Proposals und ADRs, und aus diesen Quellen beantwortet die Triage Fragen (§2.10.3, §2.10.4). Dort ist eine Regel sichtbar, geht durch ein Review, und die Vorrangregel des Proposal-Index löst Widersprüche; Regeln in beantworteten Issues blieben unsichtbar, und die Triage könnte auf ihren eigenen Antworten aufbauen. Wer entschieden hat, steht trotzdem an jeder Antwort (`answer.by`, RF §3.12): als Nachweis und als Ansatz für das Veto.

### 3.8 Das Plan-Gate ist eine Rückfrage

Kein eigener Freigabe-Mechanismus: Das Gate nutzt denselben Kanal wie jede andere Frage: eine Entscheidung an den Menschen, beantwortet per CLI oder im Tab Loop (§2.10.1). Auch mit Triage geht ein Gate direkt an den Menschen, weil eine Freigabe per Definition seine Sache ist. Dasselbe gilt für die Freigabe eines Plansatzes (`gates.split`).

### 3.9 Aufträge per Befehl, Betriebsparameter in der Host-Config

Was umgesetzt werden soll, ist eine Absicht des Menschen und kommt per Befehl: `backe loop start sprint-a`. Niemand soll sich ein Config-Format merken, um einen Sprint zu starten. Slots, Harnesses, Timeouts, Budgets und Worktree-Pfade sind dagegen Betriebsparameter eines Hosts, nicht Inhalt des Backlogs; die Einrichtung erkennt sie und schreibt sie in die Host-Config, von Hand angefasst wird sie nur für Abweichungen. Die Aufträge liegen in `state.db`, weil sie in der ersten Version nur diesen Host betreffen; im Backlog wären sie für alle sichtbar, und das lohnt sich, sobald es mehr als einen Host gibt (§4.2). Verworfen: eine `watch`-Liste in der Config (eine Datei editieren, um Arbeit zu starten); Aufträge als Feld am Sprint (BK kennt dafür nichts, und ein Issue- oder Projekt-Auftrag hätte keinen Ort).

### 3.10 Workflows und Harnesses in der Host-Config, Auswahl am Issue

Die Auswahl gehört ans Issue, weil der Mensch beim Anlegen am besten weiß, wie viel Zeremonie es braucht. Die Definition gehört in die Host-Config, weil sie Skills und Harnesses nennt, die auf diesem Host installiert sein müssen. Darum sind `backstube.workflow` und `backstube.harness` im Backlog nur Strings (§2.4). Verworfen: Workflow aus Labels oder Projekt ableiten (implizit, und genau die Ausnahmen gehen schief); feste Phasen mit überspringbaren Schritten (jeder neue Workflow würde dann zur Sonderregel im Kern). Der Proposal-Bezug (§2.5.7) ist keine solche Ableitung: Er ist eine ausdrückliche Angabe am Issue, und `superpowers` folgt aus ihr, weil ein Proposal genau die Arbeit mit offenem Design ist, für die der Workflow gebaut ist. Ohne jede Angabe gilt `direct`, denn begründen muss sich die Zeremonie, nicht ihr Fehlen.

### 3.11 Die Session startet im Repo, nicht in der Backstube

Der Kontext eines Projekts liegt im Projekt: Konventionen in den Kontextdateien des Harness, Werkzeuge als repo-lokale Skills und MCP-Server, Leitplanken als Hooks. Startet eine Session woanders und bekommt das Repo nur als Pfad im Prompt, fehlt ihr all das, oder die Backstube müsste es nachbauen. Mit dem richtigen Arbeitsverzeichnis lädt der Harness den Kontext selbst, und ein Repo bestimmt sein Verhalten in der Fabrik mit denselben Dateien wie bei der Arbeit von Hand. Verworfen: Kontext durch die Backstube in den Prompt kopieren (doppelte Pflege, und MCP-Server lassen sich so gar nicht übertragen).

### 3.12 Auto-Merge ist Fundament, kein PR je Issue

Die Backstube soll Sprints und Backlogs umsetzen, nicht Branches abliefern. Ein PR je Issue verlagert die eigentliche Integrationsarbeit auf den Menschen, und zwar in der ungünstigsten Form: Dutzende Branches vom selben alten Stand, Konflikte untereinander, abhängige Issues ohne die Arbeit ihrer Vorgänger. Integration ist deshalb Teil jeder Phase-Folge, die Code ändert. Die menschliche Kontrolle verschiebt sich vom Durchsehen jedes Diffs auf Hebel, die skalieren: deterministisches `verify`, ein unabhängiges Agent-Review und die Freigabe je Sprint (`gates.sprint`). Dazu kommen die Notbremse und `revert`. Verworfen: PR je Issue mit Merge durch den Menschen; PR je Issue mit GitHub-Auto-Merge als Standard (bindet die Fabrik an GitHub und ihre Geschwindigkeit an die CI, bleibt aber als Adapter erhalten, §2.6.5).

### 3.13 Serielle Merge-Queue, Squash, Trunk als Default

- **Seriell:** Jeder Merge wird auf der aktuellen Spitze verifiziert, der Ziel-Branch bleibt nach jedem Schritt grün. Paralleles Verifizieren mehrerer Issues mit Bisektion bei Rot ist schneller, aber komplizierter; es lohnt sich erst, wenn die Queue nachweislich zum Flaschenhals wird (§4.2).
- **Squash:** Ein Commit je Issue mit Trailer `Backe-Issue` macht `revert` und die Zuordnung Code ↔ Issue trivial. Wer die einzelnen Commits braucht, stellt `merge.strategy` um.
- **Trunk als Default:** Abhängige Issues sehen die Arbeit ihrer Vorgänger sofort, und es gibt keinen zweiten, großen Merge am Sprint-Ende. Der Sprint-Branch ist die Option für alle, die eine Freigabe pro Sprint wollen, bevor etwas den Hauptzweig erreicht.
- **Compare-and-Swap statt Lock:** Push ohne Force bzw. `update-ref` mit erwartetem Altwert machen den Ziel-Branch selbst zum Lock. Ein Mensch, der zwischendurch pusht, wird nie überschrieben, und mehrere Hosts brauchen später keinen zusätzlichen Mechanismus (§4.2).

### 3.14 Eigene Engine auf SQLite statt Temporal oder Restate

Der Ausführungszustand liegt in einer eingebetteten SQLite-Datenbank über `node:sqlite`, ohne neue Abhängigkeit und ohne eigenen Betrieb. Statt eine Workflow-Historie deterministisch nachzuspielen, gleicht die Backstube bei jedem Tick den Zustand ab (level-triggered statt edge-triggered); das ist einfacher zu testen und verträgt Eingriffe von Menschen zwischen zwei Ticks (ADR-011).

### 3.15 ACP als Harness-Schnittstelle

Die Backstube spricht mit jedem Harness über ACP: Session mit Arbeitsverzeichnis und MCP-Servern anlegen, Prompt schicken, Lebenszeichen empfangen, Permissions beantworten, abbrechen. Sie bleibt damit an ein Protokoll gebunden statt an ein Produkt, und Modell und Harness sind je Phase wählbar (ADR-012).

### 3.16 Eigener Merge-Worktree

Merges im Checkout des Menschen verändern dessen Arbeitsverzeichnis; Merges im Worktree des Issues vermischen Integrationsstand und Arbeitsstand und verlieren beim Abräumen ihre Caches. Ein persistenter Merge-Worktree je Repo trennt beides, startet jeden Job mit einem harten Reset und macht den Job dadurch idempotent, und er behält `node_modules` und Build-Caches, damit ein serielles Verify nicht jedes Mal bei null anfängt.

### 3.17 Zwei Zustandsebenen, das Backlog gewinnt

Alles, was ein Mensch sehen, ändern oder später nachvollziehen soll, steht im Backlog; alles, was nur die Ausführung auf diesem Host betrifft, in SQLite. Widersprechen sich beide, gewinnt das Backlog, weil dort Menschen eingreifen (§2.9.3, Punkt 2.1). Zähler, die Grenzen tragen (`round`, `attempts`), stehen deshalb im Backlog und nicht nur in der Datenbank: Eine verlorene Datenbank darf Geschichte kosten, aber keine Grenze zurücksetzen (ADR-011).

### 3.18 Prozessfragen folgen der Empfehlung, Designfragen nicht

Bei »Subagents oder inline?« ist die Empfehlung des Skills eine gute Antwort: Der Skill kennt die Abwägung besser als ein Mensch, der nebenbei auf »1« tippt, und ob die Wahl taugte, zeigen Review und Verify. Bei einer Designfrage ist die Empfehlung ein Vorschlag, über den der Mensch entscheiden soll; sie automatisch zu übernehmen hieße, die Spec an das Modell abzugeben. Wo die Grenze verläuft, legt die Deklaration in `choices` fest, nicht das Modell. Eine Designfrage, die eine bindende Quelle beantwortet, ist dagegen keine offene Designfrage; sie fällt in die Vorab-Klärung (§2.10.4). Verworfen: jeder markierten Empfehlung folgen (der Mensch verliert die Spec); Prozessfragen als Freitextregeln im Worker-Vertrag (nicht prüfbar, und die nächste Phase könnte ihre Skills nicht daraus ableiten).

### 3.19 Vorab-Klärung in der Triage, nicht im Worker

Fragen gibt es vom ersten Tag an, und viele davon beantwortet das Projekt-Harness schon. Geprüft wird das in der Triage, einer unabhängigen Session mit eigenem Harness und Modell (§3.33), nicht im Worker: Der urteilte in eigener Sache, und was er so entschied, sah niemand vor dem Review (RF §3.4). Die Regeln liegen im Skill `backstube-clarify`: Belegpflicht und die feste Liste dessen, was immer offen bleibt; der Worker lädt ihn nur noch, um in der Phase `spec` die »Vorgaben« zu sammeln, die das Review prüft. Die Triage hat Spielraum (begründet und umkehrbar statt zwingend belegt), weil ein Mensch, der einen begründeten Vorschlag mit »ok« bestätigt, keine Information hinzufügt, aber eine Runde kostet; was sie entscheidet, bleibt sichtbar und geht per Veto zurück. Default ist sie, weil schon eine einzige `spec`-Session mehrere Fragen stellt; ohne Triage geht jede Frage zum Menschen, das ist der Preis des Abschaltens. Verworfen: Vorab-Klärung im Worker und in der Triage (dieselbe Abwägung zweimal, die erste unscharf, RF §3.4); Selbstprüfung ohne Beleg (der Agent gibt sich grünes Licht, und niemand kann es prüfen); eine eigene Klärungs-Phase vor `spec` (eine Session mehr je Issue).

### 3.20 Ende eines Auftrags im Orchestrator

Ob ein Auftrag fertig ist, steht im Backlog: Kein Issue ist mehr offen, und `done` heißt gemergt. Das ist eine Abfrage, kein Urteil, also prüft es die Reconcile-Funktion. Die Backstube schließt den Sprint selbst, weil der Auftrag »setze ihn um« genau das meint; `--no-close` lässt ihn offen. »Hängt« wird gemeldet, weil ein stiller Stillstand der teuerste Zustand einer Fabrik ist: Er kostet nichts, bis jemand merkt, dass seit gestern nichts passiert ist. Verworfen: das Ende dem Menschen überlassen, der `backe sprint show` liest (er erfährt es nicht, und das Hängen schon gar nicht).

### 3.21 Proposal-Bezug als Property, Nachpflege im Branch

Ein Verweis auf ein Proposal im Text des Issues ist für die Vorab-Klärung eine Quelle, für den Orchestrator unsichtbar. Erst als Property lässt sich vor dem Start prüfen, ob das Proposal umsetzbar ist, und erst damit folgt der Workflow aus einer Angabe statt aus einer Vermutung. Die Nachpflege der Docs läuft im selben Branch wie der Code, damit das Review sie sieht und kein Stand entsteht, in dem der Code gebaut ist und das Proposal noch Soll. Verworfen: Nachpflege als eigener Auftrag nach dem Sprint (bleibt liegen); Nachpflege nur in `close` (die Zwischenstände eines Plansatzes stünden im Ziel-Branch, ohne dass das Proposal sie beschreibt).

### 3.23 Claude Code über ACP

Claude Code läuft als Worker über den ACP-Adapter `@agentclientprotocol/claude-agent-acp`, geprüft mit Version 0.113.0 gegen Claude Code 2.1.332 am 2026-11-29 (Skript `scripts/loop-probes/acp-claude.ts`). Die Version steht fest im Kommando, damit ein neues Release erst nach erneuter Prüfung greift. Es trägt alles, was §2.11.2 braucht: `initialize` mit `protocolVersion: 1` und der Capability `sessionCapabilities.additionalDirectories`; `session/new` mit `cwd` und stdio-MCP-Servern; `CLAUDE.md` und repo-lokale Skills aus dem Arbeitsverzeichnis werden geladen; ein MCP-Server aus `session/new` wird aufgerufen; jeder Turn endet mit `stopReason` `end_turn`; der Agent stellt außer Permission-Anfragen keine Requests an den Client. Damit bleibt Claude Code bei der Runtime `acp`, der Kipp-Punkt zu `claude -p` entfällt. Ein SDK braucht der Client nicht, JSON-RPC über NDJSON reicht.

Die Session erbt den Permission-Modus und `remoteControlAtStartup` aus den Settings des Hosts; im Modus `auto` stellt sie keine einzige Permission-Anfrage, und mit Remote Control erschiene jeder Worker in der App des Menschen. Den Modus setzt die Backstube per `session/set_mode` (§2.11.2), `auto` mit der Sperrliste als Hook (§3.32); Remote Control schaltet sie über `_meta.claudeCode.options.settings` ab; `permissions.defaultMode` an derselben Stelle wirkt nicht. Weil die Session die User-Settings des Hosts lädt, kommen auch die User-Skills unter `~/.claude/skills` aus dieser Quelle, und die Einrichtung setzt dorthin `skills_dir` (§2.3.5). Geprüft am 2026-12-01 (Skript `scripts/loop-probes/host-tools.ts`): Die Session sieht die User-Skills, die Skills aus Plugins und die MCP-Server aus dem User-Scope; MCP-Server aus Plugins lädt sie nicht, wer einen braucht, trägt ihn im User-Scope ein (`claude mcp add -s user`).

`npx` vererbt `npm_config_package` an den gestarteten Adapter und damit an jeden MCP-Server der Session. Ein MCP-Server, der selbst über `npx -y <paket>` startet, hält sein Paket dann für ein Kommando, scheitert mit Exit 127 und fehlt in der Session; das trifft User- wie Projekt-Server (geprüft am 2026-12-01). Das Kommando setzt die Variable deshalb vor dem Adapter zurück: `npx --yes --package @agentclientprotocol/claude-agent-acp@0.113.0 -- env -u npm_config_package claude-agent-acp`. Die frühere Fassung ohne `env -u` erkennt `backe loop doctor` und ersetzt sie mit `--fix` (§2.11.2). Im Modus `default` fragt Claude Code bei schreibenden und ausführenden Tool-Calls und bei MCP-Tools, nicht bei rein lesenden Shell-Kommandos wie `ls`. Die Felder einer Anfrage (`toolCall`):

- Shell: `kind: "execute"`, `name: "Bash"`, das Kommando in `rawInput.command`, betroffene Pfade in `locations[].path`.
- Datei schreiben: `kind: "edit"`, `name: "Write"` bzw. `"Edit"`, der Pfad in `rawInput.file_path` und `locations[].path`.
- MCP-Tool: `kind: "other"`, `name: "mcp__<server>__<tool>"`, der Server zusätzlich in `_meta.claudeCode.mcpServer.name`.
- Optionen: `allow-once` (`allow_once`), `allow-with-updates` (`allow_always`), `reject` (`reject_once`).

Die Antwort `reject` ist eine schlichte Ablehnung: Der Tool-Call unterbleibt, und der Turn geht weiter, sodass der Agent einen anderen Weg nehmen oder die Phase als `failed` melden kann. `{"outcome": "cancelled"}` dagegen bricht den Tool-Aufruf ab (»Tool use aborted«); die Backstube antwortet so nur, wenn eine Anfrage keine einmalige Option anbietet (§2.11.2). Quelle ist das Lesen des Adapter-Quelltexts in Version 0.113.0 (`dist/permissions/effects.js`), kein Probe-Lauf: Dort wird `reject` zu einer Ablehnung ohne Unterbrechung, `cancelled` zum Abbruch mit »Tool use aborted«; dass der Turn nach `reject` weitergeht, ist aus der Ablehnung ohne Unterbrechung gefolgert, nicht geprüft.

### 3.24 Vertrauen und MCP-Freigabe in frischen Worktrees

Eine ACP-Session von Claude Code in einem frisch angelegten Worktree startet ohne Vertrauensabfrage und lädt die Projekt-MCP-Server aus dem eingecheckten `.mcp.json` ohne Freigabe, im Modus `auto` wie im Modus `default`; ihre Tool-Calls laufen danach über die gewöhnliche Permission-Anfrage (Skript `scripts/loop-probes/trust.ts`, 2026-11-29). Eine Settings-Datei im Worktree oder eine Freigabe in der Konfiguration des Hosts ist deshalb unnötig, und die Backstube schreibt nichts dergleichen. Ob die Settings des Hosts dieses Laden abschalten können, ist nicht geprüft; wer sich darauf nicht verlassen will, setzt `harnesses.<name>.project_mcp`, dann kommen die Server ausdrücklich über `session/new`, was in jedem Fall trägt.

### 3.25 Eigener JSON-RPC-Client statt ACP-SDK

Die Runtime `acp` spricht ACP über einen schlanken JSON-RPC-2.0-Peer auf NDJSON (`src/loop/runtime/jsonrpc.ts`), weil die Backstube nur eine Handvoll Methoden braucht (§3.23) und jede Runtime-Abhängigkeit nach BK §2.20 klein zu halten ist (ADR-012).

### 3.26 Allowlist mit fester Sperrliste

Vor jeder `allow`-Liste gilt eine feste Sperrliste (von `git` `push`, `checkout`, `switch`, das Umbiegen von Refs und Worktrees, Refspecs in `fetch` und `pull`, Stash, Remotes und Config des Clones, `filter-branch` und `filter-repo`; im Modus `repo` jedes schreibende git), weil eine großzügige Allowlist wie `execute:git *` sonst genau das erlaubte, was der Worker-Vertrag verbietet: den Ziel-Branch und den geteilten Clone anzufassen (§2.8 Punkt 3). Ohne eigene Liste gilt `*`: Eine schmale Vorgabe lehnte gewöhnliche Werkzeuge ab (Pipes, Umleitungen, Pfade außerhalb des Worktrees, fremde MCP-Server), ohne dass ein Mensch sie je freigeben könnte (§2.11.2), und schützte keinen Vertrag, den die Sperrliste nicht schon schützt. Sie sperrt nur, was diesen Vertrag bricht, nicht was ihn umgehen könnte: Sperren gegen Umgehung (`sudo`, `-C`, `-c`-Schlüssel, `GIT_*`-Variablen, Subkommandos, die Programme starten) halten nur einen kooperativen Agenten auf, der sie nie zum Umgehen nutzt, und nehmen ihm gewöhnliche Werkzeuge. Verworfen: die Sperren nur im Skill (ein unkooperativer Agent ignoriert sie).

### 3.27 Folge-Prompt englisch

Der Folge-Prompt ist wie der Start-Prompt fest englisch und unabhängig von der Host-Locale, weil er auf den englischen Skill `backstube-worker` verweist und ein Agent ihn in jeder Sprache des Menschen gleich verstehen soll. Verworfen: Text nach `BACKE_LANG` (zwei Fassungen eines Vertrags, die auseinanderlaufen).

### 3.28 Handle mit Startzeit gegen PID-Wiederverwendung

Ein ACP-Handle ist `acp:<pgid>:<started_ms>`, weil eine nackte PGID nach einem Neustart der Backstube oder des Rechners einem fremden Prozess gehören kann; erst die Startzeit gegen den Boot und gegen die Laufzeit des Gruppenführers in `ps` hält `alive` und `kill` von ihm fern. Verworfen: nur die PGID (ein Reaper-Lauf könnte eine fremde Gruppe beenden).

### 3.29 `default_ref` Pflicht für Worktrees

Ein Worktree zweigt von `<remote>/<default_ref>` ab, und ohne `default_ref` am Repo hält der Dispatch das Issue an, weil der Ziel-Branch sonst geraten wäre (der ausgecheckte Branch des Menschen oder `HEAD` des Remotes) und ein Merge gegen das falsche Ziel liefe. Verworfen: Rückfall auf `origin/HEAD` (hängt am Clone, nicht am Backlog).

### 3.30 Kein Gate vor dem Merge

Mergen ist Aufgabe der Backstube, nicht des Menschen. Kriterium sind grünes Verify auf der aktuellen Spitze des Ziel-Branches und eine saubere Integration; einen Konflikt oder ein rotes Verify löst die Phase `integrate` (§2.6.4), keine Frage an den Menschen. Verworfen: Freigabe je Job und Pfad-Gates (`gates.paths`) – sie verlangten vom Menschen, Diffs zu lesen, die das Review schon geprüft hat.

### 3.31 Rückfragen über das Backlog

Eine interaktive Claude-Code-Session mit Remote Control lässt sich aus einem Skript starten, in einem frischen Worktree aber nicht ohne Handarbeit (Skript `scripts/loop-probes/remote-control.ts`, Claude Code 2.1.332 und tmux 3.8, 2026-11-30). Gestartet in tmux mit `claude --remote-control <name> --session-id <uuid> --settings <datei> --mcp-config <datei> --strict-mcp-config "<prompt>"`:

- In einem frisch angelegten Worktree zeigt Claude Code die Vertrauensabfrage (»Is this a project you created or one you trust?«) und wartet; über ACP tut es das nicht (§3.24). Das Vertrauen erbt ein Verzeichnis von einem übergeordneten: Ein frisches Unterverzeichnis eines schon vertrauten Ordners startet ohne Abfrage.
- Nach der Bestätigung läuft der initiale Prompt ohne Tastendruck, und der MCP-Server aus `--mcp-config` wird aufgerufen.
- Das Pane zeigt `/remote-control is active · Continue here, on your phone, or at https://claude.ai/code/session_<id>`. Die ID folgt nicht aus `--session-id`; einen Link gibt es nur, indem man das Pane liest.
- Die Session erbt den Permission-Modus aus den Settings des Hosts (im Lauf `auto`); eine Allowlist in der Settings-Datei allein schränkt sie nicht ein, dafür bräuchte es `--permission-mode default` (nicht geprüft).
- Die Session erscheint in der Claude-App, eine Push-Benachrichtigung kommt, sobald sie auf den Menschen wartet, und eine Antwort am Handy erreicht die Session.

Damit ist `questions.via: "backlog"` der Default und der einzige gebaute Kanal: Der Mensch erfährt von Rückfragen über die Meldung `question` und antwortet per CLI oder im Tab Loop (§2.10.1); den Dialog der Worker-Session erhält die Fortsetzung derselben Session (RF §3.2, §3.3). Rückfrage-Sessions über Remote Control sind späterer Ausbau (§4.2), weil jeder Weg an der Vertrauensabfrage vorbei entweder einen Handgriff des Menschen braucht oder in seine Claude-Code-Konfiguration schreibt und die erste Version ohne beides auskommt. Für den Ausbau ist der Handgriff gewählt, einmal je Wurzel der Worktrees, denn das Vertrauen erbt jeder Worktree darunter; in die Konfiguration von Claude Code schreibt die Backstube nicht. Verworfen: das Vertrauen per `backe` in die Konfiguration von Claude Code eintragen (fremdes Format, das sich mit jedem Release ändern kann).

### 3.32 Worker im Modus `auto`, Sperrliste als Hook

Claude Code arbeitet als Worker im Modus `auto` und mit den Werkzeugen des Hosts: Browser mit GPU unter Wayland, Blender über MCP, lokale Pipelines wie ComfyUI. Die Projekte, an denen die Backstube arbeitet, brauchen genau diese Werkzeuge, und im Modus `default` scheitert ein Worker an der Allowlist, sobald er sie benutzt: Der Parser lehnt Substitutionen, Umleitungen und Pfade außerhalb des Worktrees ab, jedes Programm des Hosts müsste einzeln gelistet sein, und jede Ablehnung kostet die Phase, ohne dass ein Mensch sie je freigeben könnte (§2.11.2). Die feste Sperrliste (§3.26) bleibt trotzdem deterministisch: Sie kommt als PreToolUse-Hook über `_meta` (§2.11.2), denn sie schützt nicht vor einem Agenten, der um sich schlägt, sondern den Vertrag, dass der Ziel-Branch nur über die Merge-Queue mit `verify` vorankommt (§2.8 Punkt 3), und den Clone, den parallele Sessions teilen. Geprüft mit dem Adapter 0.113.0 am 2026-12-01 (Skript `scripts/loop-probes/host-tools.ts`): Die Session bietet `auto` an und stellt darin keine Permission-Anfrage; ein Hook aus `_meta.claudeCode.options.settings.hooks` läuft im Modus `auto` vor jedem Bash-Aufruf, und Exit 2 verhindert den Aufruf, der Agent sieht den Grund als Fehler. Was `auto` nicht mehr begrenzt, sind Schreibzugriffe außerhalb des Worktrees; eine Grenze dafür wäre erst ein optionales Sandboxing (§4.2). Die Env der Session ist die der Backstube (§2.12): Werkzeuge mit Bildschirm brauchen `backe loop run` in der Desktop-Session des Menschen. Verworfen: Modus `default` mit breiter Allowlist (Ablehnungen durch den Parser bleiben, und jedes neue Werkzeug ist ein Eintrag mehr); Modus `auto` ohne Hook (den Ziel-Branch schützte nur noch der Skill, was §3.26 verwirft).

### 3.33 Eigener Harness für die Triage, OpenCode als erster Kandidat

Die Triage bekommt einen eigenen Harness (`triage_harness`) samt eigenem Modell (`harnesses.<name>.model`), unabhängig vom Harness der Phasen. Sie ist die unabhängige zweite Prüfung (§3.19); ein Modell aus einer anderen Familie als das des Workers teilt dessen blinde Flecken nicht. Sie ist zugleich der risikoärmste Ort für einen zweiten Harness: Sie liest, schreibt nur über `backe mcp`, und ein Fehler endet als Fehlversuch und damit beim Menschen (§2.10.3) oder als Antwort, die per Veto zurückgeht. Ob ein Modell trägt, zeigen Entlastungs- und Veto-Quote (`backe loop stats`, §4.2); zuerst laufen günstige Modelle. Default der Einrichtung ist `openrouter/moonshotai/kimi-k3.1-pro` über OpenCode (§2.3.2): günstig, von einem anderen Anbieter als der Worker, mit Tools und Reasoning; ob es trägt, entscheidet die Messung. Das Modell steht als feste Version in der Config, nicht als Alias wie `~<anbieter>/<familie>-latest`, denn ein Alias wechselt das Modell still, und die Quoten mäßen danach ein anderes. `harnesses.<name>.model` ist das Default-Modell des Harness, das `model` einer Phase überschreibt (§2.3.5); damit wird ein Harness-Eintrag zum Profil aus Harness und Modell, und ein Wechsel des Modells ist eine Zeile.

OpenCode über ACP, geprüft am 2026-12-04 von Hand und am 2026-12-05 mit dem Skript `scripts/loop-probes/acp-opencode.ts` gegen OpenCode 2.4.4 mit `openrouter/moonshotai/kimi-k3.1-pro`:

- **Start und Sitzung:** `opencode acp`; `initialize` mit `protocolVersion: 1`, `session/new` mit `cwd` und stdio-MCP-Servern; Turns enden mit `end_turn`. `AGENTS.md` im Arbeitsverzeichnis wird geladen. Die Skills aus §2.14 lädt die Session aus `~/.claude/skills`, dem Verzeichnis von Claude Code: Das Skill-Tool meldet es als Verzeichnis des Skills, und mit `OPENCODE_DISABLE_CLAUDE_CODE_SKILLS=1` findet sie ihn nicht mehr. Die Einrichtung setzt deshalb `skills_dir` auf `~/.claude/skills`. Das Skill-Tool braucht `skill: allow` in der Permission-Config; ohne nimmt `"*": "deny"` es aus der Session, und das Modell sucht die Skills per Shell, was an der Allowlist scheitert.
- **Modell:** Config-Option `model` der Kategorie `model`, Werte wie `openrouter/<anbieter>/<modell>`; `session/set_config_option` wirkt. Das passt ohne Änderung zur Modellwahl aus §2.5.1. Daneben bietet OpenCode eine Option der Kategorie `thought_level` (`effort`); die Backstube setzt sie nicht, solange niemand sie braucht.
- **Modus:** kein Feld `modes`, sondern eine Config-Option der Kategorie `mode` mit `build` und `plan`; `session/set_mode` mit `plan` wirkt. Die Triage läuft in `plan`.
- **Permissions:** OpenCode erlaubt ohne eigene Config jedes Tool, ohne zu fragen; die Allowlist greift dann nicht. Mit `"ask"` in der Permission-Config von OpenCode kommen Anfragen mit `kind: "execute"`, `rawInput.command` und den Optionen `once` (`allow_once`), `always` (`allow_always`) und `reject` (`reject_once`). Anders als bei Claude Code (§3.23) beendet `reject` den ganzen Turn (`stopReason: cancelled`); `experimental.continue_loop_on_deny` ignoriert 2.4.4. Ein `deny` aus der Config von OpenCode dagegen erreicht das Modell als Fehler des Tool-Calls, und der Turn geht weiter; `edit: deny` nimmt das Schreib-Tool ganz aus der Session. Die Config kommt per `OPENCODE_CONFIG_CONTENT` im Kommando des Harness mit (§2.3.5): alles `deny` außer Lesen, Suchen, Skills, dem Code-Tool und `backe_*`, dazu `bash: ask`, sodass Shell-Kommandos an die Allowlist gehen (§2.11.2). Eine Ablehnung dort kostet den Turn, der Folge-Prompt aus §2.11.2 fängt das einmal auf; für eine Session, die fast nur liest, reicht das. Lesen außerhalb des Arbeitsverzeichnisses sperrt `"*": "deny"` wie die Allowlist: Die Regel `external_directory` fällt darunter, und das Tool meldet »Permission denied: external_directory«, ohne Anfrage. Im Modus `plan` lehnt das Modell schreibende Shell-Kommandos und Datei-Writes schon selbst ab.
- **MCP:** Die Session ruft MCP-Tools über ein Code-Tool `execute` auf (`kind: "other"`, Code wie `tools.backe.project_list()`), ohne Permission-Anfrage; `mcp:<server>` der Allowlist sieht diese Aufrufe nicht. Das Code-Tool ist eine Sandbox ohne `globalThis`, Node-Importe, Shell- und Schreib-Tool, `fetch` unterliegt der Regel `webfetch`. Die Session lädt zusätzlich die MCP-Server aus der globalen Config von OpenCode; die Permission-Config sperrt sie über `"*": "deny"`, und erlaubt sind nur die Tools des Musters `backe_*`.

Verworfen: die Triage als Workflow mit einer einzigen Phase, nur um an deren Felder `harness` und `model` zu kommen (sie hat keinen Lebenszyklus eines Issues); ein Klassifikator, der nur die Route liefert (Belege suchen und Entscheidungsvorlagen schreiben braucht einen Agenten mit Werkzeugen, §2.10.3); OpenCode schon für Phasen, die Code ändern (dort kostete jede Ablehnung der Allowlist den Turn).

### 3.34 Repo des Kontexts als Verknüpfung beim Start, nicht als Default des Auftrags

Wer `backe loop start` in einem Clone aufruft, meint dessen Repo; ein Issue ohne Repo dort anzuhalten, widerspräche dem einen Befehl je Auftrag (§0.2). `start` schreibt das Repo deshalb an das Issue, statt es wie `--workflow` und `--target` am Auftrag zu führen: Das Haupt-Repo bleibt an genau einer Stelle lesbar (§2.5.3, Punkt 1), Split, Merge-Queue und Abschluss brauchen keinen Auftrag dafür, und das Backlog zeigt, wo gearbeitet wurde. Ein Default am Auftrag hinge zudem am Verzeichnis des ersten `start`, während ein Auftrag aus jedem Verzeichnis fortgesetzt und von einem Dienst ohne Verzeichnis abgearbeitet wird. Der Preis: Ein Issue, das nach dem `start` ohne Repo dazukommt, hält an, bis ein weiterer `start` im Clone es verknüpft.

### 3.35 Rotes `verify` prüft erst die Basis

Ein rotes `verify` in der Merge-Queue geht nur dann als Befund an das Issue, wenn `verify` auf dem unveränderten Ziel-Branch grün ist; sonst hält die Backstube das Repo an und meldet es dem Menschen (§2.6.3, »Roter Ziel-Branch«). Ohne diese Prüfung bekam jedes Issue eine `integrate`-Runde für einen Fehler, den es nicht verursacht hat und in seinem Worktree nicht beheben kann: ein Build-Schritt, der in `verify` fehlt, ein kaputter Stand nach einem Push an der Queue vorbei, ein Werkzeug, das dem Host fehlt. Die Runden liefen bis zur Grenze, Issue um Issue, und der Mensch erfuhr nur über Umwege davon. Angehalten wird das Repo, nicht das Issue: Die Queue überspringt angehaltene Issues, das nächste liefe in denselben Fehler, und der Mensch müsste jedes einzeln fortsetzen. Die Prüfung kostet einen zweiten Verify-Lauf nur, wenn die Basis nicht schon als grün bekannt ist; im Regelbetrieb ist sie der Commit, den die Queue selbst zuletzt veröffentlicht hat. Verworfen: `verify` vor jedem Job auf der Basis fahren (verdoppelt jede Laufzeit); das Urteil der `integrate`-Session überlassen (ein Sprachmodell entscheidet dann, was `verify` deterministisch weiß, §2.6.3).

### 3.36 Schicht als Einheit der Historie

Die Historie der Backstube gliedert sich nach Schichten: der Zeitspanne, in der sie durchgehend etwas zu tun hat (§2.9.1). Die Engine führt je Schicht eine Zeile mit UUID in `state.db` und schreibt je Tick fort, welche Issues dazugehören und wann sie fertig wurden (§2.9.3). Das kostet zwei kleine Tabellen und zwei Schritte im Tick und liefert eine UUID, die vollständige Menge der Issues samt Reihenfolge und den Abruf auch nach dem Ende. Die Engine schreibt die Schicht nur; Reconcile und Dispatch lesen sie nie, sie entscheidet also nichts. »Lauf« (`runs`), »Instanz« und »Auftrag« sind schon vergeben, daher der eigene Name. Verworfen: nichts speichern und im Client nur nicht mehr filtern (keine UUID, ein fertiger Auftrag fiele weiter ganz aus dem Bereich, ein aus dem Sprint genommenes Issue verschwände, ein Projekt-Auftrag zöge die erledigten Issues aller Zeiten ins Bild, und für von Hand geschlossene Issues gäbe es keine Fertig-Zeit); eine UUID je Prozess (ein Neustart nach Absturz, Reboot oder Update schnitte die Historie mitten im Sprint durch, und als Dienst liefe eine einzige UUID ewig); eine UUID je Auftrag (Aufträge laufen parallel und teilen sich einen Graphen, und Issues, die eine Rolle ohne Auftrag hält, hätten kein Zuhause).

## 4. Was offen bleibt

### 4.1 Offene Entscheidungen

- **Startwert für `limits.plan_tasks`:** Vorschlag 15 Tasks je Plan. Kipp-Punkt: Build-Sessions erreichen regelmäßig `phase_timeout_min` oder die Grenze ihres Kontexts, bevor ein Plan fertig ist (dann senken), oder Plansätze zerfallen in Teile, die einzeln nichts Vorzeigbares liefern (dann anheben).
- **Modell je Phase und für die Triage** (etwa das stärkste Modell für `spec` und `review`, ein schnelleres für `build`, ein günstiges Modell eines anderen Anbieters für die Triage, §3.33): nur Konfiguration, entschieden wird nach Messung im Betrieb.

### 4.2 Späterer Ausbau

- **Rückfrage-Sessions über Remote Control:** Für ein Arbeits-Issue mit offenen Entscheidungen startet die Backstube eine interaktive Claude-Code-Session mit Remote Control in einer tmux-Session `bs-ask-<id>`, im Worktree des Arbeits-Issues und mit dem Skill `backstube-ask`. Die Session legt dem Menschen die Entscheidungsvorlagen am Handy im Dialog vor, beantwortet Nachfragen aus Spec und Zwischenstand und schreibt als `bs-ask` seine Antwort wörtlich mit Herkunft per `issue.decide` zurück; sie claimt nichts und startet keine Arbeit. `backe loop ask <id>` startet sie von Hand; nach einem Neustart übernimmt die Backstube sie per Session-Name, und der Reaper meldet `bs-ask-*` ohne Run, statt sie zu beenden. Antwortet der Mensch per CLI oder im Tab Loop, endet sie, sobald nichts mehr offen ist. Das Vertrauen holt `backe loop init` mit einem einmaligen Handgriff (§3.31): Es startet `claude` in jeder Wurzel der Worktrees (`worktrees` und jedes abweichende `repos.<name>.worktrees`, §2.3.5), und der Mensch bestätigt die Abfrage; jeder Worktree darunter erbt das Vertrauen. `backe loop doctor` prüft es mit einem Probestart in einem frischen Unterverzeichnis, denn es hängt am Pfad und fällt mit einem Umzug von `BACKE_HOME` weg. Die Session läuft im Permission-Modus des Hosts, etwa `auto`: Sie liest Spec und Zwischenstand und schreibt nur ins Backlog, und der Mensch soll am Handy Entscheidungen treffen, nicht Permissions freigeben. Den Link liest die Backstube aus dem Pane. Mit ihr nimmt `questions.via` den Wert `remote-control` an.
- **Mehrere Hosts:** Die Mechanismen dafür sind schon da. Der Claim gilt erst, wenn sein Push ohne Force gelungen ist (BK §2.16.5); das ist ein verteiltes Compare-and-Swap. Die Merge-Queue veröffentlicht per Push ohne Force (§2.6.3, Schritt 4); ein abgelehnter Push löst auf jedem Host dieselbe Wiederholung aus. Jeder Host behält seine eigene SQLite-Datenbank für die Issues seiner Slots. Es fehlt eine Lease im Backlog, damit ein Host die Issues eines ausgefallenen übernehmen kann: Wunsch an BK, etwa `claimed_at` am Issue, `issue claim --renew` als Heartbeat und eine abgelaufene Lease als claimbar. Dazu je Host eigene Slot-Identitäten und eine Queue je Repo und Ziel-Branch auf genau einem Host. Bedingung: ein zweiter Host im Betrieb.
- **`next` mit `--prop`-Filter** als Wunsch an BK, damit Triage- und Review-Queues ohne Umweg über `issue list` claimbar werden.
- **Integrations-Branch je aufgeteiltem Issue:** Die Teile eines Splits mergen in `backstube/feature/<id>` statt in den Ziel-Branch, und `close` merged diesen Branch über die Queue in den Ziel-Branch, wahlweise mit Freigabe, analog zum Sprint-Branch (§2.6.1). Bedingung: Ein Plansatz hinterlässt im Betrieb einen Zwischenstand, der zwar `verify` besteht, aber nicht in den Hauptzweig gehört.
- **Batch-Merges in der Queue:** mehrere Issues gemeinsam anwenden und verifizieren, bei Rot bisektieren. Bedingung: Issues warten im Mittel länger in der Queue, als ihr Verify dauert.
- **Weitere Harnesses über ACP** (etwa Codex CLI, Gemini CLI, OpenCode). Je Harness zu prüfen: Start per ACP, Kontextdateien (`harnesses.<name>.context`, §2.5.3), Skills im `SKILL.md`-Format, Permission-Anfragen, Verhalten in einem nicht vertrauten Verzeichnis. Lädt ein Harness keine Skills in diesem Format, bekommt er den Worker-Vertrag als Datei im Start-Prompt. Erst damit lassen sich Build und Review auf verschiedene Harnesses verteilen. OpenCode ist für die Triage geprüft (§3.33); für Phasen, die Code ändern, fehlt dort eine Ablehnung, nach der der Turn weitergeht.
- **Kosten je Issue**, optional: Token-Zählung je Phase in SQLite und als Property `backstube.tokens` am Issue, dazu ein Budget `limits.tokens_per_issue`, dessen Überschreitung wie eine erschöpfte Rundengrenze eskaliert (§2.7.4). Gilt nur für Runtimes, die Verbrauch zuverlässig melden; das ist für ACP ungeprüft.
- **Strategie `rebase`:** die Commits des Issues einzeln auf `baseSha` statt eines Squash. Dafür setzt `integrate` den Issue-Branch auf den Ziel-Branch um, statt den Ziel-Branch hineinzumergen (§2.6.4, Punkt 1); sonst verwirft das Rebase in der Queue den Merge-Commit der Konfliktlösung, und derselbe Konflikt kehrt als Wiederholung zurück. Bis dahin weist das Laden der Config `merge.strategy: rebase` mit `validation` ab. Bedingung: Ein Repo braucht die einzelnen Commits eines Issues im Ziel-Branch ohne Merge-Commit.
- **CI als Verify** über Status-Checks des Code-Hosts, zusätzlich zu oder statt der lokalen `verify`-Kommandos.
- **Optionales Sandboxing:** Agents laufen als lokale Prozesse im Worktree, begrenzt durch Allowlist bzw. Sperrliste und eigene Prozessgruppe; eine Sandbox gibt es nicht. Ausbau als Option: Container mit begrenztem Netz- und Dateisystemzugriff. Hürde ist der private Key des Slots, den `backe mcp` zum Signieren braucht; Kandidat: `backe mcp` auf dem Host, der Agent im Container spricht ihn über einen weitergereichten Socket an.
- **Container je Worktree** für Integrationstests mit Diensten (siehe optionales Sandboxing).
- **Gemeinsamer Lock für schwere Tests:** `backe loop lock <name> -- <kommando>` führt ein Kommando unter einem host-weiten Semaphor aus, den auch die Verify-Läufe der Merge-Queue nutzen. Repos, die das wollen, rufen ihn in ihren Test-Skripten auf, wenn `BACKE_LOOP=1` gesetzt ist. Bedingung: Worker-Tests und Merge-Verify verdrängen sich im Betrieb, obwohl die Zahl der Slots schon gesenkt ist.
- Aufträge ins Backlog, sobald es mehr als einen Host gibt (§3.9).
- **`backe loop stats`** (§2.10.3, §2.13). Bedingung: Die Triage läuft im Betrieb, und der Mensch will ihre Entlastung messen. Sie trägt, wenn `stats --since 14d` beide Zielwerte aus `triage_targets` erreicht.
- **Ziel `sprint` mit `gates.sprint`** (§2.6.1). Bedingung: Ein Zwischenstand, der `verify` besteht, gehört trotzdem nicht in den Hauptzweig.
- **`merge.via: github-pr`** (§2.6.5). Bedingung: Ein Repo verbietet Pushes auf den Ziel-Branch.
- **Regelvorschläge der Triage:** Beantwortet der Mensch eskalierte Fragen derselben Art wiederholt gleich, schlägt die Triage eine Konvention für Kontextdatei oder Proposal des Repos vor, als Entscheidung (`type: decision`) an den Menschen; übernommen wird sie nur mit seiner Antwort (§3.7). Bedingung: Unter den eskalierten Fragen eines Monats beantwortet der Mensch mindestens drei sinngleich.

## 5. Tests

- **Reconcile tabellengetrieben:** jede Regel aus §2.9.3 als Fall `Snapshot → Aktionen`, inklusive Neustart der Backstube mitten in jeder Phase, Widerspruch zwischen Backlog und Datenbank und `workflow.strict` mit `task` und `close`.
- **Aufträge tabellengetrieben:** Ziel aus Sprint, Issue, Projekt und Kontext, mehrdeutiges Argument, Vorschau mit jedem Hindernis, `stop` mit laufender Phase, `start` mit und ohne laufende Instanz, Vordergrund endet nach dem letzten Auftrag; Ende eines Auftrags: fertig mit Sub-Issues und Rückfragen im Sprint, mit `cancelled`, mit Ziel `sprint` und mit `--no-close`, hängt mit jedem Grund, `stuck` nur bei geänderter Menge; Einrichtung mit erkanntem und nicht erkanntem `verify`.
- **Proposal-Bezug tabellengetrieben:** jeder Status im Kopf des Proposals, fehlende Datei, unlesbarer Status, Prüfung nur beim ersten Start eines Issues, Vererbung beim Split, `close` mit und ohne Bezug.
- **Meldungen:** Ein Kommando mit Exit-Code ungleich 0 oder mit Timeout hält die Schleife nicht auf; `question` geht einmal je neuem Bündel hinaus, nicht bei jedem Tick.
- **Workflows und Arbeitsverzeichnis tabellengetrieben:** Auflösung von Workflow (Issue, Proposal-Bezug, Auftrag, global), Harness (Issue, Phase, global), Harness der Triage (`triage_harness`, global), Modell (Phase, Harness, Default des Harness, auch nach `backstube.harness` am Issue) und Phase, Rücksprung bei »changes«, Wechsel des Workflows, `intake` mit allen drei Ergebnissen; Prozessfragen (Wert am Issue, `recommended` mit und ohne Empfehlung, `fixed`, `ask`, unbekannter Wert), Skills aus `skills_from` samt Default und Vererbung beim Split; Auflösung von Haupt-Repo, Modus, `backstube.dir`, `local_files` und `add_dirs`, inklusive fehlender lokaler Pfade und `repo: none`.
- **Split tabellengetrieben:** Prüfung des Manifests (doppelte Keys, unbekannte Abhängigkeit, Zyklus, fehlender Plan, zu viele Teile, genau ein Teil), Kette als Default bei Plansätzen, Freigabe per `gates.split` mit allen drei Antworten, Batch für Teile und Parent, `close` mit allen Teilen `done` und mit einem Teil `cancelled`, Dispatch in Aufträgen mit `level: top`.
- **Kennzahlen der Rückfragen tabellengetrieben**, sobald `backe loop stats` gebaut ist (§4.2): Summe von `backstube.predecided`, Fragen mit jeder Route, Veto nach `answered` und nach `invalid`, ein Veto, dessen Frage danach eine neue Route bekommt, Fragen ohne Triage, Zeitraum und Projektfilter, Zielwerte erreicht und verfehlt.
- **Circuit Breaker tabellengetrieben:** Normalisierung der Fingerprints (gleiche Fehler mit anderen Zeitstempeln, Zeilennummern und Pfaden ergeben denselben Hash, verschiedene Fehler verschiedene), Wiederholung, Oszillation A → B → A, jede Rundengrenze.
- **Engine gegen echtes SQLite:** Instanz-Prüfung mit lebender, toter und vor dem letzten Boot eingetragener PID; Absturz nach jedem `started` im Journal (simuliert durch einen Test-Hook, der die Aktion abbricht) und Wiederaufnahme ohne doppelte Wirkung; zweite Instanz wird abgewiesen; verlorene Datenbank wird aus Backlog und Fake-Runtime rekonstruiert, Rundenzähler und Budget bleiben.
- **Merge-Queue gegen echte Git-Repos** (lokaler Bare-Remote): Konflikt → `integrate` → erneutes Review → Merge; rotes Verify mit Feedback-Anhang; rotes Verify auf einer nicht als grün bekannten Basis mit grüner und mit roter Basis (Pause mit Grund, Log und Meldung, kein Fehlversuch), geänderte Kommandos und eine Basis, die sich an der Queue vorbei bewegt hat; Timeout im Verify; abgelehnter Push durch einen parallelen Push von Hand; CAS per `update-ref` ohne Remote und Verweigerung bei ausgechecktem Ziel-Branch; Abbruch des Jobs nach dem Veröffentlichen und Wiederaufnahme ohne Doppel-Commit; Reset des Merge-Worktrees erhält `keep`-Verzeichnisse; `prepare` nur bei geändertem Lockfile; `revert` mit und ohne abhängige Issues, danach `on_hold` ohne erneuten Dispatch; ein Issue-Worktree zweigt nach einem Merge vom Remote-Stand ab, nicht vom veralteten lokalen Ziel-Branch; `keep`-Muster mit und ohne führenden Slash.
- **Zustand und Reset tabellengetrieben** (§2.15): jeder Befund mit und ohne laufende Instanz; `--fix` mit Run mit und ohne Handle, laufendem Merge-Job und verwaister Schicht; `--reset` für Issue mit Sub-Issues und für Sprint, je State, mit Eskalation und Rückfrage in `blocked_by`, mit Resten nur in `state.db` (zweiter Aufruf), mit `--discard` gegen ein echtes Git-Repo; `--clear` mit mehreren Aufträgen und einem Triage-Run; Abweisung bei lebender Instanz und ohne Terminal ohne `--yes`.
- **Sperrliste als Hook:** `backe loop guard` als echter Prozess: Treffer mit Exit 2 und englischem Grund, Durchlass ohne Ausgabe, Exit 2 auch bei unlesbarer Eingabe und nicht auflösbarem Backlog; der Hook steht neben `session_meta` in `_meta`, und die Triage bleibt im Modus `default`.
- **ACP-Runtime gegen einen Fake-Agent:** ein kleiner ACP-Server im Test, der Session-Anlage, Prompts, Permission-Anfragen, Lebenszeichen und ein Turn-Ende ohne Abschluss skriptgesteuert liefert, den Modus wahlweise unter `modes` oder als Config-Option der Kategorie `mode` anbietet; Prozessgruppe samt Kindprozess wird beim `kill` und vom Reaper beendet.
- **Property-Based** (fast-check, wie in `backe`): Für beliebige Snapshots gibt es nie zwei Sessions für dasselbe Issue, nie mehr Sessions als Slots, nie mehr Verify-Läufe als `verify_concurrency`, je Queue höchstens einen laufenden Job, je Repo höchstens eine Session im Modus `repo`; jedes Issue eines Slots auf `in_progress` hat danach eine lebende Session oder eine Recovery-Aktion; jedes `done`-Issue mit Code-Workflow hat einen Commit im Ziel-Branch, der vom Ziel-Branch aus erreichbar ist; kein Issue bekommt nach einer erkannten Oszillation eine weitere `integrate`-Runde; kein Sub-Issue eines Plansatzes startet, bevor der Doku-Job seines Parents gemergt ist, und keines vor seinen Abhängigkeiten.
- **E2E gegen echtes `backe`** mit allen Rollen in einer Arbeitskopie (BK §2.16.1) und einer Fake-Runtime, deren Worker die `backe`-Writes des Vertrags skriptgesteuert ausführen: ein Issue durch alle Phasen bis in den Ziel-Branch, zwei abhängige Issues in Folge, ein Plansatz mit drei Plänen als Kette bis `close`, ein Sprint bis zur Meldung `done` samt `sprint close`, eine Rückweisung im Review, ein Absturz, eine Eskalation nach Oszillation, eine Rückfrage, beantwortet per CLI, ein Veto mit Triage bis zur Entscheidung beim Menschen, ohne dass die Triage die Frage ein zweites Mal sieht; Rückfragen über Elicitation mit Antwort im Live-Fenster, Parken, Neustart der Backstube und Veto mit Fortsetzung (RF §5).
- **Skill-Vertrag:** ein Sandbox-Repo mit einem kleinen Issue, das ein echter Claude-Code-Worker über `acp` bearbeitet; eine Entscheidung daraus beantwortet ein Mensch per CLI. Das Repo trägt ein Projekt-Harness mit einem spezifizierten Proposal, einer ADR und einer offenen Entscheidung: Die Frage, die das Proposal beantwortet, beantwortet die Triage (Route `answered`, `answer.by` die Triage-Identität, `answer.reason` mit Beleg auf das Proposal), und sie erreicht den Menschen nie; die Frage zur offenen Entscheidung erreicht ihn; eine Frage, auf die nur ein Proposal im Status `Entwurf` antwortet, ebenso. Nightly und manuell, nicht in der CI: zu teuer und nicht deterministisch. Das Skript ist `scripts/loop-acceptance/skill-contract.ts`; mit `--triage opencode` entscheidet die Triage über OpenCode mit dem Harness der Einrichtung (§3.33), und eine sechste Prüfung verlangt, dass jeder Triage-Run dort lief. Zuletzt am 2026-12-04 gelaufen: alle fünf Prüfungen erfüllt; die Variante mit OpenCode am 2026-12-05: alle sechs erfüllt, beide Rückfragen eskalierte die Triage über `opencode-triage` an den Menschen. Beide Läufe liegen vor dem Umbau nach RF und prüften noch die Vorab-Klärung im Worker; mit den Prüfungen nach RF ist der Vertrag noch nicht gelaufen.
- **Abnahme in einer Sandbox** (`scripts/loop-acceptance/setup.ts`): ein Sprint mit einem Issue mit Proposal-Bezug auf ein spezifiziertes Proposal, einem abhängigen, zwei überlappenden, einem Proposal im `Entwurf` und zwei Fallen (wiederholter Fehler, unlösbarer Konflikt). Der Mensch lässt ihn mit `backe loop start` als einzigem Befehl bis zur Meldung `done` laufen und beantwortet die Entscheidungen per CLI oder im Tab Loop. Manuell wie der Skill-Vertrag. Abgenommen am 2026-12-04: Workflows, Vorab-Klärung, Plansatz, Fallen und Ende ohne Merge von Hand erfüllt, die Triage entschied 4 von 17 Rückfragen selbst; der Neustart mitten im Sprint ist in einem früheren Lauf belegt.
- **Vorab-Prüfungen gegen Claude Code und OpenCode** (`scripts/loop-probes/`): ACP-Adapter mit Start, Kontext, Skills und Permission-Anfragen, Vertrauen und MCP-Freigabe in frischen Worktrees, Remote Control aus einem Skript, Modus `auto` mit den Werkzeugen des Hosts; OpenCode mit Modus und Modell als Config-Option, Skill-Verzeichnis, Lesen außerhalb von `cwd` und der Permission-Config der Triage. Ihre Ergebnisse stehen in §3.23, §3.24, §3.31, §3.32 und §3.33; sie laufen erneut, bevor die gepinnte Version des Adapters wechselt (§3.23) oder eine neue Version von OpenCode die Triage trägt.
