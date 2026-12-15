# Rückfragen — Fragen der Worker über ACP, Triage, Fortsetzung der Session und Entscheidungen als Issue-Typ

> **Status: gebaut.** Verbindlicher Spec, beschreibt den gebauten Stand. BK, BS und UI beschreiben Rückfragen und Entscheidungen an ihren Stellen knapp und verweisen für Einzelheiten hierher; in den Abschnitten aus §4.1 geht RF vor. Offen sind die zwei Entscheidungen in §4.2, späterer Ausbau in §4.3.
> Bezug: BS §2.8, §2.9, §2.10, §2.11.2, §3.7 (`backstube.md`); BK §2.4, §2.6, §2.7, §2.13, §2.15.3, §2.16.4, §2.19, §2.25, §3.11 (`backe.md`); UI §2.9.1, §2.9.6, §2.18; ADR-012, ADR-015.

## 0. Problem & Abgrenzung

### 0.1 Problem

Ein Worker, der den Menschen etwas fragen will, kann es heute nicht mit dem Werkzeug, das sein Harness dafür hat. Der Skill `backstube-worker` übersteuert jede Frage eines Skills: Der Worker wägt mit `backstube-clarify` selbst ab, was eine Quelle schon entscheidet, schreibt den Rest als Issues, beendet die Session, und nach der Antwort startet eine frische Session dieselbe Phase von vorn (BS §2.10.2). Daraus folgen drei Brüche:

1. **Die Abwägung ist unscharf.** Ob eine Frage vorab entschieden ist, urteilt der Worker in eigener Sache, nach Regeln aus einem Skill, die er auslegt. Was er so entscheidet, sieht niemand vor dem Review.
2. **Der Kontext geht verloren.** Die neue Session kennt nur, was die alte in Branch und Kommentar geschrieben hat. Überlegungen, verworfene Wege und der Stand des Dialogs fehlen; `brainstorming` braucht Runden statt eines Gesprächs.
3. **Die Frage ist dünn.** Was der Mensch liest, schreibt der Worker unter Zeitdruck in eine Vorlage. Hintergrund, Gründe und Folgen jeder Option stehen dort nur, wenn er daran denkt.
4. **Die Entscheidung ist nur Konvention.** Ein Entscheidungs-Issue durchläuft die Hauptlinie jeder Aufgabe, `done` geht auch ohne Antwort, und wer mit welcher Begründung entschieden hat, steht nur in Commit und Kommentar. Ob eine Antwort als Regel gilt, trägt eine Property (`kind`), die der Schreiber richtig setzen muss.

### 0.2 Ziele

- Ein Worker fragt mit dem Fragewerkzeug seines Harness (bei Claude Code `AskUserQuestion`), so wie es die Skills ohnehin tun. Kein Skill muss für Fragen übersteuert werden.
- Jede Frage wird deterministisch ein Issue im Backlog, adressierbar wie heute (ADR-015).
- Optional prüft eine Triage in eigener Session jede Frage: Sie beantwortet, was die Quellen begründen, und bereitet den Rest für den Menschen auf, mit Hintergrund, Gründen und Folgen je Option.
- Nach der Antwort läuft **dieselbe Session** weiter, mit ihrem vollen Kontext. Kommt die Antwort schnell, ohne Unterbrechung; kommt sie spät, über die Wiederaufnahme der gespeicherten Session.
- Ein Mensch, der nicht antwortet, legt keinen Slot still.
- Eine Entscheidung ist ein eingebauter Issue-Typ mit eigenem Lebenszyklus: offen, entschieden, hinfällig. Die Antwort ist ein Datensatz mit Wahl, **wer** entschieden hat (Mensch oder Agent) und optional **warum**; `backe` prüft ihn bei jedem Write.

### 0.3 Nicht-Ziele

- Freigaben (Plan, Plansatz, Sprint, Proposal) und Eskalationen. Sie bleiben Entscheidungen mit festen Optionen am Ende einer Phase (BS §2.10.1) und brauchen keine Fortsetzung.
- Rückfragen im Dialog über Remote Control (BS §4.2). Dieses Proposal bringt den Dialog über die Fortsetzung zurück, ohne den Worker an die App des Menschen zu binden.
- Fragen von MCP-Servern an den Menschen (MCP-Elicitation) und Rückfragen, die Claude Code von sich aus stellt (§2.2).

## 1. Ist-Zustand

Gebaut wie in §2 beschrieben:

- **Elicitation:** Die Runtime `acp` meldet für jede Session mit Run außer der Triage die Client-Capability `elicitation: { form: {} }`; der Adapter `@agentclientprotocol/claude-agent-acp` 0.113.0 gibt `AskUserQuestion` damit frei (ohne die Capability nimmt er es per `disallowedTools` aus der Session). Formular lesen, Batch, Antwortformular und Fortsetzungs-Prompt sind reine Funktionen in `src/loop/ask.ts`, der Eingang einer Frage steht in `src/loop/ask-intake.ts`, die Elicitation selbst in `src/loop/runtime/acp.ts`.
- **Live-Fenster, Parken, Fortsetzen:** Regel `asking` (`src/loop/rules/asking.ts`) parkt nach dem Live-Fenster oder ohne lebende Session; Antwort im Fenster, Parken und Wiederaufnahme beim Start der Phase in `src/loop/execute.ts` und `src/loop/park.ts`. Der Adapter bietet `sessionCapabilities.resume` und `loadSession: true` an; die Backstube nimmt `session/resume`, ersatzweise `session/load`. `runs` trägt dafür `acp_session`, `resumed_from` und `asking_since` (Schema-Version 2, `src/loop/db/schema.ts`).
- **Triage** (BS §2.10.3, `src/loop/triage.ts`): startet, sobald Fragen offen an ihr stehen, also während die Worker-Session wartet; Veto mit Fortsetzung nach §2.7.
- **Skills:** `backstube-worker` fragt über `AskUserQuestion` ohne Vorab-Klärung (§2.9), `backstube-intake` ebenso; `backstube-clarify` prüft und bereitet auf (§2.6), `backstube-triage` regelt die Writes (§2.7). Ohne Fragewerkzeug bleibt der Weg über einen Issue-Batch und den Neustart der Phase (BS §2.10.2).
- **Lesemodell** (BS §2.14): `asking_until` an einem Run, der gerade fragt, `resumed_from` an der Fortsetzung eines geparkten Runs, Status `parked`; `backe loop status` (BS §2.13) nennt sie in der Spalte Status der Runs (§2.10).
- **Entscheidungen** sind ein eingebauter Issue-Typ nach §2.11 (ADR-015): `type: decision` mit den Feldern `decision` und `answer`, eigener Lebenszyklus, `done` nur über `issue.decide` (`src/core/decision.ts`, `src/ops/decide-op.ts`), Abfragen über `--type decision`, Fragebogen in CLI und UI, Formatversion `2` mit `backe backlog migrate` (`src/services/backlog-migrate.ts`). Die Backstube erkennt Fragen, Freigaben und Eskalationen am Typ und am Assignee (`src/loop/decision-read.ts`).
- **Belegt** im E2E gegen echtes `backe` mit dem Fake-Agent (`test/loop/engine.e2e.test.ts`, »live over ACP elicitation«): Antwort der Triage im Fenster, Parken nach Ablauf und Fortsetzen mit der Antwort, Neustart der Backstube während einer offenen Frage, Veto während die Session läuft.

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

Der Grund im Journal (`declined`, Status `skipped`, fest englisch wie jedes Journal) ist einer von diesen:

- `not_ask_user_question`: Die Elicitation gehört zu keinem gemeldeten `AskUserQuestion`-Tool-Call, etwa eine MCP-Elicitation.
- `confirm`: Tool-Call-ID mit Präfix `confirm_`.
- `invalid_form`: Das Formular ist nicht das aus diesem Abschnitt: nicht im Modus `form`, kein oder mehr als vier Felder `question_<n>`, ein Feld ohne `oneOf` bzw. `items.anyOf`, weniger als zwei oder mehr als vier Optionen, ein Label, das fehlt, einen Zeilenumbruch trägt oder in derselben Frage doppelt vorkommt, oder eine Frage ohne Text (`description` des Feldes, nur bei genau einer Frage ersatzweise `message`). Label und Fragetext werden Titel und Antwort; was davon nicht eindeutig oder nicht einzeilig ist, kann die Backstube nicht zurückgeben.
- `busy`: Eine zweite Elicitation derselben Session, während die erste noch offen ist.
- `intake_failed` mit Meldung: Die Session endet gerade (Prozessende, Parken), sie wurde ohne die Capability gestartet, oder der Eingang nach §2.3 scheiterte, bevor die Fragen im Backlog standen.

