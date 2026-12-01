# Backstube — Gesamtplan der Umsetzung

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `backe loop` nach `docs/proposals/backstube.md` bauen, Modul für Modul in der Baureihenfolge aus §6, bis die Abnahme aus §6 durchläuft.

**Architecture:** Ein Node-Prozess unter `src/loop/` zwischen `services/` und `cli/`. Ein reiner Planer `(Snapshot, jetzt) → Aktionen` gleicht in jedem Tick Backlog (Macro-State) und `state.db` (Micro-State, `node:sqlite`) ab. Ein Executor führt die Aktionen journalisiert über den Service-Layer und eine austauschbare Harness-Runtime aus. Jedes Modul ergänzt Regeln, Aktionen und Runtimes an festen Erweiterungspunkten, die Modul 1 anlegt.

**Tech Stack:** TypeScript strict/ESM, Node 26 (`node:sqlite`, `node:child_process`), commander, zod, jsonc-parser, Vitest + fast-check, System-`git`.

**Spec:** `docs/proposals/backstube.md` (Status **spezifiziert**; weicht Code ab, gilt das Proposal, Lücken werden dort nachgezogen, nicht im Code entschieden). Daneben `docs/proposals/backe.md` (Vorrang BK vor BS), `docs/proposals/ui.md` §2.18, `docs/adr/003-ui-liest-loop-zustand-ueber-lesemodell.md`.

## Global Constraints

- Node ≥ 26; SQLite nur über `node:sqlite`; keine neue Runtime-Abhängigkeit, wo Node Bordmittel hat (`backe.md` §2.20, `backstube.md` §2.14).
- Schicht: `src/loop/` importiert zur Laufzeit aus `services/`, `git/`, `context/`, `core/`, `i18n/`, nie aus `store/`, `ops/`, `ui/`, `mcp/`, `tools/`, `cli/`; Typ-Importe (`import type`) aus `store/` und `ops/` sind erlaubt. Kein MCP-Tool für den Loop (`backstube.md` §2.14).
- Eigener Chunk: `src/cli/commands/loop.ts` lädt `src/loop/` nur per `await import()`; `dist/cli.js` enthält kein `node:sqlite`.
- Pfade: `<BACKE_HOME>/loop/<backlog>/` mit `config.jsonc`, `state.db`, `worktrees/`, `scratch/` (`backstube.md` §2.3.5).
- `state.db`: `journal_mode = WAL`, `synchronous = FULL`, `foreign_keys = ON`; DDL aus `backstube.md` §2.9.1 wörtlich; Zeitstempel ISO 8601 UTC; Schema-Version in `kv`.
- Jeder Backlog-Write läuft über den Service-Layer in einem Kontext mit `as: <rolle>`; Rollen-Handles `backstube`, `bs-w1` … `bs-wN`, `bs-review`, `bs-ask`, `bs-triage` (`backstube.md` §2.2).
- Nutzersichtbare Texte zweisprachig (en + de) in `*.messages.ts` über `catalog()`; JSON-Keys snake_case; Exit-Codes und Fehlerform nach `backe.md` §2.18.
- Texte, die ins Backlog gehen (Kommentare, Titel von Entscheidungen, Commit-Subjects), sind locale-unabhängig und stehen nicht im Katalog.
- Verweise in Code, Tests und Commits schreiben den Dateinamen (`backstube.md §2.9.3`), nie das Kürzel `BS`.
- Tests ohne Fristen und ohne CPU-Last: Fake Timers, Fake-Watcher (`test/helpers/watch.ts`), Fake-Runtime; keine Busy-Loops, kein längeres Timeout als Synchronisation.
- Jede Aktion trägt die ID ihrer Regel aus `backstube.md` §2.9.3 (`'2.3'`, `'3.2'`) oder `'recovery'` / `'reaper'`; genau diese ID steht in `step_events.rule`.
- Coverage-Schwelle für `src/loop/**`: lines 90, branches 90 (`vitest.config.ts`).

## Review Focus

Gilt für alle Module; die ersten fünf Tests dazu stehen in Modul 1 (Task 9, 10, 15), spätere Module ergänzen ihre Fälle.

