# Loop-Historie: Schichten mit UUID, ein Graph, der nichts vergisst, und ein Issue, das seinen Verlauf zeigt

Stand: 2026-12-10 · Status: Entwurf zur Freigabe · berührt BS §2.9.1, §2.9.3, §2.13, §2.14 und UI §2.3.1, §2.9.5, §2.18

## 1. Anlass und Absicht

Der Graph im Tab Loop zeigt heute nur den aktuellen Ausschnitt: offene Issues im Bereich des
Loops, dazu erledigte nur, solange sie direkte Voraussetzung eines offenen sind (UI §2.18).
Wird ein Issue fertig, fällt es aus dem Bild; endet ein Auftrag, fallen alle seine Issues auf
einmal heraus. Jede dieser Änderungen ist eine neue Struktur, und bei jeder neuen Struktur
rechnet die Graph-Fläche das Layout neu **und setzt die Ansicht zurück** (`StartView` in
`web/src/components/deps/DepGraph.tsx`). Das ist das Springen.

Gewollt ist das Gegenteil: Über die Laufzeit eines Loops entsteht ein Graph, der wächst und
nichts verliert. Der Mensch sieht jederzeit, was schon erledigt ist, in welcher Reihenfolge es
fertig wurde und was noch aussteht. Jeder Loop-Lauf hat eine UUID, über die genau dieser Graph
auch später noch abrufbar ist.

Das zweite Problem steckt im einzelnen Issue. Der Phasen-Stepper ist eine flache Zeile aus den
Phasen des Workflows (`◐ build ○ review ○ merge`): Er weiß nicht, dass dieser Build schon der
dritte ist und zwei Reviews zurückgewiesen haben. Die Tabelle »Phasenläufe« der Schnellansicht
zeigt die rohen Zeilen aus `runs`, ohne zu sagen, was zusammengehört. Und sie führt in die
Irre: Ein beendeter Build mit dem Ergebnis »wartet« sieht aus, als hinge er noch. Tatsächlich
ist `waiting` an einem beendeten Run ein Endstatus: Die Session hat eine Rückfrage gestellt
und ist damit regulär beendet (Regel 2.2, `src/loop/rules/phase-ended.ts`); der nächste
Build-Lauf ist die Fortsetzung nach der Antwort. Kein Fehler der Engine, ein Fehler der Anzeige.

Gewollt ist: Am Issue steht sofort, der wievielte Build und das wievielte Review gerade läuft,
was davor war, was danach kommt und wann welcher Worker daran saß. Im Canvas sind außerdem
Entscheidungen samt Triage, der Merge und der Start des Loops eigene, sofort erkennbare Formen.

## 2. Ziele, Nicht-Ziele, Anti-Ziele

**Ziele**

1. Jeder Loop-Lauf trägt eine UUID.
2. Ein Issue, das im Lauf einmal im Graphen stand, bleibt darin, auch erledigt, abgebrochen
   oder aus dem Sprint genommen.
3. Erledigte Knoten zeigen, wann und als wievieltes sie fertig wurden.
4. Wächst der Graph, bleibt die Ansicht stehen, wo der Mensch sie hingeschoben hat.
5. Ein beendeter Lauf bleibt über seine UUID im Canvas sichtbar, auch per Link.
6. Knoten und Schnellansicht zeigen den Verlauf eines Issues: welcher Durchgang, welcher
   Schritt darin läuft, welche schon waren, welche noch kommen.
7. Je Schritt steht da, welcher Worker wann daran gearbeitet hat und wie er endete.
8. Entscheidungen mit ihrer Triage, der Merge und der Start der Schicht sind im Canvas eigene
   Formen, keine Marken an einem Issue-Knoten.

**Nicht-Ziele (diese Fassung)**

- Historie für die Zeit vor diesem Feature nachbauen.
- Historie über Hosts hinweg oder im Backlog; sie ist host-lokal wie Runs und Journal.
- Zeitreise (»zeig den Graphen von 14:30«) oder Abspielen des Verlaufs.
- Ein eigener, inkrementeller Layout-Algorithmus. dagre bleibt; siehe §5.4.
- Historie im CLI über eine Zeile in `backe loop status` hinaus.
- Aufräumen alter Läufe. Die Daten sind klein; der Reaper fasst sie nicht an.
- Das Urteil eines Reviews oder die Antwort einer Rückfrage in `runs` speichern; beides
  ergibt sich aus der Folge der Schritte bzw. steht am Issue.
