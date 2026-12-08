# Rückfragen — Fragen der Worker über ACP, Triage und Fortsetzung der Session

> **Status: spezifiziert.** Verbindlicher Spec, nicht gebaut. Löst die in §4.1 genannten Abschnitte von BS und BK ab und geht dort vor; bis zum Umbau beschreiben sie den gebauten Stand.
> Bezug: BS §2.8, §2.9, §2.10, §2.11.2 (`backstube.md`); BK §2.25 (`backe.md`); ADR-008, ADR-012.

## 0. Problem & Abgrenzung

### 0.1 Problem

Ein Worker, der den Menschen etwas fragen will, kann es heute nicht mit dem Werkzeug, das sein Harness dafür hat. Der Skill `backstube-worker` übersteuert jede Frage eines Skills: Der Worker wägt mit `backstube-clarify` selbst ab, was eine Quelle schon entscheidet, schreibt den Rest als Issues, beendet die Session, und nach der Antwort startet eine frische Session dieselbe Phase von vorn (BS §2.10.2). Daraus folgen drei Brüche:

1. **Die Abwägung ist unscharf.** Ob eine Frage vorab entschieden ist, urteilt der Worker in eigener Sache, nach Regeln aus einem Skill, die er auslegt. Was er so entscheidet, sieht niemand vor dem Review.
2. **Der Kontext geht verloren.** Die neue Session kennt nur, was die alte in Branch und Kommentar geschrieben hat. Überlegungen, verworfene Wege und der Stand des Dialogs fehlen; `brainstorming` braucht Runden statt eines Gesprächs.
3. **Die Frage ist dünn.** Was der Mensch liest, schreibt der Worker unter Zeitdruck in eine Vorlage. Hintergrund, Gründe und Folgen jeder Option stehen dort nur, wenn er daran denkt.

### 0.2 Ziele

- Ein Worker fragt mit dem Fragewerkzeug seines Harness (bei Claude Code `AskUserQuestion`), so wie es die Skills ohnehin tun. Kein Skill muss für Fragen übersteuert werden.
- Jede Frage wird deterministisch ein Issue im Backlog, adressierbar wie heute (ADR-008).
- Optional prüft eine Triage in eigener Session jede Frage: Sie beantwortet, was die Quellen begründen, und bereitet den Rest für den Menschen auf, mit Hintergrund, Gründen und Folgen je Option.
- Nach der Antwort läuft **dieselbe Session** weiter, mit ihrem vollen Kontext. Kommt die Antwort schnell, ohne Unterbrechung; kommt sie spät, über die Wiederaufnahme der gespeicherten Session.
- Ein Mensch, der nicht antwortet, legt keinen Slot still.

### 0.3 Nicht-Ziele

- Freigaben (Plan, Plansatz, Sprint, Proposal) und Eskalationen. Sie bleiben Entscheidungen mit festen Optionen am Ende einer Phase (BS §2.10.1) und brauchen keine Fortsetzung.
- Rückfragen im Dialog über Remote Control (BS §4.2). Dieses Proposal bringt den Dialog über die Fortsetzung zurück, ohne den Worker an die App des Menschen zu binden.
- Fragen von MCP-Servern an den Menschen (MCP-Elicitation) und Rückfragen, die Claude Code von sich aus stellt (§2.2).

## 1. Ist-Zustand