`decline` lässt den Turn weiterlaufen: Das Modell liest, der Mensch habe übersprungen (Quelltext 0.113.0, `applyAskElicitationResponse`). `cancel` bricht den Tool-Call ab und ist dem Parken vorbehalten (§2.5).

### 2.3 Aus der Frage wird ein Issue

Beim Eingang einer Rückfrage schreibt die Backstube einen Batch, signiert mit dem Key des Slots der Session (so ist die Frage eine des Workers):

- je Frage ein `issue.create` mit `type: decision` (§2.11), Projekten und Sprints des Arbeits-Issues, `backstube.asked_by: <id>`, `backstube.ask: {"run": <run>, "field": "question_<n>"}`, mit Triage an die Triage-Identität, ohne Triage an `human`;
- Titel: die erste nicht leere Zeile des Fragetexts, höchstens 200 Zeichen (gekürzt mit `…`); Body nach §2.6;
- `decision.options` aus den Optionen in ihrer Reihenfolge: `key` `a` bis `d`, `title` das Label, `consequence` die Beschreibung der Option (leer, wenn sie fehlt); `decision.own: true`, denn das Formular hat immer ein Feld für eine eigene Antwort; bei Mehrfachauswahl `decision.multi: true` (§2.8);
- `issue.move` des Arbeits-Issues nach `blocked` mit `blocked_by` auf die neuen Fragen und `backstube.status: asking`.

Der Batch gilt nur, solange das Arbeits-Issue unter dem Write-Lock noch so dasteht, wie die Session es begann: `in_progress` oder `review`, `backstube.status: running` und `backstube.session` gleich ihrem Run. Sonst ist die Frage überholt (der Mensch hat gehalten, ein anderer Run läuft), nichts wird geschrieben, und die Elicitation bekommt `decline` mit `intake_failed` (§2.2). Steht der Batch, gelingt der Eingang immer, denn das Backlog ist die Wahrheit, und eine abgelehnte Frage, auf die das Issue schon wartet, ließe es hängen: Danach setzt die Backstube in einer Transaktion `asking_since` des Runs (an ihm hängt das Live-Fenster, §2.4) und den offenen Aufruf `ask_call:<run>` in `kv`, zuletzt den Journal-Eintrag `elicitation` mit `tool_call_id` und den IDs der Fragen; scheitert einer dieser Schritte, steht das nur im Journal.

**Offener Aufruf.** Ein Run kann nacheinander mehrere `AskUserQuestion`-Aufrufe stellen. `ask_call:<run>` hält die IDs der Fragen des jüngsten Aufrufs in der Reihenfolge der Felder; Antwort im Fenster (§2.4) und Fortsetzungs-Prompt (§2.5) nennen genau diese Fragen, denn frühere Aufrufe desselben Runs sind schon beantwortet. `backstube.ask` an der Frage bleibt `{run, field}`; den Fragebogen (§2.11.5) bildet die Ansicht daraus.

Der Commit des Batches weckt die Schleife wie jeder Commit einer Session (BS §2.9.3, »Wann ein Tick läuft«); einen eigenen Weckruf gibt es nicht. Der Tick startet die Triage (BS §2.9.3, Punkt 3.5) bzw. schickt die Meldung `question` (Punkt 2.12). Die Session lebt weiter, ihr Slot bleibt belegt, und die offene Elicitation wartet auf die Antwort.

**Kontext des Workers.** Die Runtime puffert den Text der `agent_message_chunk`-Updates seit dem letzten Tool-Call. Meldet der Adapter den Tool-Call von `AskUserQuestion` (`tool_call`), hält sie den Puffer an dessen ID fest; beim Eingang der Elicitation steht er als »Kontext des Workers« im Body jeder Frage des Aufrufs. Gekürzt wird vorn auf höchstens 4000 Zeichen samt `…` am Anfang: Es bleibt das Ende, also die Sätze unmittelbar vor dem Aufruf; ein leerer Puffer ergibt einen leeren Abschnitt. Der Worker-Vertrag verlangt, dass er dort unmittelbar vor dem Aufruf schreibt, woran er gerade ist und warum die Frage ihn blockiert (§2.9).

### 2.4 Live-Fenster

Solange die Elicitation offen ist, steht das Issue auf `backstube.status: asking`. Für diesen Status gilt:

- **Antwort:** Sind alle Fragen des Aufrufs erledigt (`done`, `rejected` oder `cancelled`), ist das Arbeits-Issue entsperrt, und die Backstube antwortet im Tick, der das sieht, auf die Elicitation mit `accept`. Je Frage des offenen Aufrufs (`ask_call:<run>`, §2.3): `question_<n>` ist der `title` der Option aus `answer.chosen` (bei Mehrfachauswahl die Liste in Optionsreihenfolge), `question_<n>_custom` ist `answer.reason`; eine eigene Antwort (`answer.own`) steht nur in `question_<n>_custom`, gefolgt von einer Leerzeile und `answer.reason`, wenn es eine gibt; eine Frage auf `rejected` oder `cancelled` bekommt kein `question_<n>` und `question_<n>_custom` = »Not answered: <Begründung aus dem Transition-Kommentar>« bzw. »Withdrawn: <Begründung>« (§2.11.2), ohne Begründung `no reason given`. Hat der Mensch eine Frage von Hand aus `blocked_by` genommen, ohne sie zu beantworten, bekommt sie kein `question_<n>`, sondern `question_<n>_custom` = »Still open: <id>«, wie `still open (<id>)` im Fortsetzungs-Prompt (§2.5). Den Titel nimmt die Backstube unverändert aus `decision.options`; eine Triage, die eine Option umbenennt, gäbe dem Worker ein anderes Label (§2.6 verbietet es).
- **Reihenfolge der Antwort:** Erst prüft die Backstube, ob die Session noch eine offene Elicitation hat (`asking` der Runtime). Dann schreibt sie `resume` des Arbeits-Issues (BS §2.9.3, Punkt 2.5) mit `backstube.status: running`, ohne die Session zu beenden; dann geht die Antwort hinaus, sodass ein Write, den der Worker gleich danach schickt, das Issue schon fortgesetzt findet; zuletzt in einer Transaktion die Buchführung des Runs: Wartezeit nach `asked_ms:<run>`, `asking_since` leer, `ask_call:<run>` gelöscht. Gibt es live nichts zu beantworten, weil die Session keine offene Elicitation mehr hat (`not_asking`) oder `ask_call:<run>` keine Fragen nennt (`no_open_call`), parkt die Backstube die Session sofort nach §2.5; der nächste Start setzt fort oder fällt zurück. Nimmt die Runtime die Antwort nicht mehr an, ist die Session eben geendet: `asking_since` bleibt, und das Parken ohne Fehlversuch folgt im nächsten Tick.
- **Zeit:** `phase_timeout_min` ruht (BS §2.9.3, Punkt 2.7 gilt nicht für `asking`). Stattdessen läuft das Live-Fenster `questions.live_wait_min` ab dem Eingang der Elicitation (`asking_since`, Default 120, §2.10). Die Wartezeit einer live beantworteten Frage zählt auch danach nicht zur Frist: `asked_ms:<run>` in `kv` summiert die abgeschlossenen Wartezeiten des Runs, und Punkt 2.7 rechnet `started_at + phase_timeout_min + asked_ms`. Eine Spalte braucht das nicht, denn nur die Frist des laufenden Runs liest den Wert. Das Parken schreibt ihn nicht: Ein geparkter Run läuft nie wieder, und die Fortsetzung ist ein neuer Run, dessen Frist ab seinem eigenen Start zählt.
- **Fenster abgelaufen:** Parken nach §2.5 (Punkt 2.7). Das Ende gehört noch zum Fenster: Sieht ein Tick genau zum Ende des Fensters die Antworten, antwortet er live; danach parkt die Session, auch wenn die Antworten schon vor diesem Tick eingegangen waren. Bei `questions.live_wait_min: 0` parkt der erste Tick nach dem Eingang, und die Triage startet trotzdem im selben Tick.
- **Session tot:** Endet der Agent-Prozess, während die Frage offen ist, oder stammt der Run von einer früheren Instanz, parkt die Backstube ohne Fehlversuch (Punkt 2.8, §2.5); Punkt 2.3 (Absturz) greift nicht, denn der Status ist `asking`.
- **Mensch hat Vorrang:** Überstimmt der Mensch die Session (BS §2.9.3, Punkt 2.1: Hold, Abbruch, `rejected`, `backstube.skip` oder ein anderer Assignee), parkt die Backstube sie, statt sie zu verwerfen; nur ein Issue, das nicht mehr im Backlog steht, beendet den Run als `killed`. Eine andere Phase zählt in Punkt 2.1 nur bei `backstube.status: running`: Setzt der Mensch `backstube.phase` um, während die Session fragt, parkt sie am Ende des Fensters, und der Start der neuen Phase setzt sie nicht fort (§2.5); kommt die Antwort vorher, steht das Issue wieder auf `running`, und Punkt 2.1 beendet die Session. Ein `resume` des Menschen setzt nach §2.5 fort. Punkt 2.2 beendet eine fragende Session nie: Eine offene Frage endet nur mit Antwort oder Parken.