- Feinere Arten von Entscheidungen im Knoten (Plan-, Plansatz-, Proposal-Freigabe,
  Eskalation); er unterscheidet Rückfrage und Entscheidung.
- Ein Ende-Knoten der Schicht und eine eigene Linie je Ziel-Branch.

**Anti-Ziele**

- Kein signierter Commit im Backlog für Anzeigedaten (ADR-003, ADR-011).
- Die Engine entscheidet nie anhand der Historie. Sie schreibt sie nur; Planer und Regeln
  lesen sie nicht. Ein Fehler in der Aufzeichnung darf die Fabrik nicht verstellen.

## 3. Wege, die es gab

**A — Schicht in `state.db` mit eigener Mitgliederliste (gewählt).** Die Engine führt je Lauf
eine Zeile mit UUID und schreibt je Tick fort, welche Issues dazugehören und wann sie fertig
wurden. Kostet zwei kleine Tabellen und einen Schritt im Tick; liefert UUID, Vollständigkeit,
Reihenfolge und Abrufbarkeit auch nach dem Ende.

**B — Nichts speichern, im Client nur nicht mehr filtern.** `orders[].issues` enthält schon
heute die erledigten Issues. Billigster Weg, aber: keine UUID, ein fertiger Auftrag fällt
weiterhin komplett aus dem Bereich, ein aus dem Sprint genommenes Issue verschwindet, ein
Projekt-Auftrag zöge die erledigten Issues aller Zeiten ins Bild, und für von Hand
geschlossene Issues gibt es keine Fertig-Zeit. Löst das Springen halb und die Historie gar nicht.

**C — UUID je Prozess (`backe loop run`).** Ein Neustart nach Absturz, Reboot oder Update
schnitte die Historie mitten im Sprint durch; als Dienst liefe eine einzige UUID ewig.

**D — UUID je Auftrag.** Aufträge laufen parallel und teilen sich heute einen Graphen;
Issues, die eine Rolle ohne Auftrag hält, hätten kein Zuhause. Der Filter je Auftrag bleibt
ohnehin erhalten.

A ist die einzige Variante, die alle fünf Ziele trägt. Die Wahl habe ich aus den Zielen
abgeleitet (meine Entscheidung, hier zur Korrektur).

## 4. Begriff: die Schicht

»Lauf« ist in der Backstube schon der Phasenlauf (`runs`), »Instanz« der Prozess, »Auftrag«
die Bestellung. Der Loop-Lauf heißt darum **Schicht** (`shift`): die Zeitspanne, in der die
Backstube durchgehend etwas zu tun hat. *Name ist meine Entscheidung.*

- **Zu tun** hat die Backstube, solange ein Auftrag `active` oder `stuck` ist oder ein Run oder
  ein Merge-Job auf `running` steht. Das ist genau das Gegenteil von `foregroundDone` in
  `src/loop/start.ts`, der Bedingung, mit der ein `start` im Vordergrund endet (BS §2.3.1);
  beide teilen sich ein Prädikat über die Datenbank.
- **Beginn:** Es gibt keine offene Schicht, und die Backstube hat zu tun. Der Tick legt die
  Schicht an: UUID aus `crypto.randomUUID()`, `started_at`.
- **Ende:** Es gibt eine offene Schicht, und die Backstube hat nichts mehr zu tun. Geprüft
  wird am **Ende** des Ticks, nach seinen Aktionen: Der Tick, der den letzten Auftrag
  abschließt, ist im Vordergrund auch der letzte der Schleife, und sein Snapshot kennt das
  Ende noch nicht. `backe loop stop` ohne laufende Instanz schreibt ohne Tick; es ruft
  dieselbe Prüfung nach dem Zurückziehen, sonst bliebe die Schicht verwaist offen und der
  nächste `start` setzte sie Tage später fort.