- Die Runtime `acp` meldet beim `initialize` nur `fs` und `terminal` als Client-Capabilities (`src/loop/runtime/acp.ts`). Der Adapter `@agentclientprotocol/claude-agent-acp` 0.113.0 nimmt `AskUserQuestion` deshalb ganz aus der Session (`disallowedTools`, `dist/v1/acp-agent.js`): ohne Form-Elicitation beim Client keine Möglichkeit, die Frage darzustellen.
- Fragen laufen über den Skill (BS §2.10.2): Vorab-Klärung im Worker (BS §2.10.4), Issues per Batch, Session-Ende, Neustart der Phase mit Wiedereinstieg über das Backlog.
- Die Triage ist gebaut (BS §2.10.3, `src/loop/triage.ts`): eine Session je Bündel, ohne Verlauf des Workers, Ergebnis `answered`, `invalid` oder `escalated`, Veto per `reopen`.
- Der Adapter 0.113.0 bietet `loadSession: true` und `sessionCapabilities.resume` an (`initialize`, gelesen im Quelltext); `session/resume` nimmt eine gespeicherte Session ohne Replay wieder auf, `session/load` mit Replay. Die Backstube nutzt beides nicht; die ACP-Session-ID steht nur im Journal.

## 2. Soll-Zustand

### 2.1 Überblick

```mermaid
sequenceDiagram
  autonumber
  participant W as Worker-Session
  participant L as backe loop
  participant B as Backlog
  participant T as Triage-Session
  actor M as Mensch
  W->>L: elicitation/create (AskUserQuestion)
  L->>B: Batch: je Frage ein Issue, Arbeits-Issue blocked, status asking
  alt mit Triage
    L->>T: Triage-Session für das Bündel
    alt begründet und umkehrbar
      T->>B: answered, done
    else
      T->>B: escalated: aufbereitete Entscheidung an human
      L-->>M: Meldung question
      M->>B: decide
    end
  else ohne Triage
    L-->>M: Meldung question
    M->>B: decide
  end
  alt Antwort im Live-Fenster
    L->>W: Antwort auf elicitation/create, Turn läuft weiter
  else Live-Fenster abgelaufen
    L->>W: session/cancel, Prozess beenden (status waiting, Slot frei)
    Note over L,B: Antwort kommt Stunden oder Tage später
    L->>W: neuer Prozess, session/resume, Prompt mit den Antworten
  end
```

### 2.2 Fragen über ACP-Elicitation

Die Backstube meldet für jede Session mit Run, außer der Triage, beim `initialize` die Client-Capability `elicitation: { form: {} }`. Der Adapter gibt `AskUserQuestion` damit frei und stellt jeden Aufruf als `elicitation/create` im Modus `form` an die Backstube (Quelltext 0.113.0, `dist/elicitation.js`): je Frage `n` ein Feld `question_<n>` mit `title` = Header, `description` = Fragetext (bei genau einer Frage steht er in `message`), die Optionen als `oneOf` (Einfachauswahl) bzw. `items.anyOf` (Mehrfachauswahl) mit `const` = Label und `description`; dazu ein freies Feld `question_<n>_custom` für eine eigene Antwort oder eine Notiz zur Wahl. Ein Aufruf trägt eine bis vier Fragen mit je zwei bis vier Optionen.

Die Elicitation nennt in `toolCallId` den Tool-Call, den der Adapter vorher per `session/update` (`tool_call`) gemeldet hat; dort steht der Name in `_meta.claudeCode.toolName` (`AskUserQuestion`). `rawInput` ist in diesem Update leer, die Fragen liest die Backstube deshalb aus dem Formular (§3.8).

Die Backstube unterscheidet die eingehenden Elicitations:

| Elicitation | Antwort der Backstube |
| --- | --- |
| `AskUserQuestion` eines Workers: Tool-Call mit `_meta.claudeCode.toolName` `AskUserQuestion`, Formular mit Feldern `question_<n>`, Tool-Call-ID ohne Präfix `confirm_` | Rückfrage nach §2.3 |
| Rückfrage von Claude Code selbst (Tool-Call-ID mit Präfix `confirm_`), MCP-Elicitation eines Servers, jedes andere Formular | sofort `decline`; Journal `runtime`-Ereignis `elicitation` mit `declined` |

`decline` lässt den Turn weiterlaufen: Das Modell liest, der Mensch habe übersprungen (Quelltext 0.113.0, `applyAskElicitationResponse`). `cancel` bricht den Tool-Call ab und ist dem Parken vorbehalten (§2.5).

### 2.3 Aus der Frage wird ein Issue

