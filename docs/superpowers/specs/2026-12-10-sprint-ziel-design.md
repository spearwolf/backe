# Sprint-Ziel: bearbeiten und an Worker und Triage weitergeben

Arbeitsablage, kein Spec. Was gilt, steht nach dem Bau in den Proposals (BK §2.10, BS §2.8,
§2.10.3, §2.10.4, RF §2.7, UI §2.3.2, §2.10).

## Absicht

Ein Sprint hat ein Ziel. Der Mensch soll es beim Anlegen und danach setzen und ändern können, und
die Sessions der Backstube sollen es kennen, wenn sie einen Sprint umsetzen: Die Triage entscheidet
Rückfragen auch auf seiner Grundlage, der Worker richtet Spec und Plan daran aus und stellt Fragen
gar nicht erst, die das Ziel beantwortet.

## Was schon gilt

- Das Sprint-Ziel ist der Body von `sprints/<slug>.md` (BK §2.10).
- Anlegen mit Ziel: `backe sprint create -d|-F`, in der UI das Feld »Ziel« im Dialog.
- Anzeigen: `backe sprint show`, Settings → Sprints (Markdown), `sprint_get` liefert `body`.
- Ändern geht nur als Hand-Edit mit `backe commit`; daraus wird die Operation `entity.edit`.
- Die Sessions der Backstube erfahren nichts vom Sprint: Weder der Start-Prompt des Workers noch
  der der Triage nennt ihn, und die Quellen der Vorab-Klärung (BS §2.10.4) kennen kein Sprint-Ziel.

## Ziele

- Titel, Beginn, Ende und Ziel eines Sprints lassen sich nachträglich ändern, im CLI und in der UI.
- Worker und Triage bekommen das Ziel des Sprints, den ihr Auftrag umsetzt.
- Das Ziel ist eine benannte Quelle mit festem Gewicht, kein Freitext, den jede Session nach
  Gutdünken auslegt.

## Nicht-Ziele

- Kein neues Feld und kein neues Dateiformat: Das Ziel bleibt der Body.
- Keine neue Anzeige. `sprint show` und die Settings zeigen das Ziel schon.
- Kein MCP-Tool für Sprint-Writes (BK §2.19 bleibt).
- Ein Sprint, dem ein Issue nur angehört, ohne dass der Auftrag ihn nennt, wird nicht weitergegeben.

## Anti-Ziele

- Das Sprint-Ziel erweitert den Scope eines Issues. Es nennt die Richtung, nicht die Aufgabe.
- Der Worker entscheidet mit dem Sprint-Ziel offene Fragen selbst (RF §2.9, §3.4).
- Das Sprint-Ziel schlägt ein Proposal, eine ADR oder eine Antwort des Menschen.

## Ansätze

**Bearbeiten**

| Ansatz | Trägt | Kostet |
| --- | --- | --- |
| **`sprint edit` auf `entity.edit`** (gewählt) | Operation, Vorbedingungen, Replay und Übersetzung der Hand-Edits gibt es schon; ein Hand-Edit und der Befehl ergeben dieselbe Operation | ein Service, ein Befehl, ein UI-Tool |
| eigene Operation `sprint.edit` | sprechender Name im Commit | zweite Operation für dasselbe, eigener Replay- und Übersetzungsweg |
| nur Hand-Edit | nichts zu bauen | die UI kann es nicht |

**Weitergabe**

| Ansatz | Trägt | Kostet |
| --- | --- | --- |
| **Slug im Start-Prompt, Ziel per `sprint_get`** (gewählt) | der Prompt bleibt minimal wie beim Issue (ID im Prompt, Inhalt per Tool); die Backstube entscheidet, welcher Sprint gilt | ein Tool-Aufruf je Session |
| Ziel als Text im Start-Prompt | kein Tool-Aufruf | Markdown beliebiger Länge in einem Einzeiler, den Skill und Tests als festes Format lesen |
| Skill liest die Sprints des Issues | kein Eingriff in die Backstube | ein Issue kann mehreren Sprints angehören, und ob der Auftrag ein Sprint-Auftrag ist, weiß nur die Backstube |

## Design

### Bearbeiten