- **Folgen:** Ein Neustart des Prozesses setzt die offene Schicht fort. Ein Auftrag, der auf
  den Menschen wartet (`stuck`), hält sie offen. Kommt ein zweiter Auftrag hinzu, solange der
  erste läuft, ist es dieselbe Schicht. Als Dienst (`backe loop run`) trennen Leerlaufzeiten
  die Schichten. Nach einem verlorenen `state.db` beginnt eine neue.

## 5. Entwurf

### 5.1 Datenbank (Schema-Version 3)

```sql
CREATE TABLE shifts (
  id          TEXT PRIMARY KEY,   -- UUID
  started_at  TEXT NOT NULL,
  ended_at    TEXT                -- NULL: offen; höchstens eine offene Schicht
);

CREATE TABLE shift_issues (       -- Issues, die in der Schicht offen im Bereich standen
  shift_id    TEXT NOT NULL REFERENCES shifts(id),
  issue_id    TEXT NOT NULL,
  seen_at     TEXT NOT NULL,      -- Tick, in dem das Issue zuerst offen im Bereich stand
  settled_at  TEXT,               -- Tick, in dem es zuerst erledigt gesehen wurde; NULL solange offen
  PRIMARY KEY (shift_id, issue_id)
);
```

Migration ohne Rückfüllung. Zeilen werden nie gelöscht.

### 5.2 Engine

Zwei Stellen im Tick, jede in einer Transaktion, die nur schreibt, wenn sich etwas ändert.

**Nach `buildSnapshot`, vor den Aktionen:**

1. Schicht öffnen nach §4.
2. Jedes **offene** Issue im Bereich des Ticks (`snapshot.issues`: Aufträge, Rollen, Revert-Jobs)
   wird Mitglied der offenen Schicht, falls es noch keins ist. Das gilt für Arbeits-Issues
   wie für Entscheidungen und Rückfragen; aufgezeichnet wird alles, weil sich nichts nachfüllen lässt.
3. Für jedes Mitglied: erledigt und `settled_at` leer → Tick-Zeit setzen; wieder offen und
   `settled_at` gesetzt → leeren (das Backlog gewinnt, ADR-011).

**Am Ende des Ticks, nach den Aktionen:** Schicht schließen nach §4.

Mitglied wird nur, was in der Schicht offen war. Was schon vor der Schicht erledigt war, ist
keine Geschichte dieser Schicht; ein Projekt-Auftrag zieht so nicht Jahre an Erledigtem ins Bild.
Ein Mitglied bleibt Mitglied, auch wenn es den Bereich verlässt.

Die Fertig-Zeiten des letzten Ticks sind damit geschrieben: Den Abschluss eines Auftrags
plant die Engine erst aus einem Snapshot, der alle seine Issues erledigt zeigt. Die Zeiten sind
beobachtet, also auf einen Tick genau; schließt der Mensch ein Issue, während kein Loop läuft,
trägt es die Zeit des nächsten Ticks. Bleibt ein Mitglied ohne `settled_at`, obwohl es im
Backlog erledigt ist (geschlossen nach dem letzten Tick einer Schicht), zeigt die UI es als
erledigt ohne Nummer und Zeit.

### 5.3 Lesemodell (BS §2.14)

Neu im Zustand:

```
shift?:  {id, started_at, ended_at?, issues: [{id, seen_at, settled_at?}]}
shifts:  [{id, started_at, ended_at?, issues: <Anzahl>, orders: [id]}]   -- neueste zuerst
```

- `shift` ist die offene Schicht, sonst die jüngste; ohne jede Schicht fehlt das Feld.
- `shifts[].orders` sind die Aufträge, deren Laufzeit die Schicht schneidet
  (`orders.created_at`/`ended_at` gegen `started_at`/`ended_at`); keine neue Spalte.
- `runs`, `rounds` und `issue_workflows` umfassen `scope` **und** die Mitglieder von `shift`.
  Heute verliert ein erledigtes Issue mit dem Ende seines Auftrags seine Läufe im Lesemodell;
  die Schnellansicht eines erledigten Knotens braucht sie.