1. **Absturz zwischen `started` und Wirkung** (Claim gepusht, Run-Zeile fehlt; Run-Zeile da, Spawn fehlt) → keine zweite Session, kein zweiter Claim, kein `attempts + 1` (Neustart ist kein Fehlversuch, `backstube.md` §2.9.3 Punkt 2.8).
2. **Mensch greift zwischen zwei Ticks ein** (`on_hold`, Assignee geändert, `backstube.phase` von Hand gesetzt) → Backlog gewinnt, Session endet, die Backstube schreibt nichts zurück (§3.17).
3. **Abschluss liegt nur in der Arbeitskopie des Slots** → Sync anstoßen und neu bewerten, kein Absturz gebucht (§2.9.3 Punkt 2.3).
4. **`state.db` fehlt, ist kaputt oder trägt eine neuere Schema-Version** → fehlt/kaputt: Neuaufbau aus Backlog und Runtime ohne Verlust der Rundenzähler; neuer: Abbruch mit Hinweis, nie Überschreiben.
5. **Zwei Prozesse auf demselben Backlog** (`loop run` und `loop tick`) → der zweite wird abgewiesen; `loop status` liest daneben über eine eigene lesende Verbindung.

---

## Modul-Schnitt

Ein Detailplan je Modul. Er entsteht, wenn das vorige Modul gemergt ist, und wird gegen die gebauten Signaturen geschrieben, nicht gegen vermutete. Modul 3 und 5 hängen zusätzlich an der Vorab-Prüfung.

| # | Plan | Spec | Liefert an spätere Module | Fertig, wenn |
| --- | --- | --- | --- | --- |
| 0 | Vorab-Prüfung (unten, parallel zu 1) | §6, §4.1 | Entscheidung je Runtime und Antwortkanal | drei Skripte unter `scripts/loop-probes/`, Ergebnisse in `backstube.md` §3 und §4.1 |
| 1 | `2026-11-28-backstube-1-engine.md` | §2.9, §2.14, §2.12 (Lease) | `LoopSnapshot`, `Action`, `RULES`, `HarnessRuntime`, `Workdirs`, `EngineDeps`, `LoopConfig`, `LoopState`, Journal, Instanz | ein `task`-Issue läuft per `backe loop tick` mit Fake-Runtime bis `done`; Absturz, Neustart, Eskalation nach `attempts` |
| 2 | Aufträge und Einrichtung | §2.3.1, §2.3.2, §2.3.5, §2.4 | `orders`-Auflösung, Vorschau mit Hindernissen, Config schreiben, Props-Deklaration, `doctor`-Gerüst | `backe loop start <sprint>` richtet ein und zieht Issues; `stop`, `init`, `doctor` |
| 3 | Worker | §2.5.1, §2.5.3, §2.8, §2.11.2, §2.11.3, §2.12 | Runtime `acp`, `Workdirs` für `worktree`/`repo`, Start-Prompt, Skill `backstube-worker` | ein `direct`-Issue läuft mit Fake-ACP-Agent bis zum eingestellten Merge-Job |
| 4 | Merge | §2.6, §2.7, §2.12 | Merge-Queue, Verify-Semaphor, CAS, `integrate`, Circuit Breaker, `pause`/`resume`/`revert`/`queue` | ein Sprint aus `direct`-Issues landet ohne Rückfragen im Ziel-Branch (§6) |
| 5 | Rückfragen | §2.3.4, §2.10.1, §2.10.2, §2.10.4, §2.11.1 | Meldungen, Skill `backstube-clarify`; nur Backlog (Rückfrage-Sessions später, BS §4.2) | Frage blockiert nur ihr Issue; Antwort per CLI setzt fort |
| 6 | Superpowers | §2.5 | Workflow `superpowers`, Prozessfragen, Split mit Doku-Job, `close`, Proposal-Bezug, `intake` | Plansatz mit drei Plänen läuft als Kette bis `close` |
| 7 | Ende eines Auftrags | §2.3.3 | Regel 2.11, Bericht, `sprint close`, `stuck` | Sprint endet mit Meldung `done`; Hängen wird einmal je Zustand gemeldet |
| – | Tab Loop (eigener Plan nach `ui.md` §2.18) | UI §2.18, ADR-003 | – | ab Modul 1 möglich, braucht nur `readLoopState` |
| A | Abnahme | §6 »Abnahme« | – | das Szenario aus §6 läuft in einem Sandbox-Repo durch |

### Erweiterungspunkte aus Modul 1

Später nur ergänzen, nie umbauen:

- **Regeln:** `src/loop/rules/*.ts`, eingehängt in `RULES` (`src/loop/plan.ts`) in der Reihenfolge von §2.9.3. Ein Modul fügt eine Regel als Datei hinzu und trägt sie in die Liste ein.
- **Aktionen:** Variante im Union-Typ `Action` (`src/loop/actions.ts`) plus Handler in `src/loop/execute.ts`; `execute` ist ein erschöpfender `switch`, ein vergessener Handler ist ein Typfehler.
- **Runtimes:** `HarnessRuntime` (`src/loop/runtime/types.ts`), registriert nach `harnesses.<name>.runtime`.
- **Arbeitsverzeichnisse:** `Workdirs` (`src/loop/workdirs.ts`); Modul 1 baut `scratch`, Modul 3 `worktree` und `repo`.
- **Lesemodell:** `LoopState` steht vollständig in Modul 1; spätere Module füllen Felder mit Daten (`queues`, `rounds`), ohne die Form zu ändern.

## Vorab-Prüfung (Modul 0)

Je Frage ein Skript unter `scripts/loop-probes/`, das ohne Handarbeit läuft (außer dem Blick aufs Handy bei c) und sein Ergebnis als Text ausgibt. Das Ergebnis geht als neuer Abschnitt `backstube.md` §3.23 ff. ein. Die offene Entscheidung in §4.1 und ihre Zeile in `ROADMAP.md` fallen weg bzw. bekommen den Kipp-Punkt-Zweig.

- [ ] **(a) `acp-claude.ts`** — startet den ACP-Adapter von Claude Code in einem Temp-Repo mit `CLAUDE.md` (»Antworte mit PONG-42«) und einem User-Skill; prüft `initialize`, `session/new` mit `cwd` und einem stdio-MCP-Server (Echo-Tool), dass `CLAUDE.md` und der Skill wirken, dass `session/request_permission` für ein Bash-Kommando ankommt und dass ein nicht vertrautes Verzeichnis den Start nicht anhält. Ergebnis entscheidet `backstube.md` §4.1 »Claude Code über ACP« und, ob Modul 3 einen eigenen JSON-RPC-Client baut oder ein SDK braucht (§2.14).
- [ ] **(b) `trust.ts`** — legt einen frischen Worktree an und prüft die Kandidaten aus §4.1 »Vertrauen und MCP-Freigabe«: Vorab-Freigabe des Verzeichnisses in der Claude-Code-Konfiguration, Settings-Datei mit freigegebenen Projekt-MCP-Servern; misst, ob eine Session mit `.mcp.json` ohne Abfrage bis zum ersten Tool-Call kommt.
- [ ] **(c) `remote-control.sh`** — startet in tmux eine interaktive Session mit initialem Prompt und aktiver Remote Control; manuell: erscheint sie in der Claude-App, kommt die Benachrichtigung, wenn sie wartet. Kipp-Punkt: `questions.via: "backlog"` wird Default.

Keine Antwort hält Modul 1 und 2 auf (§6).

## Modul 2–7 im Umriss

Die Detailpläne legen Tasks, Signaturen und Tests fest; hier steht, welche Dateien entstehen und welche Tests den Kern tragen.

**Modul 2 — Aufträge und Einrichtung.** `src/loop/orders.ts` (`resolveOrderTarget`, Mehrdeutigkeit Sprint/Issue → `--sprint`/`--issue`, Kontext-Sprint), `src/loop/preview.ts` (Issues in `next`-Reihenfolge mit Workflow samt Herkunft, Repo, Abhängigkeiten, Hindernisse → `on_hold`), `src/loop/setup.ts` (Identitäten per `createAgent`, Repo-Erkennung `verify`/`prepare`/`local_files` aus `package.json` und Lockfile, `config.jsonc` kommentarerhaltend schreiben), `src/loop/props.ts` (`BACKSTUBE_PROPS` aus §2.4 als Deklaration für `backlog.jsonc`), `src/loop/doctor.ts` (Prüfungen mit fester ID nach dem Muster von `backe doctor`), CLI `start`, `stop`, `init`, `doctor`. `start` im Vordergrund läuft bis Ctrl-C oder bis kein Auftrag mehr `active` oder `stuck` ist und keine Phase und kein Merge-Job mehr läuft; die Erkennung »fertig« kommt mit Modul 7. Tests: §5 »Aufträge tabellengetrieben« ohne das Ende eines Auftrags.