> **Hinweis, Mehrfachauswahl und Notiz.** Der Adapter 0.113.0 hängt bei Mehrfachauswahl den Text aus `question_<n>_custom` als weitere gewählte Option an (Quelltext, `applyAskElicitationResponse`); das Modell liest eine Begründung dort also wie eine zusätzliche Wahl. Gebaut ist die Abbildung trotzdem wie oben: `answer.reason` steht auch bei Mehrfachauswahl in `question_<n>_custom`, und die Notiz erreicht den Worker, wenn auch als weitere Wahl. Kipp-Punkt: Ein Worker baut nachweislich auf einer solchen Notiz wie auf einer gewählten Option auf; dann bleibt `question_<n>_custom` bei Mehrfachauswahl leer, und die Begründung liest der Worker aus `answer.reason` im Backlog. Ein neuer Adapter, der Wahl und Notiz trennt, löst den Hinweis auf.

### 2.5 Parken und Fortsetzen

**Parken.** Lebt die Session, schickt die Backstube `session/cancel`; der Adapter zieht die offene Elicitation per `$/cancel_request` zurück, und der Turn endet mit `stopReason: cancelled` (§3.8). Die zurückgezogene Elicitation beantwortet die Backstube nicht mehr, auch nicht mit `decline`, und schickt keinen Prompt mehr. Danach beendet sie die Prozessgruppe, spätestens nach der Frist bis zum `SIGKILL` (BS §2.9.4), setzt den Run auf `parked` (mit `ended_at`, `asking_since` leer) und `backstube.status: waiting`, Letzteres nur, solange das Issue noch auf `asking` oder `running` steht. Der Slot ist frei. Ein Neustart der Backstube, während eine Session auf `asking` steht, parkt sie ebenso: Der Agent ist mit der Instanz geendet (BS §2.9.3, Punkt 2.8), der Run geht ohne Fehlversuch auf `parked`.

**Fortsetzen.** Ist das Arbeits-Issue entsperrt, entfernt `resume` den Status `waiting` (bzw. `asking` ohne lebende Session), und der Dispatch (BS §2.9.3, Punkt 3.1, vor neuen Claims) startet die Phase aus `backstube.phase` wie nach jeder Rückfrage. Ob fortgesetzt wird, erkennt der Start, nicht die Regel (§3.3): Nennt `backstube.session` des Issues einen Run auf `parked` in derselben Phase, startet er im Slot des Issues einen neuen Agent-Prozess und nimmt die Session wieder auf:

1. `initialize` wie bei jedem Start, dann `session/resume` mit der gespeicherten `acp_session` und denselben Angaben wie `session/new` (`cwd`, MCP-Server, `_meta` samt Hook der Sperrliste); bietet der Harness kein `resume`, aber `loadSession`, dann `session/load`, dessen Replay die Backstube nicht auswertet. Den Modus setzt sie wie beim Start (BS §2.11.2).
2. `session/prompt` mit dem Fortsetzungs-Prompt statt des Start-Prompts, fest englisch (BS §3.27).
3. Ein neuer Run mit `resumed_from` auf den geparkten, `attempts` unverändert; das Journal-Ereignis `session` trägt `resume: resumed` bzw. `loaded`, der Start selbst `resumed_from`.

Erst eine gestartete Session verbraucht, was sie fortsetzt: Danach löscht die Backstube `ask_call` des geparkten Runs und `resume_vetoes:<issue>` (§2.7). Scheitert der Spawn, bucht er wie jeder gescheiterte Start einen Fehlversuch, setzt `backstube.session` aber wieder auf den geparkten Run, damit der nächste Start erneut fortsetzt.

**Fortsetzungs-Prompt.** Je Frage des offenen Aufrufs ein Eintrag, nummeriert ab 1, getrennt durch `; `, der letzte mit Punkt:

```
Backstube resume. Your questions were answered while the session was parked: 1. "<question>" → "<label>" (by human), note: "<reason>"; 2. "<question>" → not answered: "<reason>"; 3. "<question>" → withdrawn: "<reason>". Continue the phase where you stopped. Do not ask these questions again.
```

`<question>` ist der Titel der Frage, `<label>` der Titel der gewählten Option, bei Mehrfachauswahl die Titel mit `, ` verbunden, bei einer eigenen Antwort deren Text. `(by triage)` statt `(by human)` steht, wenn `answer.by` die Triage-Identität ist; `, note: "…"` nur mit `answer.reason`. Eine Frage auf `rejected` oder `cancelled` ohne Begründung bekommt `no reason given`. Eine Frage, die noch offen ist, weil der Mensch das Issue ohne Antwort weiterlaufen ließ (Blocker per `backe issue resume` aufgehoben oder von Hand entfernt), steht als `<n>. "<question>" → still open (<id>)` da; der Worker fragt sie nicht erneut, macht ohne sie weiter oder wartet über den Batch aus BS §2.10.2 auf sie (`backstube-worker`, Abschnitt 1). Vetos aus §2.7 folgen als eigene Sätze; ein Prompt nur mit Vetos beginnt mit `Backstube resume.` und nennt keine Antworten.

**Rückfallweg.** Scheitert die Wiederaufnahme, startet die Phase frisch wie in BS §2.10.2 ohne Fehlversuch, mit dem gewöhnlichen Start-Prompt; der Worker liest die Antworten aus dem Backlog (§2.9). Die Gründe:

| Grund | Wann | Wo vermerkt |
| --- | --- | --- |
| `run_missing` | `backstube.session` nennt einen Run ohne Zeile, an dem aber Fragen hängen (`backstube.ask.run`): Die `state.db` ging verloren | Start (`resume_fallback`) |
| `no_session` | der geparkte Run hat keine `acp_session` | Start |
| `cwd_missing` | das Arbeitsverzeichnis des geparkten Runs fehlt; geprüft vor dem Vorbereiten, das es neu anlegte | Start |
| `cwd_changed` | das Vorbereiten liefert ein anderes Arbeitsverzeichnis | Start |
| `call_missing` | weder ein offener Aufruf (`ask_call`) noch ein gemerktes Veto: Für den Prompt gäbe es nichts | Start |
| `not_supported` | der Harness bietet weder `resume` noch `loadSession` | Ereignis `session` (`resume: {fallback}`) |
| `error` | `session/resume` bzw. `session/load` endet mit Fehler, samt Meldung | Ereignis `session` |

Bei den Gründen der Runtime öffnet derselbe Prozess danach `session/new`; bei denen des Starts versucht er die Wiederaufnahme gar nicht erst. Ohne offenen Aufruf setzt der Start trotzdem fort, wenn `resume_vetoes:<issue>` ein Veto enthält; der Prompt trägt dann nur die Vetos.

**Arbeitsverzeichnis.** Die Fortsetzung braucht dasselbe `cwd`; der Worktree eines offenen Issues bleibt nach BS §2.5.3 ohnehin stehen, ein Scratch-Verzeichnis ebenso, solange das Issue offen ist.

### 2.6 Inhalt der Frage für den Menschen

Ohne Triage baut die Backstube den Body deterministisch, englisch wie die Prompts:

- **Question:** Fragetext und Header aus dem Formular.
- **Options:** je Option Label und Beschreibung.
- **Worker context:** der Kontext des Workers (§2.3).
- **Asked in:** Arbeits-Issue, Phase, Run.

Mit Triage schreibt die Triage den Body einer Eskalation neu als **aufbereitete Entscheidungsvorlage** (§2.7), die der Mensch ohne Vorwissen beantworten kann:

1. **Frage** in einem Satz, so formuliert, dass sie ohne den Verlauf verständlich ist; der Wortlaut des Workers darunter.
2. **Hintergrund:** Ziel des Arbeits-Issues, wo der Worker steht, was die Quellen schon festlegen, je mit Beleg (Pfad und Abschnitt, ADR-Nummer, Entscheidungs-ID, Sprint-Slug).
3. **Warum es zum Menschen geht:** die Regel aus der Pflicht-Eskalation oder die fehlende Quelle.
4. **Optionen:** je Option Gründe dafür und dagegen und der **Impact**: was sich ändert, welche Teile betroffen sind, ob und wie teuer sich die Wahl später umkehren lässt. Die Kurzfassung des Impacts steht in `decision.options[].consequence`.
5. **Empfehlung** mit Begründung (`decision.recommended`) und Kipp-Punkt: was die Empfehlung kippen würde.

Optionen darf die Triage präzisieren, umbenennen nicht: Label und Reihenfolge bleiben, denn die Antwort an die Session nennt das Label des Workers. Eine Option, die die Quellen nahelegen und die fehlt, nennt sie unter Empfehlung als eigene Antwort.

### 2.7 Triage

Die Triage bleibt optional (`triage`, BS §2.10.3) und läuft als eigene Session mit eigenem Harness und Modell (`triage_harness`, BS §3.33). Gegenüber BS §2.10.3 gilt:

- **Auslöser:** Die Session startet im Tick nach dem Eingang der Elicitation, nicht erst nach dem Ende der Worker-Session. Ihr Arbeitsverzeichnis ist das der laufenden Worker-Session, im Modus `repo` und nur lesend; sie sieht damit auch nicht committete Zwischenstände.
- **Kontext:** die Fragen mit Body (samt Kontext des Workers), das Arbeits-Issue mit Kommentaren, das Ziel des Sprints aus dem Start-Prompt (BS §2.10.3), das Arbeitsverzeichnis, die Quellen der Vorab-Klärung (BS §2.10.4) in deren Reihenfolge. Den Verlauf der Worker-Session sieht sie nicht; was sie davon braucht, steht im Kontext des Workers.
- **Ergebnisse** wie BS §2.10.3 (`answered`, `invalid`, `escalated`) mit demselben Spielraum (begründet und umkehrbar). `escalated` schreibt den Body als aufbereitete Entscheidungsvorlage nach §2.6.
- **Skill:** `backstube-clarify` trägt beides, die Prüfung (Quellen, Spielraum, Pflicht-Eskalation) und die Aufbereitung nach §2.6; `backstube-triage` regelt die Writes.
- **Veto** wie BS §2.10.3, mit Fortsetzung statt Neustart, wenn die Session dazu noch passt: `backstube.session` des Arbeits-Issues nennt den Run, der die vetierte Frage gestellt hat (`backstube.ask.run`), oder eine seiner Fortsetzungen (Kette über `resumed_from`), und das Issue steht noch in dessen Phase und ist nicht erledigt. Dann gilt:
  - Steht die vetierte Frage noch im offenen Aufruf des Runs (`ask_call:<run>`, §2.3), hat die Session die alte Antwort nie bekommen: Die Backstube parkt nichts und merkt sich nichts, denn die Antwort im Live-Fenster bzw. der Fortsetzungs-Prompt trägt die neue Antwort, und bis dahin hält `blocked_by` die Session.
  - Lebt die Session (Status `running` oder `asking`, Issue nicht auf `on_hold`), parkt die Backstube sie nach §2.5, statt dass Punkt 2.2 sie beendet. Bei einem angehaltenen Issue parkt das Veto nichts, denn Punkt 2.1 hat dessen Session im selben Tick schon behandelt: Eine fragende (`asking`) hat er geparkt, für sie gilt der nächste Punkt; eine laufende (`running`) hat er beendet, und nach dem `resume` des Menschen startet die Phase neu.
  - Steht der Run schon auf `parked`, bleibt er es.
  - In beiden Fällen merkt sich die Backstube das Veto in `kv` `resume_vetoes:<issue>` als `[{id, old}]` (ID der Entscheidung, altes Label), jede Entscheidung einmal. `blocked_by` trägt es nicht bis zur Fortsetzung, denn `resume` entfernt es; deshalb `kv`. Nach der Antwort des Menschen setzt der Start die Session mit dem Satz »The human vetoed the answer to "<question>" ("<old label>") and decided "<label>", note: "<comment>". Revise what you built on the old answer, then continue the phase.« fort, angehängt an den Fortsetzungs-Prompt aus §2.5; `note` steht nur mit `answer.reason`. Das alte Label eines Vetos gegen `invalid` ist `not answered`, denn die Session bekam damals »Not answered: …«. Fehlt das alte Label sonst, weil die Frage seither noch einmal bewegt wurde, merkt sich die Backstube nichts.
  - Sonst (erledigtes Arbeits-Issue, Frage ohne `backstube.ask`, eine andere Session wie ein frischer Run der nächsten Phase, eine andere Phase, ein beendeter oder toter Run) gilt der Weg aus BS §2.10.3 mit Neustart der Phase.

### 2.8 Mehrfachauswahl in Entscheidungen

Eine Entscheidung mit `decision.multi: true` nimmt in `answer.chosen` eine Liste von mindestens einem `key` an, ohne Wiederholung, in der Reihenfolge der Optionen. `backe issue decide <id> <key>... [--reason <md>]` schreibt mehrere `key`s nur bei `decision.multi`; CLI und UI zeigen die Optionen als Mehrfachauswahl. Ohne `decision.multi` ist `answer.chosen` ein einzelner `key` (§2.11.1).

### 2.9 Worker-Vertrag

`backstube-worker` regelt Fragen so (Abschnitt »Questions« des Skills; BS §2.8, Punkte 1 und 7, verweist hierher):

- **Fragen mit dem Werkzeug des Harness.** Hat die Session ein Fragewerkzeug (`AskUserQuestion`), fragt sie damit, wo immer ein Skill den Menschen fragen würde. Sie sammelt, was die Phase gerade blockiert, in einen Aufruf mit bis zu vier Fragen, je mit zwei bis vier Optionen samt einzeiliger Beschreibung; blockieren mehr als vier, stellt sie die vier, die am meisten blockieren, und den Rest nach den Antworten.
- **Zuerst den Zwischenstand sichern.** Im Modus `worktree` committet sie Spec- oder Plan-Entwurf und Teilarbeit vor dem Aufruf, damit der Rückfallweg (§2.5) sie findet; in `integrate` nie einen unfertigen Merge mit Konfliktmarkern.
- **Kontext zuletzt.** Danach, unmittelbar vor dem Aufruf, schreibt sie in ihrer Antwort zwei bis fünf Sätze: woran sie ist, was die Frage blockiert, was sie schon geprüft hat. Zwischen diesen Sätzen und `AskUserQuestion` steht kein Tool-Call, denn die Runtime hält nur den Text seit dem letzten fest; er geht als Kontext des Workers ins Issue (§2.3).
- **Keine Vorab-Entscheidung.** Die Session entscheidet offene Fragen nicht selbst; was das Projekt schon entschieden hat, findet die Triage. Prozessfragen (BS §2.5.6) beantwortet sie weiter selbst nach dem Prompt, und in der Phase `spec` sammelt sie weiter die Vorgaben aus den Quellen der Vorab-Klärung (BS §2.5.2). `backstube.predecided` schreibt sie nicht mehr. Dasselbe gilt für die Eingangsprüfung (`backstube-intake`): Was unklar bleibt, fragt sie, statt in den Quellen eine Antwort zu suchen.
- **Nach der Antwort** liest sie die Antwort im Tool-Ergebnis bzw. im Fortsetzungs-Prompt. Eine Antwort »Not answered: …« heißt: Die Frage war ungültig; »Withdrawn: …« heißt: Sie ist hinfällig geworden; die Begründung steht jeweils dabei. Zu »Still open: <id>« bzw. `still open (<id>)` siehe §2.4 und §2.5.
- **Ohne Fragewerkzeug** (ein Harness ohne Elicitation) gilt der Weg aus BS §2.10.2 mit Issue-Batch und Neustart unverändert, ohne Vorab-Klärung im Worker.
- **Freigaben** (Plan-Gate, BS §3.8) und Änderungen, die dem Menschen vorbehalten sind (ADRs, Masterplan, Proposal-Index, BS §2.5.7), stellt sie weiter als Entscheidung im Batch, der den Abschluss ersetzt (BS §2.10.1, §2.10.2), nicht über das Fragewerkzeug.

### 2.10 Datenmodell und Konfiguration

