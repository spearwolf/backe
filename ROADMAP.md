# Roadmap

Navigation durch das Offene. Jeder Eintrag verweist auf den Abschnitt eines Proposals, der ihn
spezifiziert; die Roadmap selbst ist kein Spec. Nummern hier sind nicht stabil und stehen nirgends
sonst.

> Offen: Reihenfolge, Termine und Prioritäten zwischen den Strängen legt der User fest.

## Geplant

### Repo-Modell (RP)

Umbau nach RP §2: Backlog-Repos nur unter `BACKE_HOME` (RP §2.2, §2.3), Project-Repos als Nick mit
Bindung, Erkennung und automatischer Registrierung (RP §2.4–§2.7), Backstube und UI (RP §2.9,
§2.10), Umstellung bestehender Hosts (RP §2.11). Offene Entscheidung in RP §4.2.

### Backstube (BS)

Offene Entscheidungen in BS §4.1.

### Rückfragen (RF)

Zuerst die Prüfung aus RF §4.2: Probe-Skript `scripts/loop-probes/acp-ask.ts` gegen den Adapter
0.113.0 für `session/cancel` bei offener Elicitation, `session/resume` danach und die Zuordnung
des Tool-Calls zu `AskUserQuestion`; ihr Ergebnis entscheidet über den Umfang. Dann Fragen über
ACP-Elicitation und als Issue (RF §2.2, §2.3), Live-Fenster, Parken und Fortsetzen derselben
Session (RF §2.4, §2.5), aufbereitete Entscheidungen und Triage beim Eingang der Frage (RF §2.6,
§2.7), Mehrfachauswahl in BK (RF §2.8), Worker-Vertrag und Skills (RF §2.9), Datenmodell und
Config (RF §2.10).

## Offene Entscheidungen

| Frage                                        | Proposal      | Stand                             |
| -------------------------------------------- | ------------- | --------------------------------- |
| Sandboxing der Agents                        | BS §4.1       | Vorschlag lokal, Container später |
| Kontext aus zusätzlichen Verzeichnissen      | BS §4.1       | zu prüfen                         |
| Startwert für `limits.plan_tasks`            | BS §4.1       | Vorschlag 15                      |
| Ablage aus `sources` in der Session          | BS §4.1       | Vorschlag: Start-Prompt           |
| Modell je Phase und für die Triage           | BS §4.1       | nach Messung im Betrieb           |
| Bremse bei systemischen Harness-Fehlern      | BS §4.1       | Vorschlag                         |
| `.backe/backlog.jsonc` aus der UI bearbeiten | UI §4.1, §4.2 | erst mit einer Operation in BK    |
| Fehlertexte in der UI-Sprache                | UI §4.1       | erst mit Messages je Aufruf       |
| `--backlog <pfad>` für Clones je Handle      | RP §4.2       | Vorschlag: nur unter `BACKE_HOME` |
| Parken und Fortsetzen über ACP tragfähig?    | RF §4.2       | Probe vor dem Bau                 |
| Mehrere Triage-Sessions                      | RF §4.2       | Vorschlag: vorerst eine           |
| Wert von `questions.live_wait_min`           | RF §4.2       | Default 120                       |

## Später — mit Bedingung

