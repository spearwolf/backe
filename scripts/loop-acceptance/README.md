# Abnahme der Backstube

Sandbox für die Abnahme nach `docs/proposals/backstube.md` §6. Der Lauf startet echte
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

| Rolle                  | Prüft in §6                                                                                               |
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