- `runs` (BS §2.9.1) hat `acp_session TEXT` (ID der Session aus dem Journal-Ereignis `session`, bei jedem Run gesetzt, dessen Session angelegt wurde), `resumed_from TEXT REFERENCES runs(id)` und den Status `parked`; `asking_since TEXT` hält den Eingang der offenen Elicitation und ist sonst `NULL`. Eine `state.db` der Schema-Version 1 bekommt die Spalten beim Öffnen per Migration auf Version 2.
- `kv` (BS §2.9.1): `ask_call:<run>` (IDs der Fragen des offenen Aufrufs in Feldreihenfolge, §2.3), `asked_ms:<run>` (Summe der abgeschlossenen Wartezeiten in ms, §2.4), `resume_vetoes:<issue>` (gemerkte Vetos `[{id, old}]`, §2.7). Der Reaper räumt `asked_ms` jedes Runs ab, der nicht mehr `running` ist, und `ask_call` jedes Runs, der weder `running` ist noch als geparkter Run die `backstube.session` seines unerledigten Issues; `resume_vetoes` löscht der nächste gelungene Start einer Session des Issues (§2.5), der Reaper den eines erledigten (`done`, `cancelled`, `rejected`) oder nicht mehr vorhandenen Issues.
- Neue Werte von `backstube.status`: `asking`. Neue Properties an Fragen: `backstube.ask` (`json`, `{"run": "<run>", "field": "question_<n>"}`). Der Entscheidungstyp mit `type`, `decision` und `answer` steht in §2.11.
- Config der Backstube (BS §2.3.5): `questions.live_wait_min`, ganze Minuten ab `0`, Default 120; `0` parkt im ersten Tick nach dem Eingang. Wie jede Betriebsgröße liest die Instanz den Wert bei ihrem Start.
- Lesemodell (BS §2.14): Die Zustände stehen am Run: `asking_until` (Ende des Live-Fensters, `asking_since` plus `questions.live_wait_min`) nur an einem Run auf `running` mit offener Frage, der Status `parked` am geparkten Run, `resumed_from` an seiner Fortsetzung. `backe loop status` nennt sie in der Spalte Status der Runs (»asking until <Zeit>« bzw. »parked«, in der Sprache des CLI). Wie der Tab Loop sie zeigt, regelt UI (UI §2.18).

### 2.11 Entscheidung als Issue-Typ

Eine Entscheidung bleibt ein Issue (ADR-015): Andere Issues hängen per `depends_on` oder `blocked_by` an ihr, Projekte, Sprints, Kommentare und Sync gelten unverändert, und `next` überspringt, was an einer offenen Entscheidung hängt. Neu ist, dass `backe` sie als Typ kennt und ihre Regeln selbst durchsetzt, statt sie Skills und Schreibern zu überlassen.

#### 2.11.1 Felder

Drei eingebaute Felder kommen zu BK §2.4 hinzu; sie stehen in dieser Reihenfolge nach `created` und vor `props`:

```markdown
---
id: bk-q4m7d
title: Soll der Export auch Sub-Issues enthalten?
type: decision
state: done
creator: claude-1
assignee: spw
created: 2026-12-08T09:12:00Z
decision:
  options:
    - {key: a, title: Nur Top-Level, consequence: "Export bleibt flach; Sub-Issues fehlen im Report."}
    - {key: b, title: Mit Sub-Issues, consequence: "Export wird verschachtelt; der Report-Parser muss mit."}
  recommended: b
  own: true
answer:
  chosen: b
  by: spw
  reason: Der Report braucht die Pakete samt Findings.
  at: 2026-12-08T10:40:00Z
props:
  backstube.asked_by: bk-7f3k2
---
```

| Feld | Pflicht | Regel |
| --- | --- | --- |
| `type` | nein | einziger Wert `decision`; ohne `type` ist das Issue eine Aufgabe. Wird beim Anlegen gesetzt und ist danach unveränderlich |
| `decision.options` | bei `type: decision` | zwei bis fünf `{key, title, consequence}`, Regeln wie BK §2.25 (`key` aus Buchstaben, Ziffern, `-`, `_`, höchstens 24 Zeichen, eindeutig; `title` eine Zeile; `consequence` ein bis drei Sätze, darf leer sein) |
| `decision.recommended` | nein | ein `key` aus `options` |
| `decision.multi` | nein | `true` erlaubt mehrere `key`s in der Antwort (§2.8); Default `false`; als Eingabe (CLI, MCP) ist auch `false` erlaubt, gespeichert wird nur `true` |
| `decision.own` | nein | `true` erlaubt eine eigene Antwort statt einer Option; Default `false`; Eingabe wie bei `multi` |
| `answer.chosen` | `chosen` oder `own` | ein `key` aus `options`, bei `multi` eine Liste (§2.8) |
| `answer.own` | `chosen` oder `own` | eigene Antwort als Markdown, nicht leer; nur bei `decision.own` und nie zusammen mit `chosen` |
| `answer.by` | ja | Handle des Users, dessen Key den Commit der Antwort signiert; ob Mensch oder Agent, sagt seine Identität (BK §2.12) |
| `answer.reason` | nein | Begründung als Markdown |
| `answer.at` | ja | UTC, von `backe` gesetzt |

Innerhalb von `decision` und `answer` stehen die Unterfelder in der Reihenfolge der Tabelle. `decision` ist bei `type: decision` Pflicht und sonst verboten. `answer` steht genau dann da, wenn eine Entscheidung `done` ist. Der Body bleibt freies Markdown für die Entscheidungsvorlage (BK §2.25, §2.6); Optionen liest `backe` bei einer Entscheidung nur noch aus `decision.options`, nie aus dem Body.

`decision` lässt sich ändern, solange keine Antwort steht (`issue.edit` mit `set.decision`, ganzer Wert mit Vorbedingung `from`); so präzisiert die Triage Folgen und Vorschlag (§2.6). Danach gilt es als Teil der Antwort und ist unveränderlich bis zum `reopen`.

#### 2.11.2 Lebenszyklus

```
 todo ──decide──→ done
  │ ↑                │
  ↓ │ resume         │ reopen (Antwort geht in den Transition-Kommentar)
 on_hold             ↓
                    todo
 todo / on_hold ──→ rejected   Frage ungültig, reason
 todo / on_hold ──→ cancelled  hinfällig, reason
```

- **States:** `todo` (offen), `on_hold` (zurückgestellt), `done` (entschieden), `rejected` (ungültig), `cancelled` (hinfällig). `backlog`, `in_progress`, `review` und `blocked` gibt es für Entscheidungen nicht; ein Write, der sie setzt, scheitert wie ein unzulässiger Übergang (BK §2.6), mit Hinweis auf `backe issue decide`. `workflow.strict` ändert daran nichts.
- **Anlegen** immer in `todo`.
- **`done` nur über `decide`** (§2.11.3). Ein `issue move <id> done` scheitert mit Hinweis auf `backe issue decide <id>`. `decide` geht aus `todo` und aus `on_hold`; `paused_from` entfällt dabei.
- **`reopen`** führt aus `done`, `rejected` und `cancelled` immer nach `todo` (`--to` mit einem anderen State scheitert). Aus `done` entfernt es `answer` und legt die alte Antwort unverändert als Feld `answer` ins Frontmatter des Transition-Kommentars (BK §2.7), im selben Commit; der Text des Kommentars bleibt die Begründung des Reopens, ohne Begründung ist er leer, und der Kommentar entsteht trotzdem. So bleibt die Historie einer Entscheidung ohne Git lesbar, und die Backstube liest das alte Label für den Veto-Prompt (§2.7) aus dem jüngsten Transition-Kommentar mit `answer`, unabhängig von der Locale.
- **Kein Claim:** `issue claim` und `next --claim` scheitern an einer Entscheidung; `next` reicht sie nie aus.
- **Keine Sub-Issues:** Eine Entscheidung hat keine Kinder; `parent` auf eine Entscheidung scheitert. Eine Entscheidung selbst darf einen Parent und `depends_on` haben.
- **Als Blocker** zählt eine Entscheidung wie jedes Issue (BK §2.6, §2.22): erledigt bei `done`, `rejected` oder `cancelled`; der Hinweis auf ein nicht beseitigtes Hindernis bei `rejected` und `cancelled` bleibt.

#### 2.11.3 Antworten

Neue Operation, im Batch und als eigener Write:

```json
{"op":"issue.decide","id":"bk-q4m7d","answer":{"chosen":"b","reason":"…","at":"2026-12-08T10:40:00Z"}}
```