Beim Eingang einer Rückfrage schreibt die Backstube einen Batch, signiert mit dem Key des Slots der Session (so ist die Frage eine des Workers und nimmt eine eigene Antwort an, BK §2.25):

- je Frage ein `issue.create` mit Projekten und Sprints des Arbeits-Issues, `backstube.asked_by: <id>`, `backstube.ask: {"run": <run>, "field": "question_<n>"}`, mit Triage als `kind: question` an die Triage-Identität, ohne Triage als `kind: decision` an `human`;
- Titel: der Fragetext, gekürzt auf eine Zeile; Body nach §2.6;
- `decision.options` aus den Optionen in ihrer Reihenfolge: `key` `a` bis `d`, `title` das Label, `consequence` die Beschreibung der Option (leer, wenn sie fehlt); bei Mehrfachauswahl `decision.multi: true` (§2.8);
- `issue.move` des Arbeits-Issues nach `blocked` mit `blocked_by` auf die neuen Fragen und `backstube.status: asking`.

Die Elicitation weckt die Schleife wie ein Turn-Ende; der Tick startet die Triage (BS §2.9.3, Punkt 3.5) bzw. schickt die Meldung `question` (Punkt 2.12) sofort. Die Session lebt weiter, ihr Slot bleibt belegt, und die offene Elicitation wartet auf die Antwort.

**Kontext des Workers.** Die Runtime puffert den Text der `agent_message_chunk`-Updates seit dem letzten Tool-Call. Beim Eingang der Elicitation steht dieser Text, auf 4000 Zeichen gekürzt, als »Kontext des Workers« im Body jeder Frage des Aufrufs. Der Worker-Vertrag verlangt, dass er dort vor dem Aufruf schreibt, woran er gerade ist und warum die Frage ihn blockiert (§2.9).

### 2.4 Live-Fenster

Solange die Elicitation offen ist, steht das Issue auf `backstube.status: asking`. Für diesen Status gilt:

- **Antwort:** Sind alle Fragen des Aufrufs erledigt (`done` oder `rejected`), antwortet die Backstube auf die Elicitation mit `accept`. Je Frage: `question_<n>` ist der `title` der Option aus `decision.chosen` (bei Mehrfachauswahl die Liste), `question_<n>_custom` der Kommentar der Antwort; eine eigene Antwort ohne Option steht nur in `question_<n>_custom`; eine Frage auf `rejected` bekommt kein `question_<n>` und `question_<n>_custom` = »Not answered: <Begründung aus dem Kommentar>«. Im selben Tick `resume` des Arbeits-Issues (BS §2.9.3, Punkt 2.5) mit `backstube.status: running`, ohne die Session zu beenden.
- **Zeit:** `phase_timeout_min` ruht (BS §2.9.3, Punkt 2.7 gilt nicht für `asking`). Stattdessen läuft das Live-Fenster `questions.live_wait_min` ab dem Eingang der Elicitation (Default 120, §2.10).
- **Fenster abgelaufen:** Parken nach §2.5.
- **Mensch hat Vorrang:** Hält oder bricht der Mensch das Arbeits-Issue ab (BS §2.9.3, Punkt 2.1), parkt die Backstube die Session, statt sie zu verwerfen; ein `resume` des Menschen setzt sie nach §2.5 fort.

### 2.5 Parken und Fortsetzen

**Parken.** Die Backstube schickt `session/cancel`; der Adapter zieht die offene Elicitation per `$/cancel_request` zurück, und der Turn endet mit `stopReason: cancelled` (§3.8). Die zurückgezogene Elicitation beantwortet die Backstube nicht mehr. Danach beendet sie die Prozessgruppe, setzt `backstube.status: waiting` und den Run auf `parked`. Der Slot ist frei. Ein Neustart der Backstube, während eine Session auf `asking` steht, parkt sie ebenso: Der Agent ist mit der Instanz geendet (BS §2.9.3, Punkt 2.8), der Run geht ohne Fehlversuch auf `parked`.