- `readLoopState` nimmt optional eine Schicht-ID und liefert denselben Zustand mit dieser
  Schicht in `shift` samt ihren Läufen und Runden; eine unbekannte ID ist `not_found`.
- `scope`, `attention`, `slots`, `queues` bleiben, wie sie sind: der Ist-Zustand.
- Das Lesemodell öffnet `state.db` lesend und migriert nicht (`openStateDbReadOnly`). Eine
  Datenbank auf Version 2 ohne die neuen Tabellen liefert darum `shifts: []` ohne `shift`,
  statt zu scheitern; sonst lüde der Tab nach dem Update erst wieder, wenn eine Engine lief.

### 5.4 UI (UI §2.18)

```
 Schicht [▾ läuft seit 09:14 · sprint w50 · 3f9a1c2e]   [Graph|Liste]  [Auftrag ▾]  ☐ Nur aktiv
┌ Graph ─────────────────────────────────────────────────────────────┐
│   [bk-1a2b  ✓ erledigt  #1 · 09:41]    [bk-5c0d  ✓ erledigt  #2 · 10:02] │
│          │                                   │                     │
│   [bk-7f3k  spec ✓ plan ✓ ▶ build · r1/3 · w1]                     │
│        │                    │                                      │
│   [bk-8e0c ⧗ wartet]   [bk-2b9a  ✕ abgebrochen  #3 · 10:20]         │
└────────────────────────────────────────────────────────────────────┘
```

- **Inhalt:** alle Mitglieder der gewählten Schicht, offen wie erledigt. Dazu wie bisher
  abgeschwächt die erledigten direkten Voraussetzungen, die selbst kein Mitglied sind, jetzt
  aber als Voraussetzung *irgendeines* Mitglieds, nicht nur eines offenen, damit auch sie
  nicht mehr wegfallen.
- **Standardansicht (`/loop`):** Mitglieder der offenen Schicht **und** die offenen Issues aus
  `scope`, die noch kein Tick aufgenommen hat (ein Issue kommt bei stehendem Loop in den
  Sprint). Ist keine Schicht offen, zeigt sie die jüngste samt Marke, ebenfalls ergänzt um
  offene Issues aus `scope`. Gibt es noch gar keine Schicht (frisch nach dem Update, vor dem
  ersten Tick), zeigt sie wie heute den `scope`. Eine per UUID gewählte Schicht zeigt nur
  ihre Mitglieder.
- **Erledigte Knoten:** abgeschwächt wie heute, mit Ausgang aus dem State (erledigt,
  abgebrochen, abgelehnt) und Fertig-Zeit. Die laufende Nummer `#n` (Rang nach `settled_at`
  in der Schicht) tragen nur Arbeits-Issues: Die Reihenfolge erzählt, was gebaut wurde, und
  eine beantwortete Frage ist kein Bauschritt. Entscheidungen und Rückfragen bleiben als
  erledigte Knoten stehen, mit Zeit, ohne Nummer. Kontext-Voraussetzungen ohne Mitgliedschaft
  tragen weder Nummer noch Zeit.
- **Liste:** dieselben Issues, neue sortierbare Spalte »Erledigt« (Nummer und Zeit).
- **Schicht-Auswahl:** Standard ist die offene, sonst die jüngste Schicht. Ältere stehen mit
  Startzeit, ihren Aufträgen und gekürzter UUID in der Auswahl. Die Route
  `/b/<backlog>/loop/<uuid>` zeigt genau diese Schicht, `/b/<backlog>/loop` die aktuelle;
  eine unbekannte UUID zeigt einen Hinweis und den Link zur aktuellen. Die Statuszeile nennt
  die gekürzte UUID der laufenden Schicht.
- **Vergangene Schicht:** Graph und Liste zeigen ihre Mitglieder mit dem heutigen Stand der
  Issues aus dem Store; Slots, Queues, »Braucht dich« und Journal bleiben der Ist-Zustand. Eine
  Marke »abgeschlossene Schicht, von–bis« steht über dem Graphen jeder beendeten Schicht, auch
  der jüngsten; den Link zur aktuellen trägt sie nur, wenn es eine neuere gibt.
  `GET …/loop?shift=<uuid>` liefert den Zustand dazu.