- **Vorbedingung:** `type: decision`, State `todo` oder `on_hold`, keine Antwort. `by` setzt `backe` aus dem Akteur des Writes und schreibt es nicht in die Operation. `at` ist ein erzeugter Wert (BK §2.16.4): In der Eingabe ist es optional, fehlt es, setzt `backe` es aus der Uhr des schreibenden Prozesses, und die aufgezeichnete Operation trägt es immer. Das Batch-Tool von MCP und UI verwirft ein vom Client mitgegebenes `at`; in `backe batch` auf der CLI gilt der Wert des Signierers, wie die Commit-Zeit, die er selbst setzt.
- **Prüfung:** `chosen` aus `options`; eine Liste nur bei `multi`; `own` nur bei `decision.own`; genau eins von `chosen` und `own`.
- **Replay:** Ist das Issue schon `done` mit derselben Wahl bzw. derselben eigenen Antwort, ist die Operation ein No-op; sonst eine Verletzung (Konfliktablage, BK §2.16.4). Zwei Menschen, die parallel verschieden entscheiden, sehen also einen Konflikt statt einer still überschriebenen Antwort.
- **CLI:** `backe issue decide <id> [<key>...] [--own <text>] [--reason <md>]`; ohne Antwort zeigt es Frage, Optionen und Vorschlag, dazu die übrigen offenen Fragen desselben Aufrufs (§2.11.5). Eine Antwort schreibt keinen Kommentar mehr, denn `answer.reason` trägt die Begründung.
- **MCP:** Tool `issue_decide` (`id`, `chosen`, `own`, `reason`); Operation `issue.decide` in `batch`.
- **Anlegen:** `backe issue create --type decision --decision <json>` (der Wert von `decision`, inline oder `@datei`); `issue_create` bekommt `type` und `decision`. `issue edit --decision <json>` (MCP: `issue_update` mit `decision`) ersetzt ihn, solange keine Antwort steht. Ein Batch darf eine Entscheidung per Platzhalter anlegen und im selben Commit beantworten.
- **Wer antworten darf:** jeder mit Schreibrecht (UI §2.9.6); `answer.by` hält fest, wer es war.

#### 2.11.4 Wer entscheidet

Mit `answer.by` steht an jeder Antwort, wer sie gegeben hat; `kind` als Property entfällt. Damit gilt:

- **Fragen an die Triage** sind Entscheidungen mit der Triage-Identität als Assignee. Die Triage bündelt offene Entscheidungen (`todo`) mit ihrem Assignee, wie BS §2.10.3 Fragen mit `kind: question` bündelt.
- **Ergebnisse der Triage** (BS §2.10.3): `answered` ist ein `issue.decide` der Triage-Identität, `answer.reason` mit Begründung und Belegen; `invalid` ist `rejected` mit Begründung; `escalated` setzt den Body neu, präzisiert `decision` (§2.6) und setzt den Assignee auf den Menschen. Den Typ ändert keins davon; `backstube.route` bleibt wie in BS §2.10.3.
- **Antworten sind keine Regeln** (BS §3.7): Eine beantwortete Entscheidung gilt für die Frage, die sie stellt, und für die Arbeit, die an ihr hängt; als Quelle für andere Fragen zählt sie nicht. Was im Projekt gilt, steht in Proposals und ADRs.
- **Abfragen:** `backe issue list --type decision`, mit `--state` und `--prop` wie jedes Issue. JSON trägt `type`, `decision` und `answer` als eigene Felder.
- **Freigaben und Eskalationen** tragen ihre festen Werte als `decision.options` und `decision.own: false`: die Entscheidungen der Backstube (`creator: backstube`: Plansatz, Proposal-Freigabe, Eskalation, BS §2.10.1; eine Eskalation bekommt `continue` und `hold`, BS §2.7.4) ebenso wie das Plan-Gate, das der Worker im Abschluss stellt (BS §2.5.2, §2.9); »Hinweis« bei `revise` steht in `answer.reason`.
- **Veto** (BS §2.10.3) ist ein `reopen` einer Entscheidung, die die Triage beantwortet (`answered`) oder verworfen (`invalid`) hat; die Backstube erkennt es an `backstube.route`, die nicht mehr zum State passt, und setzt den Assignee auf den Menschen.

#### 2.11.5 Fragebogen in der Ansicht

Ein `AskUserQuestion`-Aufruf ergibt bis zu vier Entscheidungen, eine je Frage (§2.3). Gespeichert bleiben sie einzeln; zusammen zeigen sie CLI und UI: Entscheidungen mit derselben `backstube.ask.run` sind ein Fragebogen. `backe issue decide <id>` ohne Antwort nennt die übrigen offenen Fragen des Fragebogens mit ID und Titel; Schnellansicht im Tab Loop und Issue-Tab zeigen sie untereinander, und »Wählen« in einem Fragebogen schreibt jede beantwortete Frage als eigenes `issue.decide` in einem Batch (UI §2.9.6, §2.18). Der Fragebogen zeigt offene Fragen in `todo` oder `on_hold` sowie Fragen, die die Triage schon beantwortet hat, mit ihrer Antwort und dem Knopf Veto.

#### 2.11.6 Formatversion und Umstellung

Der Typ hebt die Formatversion des Backlogs auf `2` (BK §2.15.3); `backe init` legt Version `2` an. Ältere `backe`-Versionen lesen ein Backlog der Version `2` nur noch (BK §2.15.3). `backe` dieser Version arbeitet in einem Backlog der Version `1` weiter, mit einem Schreibmodus: Alle Regeln aus §2.11 hängen an `type: decision`, und das gibt es dort nicht. Abgelehnt mit Hinweis auf `backe backlog migrate` wird nur, was den Typ einführte, also `type`, `decision`, `answer` und `issue.decide`; `issue decide` schreibt dort Kommentar, Property und `done` (BK §2.25). Der Sync läuft unverändert. `backe loop run` und `start` verlangen Version `2`, denn die Backstube legt Fragen als Typ an. Ungepushte lokale Commits einer Entscheidung aus Version `1` spielt der Replay nach den Regeln von Version `2` ab: Ein einzelnes lokales `issue.edit` von `decision.chosen` auf eine umgestellte Entscheidung gilt als gewöhnliche Property und lässt `answer` unberührt; ein lokaler Entscheidungs-Batch der Version `1` (Kommentar, Property, Move nach `done`) scheitert als Ganzes und landet in der Konfliktablage.

`backe backlog migrate [--dry-run]` stellt um, nur für Admins, synchron mit dem Remote wie ein Claim (BK §2.16.5): Erst läuft eine Sync-Runde, die ungepushte lokale Commits noch nach den Regeln von Version `1` einspielt, dann folgt die Umstellung als ein signierter Commit mit der Operation `backlog.migrate` (je umgestelltem Issue `type`, `decision`, State und `answer` samt `from_commit`, dem Commit, der es zuletzt nach `done` brachte; nie im Batch):