- **Service** `editSprint(ctx, slug, {title?, start?, end?, body?})` baut eine `entity.edit` mit
  `kind: sprint`: je geändertem Feld `set.<feld>` mit `from` und `to`, das Ziel als `body` mit
  `from_hash`. `start` und `end` nehmen `null` und entfernen das Feld. Ohne Angabe ist es ein
  Usage-Fehler, eine Angabe ohne Wirkung ändert nichts. Das Schema prüft das Ergebnis wie bisher
  (Ende nicht vor Beginn). Geschlossene Sprints sind bearbeitbar wie per Hand-Edit.
- **CLI** `backe sprint edit <slug> [-t <titel>] [--start <datum> | --no-start]
  [--end <datum> | --no-end] [-d <md|-> | -F <datei>]`. `-d ''` leert das Ziel, `--no-…` folgt
  `issue edit --no-parent`.
- **UI-Tool** `sprint_update` mit `slug`, `title?`, `start?` und `end?` (Datum oder `null`),
  `body?`; nur in der UI wie `sprint_create`.
- **UI** Settings → Sprints: je Sprint »Bearbeiten« mit dem Formular des Anlegens, Slug gesperrt,
  vorbelegt aus dem Sprint. Gesendet wird nur, was sich geändert hat.

### Weitergabe

- **Welcher Sprint:** der Sprint des Auftrags, zu dem das Issue nach `orderOf` gehört, wenn der
  Auftrag ein Sprint-Auftrag ist (`orders.kind = sprint`) und der Sprint ein Ziel hat (Body nicht
  leer). Für die Triage zählt das fragende Issue, ohne `backstube.asked_by` die erste Frage.
- **Start-Prompt Worker:** nach `triage` der Zusatz ``, sprint `<slug>` ``.
- **Start-Prompt Triage:** nach `human` der Zusatz ``, sprint `<slug>` ``.
- Fortsetzungs-Prompts ändern sich nicht: Die fortgesetzte Session hat ihren Kontext.
- **Laden:** Nennt der Prompt einen Sprint, ruft die Session `sprint_get` mit dem Slug; `body` ist
  das Ziel. `sprint_get` bleibt, wie es ist. Es liefert auch die Issues des Sprints im Kontext der
  Session mit (geschätzt wenige tausend Tokens bei 100 Issues); die Nachbar-Issues helfen bei der
  Frage, was zum Issue gehört und was ein anderes abdeckt.
- Geändert wird das Ziel für alle Sessions, die danach starten.

### Gewicht

- **Quelle 6** der Vorab-Klärung (BS §2.10.4), nach dem Arbeits-Issue: »Das Ziel des Sprints, den
  der Start-Prompt nennt«. Bindend sind weiter nur die Quellen 1 bis 3.
- **Triage:** Das Sprint-Ziel begründet einen Vorschlag wie das Ziel des Arbeits-Issues; Beleg ist
  der Slug. Widerspricht die Antwort einer bindenden Quelle oder einer Antwort des Menschen, oder
  änderte sie den Scope des Issues, gilt die Pflicht-Eskalation unverändert.
- **Worker:** In der Phase `spec` wird zur »Vorgabe«, was zwingend aus dem Sprint-Ziel folgt, mit
  dem Slug als Beleg; das Review prüft ihn wie jeden Beleg. In den übrigen Phasen ist das Ziel
  Kontext. Der Scope bleibt der des Issues; widersprechen sich Issue und Sprint-Ziel, ist das eine
  Rückfrage.

## Docs

- BK §2.10, §2.17: `sprint edit`.
- UI §2.3.2, §2.10: `sprint_update`, »Bearbeiten«.
- BS §2.8, §2.10.3, §2.10.4 und RF §2.7: Start-Prompts, Quelle 6, Gewicht.
- Skills `backstube-worker`, `backstube-triage`, `backstube-clarify`, dazu `backe` und README, wo
  sie die Sprint-Befehle aufzählen.
- Keine ADR: Die Entscheidung bleibt in der Domain der Backstube, und kein Datenformat ändert sich.

## Dem Bau überlassen

- Wortlaut der Meldungen (englisch und deutsch) und der Skill-Absätze.
- Ob der Dialog zum Bearbeiten das Formular des Anlegens als Komponente teilt oder kopiert.
- Wo im Code der Slug für den Prompt ermittelt wird, solange `orderOf` die Zuordnung trägt.