- **Ansicht bleibt stehen:** Die Graph-Fläche setzt die Startansicht nur noch beim Einhängen,
  beim Wechsel der Schicht und bei einem Filterwechsel (Auftrag, »Nur aktiv«), nicht mehr bei
  jeder neuen Struktur. Rechnet dagre wegen eines neuen Knotens neu, hält die Fläche den
  Knoten, der der Bildmitte am nächsten liegt, an seiner Bildschirmposition (Anker) und
  verschiebt die Ansicht um dessen Versatz; die übrigen Knoten gleiten in 200 ms an ihren Platz,
  außer bei `prefers-reduced-motion`. Der Abschnitt Abhängigkeiten (UI §2.9.5) behält sein
  heutiges Verhalten.
- **Grenze 150 Knoten:** bleibt. Reicht sie nicht, stehen offene Issues zuerst, dann
  erledigte von neu nach alt; der Sammelknoten nimmt die ältesten erledigten auf.
- **»Nur aktiv«** und der Filter je Auftrag bleiben und wirken auf die gewählte Schicht.

Ehrlich dazu: dagre kann Nachbarn umsortieren, wenn ein Knoten dazukommt. Anker und Gleiten
machen daraus eine nachvollziehbare Bewegung statt eines Sprungs. Reicht das im Betrieb nicht,
ist ein Layout mit festen Plätzen der nächste Schritt, nicht dieser.

### 5.5 CLI

`backe loop status` nennt die Schicht in einer Zeile (UUID, seit wann, bzw. beendet wann);
`--format json` trägt `shift` und `shifts` aus dem Lesemodell. Kein neuer Befehl.

## 6. Verlauf eines Issues: Schritte und Durchgänge

### 6.1 Begriffe (BS §2.14 legt sie fest)

Grundlage sind die Läufe des Issues aus `runs` ohne die der Triage, und seine Merge-Jobs, in
einer Zeitfolge (`started_at` bzw. `created_at`).

- **Schritt:** eine ununterbrochene Folge von Läufen derselben Phase. Ein Neuversuch nach
  einem Fehlschlag und die Fortsetzung nach einer Rückfrage gehören zum selben Schritt; im
  Screenshot sind die Builds von 10:27 und 10:56 ein Schritt. Aufeinanderfolgende Merge-Jobs
  sind der Schritt `merge`, jeder Job ein Versuch.
- **Ausgang eines Schritts**, aus seinem letzten Lauf bzw. Job: läuft, Rückfrage offen
  (`asking`, oder `waiting`/`parked` ohne späteren Lauf), erledigt, gescheitert, hängt,
  abgebrochen; beim Merge in der Queue, läuft mit Schritt (`3/5 verify`), gemergt, Konflikt,
  Verify rot, Push abgelehnt. Ein erledigtes Review, auf das ein Rücksprung folgt, ist
  **zurückgewiesen**; das Urteil steht in keiner Tabelle und ergibt sich aus der Folge.
- **Durchgang:** Der erste Schritt beginnt Durchgang 1. Ein neuer beginnt mit jedem
  Rücksprung: einem Schritt, dessen Phase im Workflow nicht hinter der des vorigen Schritts
  liegt (`review` → `build`), und mit jedem `integrate` (BS §2.6.4).
- **Ausstehend:** Solange das Issue offen ist, hängen die Phasen des Workflows hinter der
  aktuellen als ausstehende Schritte am laufenden Durchgang.

Die Regel ist eine reine Funktion in `src/loop/` ohne `node:`-Importe, wie `issue-view.ts`;
Client und CLI nutzen dieselbe. Das Lesemodell liefert nur die Rohdaten.

Der Zähler `backstube.round` bleibt, was er ist: die Grenze der Schleife (`r2/3`, BS §2.5.2).
Der Durchgang zählt aus den Läufen; nach einem verlorenen `state.db` beginnt er darum neu,
`round` nicht.

### 6.2 Lesemodell