- **Wer umgestellt wird:** jedes Issue mit `props.kind` `decision` oder `question`.
- **Felder:** `type: decision`; `decision.options`, `recommended` und `multi` aus den Properties, ersatzweise die Optionen aus dem Body nach BK §2.25; eine Eskalation der Backstube ohne Optionen (`creator: backstube` ohne `backstube.asked_by`) bekommt `continue` und `hold`. `decision.own` ist `false` bei `creator: backstube`, sonst `true`; das erhält, was heute angenommen wird (BK §2.25), auch für ein altes Plan-Gate des Workers.
- **State:** `backlog`, `in_progress`, `review` und `blocked` werden `todo` (`blocked_by` und `paused_from` entfallen); `on_hold` bleibt mit `paused_from: todo`; `done`, `rejected`, `cancelled` bleiben.
- **Antwort** einer `done`-Entscheidung: `chosen` aus `decision.chosen`, wenn der Wert ein `key` ist bzw. bei `multi` aus `key`s besteht, sonst `own` mit dem Wert; `by` der Signierer und `at` die Zeit des Commits, der das Issue zuletzt nach `done` brachte; `reason` der Kommentar aus diesem Commit, wenn es einen gibt. Stehen `decision.chosen`, die geltenden Optionen (aus `decision.options`, sonst aus dem Body) oder `decision.multi` heute anders da als in diesem Commit, gehört die Wahl nicht seinem Signierer: Die Entscheidung bleibt eine Aufgabe und steht im Bericht (`answer_changed_after_done`).
- **Aufgeräumt:** `props.kind`, `decision.options`, `decision.recommended`, `decision.multi`, `decision.chosen`.
- **Nicht umstellbar** sind Entscheidungen ohne gültige Optionen, `done` ohne `decision.chosen`, `done` ohne gültig signierten Commit, der sie zuletzt nach `done` brachte, `done` mit einem `decision.chosen`, das weder zu den Optionen passt noch als eigene Antwort erlaubt ist, und Entscheidungen mit Sub-Issues. Sie bleiben Aufgaben mit ihren Properties und stehen im Bericht, damit der Mensch sie neu anlegt oder abschließt.
- **`--dry-run`** zeigt den Bericht, ohne zu schreiben.
- **Replay:** `backlog.migrate` gilt nur, wenn die Operation genau der Umstellung des Stands entspricht, auf den sie trifft, mit den Done-Commits, die sie nennt; sonst ist sie veraltet und geht in die Konfliktablage (BK §2.16.4). Landet die eigene Umstellung so nicht auf dem Remote, oder lag dort schon die eines anderen Admins, meldet `backe backlog migrate` einen Konflikt mit dem Hinweis, es erneut auszuführen.
- **Verifikation** (BK §2.13): `answer.by` muss dem Signierer des Commits entsprechen, der die Antwort setzt, und `type` entsteht nur mit dem Issue. Einzige Ausnahme ist der Commit mit `backlog.migrate`: Dort rechnet `verify` die Umstellung aus dem Stand des Parents und der Historie neu: Der Akteur ist Admin, der Commit ändert nur die umgestellten Issues und `version` in der Config, jede gesetzte Antwort gleicht dem Commit, der das Issue zuletzt nach `done` brachte (`from_commit`; `by` und `at` gleich dessen Signierer und Zeit, `chosen` bzw. `own` gleich `decision.chosen` davor, `reason` gleich seinem Kommentar), und jedes gesetzte `type` steht an einem Issue mit `props.kind` davor. Für alle umgestellten Issues, auch offene ohne Antwort, tritt diese Rechnung an die Stelle der Prüfung von `answer.by` und `type`. Ein Admin kann so keine Antwort und keinen Entscheider erfinden; was die Prüfung nicht nachrechnen kann, ist eine Verletzung. Eine Quarantäne mit `reverted` darf einen Commit mit `backlog.migrate` aus ihrer eigenen Historie (Vorfahre ihres Parents) umkehren, wenn sie jede seiner Dateien, auch solche ohne Entität, Byte für Byte auf den Stand seines Parents zurücksetzt; für dessen Issues entfällt dann nur die Unveränderlichkeit von `type`, `answer.by` bleibt geprüft, und `verify` nimmt die Umkehr an.

Lokale Commits eines Hosts, die vor der Umstellung noch nicht synchronisiert waren und eine umgestellte Entscheidung berühren, scheitern beim Replay an ihrer Vorbedingung und landen in der Konfliktablage (BK §2.16.4). `backe loop doctor` meldet ein Backlog der Version `1` und nennt `backe backlog migrate`.

## 3. Designentscheidungen

### 3.1 Das Fragewerkzeug des Harness statt eines Skill-Overrides

Skills wie `brainstorming` fragen mit `AskUserQuestion`; über ACP ist das eine standardisierte Elicitation, die jeder Harness mit Form-Elicitation gleich liefert. Die Backstube fängt die Frage damit an der Protokollgrenze ab statt im Verhalten des Modells, und der Skill-Override für Fragen entfällt. Verworfen: weiter per Skill übersteuern (das Modell muss die Regel jedes Mal anwenden, und die Session endet bei jeder Frage).

### 3.2 Erst live warten, dann parken

Viele Fragen beantwortet die Triage in Minuten, und ein Mensch am Rechner antwortet oft sofort; dann läuft der Turn ohne Bruch weiter. Ein Mensch, der nicht antwortet, darf aber keinen Slot halten (BS §3.6). Das Live-Fenster begrenzt den Preis auf `questions.live_wait_min` je Frage; zwei Stunden decken eine Antwort am selben Arbeitsblock und Triage-Sessions, die auf einen freien Platz warten. Verworfen: unbegrenzt warten (Slot und Sprint stehen), sofort parken (jede schnelle Antwort kostet eine Wiederaufnahme).

### 3.3 Fortsetzen per `session/resume`, Neustart nur als Rückfall

Die gespeicherte Session trägt den vollen Kontext: Überlegungen, gelesene Dateien, den Stand des Dialogs. ACP standardisiert die Wiederaufnahme, und der Adapter bietet sie an. Der Neustart der Phase bleibt als Rückfall, weil der Verlauf auf dem Host liegt und verloren gehen kann; das Backlog bleibt damit die Wahrheit (BS §3.17). Verworfen: Verlauf selbst speichern und als Prompt einspielen (ein zweites Transkriptformat neben dem des Harness).

Ob fortgesetzt wird, entscheidet der Start der Phase, nicht die Reconcile-Regel: Punkt 3.1 plant wie nach jeder Rückfrage einen Start, und der Start erkennt die Wiederaufnahme an `backstube.session` (§2.5). So hat der Dispatch nur einen Startpfad, und eine verlorene `state.db` ist ein erkennbarer Rückfallgrund: Die Session nennt einen Run ohne Zeile, an dem Fragen hängen (`run_missing`). Verworfen: die Wiederaufnahme schon in Punkt 3.1 planen (ohne Run-Zeile sähe ein Issue mit verlorener Session dort aus wie eines ohne Rückfrage, und der Grund ginge verloren).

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
- **Subagents fragen nicht:** Ein Subagent, den die Session per Agent-Tool im Vordergrund startet, hat `AskUserQuestion` nicht in seinem Werkzeugsatz, obwohl die Hauptsession es hat; es kommt keine Elicitation (geprüft am 2026-12-15, Abschnitt `subagent` desselben Skripts, Adapter 0.113.0). Rückfragen stellt deshalb nur die Hauptsession; ein Subagent gibt seine offene Frage mit dem Ergebnis zurück.

Damit ist der Rückfallweg aus §2.5 nur für verlorene Sessions, fehlendes `cwd` und Harnesses ohne Wiederaufnahme nötig, nicht für das Parken selbst.

### 3.9 Entscheidung als eingebauter Typ

Eine Entscheidung hat einen anderen Lebenszyklus als eine Aufgabe: Niemand arbeitet an ihr, niemand reviewt sie, und `done` ohne Antwort ist ein Fehler, kein Zustand. Solange das Konvention ist, hängt jede Garantie daran, dass Skill, Triage, UI und Mensch sie einhalten; als Typ prüft `backe` sie bei jedem Write und im Replay. Entscheidungen bleiben Issues, denn `depends_on`, `blocked_by` und `next` tragen sie schon (ADR-015). Die Formatversion fängt den Umbau ab: Ein Client, der den Typ nicht kennt, liest nur noch. Verworfen: nur `decide` schärfen und `by`/`reason` als Properties schreiben (kein Lebenszyklus, `done` ohne Antwort bliebe möglich); den Typ als Regel an `props.kind` hängen (reservierte Property-Namen gegen BK §2.24, und ältere Clients schrieben ohne die Regel weiter, sodass ihre Writes im Replay plötzlich Verletzungen wären).

### 3.10 Antwort als Datensatz statt Kommentar

Wahl, Wer, Warum und Wann gehören zusammen und werden zusammen gelesen: von der Backstube für die Antwort an die Session, von der UI für den Block »Entscheidung«. Als ein Feld kommen sie in einem Read und ohne Deutung eines Kommentars. `by` ist redundant zur Signatur, aber ohne Git-History lesbar; `backe` prüft beides auf Gleichheit wie bei `creator`. Verworfen: Begründung weiter als Kommentar (zwei Quellen für eine Antwort, und welcher Kommentar die Antwort ist, müsste man erraten).

### 3.11 Eine Frage je Issue, der Fragebogen ist eine Ansicht

Die Triage entscheidet je Frage, ein Mensch beantwortet die eine sofort und die andere später, ein Veto trifft genau eine Antwort. Ein Issue mit mehreren Fragen hätte für jedes davon Teilzustände. Was zusammengehört, zeigt die Ansicht über `backstube.ask.run`, ohne dass das Modell es tragen muss. Verworfen: mehrere Fragen in einem Issue (Teilantworten und Teil-Veto im Kern); Sub-Issues je Frage unter einem Fragebogen-Issue (ein Parent ohne eigene Bedeutung, dessen `done` nur die Kinder spiegelt).

### 3.12 Wer entschieden hat, steht an der Antwort, nicht im Typ

Wer entschieden hat, ist ein Nachweis an der Antwort: `answer.by` nennt Mensch oder Triage, `reason` und `at` stehen daneben, und das Veto setzt daran an. Eine Unterscheidung nach Art der Frage braucht es nicht, denn keine Antwort ist eine Regel: Was im Projekt gilt, steht in Proposals und ADRs (BS §3.7). Dort ist es sichtbar, geht durch ein Review, und die Vorrangregel des Proposal-Index löst Widersprüche; Regeln in beantworteten Issues hätten nichts davon. So behält eine Frage vom Anlegen bis zur Antwort ihren Typ, auch über eine Eskalation. Verworfen: `kind` als zweite Unterscheidung neben `answer.by` (zwei Felder, die sich widersprechen können).