| Vorhaben                                                    | Wenn                                                                                                    | Proposal      |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ------------- |
| Custom Git-Merge-Driver für Issue-Dateien                   | mehr als ein Replay-Konflikt pro 100 Sync-Runden im Realbetrieb                                         | BK §4.2       |
| Volltext-Index                                              | `issue list -q` über 1 s bei 10⁴ Issues                                                                 | BK §4.2       |
| Graph-Patch beschleunigen                                   | messbar langsam bei 10⁴ Issues                                                                          | BK §4.2       |
| Index der Arbeitskopie im Prozess                           | Loop-Tests überschreiten auf den macOS-Runnern ihr Zeitbudget                                           | BK §4.2       |
| `issue.link` zeichnet den Repo-Namen auf                    | Replay-Konflikte im Realbetrieb zeigen die Abweichung                                                   | BK §4.2       |
| Serverseitiges Paging und Filtern in der UI                 | Ziel für `GET /state` aus UI §2.17 gerissen                                                             | UI §3.4, §4.3 |
| `SharedWorker` für eine Event-Verbindung aller Browser-Tabs | Grenze von sechs Verbindungen je Origin stört im Betrieb                                                | UI §3.1, §4.3 |
| Frontend als eigenes Paket `@spearwolf/backe-ui`            | `dist/ui/` vergrößert den Tarball um mehr als 3 MiB (Pack-Smoke-Test bricht ab)                         | UI §3.9, §4.3 |
| Mehrere Hosts: Lease in `backe`, Slots und Queues je Host   | ein zweiter Host im Betrieb                                                                             | BS §4.2       |
| Aufträge ins Backlog                                        | ein zweiter Host im Betrieb                                                                             | BS §4.2, §3.9 |
| Batch-Merges in der Merge-Queue                             | Issues warten im Mittel länger in der Queue, als ihr Verify dauert                                      | BS §4.2       |
| Integrations-Branch je aufgeteiltem Issue                   | ein Plansatz hinterlässt einen Zwischenstand, der `verify` besteht, aber nicht in den Hauptzweig gehört | BS §4.2       |
| Gemeinsamer Lock für schwere Tests (`backe loop lock`)      | Worker-Tests und Merge-Verify verdrängen sich, obwohl die Zahl der Slots schon gesenkt ist              | BS §4.2       |
| `merge.strategy: rebase`                                    | ein Repo braucht die einzelnen Commits eines Issues im Ziel-Branch ohne Merge-Commit                    | BS §4.2       |
| Regelvorschläge der Triage                                  | unter den eskalierten Fragen eines Monats beantwortet der Mensch mindestens drei sinngleich             | BS §4.2       |
| `backe loop stats`                                          | die Triage läuft im Betrieb, und der Mensch will ihre Entlastung messen                                 | BS §4.2       |
| Ziel `sprint` mit `gates.sprint`                            | ein Zwischenstand, der `verify` besteht, gehört trotzdem nicht in den Hauptzweig                        | BS §4.2       |
| `merge.via: github-pr`                                      | ein Repo verbietet Pushes auf den Ziel-Branch                                                           | BS §4.2       |
| `backe repo mv`: Nick umbenennen                            | ein automatisch vergebener Nick muss geändert werden, nachdem Issues ihn tragen                         | RP §4.3       |
| Fragewerkzeug weiterer Harnesses über Elicitation           | ein Harness außer Claude Code läuft für Phasen mit Rückfragen                                           | RF §4.3       |

## Später — ohne Bedingung

- Windows-Support (BK §4.2)
- Orphan-Branch-Modus (BK §4.2)
- Watcher/Daemon mit Benachrichtigungen, TUI (BK §4.2)
- Brücke zu GitHub Issues (BK §4.2)
- Weitere MCP-Tools für die CLI-only-Befehle (BK §4.2)
- Standalone-Binaries (BK §4.2)
- Write-Journal ohne base64-kodierte Vorher-Bytes (BK §4.2)
- LFS-Idempotenz unabhängig von `filter.lfs.process` (BK §4.2)
- Alte LFS-Pointer erkennen, nachdem `attachments.lfs` ausgeschaltet wurde (BK §4.2)
- Gescheiterte GitHub-Abfragen von `repo check --remote` cachen (BK §4.2)
- Zugriff auf die UI von anderen Rechnern mit echter Authentifizierung (UI §4.3)
- `revert` im Tab Loop (UI §4.3)
- `next` mit `--prop`-Filter (BS §4.2)
- Weitere Harnesses über ACP, Kosten je Issue (BS §4.2)
- CI als Verify, Container je Worktree (BS §4.2)
- Rückfrage-Sessions über Remote Control (BS §4.2)