**Modul 3 — Worker.** `src/loop/runtime/acp.ts` (JSON-RPC über stdio, eigene Prozessgruppe per `detached: true`, Allowlist für Permissions, genau ein Folge-Prompt bei Turn-Ende ohne Abschluss, `session/update` als Heartbeat), `src/loop/prompt.ts` (Start-Prompt aus §2.8 wörtlich), `src/loop/workdirs.ts` um `worktree` (Basis `<remote>/<ziel>` nach `fetch`) und `repo` (höchstens eine Session je Repo) erweitert, Repo-Hindernisse beim Dispatch über `repoObstacle` (`src/loop/preview.ts`) auf `on_hold`, wie die Vorschau sie zeigt, `local_files` kopieren, `add_dirs`, Vertrauensfreigabe nach Ergebnis (b), Env aus §2.12 samt Port-Bereich, `skills/backstube-worker/SKILL.md` im Paket (`package.json` `files`). Tests: `test/helpers/fake-acp-agent.ts` als skriptgesteuerter ACP-Server; Prozessgruppe samt Kindprozess endet bei `kill` und im Reaper.

**Modul 4 — Merge.** `src/loop/merge/{worktree,queue,verify,publish,fingerprint,feedback}.ts`, Regeln 2.4 (Rundengrenzen, Wiederholung, Oszillation), 2.9 und Dispatch 3.3, Phase `integrate`, `gates.paths`, `backe loop pause|resume|revert|queue`, `setPaused` im Lesemodell-Modul für die UI-Tools `loop_pause`/`loop_resume`. Der Merge-Worktree bekommt den Port-Bereich mit `k = slots.length + 1` (hinter dem Reviewer, `portBase` in `src/loop/session.ts`); nach `done` räumt `Workdirs.cleanup` Worktree und Branch des Issues ab. Tests: §5 »Merge-Queue gegen echte Git-Repos« und »Circuit Breaker tabellengetrieben«.

**Modul 5 — Rückfragen (gebaut).** Regel 2.12, `src/loop/notify.ts` (Kommando mit Text auf stdin, Env `BACKE_LOOP_EVENT|ISSUE|ORDER`, Timeout 10 s, Fehler ins Journal), Skill `backstube-clarify`, Abschnitt »Questions« im Worker-Vertrag, Meldung `escalated` an der Eskalation aus Modul 1; `questions.via` nur `backlog`, Probe (c) beantwortet in §3.31. Späterer Ausbau nach `backstube.md` §4.2: Rückfrage-Sessions, Runtime `remote-control`, `backe loop ask`, `backstube-ask`.

**Modul 6 — Superpowers (gebaut).** Eingebauter Workflow `superpowers` mit `choices` aus §2.5.6 wörtlich, `skills_from`, `src/loop/split.ts` (Manifest-Prüfung, Kette als Default, Batch für Teile und Parent), Doku-Job (`merge_jobs.kind = docs`), Regel 2.6 (`close`), `src/loop/proposal.ts` (Status-Textabgleich im Ziel-Branch, `repos.<name>.sources`), Phase `intake` mit Skill `backstube-intake`, Dispatch für `level: top`, frischer Stand vor dem Build (§2.6.1), sobald Doku-Phasen vor `build` liegen.

**Modul 7 — Ende eines Auftrags.** Regel 2.11 (fertig, hängt, Menge hängender Issues als Hash in `kv`), Bericht, `sprint close` als `backstube` außer `--no-close`, Meldungen `done` und `stuck`, `start` im Vordergrund endet nach dem letzten Auftrag.

**Abnahme.** Sandbox-Repo mit Projekt-Harness (ein spezifiziertes Proposal, eine ADR, eine offene Entscheidung, ein Proposal im `Entwurf`), Sprint nach §6. Nightly und manuell, nicht in der CI (§5 »Skill-Vertrag«).

## Doku nach jedem Modul

- `backstube.md`: Gebautes vom Soll ins Ist (§1), Status-Satz »in Umsetzung: Module 1–n«; Entscheidungen unterwegs mit einem Satz warum in §3.
- `ROADMAP.md`: Eintrag »Backstube (BS)« um den Stand ergänzen; neue offene Punkte bekommen einen Eintrag.
- Nach Modul 7 und Abnahme: Konsolidieren anbieten, diese Ablage unter `docs/superpowers/plans/` löschen.