## 4. Was offen bleibt

### 4.1 Was dieses Proposal in BS abgelöst hat

Diese Stellen hat dieses Proposal abgelöst. Seit dem Bau beschreibt BS sie als Ist, knapp und mit Verweis hierher; für Einzelheiten geht RF dort vor (Vorrangregel im Proposal-Index). Die Tabelle hält fest, was sich geändert hat:

| Stelle | Was sich ändert |
| --- | --- |
| BS §2.3.5 | `questions.live_wait_min` (§2.10) |
| BS §2.8 | Punkt 1 (Wiedereinstieg) und Punkt 7 (Rückfragen) nach §2.9 |
| BS §2.9.1 | `runs`: `acp_session`, `resumed_from`, `asking_since`, Status `parked`; `kv`: `ask_call`, `asked_ms`, `resume_vetoes` (§2.10) |
| BS §2.9.3 | Punkte 2.1, 2.2, 2.5, 2.7, 2.8 für `asking` und `parked`; Punkt 3.1 setzt geparkte Sessions fort; Punkt 3.5 startet die Triage beim Eingang der Frage (§2.4, §2.5, §2.7) |
| BS §2.10, §2.10.1, §2.10.2 | Ablauf einer Rückfrage, Weiterführung (§2.2 bis §2.5) |
| BS §2.10.3 | Auslöser, Arbeitsverzeichnis, Body einer Eskalation, Veto mit Fortsetzung (§2.6, §2.7) |
| BS §2.10.4 | läuft nur noch in der Triage; Vorgaben der Phase `spec` bleiben (§2.9) |
| BS §2.11.2 | Client-Capability `elicitation`, Antwort auf Elicitations, Wiederaufnahme (§2.2, §2.5) |
| BS §3.6, §3.19, §3.31 | Begründung nach §3.1 bis §3.4 |

Skills: `backstube-worker` (§1 und »Questions« nach §2.9), `backstube-clarify` (Aufbereitung nach §2.6), `backstube-triage` (Auslöser nach §2.7); die Referenz-Skills aus BK §2.25 (`js-ts-project-audit`, `js-ts-audit-remediation`) legen offene Entscheidungen als `type: decision` an.

### 4.2 Offene Entscheidungen

- **Mehrere Triage-Sessions.** Die Triage-Identität hält höchstens eine Session (BS §2.10.3); mit Live-Fenstern kann eine wartende Triage Fenster verfallen lassen. Vorschlag: vorerst eine. Kipp-Punkt: Mehr als ein Viertel der Live-Fenster läuft ab, während Fragen an der Triage noch nicht begonnen sind.
- **Wert von `questions.live_wait_min` im Betrieb.** Default 120. Kipp-Punkt: Die Hälfte der Antworten kommt kurz nach Ablauf des Fensters (dann anheben), oder Slots fehlen für neue Claims, weil sie in Fenstern warten (dann senken).

### 4.3 Späterer Ausbau

- **Fragewerkzeug anderer Harnesses:** OpenCode liefert Fragen als Elicitation, aber in eigener Form (geprüft am 2026-12-15 mit `scripts/loop-probes/acp-ask-opencode.ts` gegen OpenCode 2.5.1): Das Tool heißt `question` ohne `_meta.claudeCode.toolName`, die Felder heißen `q<n>` und `q<n>_custom`, `message` ist der Titel des Formulars (»Questions«) statt des Fragetexts, und die Frage eines Subagents trägt eine `toolCallId` mit Präfix `<child-session>:` und `_meta["opencode/child-session"]` am Tool-Call. Die Unterscheidung aus §2.2 lehnt sie deshalb heute mit `not_ask_user_question` ab; für OpenCode braucht §2.2 eine zweite Erkennung, bis dahin gilt der Weg aus §2.9, »Ohne Fragewerkzeug«. Subagents fragen in OpenCode nur, wenn die Config es freigibt: Der eingebaute Subagent `general` hat `question: deny`, mit `agent.general.permission.question: allow` kommt seine Frage über die Hauptsession an. Bedingung: Ein solcher Harness läuft für Phasen mit Rückfragen.

## 5. Tests

- **Runtime gegen einen Fake-Agent über NDJSON:** Capability `elicitation.form` nur für Worker-Prozesse, nie für die Triage; Formular mit einer und mit vier Fragen, Einfach- und Mehrfachauswahl wird zu Issues mit korrekten `decision.options`, `decision.multi` und `backstube.ask`; `confirm_`-ID und MCP-Elicitation bekommen `decline`.
- **Antwort-Abbildung tabellengetrieben:** Option, Option mit Kommentar, eigene Antwort, Mehrfachauswahl, `rejected` ergeben je das erwartete `accept`-Formular und denselben Inhalt im Fortsetzungs-Prompt.
- **Reconcile als reine Funktion:** `asking` ruht für `phase_timeout_min`, und `asked_ms` verlängert die Frist danach; abgelaufenes Fenster parkt, eine Antwort genau am Ende des Fensters geht noch live hinaus; Antwort im Fenster antwortet und setzt fort ohne Session-Ende; jeder Grund aus Punkt 2.1 parkt; Punkt 2.2 beendet keine fragende Session; Neustart der Backstube und tote Session machen aus `asking` ein `parked` ohne Fehlversuch; Dispatch setzt geparkte Runs vor neuen Claims fort; Fenster `0` parkt im ersten Tick, und die Triage startet trotzdem.
- **Antwort im Fenster:** ohne offene Elicitation (`not_asking`) oder ohne offenen Aufruf (`no_open_call`) sofort parken; eine Antwort, die die Runtime nicht mehr annimmt, lässt `asking_since` stehen.
- **Wiederaufnahme:** `session/resume` mit gespeicherter ID und denselben Angaben wie `session/new`; Rückfall auf `session/load`, dann auf Neustart mit jedem Grund aus §2.5, jeweils ohne Fehlversuch und mit Grund im Journal; gescheiterter Spawn behält den geparkten Run in `backstube.session`.
- **Kontext des Workers:** Puffer seit dem letzten Tool-Call vor `AskUserQuestion`, gekürzt vorn auf 4000 Zeichen samt `…`, leerer Puffer ergibt einen leeren Abschnitt.
- **E2E gegen echtes `backe`** mit dem Fake-Agent (`test/loop/engine.e2e.test.ts`): Triage antwortet im Fenster; ohne Triage läuft das Fenster ab, der Slot nimmt ein anderes Issue, und die Antwort setzt die Session fort; Neustart der Backstube während einer offenen Frage; Veto während die Session läuft, Fortsetzung mit dem Veto-Satz.
- **Veto mit Fortsetzung:** laufende Session wird geparkt und mit Veto-Prompt fortgesetzt; geparkte bekommt den Absatz zusätzlich; erledigtes Arbeits-Issue bleibt bei »Nacharbeit nach Veto«.
- **Zeit nur über Fake Timers**, Ereignisse der Runtime über den Fake-Agent; keine echten Wartezeiten.
- **Entscheidungstyp, Schema:** `decision` Pflicht genau bei `type: decision`; `answer` genau bei `done`; `options` zwei bis fünf mit gültigen `key`s; `recommended` aus `options`; `type` unveränderlich; kanonische Reihenfolge der Felder.
- **Lebenszyklus tabellengetrieben:** jeder Übergang aus §2.11.2 erlaubt bzw. abgelehnt mit dem richtigen Hinweis; `move done` scheitert; Claim und `next` übergehen Entscheidungen; `parent` auf eine Entscheidung scheitert; `reopen` aus `done` entfernt `answer` und schreibt sie in den Transition-Kommentar.
- **`issue.decide`:** Einfach-, Mehrfachauswahl, eigene Antwort; abgelehnt bei unbekanntem `key`, Liste ohne `multi`, `own` ohne `decision.own`, beidem oder keinem; `by` gleich Signierer; Replay mit gleicher Antwort ist No-op, mit anderer eine Verletzung.
- **Abfragen:** `--type decision` allein und mit `--state`.
- **Umstellung** gegen ein Fixture-Backlog der Version `1` mit jeder Variante aus §2.11.6, darunter Optionen nur im Body, eigene Antwort in `decision.chosen`, `blocked` und `on_hold`, nicht umstellbare Fälle im Bericht; `--dry-run` schreibt nichts; Writes auf Version `1` scheitern mit Hinweis.