**Fortsetzen.** Ist das Arbeits-Issue entsperrt und steht auf `waiting` mit einem Run auf `parked`, startet der Dispatch (BS §2.9.3, Punkt 3.1, vor neuen Claims) im Slot des Issues einen neuen Agent-Prozess und nimmt die Session wieder auf:

1. `initialize` wie bei jedem Start, dann `session/resume` mit der gespeicherten `acp_session` und denselben Angaben wie `session/new` (`cwd`, MCP-Server, `_meta` samt Hook der Sperrliste); bietet der Harness kein `resume`, aber `loadSession`, dann `session/load`, dessen Replay die Backstube nicht auswertet. Den Modus setzt sie wie beim Start (BS §2.11.2).
2. `session/prompt` mit dem Fortsetzungs-Prompt, fest englisch (BS §3.27): »Backstube resume. Your questions were answered while the session was parked: `<n>`. "<question>" → "<label>" (<by human | by triage>), note: "<comment>" | … Continue the phase where you stopped. Do not ask these questions again.«
3. Ein neuer Run mit `resumed_from` auf den geparkten, `attempts` unverändert; Journal `session` mit `resumed`.

**Rückfallweg.** Scheitert die Wiederaufnahme (die Session ist nicht mehr gespeichert, `cwd` fehlt, der Harness bietet weder `resume` noch `loadSession`, `session/resume` endet mit Fehler, oder die Run-Zeile fehlt nach Verlust der `state.db`), startet die Phase frisch wie in BS §2.10.2, Punkt 5, ohne Fehlversuch; der Worker liest die Antworten aus dem Backlog (§2.9). Das Journal vermerkt den Grund.

**Arbeitsverzeichnis.** Die Fortsetzung braucht dasselbe `cwd`; der Worktree eines offenen Issues bleibt nach BS §2.5.3 ohnehin stehen, ein Scratch-Verzeichnis ebenso, solange das Issue offen ist.

### 2.6 Inhalt der Frage für den Menschen

Ohne Triage baut die Backstube den Body deterministisch, englisch wie die Prompts:

- **Question:** Fragetext und Header aus dem Formular.
- **Options:** je Option Label und Beschreibung.
- **Worker context:** der Kontext des Workers (§2.3).
- **Asked in:** Arbeits-Issue, Phase, Run.

Mit Triage schreibt die Triage den Body einer Eskalation neu als **aufbereitete Entscheidungsvorlage** (§2.7), die der Mensch ohne Vorwissen beantworten kann:

1. **Frage** in einem Satz, so formuliert, dass sie ohne den Verlauf verständlich ist; der Wortlaut des Workers darunter.
2. **Hintergrund:** Ziel des Arbeits-Issues, wo der Worker steht, was die Quellen schon festlegen, je mit Beleg (Pfad und Abschnitt, ADR-Nummer, Entscheidungs-ID).
3. **Warum es zum Menschen geht:** die Regel aus der Pflicht-Eskalation oder die fehlende Quelle.
4. **Optionen:** je Option Gründe dafür und dagegen und der **Impact**: was sich ändert, welche Teile betroffen sind, ob und wie teuer sich die Wahl später umkehren lässt. Die Kurzfassung des Impacts steht in `decision.options[].consequence`.
5. **Empfehlung** mit Begründung (`decision.recommended`) und Kipp-Punkt: was die Empfehlung kippen würde.

Optionen darf die Triage präzisieren, umbenennen nicht: Label und Reihenfolge bleiben, denn die Antwort an die Session nennt das Label des Workers. Eine Option, die die Quellen nahelegen und die fehlt, nennt sie unter Empfehlung als eigene Antwort.

### 2.7 Triage

Die Triage bleibt optional (`triage`, BS §2.10.3) und läuft als eigene Session mit eigenem Harness und Modell (`triage_harness`, BS §3.33). Gegenüber BS §2.10.3 gilt:

- **Auslöser:** Die Session startet im Tick nach dem Eingang der Elicitation, nicht erst nach dem Ende der Worker-Session. Ihr Arbeitsverzeichnis ist das der laufenden Worker-Session, im Modus `repo` und nur lesend; sie sieht damit auch nicht committete Zwischenstände.
- **Kontext:** die Fragen mit Body (samt Kontext des Workers), das Arbeits-Issue mit Kommentaren, das Arbeitsverzeichnis, die Quellen der Vorab-Klärung (BS §2.10.4) in deren Reihenfolge. Den Verlauf der Worker-Session sieht sie nicht; was sie davon braucht, steht im Kontext des Workers.
- **Ergebnisse** wie BS §2.10.3 (`answered`, `invalid`, `escalated`) mit demselben Spielraum (begründet und umkehrbar). `escalated` schreibt den Body als aufbereitete Entscheidungsvorlage nach §2.6.
- **Skill:** `backstube-clarify` trägt beides, die Prüfung (Quellen, Spielraum, Pflicht-Eskalation) und die Aufbereitung nach §2.6; `backstube-triage` regelt die Writes.
- **Veto** wie BS §2.10.3. Ist die Session des Arbeits-Issues zur vetierten Frage noch in derselben Phase, gilt statt des Neustarts: Läuft sie (`running`), parkt die Backstube sie nach §2.5; nach der Antwort des Menschen setzt sie sie mit dem Prompt »Backstube resume. The human vetoed the answer to "<question>" ("<old label>") and decided "<label>", note: "<comment>". Revise what you built on the old answer, then continue the phase.« fort. Ist sie schon geparkt, steht dieser Absatz zusätzlich im Fortsetzungs-Prompt aus §2.5.

### 2.8 Mehrfachauswahl in Entscheidungen

Eine Entscheidung mit `decision.multi: true` nimmt in `decision.chosen` eine JSON-Liste von `key`s an. `backe issue decide <id> <key>... [--reason <md>]` schreibt mehrere `key`s nur bei `decision.multi`; CLI und UI zeigen die Optionen als Mehrfachauswahl. Ohne `decision.multi` bleibt `decision.chosen` ein einzelner `key` (BK §2.25).

### 2.9 Worker-Vertrag

`backstube-worker` regelt Fragen so (ersetzt BS §2.8, Punkte 1 und 7, und den Abschnitt »Questions« des Skills):

- **Fragen mit dem Werkzeug des Harness.** Hat die Session ein Fragewerkzeug (`AskUserQuestion`), fragt sie damit, wo immer ein Skill den Menschen fragen würde. Sie sammelt, was die Phase gerade blockiert, in einen Aufruf mit bis zu vier Fragen.
- **Kontext davor.** Unmittelbar vor dem Aufruf schreibt sie in ihrer Antwort zwei bis fünf Sätze: woran sie ist, was die Frage blockiert, was sie schon geprüft hat. Dieser Text geht als Kontext des Workers ins Issue (§2.3).
- **Zwischenstand sichern.** Im Modus `worktree` committet sie Spec- oder Plan-Entwurf vor dem Aufruf, damit der Rückfallweg (§2.5) ihn findet.
- **Keine Vorab-Entscheidung.** Die Session entscheidet offene Fragen nicht selbst; was das Projekt schon entschieden hat, findet die Triage. Prozessfragen (BS §2.5.6) beantwortet sie weiter selbst nach dem Prompt, und in der Phase `spec` sammelt sie weiter die Vorgaben aus bindenden Quellen (BS §2.5.2). `backstube.predecided` schreibt sie nicht mehr.
- **Nach der Antwort** liest sie die Antwort im Tool-Ergebnis bzw. im Fortsetzungs-Prompt. Eine Antwort »Not answered: …« heißt: Die Frage war ungültig, die Begründung steht dabei.
- **Ohne Fragewerkzeug** (ein Harness ohne Elicitation) gilt der Weg aus BS §2.10.2 mit Issue-Batch und Neustart unverändert, ohne Vorab-Klärung im Worker.
- **Freigaben** (Plan-Gate, BS §3.8) stellt sie weiter als Entscheidung im Abschluss nach BS §2.10.1, nicht über das Fragewerkzeug.

