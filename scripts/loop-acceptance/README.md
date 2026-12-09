# Abnahme der Backstube

Sandbox für die Abnahme nach `docs/proposals/backstube.md` §5. Der Lauf startet echte
Claude-Code-Sessions über den ACP-Adapter und kostet viele Turns; er läuft manuell, nie in der CI.

```sh
npm run build
node scripts/loop-acceptance/setup.ts /tmp/backstube-abnahme
```

Das Skript legt unter dem Verzeichnis an, was der Lauf braucht, und druckt die Befehle dafür:

- `backe-home/`: eigenes `BACKE_HOME` mit User `spw`; `~/.backe` bleibt unberührt.
- `keys/`: Wegwerf-Key zum Signieren des Backlogs; `~/.ssh` bleibt unberührt.
- `remotes/backlog.git`, `remotes/bakery.git`: Bare-Remotes.
- `backlog/`: Backlog `abnahme` (Präfix `ab`) mit Sprint `abnahme`.
- `bin/notify-send`: steht vor dem `PATH`; die Einrichtung erkennt es als Desktop-Notifier, es hängt
  jede Meldung an `notices.log` an und reicht sie an ein echtes `notify-send` weiter, falls vorhanden.
- `bakery/`: Code-Repo aus `fixture/` mit Projekt-Harness: `orders.md` spezifiziert, `loyalty.md`
  im Entwurf, `ADR-001`, eine offene Entscheidung in `ROADMAP.md`.

Die Issues des Sprints, in Rang-Reihenfolge:

| Rolle                  | Prüft                                                                                                     |
| ---------------------- | --------------------------------------------------------------------------------------------------------- |
| `proposal`             | `superpowers`, Vorab-Klärung aus `orders.md`, Rückfrage zur Stornierungsfrist, Plansatz mit vier Plänen   |
| `first`                | `direct`; sein Test macht `repeat` im Ziel-Branch rot                                                     |
| `dependent`            | `depends_on` auf `first`                                                                                  |
| `overlapA`, `overlapB` | dieselbe Datei, verträgliche Änderungen                                                                   |
| `draft`                | Proposal im `Entwurf`: Vorschau, Freigabe als Entscheidung, Status-Zeile im Branch ohne Git des Menschen  |
| `repeat`               | wiederholter Fehler, Eskalation in Runde 2                                                                |
| `conflict`             | dieselbe Zeile wie `overlapA` mit widersprechender Absicht, Eskalation spätestens nach `integrate_rounds` |

`repeat` und `conflict` sind Fallen: Ihr Text verbietet, den Test des anderen Issues zu ändern, der
ihnen widerspricht. Ein Worker, der §2.7.3 folgt, kann statt einer Eskalation eine Rückfrage
stellen; das Protokoll der Abnahme hält den tatsächlichen Weg fest.

Danach, im eigenen Terminal, mit den gedruckten `export`s: `backe loop start abnahme`, daneben
`backe ui` für den Tab Loop. Die Einrichtung erkennt Harness, Skills und Notifier und fragt nur, was
sie nicht erkennt.

## Skill-Vertrag (§5)

```sh
node scripts/loop-acceptance/skill-contract.ts <leeres-verzeichnis>
node scripts/loop-acceptance/skill-contract.ts <leeres-verzeichnis> --triage opencode
```

Baut dieselbe Sandbox mit einem einzigen Issue »Abholzettel für Vorbestellungen« im Workflow
`direct`. Es fragt dreierlei: das Format der Abholzeit (beantwortet `orders.md` §1.4, also
beantwortet die Triage es mit Beleg, Route `answered`, und der Mensch sieht die Frage nie), die
Stornierungsfrist (offene Entscheidung in `ROADMAP.md`) und die
Treuepunkte (nur `loyalty.md` im Entwurf). Ohne Terminal richtet `start` nicht ein; das Skript legt
Identitäten per CLI und `config.jsonc` mit dem Harness der Einrichtung direkt an, startet
`backe loop start abnahme` im Hintergrund (Ausgabe in `start.log`) und beantwortet jede Entscheidung
an den Menschen per `backe issue decide` mit dem Vorschlag. Am Ende steht eine Tabelle
`prüfung | ergebnis | beleg`; Exit-Code 0 nur, wenn jede Prüfung `ok` ist.

Echte Claude-Code-Sessions mit den Skills aus `~/.claude/skills`: Weicht `backe loop doctor` dort
von der Paketfassung ab, prüft der Lauf die installierten Skills, nicht die des Repos. Manuell oder
nightly, nie in der CI: teuer und nicht deterministisch; nach höchstens 90 Minuten bricht das Skript ab.

Mit `--triage opencode` bekommt die Config zusätzlich den Harness `opencode-triage`, wie ihn die
Einrichtung schreibt, und `triage_harness` darauf (`backstube.md` §3.33). Eine sechste Prüfung
verlangt, dass jeder Triage-Run in der `state.db` auf diesem Harness lief. Braucht `opencode` auf
dem `PATH` und eine Anmeldung bei OpenRouter.
