# Roadmap

Navigation durch das Offene. Jeder Eintrag verweist auf den Abschnitt eines Proposals, der ihn
spezifiziert; die Roadmap selbst ist kein Spec. Nummern hier sind nicht stabil und stehen nirgends
sonst.

> Offen: Reihenfolge, Termine und Prioritäten zwischen den Strängen legt der User fest.

## Geplant

### Git-Store (BK)

Git-Zugriff im eigenen Prozess mit Prozessbudgets nach BK §2.26, ADR-009.

- [x] Zählung und Budget-Tests, Zustand je Befehl einmal auflösen — BK §2.26 Stufe 1
- [ ] Refs und HEAD im Prozess — BK §2.26 Stufe 2
- [ ] Objekte lesen, Abstammung, Commit-Liste, Baum-Diff im Prozess — BK §2.26 Stufe 3
- [ ] Bäume und Commits im Prozess bauen — BK §2.26 Stufe 4

### Backstube (BS)

Offene Entscheidungen in BS §4.1. Umsetzung als Baureihenfolge mit einer Abnahme nach BS §6.

Stand: Module 1–6 (Engine, Aufträge und Einrichtung, Worker, Merge, Rückfragen, Superpowers) sind gebaut, dazu der Tab Loop in `backe ui`; als Nächstes kommt Modul 7 (Ende eines Auftrags) nach BS §6.

Offen aus dem Betrieb: Worker im Modus `auto` mit der Sperrliste als Hook `backe loop guard` (BS §3.32, §2.11.2); gebaut ist der Modus `default` mit Allowlist.

## Offene Entscheidungen

| Frage                                        | Proposal      | Stand                             |
| -------------------------------------------- | ------------- | --------------------------------- |
| Sandboxing der Agents                        | BS §4.1       | Vorschlag lokal, Container später |
| Kontext aus zusätzlichen Verzeichnissen      | BS §4.1       | zu prüfen                         |
| Vorgabe für `gates.paths`                    | BS §4.1       | Vorschlag leer, Beispiel in Doku  |
| Startwert für `limits.plan_tasks`            | BS §4.1       | Vorschlag 15                      |
| Ablage aus `sources` in der Session          | BS §4.1       | Vorschlag: Start-Prompt           |
| Modell je Phase                              | BS §4.1       | nach Messung im Betrieb           |
| Bremse bei systemischen Harness-Fehlern      | BS §4.1       | Vorschlag                         |
| `.backe/backlog.jsonc` aus der UI bearbeiten | UI §4.1, §4.2 | erst mit einer Operation in BK    |
| Fehlertexte in der UI-Sprache                | UI §4.1       | erst mit Messages je Aufruf       |

## Später — mit Bedingung

| Vorhaben                                                    | Wenn                                                                                                    | Proposal      |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ------------- |
| Custom Git-Merge-Driver für Issue-Dateien                   | mehr als ein Replay-Konflikt pro 100 Sync-Runden im Realbetrieb                                         | BK §4.2       |
| Volltext-Index                                              | `issue list -q` über 1 s bei 10⁴ Issues                                                                 | BK §4.2       |
| Graph-Patch und Statusabfrage beschleunigen                 | messbar langsam bei 10⁴ Issues                                                                          | BK §4.2       |
| `issue.link` zeichnet den Repo-Namen auf                    | Replay-Konflikte im Realbetrieb zeigen die Abweichung                                                   | BK §4.2       |
| Serverseitiges Paging und Filtern in der UI                 | Ziel für `GET /state` aus UI §2.17 gerissen                                                             | UI §3.4, §4.3 |
| `SharedWorker` für eine Event-Verbindung aller Browser-Tabs | Grenze von sechs Verbindungen je Origin stört im Betrieb                                                | UI §3.1, §4.3 |
| Frontend als eigenes Paket `@spearwolf/backe-ui`            | `dist/ui/` vergrößert den Tarball um mehr als 3 MiB (Pack-Smoke-Test bricht ab)                         | UI §3.9, §4.3 |
| Lease in `backe`                                            | ein zweiter Host im Betrieb                                                                             | BS §4.2       |
| Batch-Merges in der Merge-Queue                             | Issues warten im Mittel länger in der Queue, als ihr Verify dauert                                      | BS §4.2       |
| Integrations-Branch je aufgeteiltem Issue                   | ein Plansatz hinterlässt einen Zwischenstand, der `verify` besteht, aber nicht in den Hauptzweig gehört | BS §4.2       |
| Gemeinsamer Lock für schwere Tests (`backe loop lock`)      | Worker-Tests und Merge-Verify verdrängen sich, obwohl die Zahl der Slots schon gesenkt ist              | BS §4.2       |
| `merge.strategy: rebase`                                    | ein Repo braucht die einzelnen Commits eines Issues im Ziel-Branch ohne Merge-Commit                    | BS §4.2       |
| Regelvorschläge der Triage                                  | unter den eskalierten Fragen eines Monats beantwortet der Mensch mindestens drei sinngleich             | BS §4.2       |
| Triage und `backe loop stats`                               | an mehreren Tagen einer Woche erreichen den Menschen mehr als fünf Fragen am Tag                        | BS §6         |
| Ziel `sprint` mit `gates.sprint`                            | ein Zwischenstand, der `verify` besteht, gehört trotzdem nicht in den Hauptzweig                        | BS §6         |
| `merge.via: github-pr`                                      | ein Repo verbietet Pushes auf den Ziel-Branch                                                           | BS §6         |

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
- Lokalen Hub auf ein später ergänztes Remote umhängen (BK §4.2)
- Zugriff auf die UI von anderen Rechnern mit echter Authentifizierung (UI §4.3)
- Weitere Steuerung im Tab Loop: `kick`, `revert` (UI §4.3)
- `backe loop kick`: Phase von Hand starten oder zurücksetzen (BS §2.13)
- `next` mit `--prop`-Filter (BS §4.2)
- Weitere Harnesses über ACP, Kosten je Issue (BS §4.2)
- CI als Verify, Container je Worktree, Aufträge ins Backlog (BS §4.2)
- Rückfrage-Sessions über Remote Control (BS §4.2)