Neu: `merges: [{id, issue, kind, repo, target, status, step?, started_at?, new_sha?,
created_at, updated_at}]`, alle Merge-Jobs der Issues in `scope` und der Mitglieder von
`shift`, auch beendete. `runs` trägt schon alles Nötige.

### 6.3 Knoten im Canvas

```
┌──────────────────────────────────────────────┐
│ bck-hveaq                                    │
│ tickets brauchen einen archived status       │
│ ◐ arbeitet · build, Durchgang 3              │
│ build ●●◐   review ↩↩○   merge ○             │
│ bs-w2 · 4 min · ↩ 2/3                        │
└──────────────────────────────────────────────┘
```

Der Stepper bleibt eine Zeile aus den Phasen des Workflows, jede Phase trägt aber je Durchgang
ein Zeichen: `●` erledigt, `↩` zurückgewiesen, `✕` gescheitert, `?` Rückfrage offen, `◐`
läuft, `○` steht aus. Man liest: zwei Builds fertig, der dritte läuft; zwei Reviews haben
zurückgewiesen, das dritte kommt danach, dann der Merge. Ab dem fünften Durchgang steht eine
Zahl statt der Zeichen (`build 5×◐`). Die Tonzeile nennt Phase und Durchgang im Klartext; für
Screenreader steht je Phase ein Satz, wie heute. Die aktuelle Phase darf nie abgeschnitten
werden; reicht die Breite nicht, wächst der Knoten.

### 6.4 Schnellansicht

Der Kopf nennt statt der Zeile »Phasen« den Stand im Klartext (`build · Durchgang 3 · bs-w2
seit 11:04`), darunter den Stepper wie im Knoten. Die Tabelle »Phasenläufe« weicht dem
**Verlauf**, aufgeklappt:

```
Verlauf
Durchgang 1
  ● build    bs-w2      09:50–10:17   27 min
  ↩ review   bs-review  10:21–10:26    5 min   zurückgewiesen
Durchgang 2
  ● build    bs-w2      10:27–10:58   2 Läufe
      10:27–10:32  Rückfrage gestellt: bck-q1x2
      10:56–10:58  fortgesetzt, erledigt
  ↩ review   bs-review  10:58–11:04    6 min   zurückgewiesen
Durchgang 3
  ◐ build    bs-w2      seit 11:04     4 min
  ○ review
  ○ merge
```

- Je Schritt: Zeichen, Phase, Worker (Slot, Harness als Titel), Zeitspanne, Dauer, Ausgang.
  Hat ein Schritt mehrere Läufe, stehen sie eingerückt darunter, jeder mit dem Grund seines
  Endes. Ein beendeter Lauf mit `waiting` heißt »Rückfrage gestellt«, mit `parked` »geparkt«,
  nie »wartet«; die Frage ist verlinkt, wo `backstube.ask` bzw. `backstube.asked_by` sie nennt.
- Der Schritt `merge` nennt Ziel, Versuche und beim Erfolg den Commit; ein gescheiterter
  Versuch nennt den Grund und verweist auf die Runde in »Runden«, die bleibt.
- »Runden«, »Prozessfragen« und der Link zur Session bleiben darunter.

### 6.5 Liste

Die Spalte Phase nennt den Durchgang (`build 3`).

## 7. Knotenarten im Canvas

Heute ist jeder Knoten ein Issue-Kasten fester Größe; die Graph-Fläche kennt einen Renderer
und ein Maß (`FlowGraph` in `DepGraph.tsx`). Sie lernt Knotenarten mit eigenem Renderer und
eigener Größe; das Layout rechnet je Knoten mit dessen Maß. Der Abschnitt Abhängigkeiten
(UI §2.9.5) nutzt weiter eine Art.

```
                 ( ▶ Start 09:14 )
                 /               \
   ┌ bck-hveaq ──────────────┐   ┌ bck-1a2b ───────────────┐
   │ ◐ build, Durchgang 3    │   │ ✓ erledigt  #1 · 09:41  │
   │ build ●●◐ review ↩↩○ …  │   │ build ● review ● merge ●│
   └─────────────────────────┘   └─────────────────────────┘
        ┊                                  │
  ╭ ? Rückfrage bck-q1x2 ─────╮       ( ⑂ main · 3e1f9a2 · 09:41 )
  │ ✓ Triage: Option B · 10:55│              │
  ╰───────────────────────────╯   ┌ bck-8e0c ───────────────┐
                                  │ ⧗ wartet                │
                                  └─────────────────────────┘
```