### 2.10 Datenmodell und Konfiguration

- `runs` (BS §2.9.1) bekommt `acp_session TEXT` (ID aus `session/new`, bei jedem Run gesetzt), `resumed_from TEXT REFERENCES runs(id)` und den Status `parked`; `asking_since TEXT` hält den Eingang der offenen Elicitation.
- Neue Werte von `backstube.status`: `asking`. Neue Properties an Fragen: `backstube.ask`. Neu in BK §2.25: `decision.multi`.
- Config der Backstube (BS §2.3.5): `questions.live_wait_min`, ganze Minuten, Default 120; `0` parkt sofort. Wie jede Betriebsgröße liest die Instanz den Wert bei ihrem Start.
- Lesemodell (BS §2.14): `asking` mit Ende des Live-Fensters und `parked` als Zustand eines Issues; `backe loop status` nennt beide. Wie der Tab Loop sie zeigt, regelt UI (UI §2.18).

## 3. Designentscheidungen

### 3.1 Das Fragewerkzeug des Harness statt eines Skill-Overrides

Skills wie `brainstorming` fragen mit `AskUserQuestion`; über ACP ist das eine standardisierte Elicitation, die jeder Harness mit Form-Elicitation gleich liefert. Die Backstube fängt die Frage damit an der Protokollgrenze ab statt im Verhalten des Modells, und der Skill-Override für Fragen entfällt. Verworfen: weiter per Skill übersteuern (das Modell muss die Regel jedes Mal anwenden, und die Session endet bei jeder Frage).

### 3.2 Erst live warten, dann parken

Viele Fragen beantwortet die Triage in Minuten, und ein Mensch am Rechner antwortet oft sofort; dann läuft der Turn ohne Bruch weiter. Ein Mensch, der nicht antwortet, darf aber keinen Slot halten (BS §3.6). Das Live-Fenster begrenzt den Preis auf `questions.live_wait_min` je Frage; zwei Stunden decken eine Antwort am selben Arbeitsblock und Triage-Sessions, die auf einen freien Platz warten. Verworfen: unbegrenzt warten (Slot und Sprint stehen), sofort parken (jede schnelle Antwort kostet eine Wiederaufnahme).

### 3.3 Fortsetzen per `session/resume`, Neustart nur als Rückfall

Die gespeicherte Session trägt den vollen Kontext: Überlegungen, gelesene Dateien, den Stand des Dialogs. ACP standardisiert die Wiederaufnahme, und der Adapter bietet sie an. Der Neustart der Phase bleibt als Rückfall, weil der Verlauf auf dem Host liegt und verloren gehen kann; das Backlog bleibt damit die Wahrheit (BS §3.17). Verworfen: Verlauf selbst speichern und als Prompt einspielen (ein zweites Transkriptformat neben dem des Harness).

### 3.4 Keine Vorab-Klärung im Worker

Ein Worker, der in eigener Sache entscheidet, ob eine Frage schon beantwortet ist, legt Regeln aus, die er selbst anwendet; was er so entscheidet, sieht niemand vor dem Review. Die Klärung sitzt allein in der Triage, unabhängig und sichtbar, mit Veto. Ohne Triage geht jede Frage zum Menschen; das ist der Preis des Abschaltens. Verworfen: Vorab-Klärung in beiden (dieselbe Abwägung zweimal, die erste unscharf).

### 3.5 Kontext aus dem Stream, nicht aus dem Formular

`AskUserQuestion` trägt nur Frage, Header und Optionen. Was der Worker unmittelbar davor geschrieben hat, ist der Kontext, den Triage und Mensch brauchen, und die Runtime sieht ihn ohnehin. Verworfen: ein zusätzliches Tool für den Kontext (ein zweiter Aufruf, den das Modell vergessen kann); der Triage den Verlauf der Worker-Session geben (sie verlöre ihre Unabhängigkeit, BS §3.19).

### 3.6 Die Triage bereitet auf, statt nur zu routen

Eine Entscheidung, die der Mensch ohne Vorwissen fällen soll, braucht Hintergrund, Gründe und Folgen. Die Triage hat die Quellen ohnehin gelesen, um zu prüfen; die Aufbereitung kostet sie wenig und spart dem Menschen das Nachlesen. Verworfen: Aufbereitung durch den Worker (er hat den Kontext, aber den Blick in eigener Sache und keine Zeit im Turn).

### 3.7 Nur `AskUserQuestion` wird zur Rückfrage

Rückfragen, die Claude Code von sich aus stellt, und MCP-Elicitations fragen nach Freigaben für Aktionen, die der Worker-Vertrag über die Allowlist regelt; ein Issue dafür wäre ein Ping, den BS §2.11.2 ausschließt. Sie bekommen `decline`.

### 3.8 Parken und Fortsetzen über ACP tragen

Geprüft am 2026-12-06 mit dem Skript `scripts/loop-probes/acp-ask.ts` gegen den Adapter 0.113.0 und Claude Code 2.1.337, Session im Modus `auto` wie ein Worker:

- **Elicitation:** Mit `elicitation: { form: {} }` beim `initialize` ruft das Modell `AskUserQuestion` auf, und der Adapter schickt `elicitation/create` im Modus `form` mit `toolCallId`, `message` (Fragetext) und dem Feldschema aus §2.2. Das vorher gemeldete `tool_call` trägt dieselbe ID, `name` und `_meta.claudeCode.toolName` `AskUserQuestion`, Titel »Asking for your input« und ein leeres `rawInput`.
- **Live-Antwort:** `accept` mit `question_0` und `question_0_custom` setzt den Turn fort; das Modell nennt Wahl und Notiz.
- **Parken per `session/cancel`:** Der Adapter zieht die offene Elicitation mit `$/cancel_request` zurück, der Turn endet mit `cancelled`.
- **Parken per Prozessende:** `SIGTERM` an die Prozessgruppe bei offener Elicitation, ohne `session/cancel`: Der Turn endet ebenfalls mit `cancelled`, der Prozess mit Exit 0.
- **Fortsetzen:** `session/resume` in einem neuen Prozess, mit `cwd`, `_meta` und `mcpServers` wie bei `session/new`, nimmt die Session nach beiden Arten des Parkens wieder auf; nach dem Prompt mit der Antwort nennt das Modell Antwort, die zuletzt gestellte Frage und ein Codewort aus dem ersten Prompt der Session. `session/load` trägt ebenso und spielt dabei den Verlauf als `session/update` ab.

Damit ist der Rückfallweg aus §2.5 nur für verlorene Sessions, fehlendes `cwd` und Harnesses ohne Wiederaufnahme nötig, nicht für das Parken selbst.

## 4. Was offen bleibt

### 4.1 Was dieses Proposal in BS und BK ersetzt

Diese Stellen löst dieses Proposal ab; jede trägt einen Verweis hierher:

| Stelle | Was sich ändert |
| --- | --- |
| BS §2.3.5 | `questions.live_wait_min` (§2.10) |
| BS §2.8 | Punkt 1 (Wiedereinstieg) und Punkt 7 (Rückfragen) nach §2.9 |
| BS §2.9.1 | `runs`: `acp_session`, `resumed_from`, `asking_since`, Status `parked` (§2.10) |
| BS §2.9.3 | Punkte 2.1, 2.2, 2.5, 2.7, 2.8 für `asking` und `parked`; Punkt 3.1 setzt geparkte Sessions fort; Punkt 3.5 startet die Triage beim Eingang der Frage (§2.4, §2.5, §2.7) |
| BS §2.10, §2.10.1, §2.10.2 | Ablauf einer Rückfrage, Weiterführung (§2.2 bis §2.5) |
| BS §2.10.3 | Auslöser, Arbeitsverzeichnis, Body einer Eskalation, Veto mit Fortsetzung (§2.6, §2.7) |
| BS §2.10.4 | läuft nur noch in der Triage; Vorgaben der Phase `spec` bleiben (§2.9) |
| BS §2.11.2 | Client-Capability `elicitation`, Antwort auf Elicitations, Wiederaufnahme (§2.2, §2.5) |
| BS §3.6, §3.19, §3.31 | Begründung nach §3.1 bis §3.4 |
| BK §2.25 | `decision.multi` und mehrere `key`s in `decide` (§2.8) |

Skills: `backstube-worker` (§1 und »Questions«), `backstube-clarify` (Aufbereitung nach §2.6), `backstube-triage` (Auslöser, Writes).

### 4.2 Offene Entscheidungen

- **Mehrere Triage-Sessions.** Die Triage-Identität hält höchstens eine Session (BS §2.10.3); mit Live-Fenstern kann eine wartende Triage Fenster verfallen lassen. Vorschlag: vorerst eine. Kipp-Punkt: Mehr als ein Viertel der Live-Fenster läuft ab, während Fragen an der Triage noch nicht begonnen sind.
- **Wert von `questions.live_wait_min` im Betrieb.** Default 120. Kipp-Punkt: Die Hälfte der Antworten kommt kurz nach Ablauf des Fensters (dann anheben), oder Slots fehlen für neue Claims, weil sie in Fenstern warten (dann senken).

### 4.3 Späterer Ausbau

- **Fragewerkzeug anderer Harnesses:** Liefert OpenCode oder ein weiterer Harness Fragen als Elicitation, gilt dieses Proposal für ihn ohne Änderung; bis dahin der Weg aus §2.9, »Ohne Fragewerkzeug«. Bedingung: Ein solcher Harness läuft für Phasen mit Rückfragen.

## 5. Tests

- **Runtime gegen einen Fake-Agent über NDJSON:** Capability `elicitation.form` nur für Worker-Prozesse, nie für die Triage; Formular mit einer und mit vier Fragen, Einfach- und Mehrfachauswahl wird zu Issues mit korrekten `decision.options`, `decision.multi` und `backstube.ask`; `confirm_`-ID und MCP-Elicitation bekommen `decline`.
- **Antwort-Abbildung tabellengetrieben:** Option, Option mit Kommentar, eigene Antwort, Mehrfachauswahl, `rejected` ergeben je das erwartete `accept`-Formular und denselben Inhalt im Fortsetzungs-Prompt.
- **Reconcile als reine Funktion:** `asking` ruht für `phase_timeout_min`; abgelaufenes Fenster parkt; Antwort im Fenster antwortet und setzt fort ohne Session-Ende; Hold des Menschen parkt; Neustart der Backstube macht aus `asking` ein `parked` ohne Fehlversuch; Dispatch setzt geparkte Runs vor neuen Claims fort.
- **Wiederaufnahme:** `session/resume` mit gespeicherter ID und denselben Angaben wie `session/new`; Rückfall auf `session/load`, dann auf Neustart bei fehlender Capability, fehlendem `cwd`, Fehler und fehlender Run-Zeile, jeweils ohne Fehlversuch und mit Grund im Journal.
- **Kontext des Workers:** Puffer seit dem letzten Tool-Call, Kürzung auf 4000 Zeichen, leerer Puffer ergibt einen leeren Abschnitt.
- **Veto mit Fortsetzung:** laufende Session wird geparkt und mit Veto-Prompt fortgesetzt; geparkte bekommt den Absatz zusätzlich; erledigtes Arbeits-Issue bleibt bei »Nacharbeit nach Veto«.
- **Zeit nur über Fake Timers**, Ereignisse der Runtime über den Fake-Agent; keine echten Wartezeiten.