### 7.1 Start der Schicht

Ein Kreis oben im Graphen: Start mit Uhrzeit, als Titel Datum, Aufträge und UUID. Von ihm
führt eine dünne Kante zu jedem Mitglied ohne Voraussetzung im Bild. Der Graph hängt damit an
einer Wurzel, was dem Layout zugleich einen festen Ausgangspunkt gibt. Ohne Schicht
(Rückfall auf `scope`, §5.4) und unter »Nur aktiv« gibt es ihn nicht.

### 7.2 Merge

Ein Kreis unter dem Issue, sobald es einen Merge-Job hat, verbunden durch eine eigene Kante.
Er zeigt Zeichen und Stand: in der Queue mit Position, läuft mit Schritt (`3/5 verify`),
gemergt mit Ziel, Commit und Zeit, gescheitert mit Grund und Versuch. Die Abhängigen des
Issues (`depends_on`) hängen ab dann am Kreis statt am Issue: Erst der Merge erfüllt die
Voraussetzung, und so liest sich die Reihenfolge von oben nach unten. `parent`- und
`blocked_by`-Kanten bleiben am Issue. Die Marken »in der Merge-Queue« und »im Merge« am
Issue-Knoten entfallen im Graphen; die Liste behält sie. Mehrere Versuche sind ein Kreis mit
Zähler. Ein Klick öffnet die Schnellansicht des Issues.

### 7.3 Entscheidung

Jedes Issue vom Typ `decision` ist ein eigener, abgerundeter Knoten mit Fragezeichen, auch die
Frage an die Triage, die heute wie ein gewöhnliches Issue aussieht. Er nennt die Art
(»Rückfrage«, wenn `backstube.asked_by` gesetzt ist, sonst »Entscheidung«), ID, Titel und in
einer Zeile, wer dran ist oder war, je mit Icon, Text und Farbe wie die Töne heute:

| Stand | Zeile |
| --- | --- |
| Triage arbeitet daran | `◐ Triage prüft · bs-triage · 2 min` (Lila) |
| Triage hat entschieden | `✓ Triage: <Option>` bzw. `✕ Triage: ungültig`, mit Zeit |
| an den Menschen | `→ braucht deine Antwort` (Bernstein); nach der Triage `→ von der Triage an dich` |
| an jemand anderen | `Entscheidung für <Assignee>` |
| beantwortet | `✓ <wer>: <Option>`, mit Zeit |
| Veto | `↺ Veto, wieder offen` |

Die Zeit einer Antwort ist `settled_at` der Mitgliedschaft (§5.2). Die Kante zum fragenden
Issue ist die vorhandene `blocked_by`-Kante. Der Ton »Triage prüft: <IDs>« am fragenden Issue
bleibt. In der Schnellansicht steht über dem Antwort-Block (UI §2.9.6) der Verlauf der
Entscheidung: gestellt von wem in welchem Schritt, Lauf der Triage mit Worker und Zeiten,
Ergebnis, Veto, Antwort. Ein Lauf der Triage gilt dem Bündel der Fragen eines Issues und steht
in `runs` an der ersten; die übrigen Fragen des Bündels zeigen denselben Lauf.

### 7.4 Grenze, Kanten, Legende

Die Grenze von 150 zählt Issues und Entscheidungen; Start- und Merge-Kreise kommen mit ihren
Issues. Die Performance-Ziele aus UI §2.17 gelten weiter und werden mit vollem Graphen
nachgemessen. Die Legende nennt die zwei neuen Kantenarten.

## 8. Randbedingungen

- Schicht: BS §2.14. Code unter `src/loop/`, SQL nur dort (ADR-003); die UI liest über das
  Lesemodell.
- Kein neuer ADR nötig: Die Historie ist host-lokale Ausführungsgeschichte in `state.db`
  (ADR-011, »eine verlorene Datenbank kostet Geschichte«), gelesen über das Lesemodell (ADR-003).
- Proposals werden mit der Umsetzung nachgeführt: BS §2.9.1, §2.9.3, §2.13, §2.14, dazu eine
  Designentscheidung in BS §3; UI §2.3.1, §2.18, dazu eine in UI §3.
- Neue Texte in `*.messages.ts` englisch und deutsch.
- Tests ohne Timing: Tick-Tests tabellengetrieben mit gesetzter Uhr, Graph-Tests mit Fake Timers.
- Der Loop-Chunk und der Graph-Chunk bleiben getrennt wie heute (UI §2.18, »Chunk«).

## 9. Tests

- Engine: Schicht öffnet, bleibt über Neustart und `stuck` offen, schließt am Ende des
  Ticks, der den letzten Auftrag abschließt, auch im Vordergrund und bei `backe loop tick`;
  `stop` ohne Instanz schließt sie; Mitglied nur, was offen gesehen wurde, auch
  Entscheidungen; `settled_at` gesetzt, bei Wiederöffnen geleert; ohne Änderung kein Write.
- Migration 2 → 3; Lesemodell auf einer Datenbank der Version 2.
- Lesemodell: `shift` offen bzw. jüngste, `shifts` mit Aufträgen, Läufe erledigter Mitglieder
  nach Ende des Auftrags, Abruf per ID, unbekannte ID.
- Client-Modell: erledigte Mitglieder bleiben, Nummerierung nur für Arbeits-Issues,
  Kontext-Voraussetzungen, Standardansicht mit offenen Issues aus `scope` und ohne jede
  Schicht, Rangfolge an der 150er-Grenze, Filter.
- Graph-Fläche: neue Struktur lässt die Ansicht stehen und hält den Anker; Schicht- und
  Filterwechsel setzen sie neu; der Abschnitt Abhängigkeiten verhält sich wie zuvor.
- Routen: `/loop/<uuid>`, unbekannte UUID.
- Verlauf: tabellengetrieben über Lauf-Folgen: Neuversuch und Fortsetzung im selben Schritt,
  Rücksprung als neuer Durchgang, `integrate`, zurückgewiesenes Review, Merge-Versuche,
  ausstehende Schritte, der Fall aus dem Screenshot.
- Knoten und Schnellansicht: Zeichen je Durchgang, Zahl ab dem fünften, »Rückfrage gestellt«
  statt »wartet« am beendeten Lauf.
- Knotenarten: Start mit Kanten zu den Wurzeln, Merge-Kreis in jedem Stand, Abhängige am
  Kreis, Entscheidungsknoten in jedem Stand der Tabelle aus §7.3, Layout mit gemischten Maßen.

## 10. Dem Bauenden überlassen

Spalten- und Funktionsnamen, wie der Client den Live-Zustand und eine abgerufene vergangene
Schicht zusammenführt, die Umsetzung des Ankers in `FlowGraph`, Gestaltung von Auswahl und
Marke, die Form der Status-Zeile im CLI, der Stepper eines Issues ohne Läufe (aus den
Properties, wie heute), die Einordnung von Phasen außerhalb der Workflow-Liste in die
Reihenfolge (`close` hinter allen), Maße und Zeichen der neuen Knoten im Rahmen der Skizzen,
ob `backe loop status <issue>` den Verlauf ausgibt.

## 11. Bauabschnitte

Drei Abschnitte, jeder für sich lauffähig und mergebar, in dieser Reihenfolge:

1. **Schicht und Historie** (§4, §5): Tabellen, Tick, Lesemodell, Graph behält seine Knoten,
   Ansicht bleibt stehen, Auswahl und Route.
2. **Verlauf** (§6): `merges` im Lesemodell, die Verlaufsfunktion, Stepper mit Durchgängen,
   Verlauf in der Schnellansicht, richtige Namen für beendete Läufe.
3. **Knotenarten** (§7): Graph-Fläche mit mehreren Arten, Start, Merge, Entscheidung.
