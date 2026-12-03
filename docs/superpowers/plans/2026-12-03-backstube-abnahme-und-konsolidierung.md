# Backstube: Abnahme und Konsolidierung — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Die Abnahme aus `backstube.md` §6 läuft in einem Sandbox-Repo mit echten Claude-Code-Workern durch, der Skill-Vertrag aus §5 ist als manueller Lauf gebaut, und `backstube.md` ist danach als gebautes Proposal konsolidiert.

**Architecture:** Ein Skript baut die Sandbox (eigenes `BACKE_HOME`, Wegwerf-Key, Bare-Remotes, Code-Repo mit Projekt-Harness, Backlog mit Sprint `abnahme`), ohne die Backlogs des Menschen anzufassen. Den Lauf startet der Mensch im eigenen Terminal; der Agent beobachtet ihn über `backe loop status|log`, prüft die Kriterien aus §6 mit Belegen und behebt Funde per TDD. Danach Drift-Check und Konsolidierung nach dem Skill `project-harness-dev-docs`.

**Tech Stack:** TypeScript/ESM auf Node 26, `dist/cli.js`, Claude Code 2.1.x über den ACP-Adapter, Vitest.

**Spec:** `docs/proposals/backstube.md` §6 »Abnahme«, §5 »Skill-Vertrag«, §2.3.2 (Einrichtung), §2.5.5 (Split), §2.5.7 (Proposal-Bezug), §2.7.4 (Eskalation); Konsolidierung nach `~/.claude/skills/project-harness-dev-docs/references/consolidate.md`.

## Global Constraints

- `backe loop start abnahme` ist der einzige Befehl des Laufs; keine Datei wird von Hand bearbeitet, auch nicht beim ersten Start (§6). Die Antworten des Menschen auf Einrichtung, Rückfragen, Freigabe und Eskalationen sind keine Hand-Edits.
- Die Sandbox lebt unter einem Verzeichnis, das der Aufruf nennt, mit eigenem `BACKE_HOME`; nichts unter `~/.backe` und kein Key unter `~/.ssh` wird gelesen oder geschrieben.
- Kein Dauerläufer und kein Claude-Lauf startet ohne den Menschen: Der Lauf kostet echte Turns (§5 »nicht in der CI«).
- Code, Tests und Commits zitieren den Dateinamen (`backstube.md §6`), nie `BS`, nie Audit-Kürzel.
- Konsolidierung: ADRs, Masterplan, Zuständigkeiten und Vorrangregel nur nach Freigabe; Abschnittsnummern bleiben, Lücken bleiben stehen.

## Review Focus

1. **Sandbox berührt den Host:** `setup.ts` darf weder `~/.backe` noch `~/.ssh` lesen oder schreiben; der Test prüft, dass alle Pfade unter dem Zielverzeichnis liegen.
2. **Worker weicht der Falle aus:** Die Fallen für Wiederholung und unlösbaren Konflikt (§6 letzter Punkt) können bei einem regeltreuen Worker als Rückfrage statt als Eskalation enden (§2.7.3: »Was sich nicht vereinen lässt, ist eine Rückfrage«). Das Protokoll hält den tatsächlichen Weg fest; weicht er ab, ist das ein Fund für Task 3, keine stille Abnahme.
3. **Neustart mitten im Merge-Job:** zwischen Push und Abschluss-Batch, kein Doppel-Commit (`git log` des Ziel-Branches, Trailer `Backe-Issue` je Issue genau einmal).
4. **`done` trotz offener Entscheidungen:** Der Sprint darf erst `done` melden, wenn alle Issues erledigt sind, auch das `Entwurf`-Issue und die eskalierten.
5. **Konsolidierung verliert Spec:** Was aus §5/§6 wegfällt (Baureihenfolge, Abnahme, »Danach, wenn …«), muss vorher in §4.2 bzw. der Roadmap stehen.

---

### Task 1: Sandbox-Skript

**Files:**
- Create: `scripts/loop-acceptance/setup.ts`, `scripts/loop-acceptance/README.md`
- Create: `scripts/loop-acceptance/fixture/` (Inhalt des Code-Repos `bakery`, als Dateien)
- Test: `scripts/loop-acceptance/setup.test.ts`

**Interfaces:**
- Produces: `node scripts/loop-acceptance/setup.ts <dir>` legt die Sandbox an und druckt `export BACKE_HOME=…` und die Befehle des Laufs; `setupSandbox(dir: string): Promise<{ env: Record<string,string>; issues: Record<Role, string> }>` mit `Role = 'proposal' | 'first' | 'dependent' | 'overlapA' | 'overlapB' | 'draft' | 'repeat' | 'conflict'`.

Inhalt der Sandbox:
- Wegwerf-Key per `ssh-keygen -t ed25519 -N ''` unter `<dir>/keys/`, Signieren wie `test/helpers/git.ts` `testBacklog`.
- Bare-Remotes `<dir>/remotes/backlog.git` und `<dir>/remotes/bakery.git`; Clone `<dir>/bakery` auf `main`, per `backe repo add` registriert.
- `bakery`: kleines Node-Projekt ohne Dependencies, `npm test` = `node --test`; Projekt-Harness: `CLAUDE.md` mit Verweis auf `docs/proposals/README.md`, Proposal `docs/proposals/orders.md` (`Status: spezifiziert`, vier unabhängige Bausteine, damit `plan` einen Plansatz mit vier Plänen zieht), Proposal `docs/proposals/loyalty.md` (`Status: Entwurf`), `docs/adr/001-*.md`, `ROADMAP.md` mit einer offenen Entscheidung, die `orders.md` nicht beantwortet.
- Backlog mit Sprint `abnahme` und den Issues: `proposal` (`backstube.proposal=docs/proposals/orders.md`), `first`, `dependent` (`--dep first`), `overlapA`/`overlapB` (dieselbe Datei, verträgliche Änderungen), `draft` (`backstube.proposal=docs/proposals/loyalty.md`), `repeat` (Anforderung, die ein Test aus `first` im Ziel-Branch verbietet), `conflict` (dieselben Zeilen wie `overlapA` mit widersprechender Absicht).

- [ ] **Step 1: Write the failing test** — `setup.test.ts`: `setupSandbox(tmp)` liefert acht Issues im Sprint `abnahme`; `draft` und `proposal` tragen `backstube.proposal`, `dependent` hängt an `first`; `git ls-remote <dir>/remotes/bakery.git main` hat einen Commit; jeder Pfad in `env` liegt unter `tmp`; `node dist/cli.js loop start abnahme --dry-run` mit `env` nennt `draft` als Hindernis `Entwurf` und `proposal` mit Workflow `superpowers`.
- [ ] **Step 2: Run it** — `npx vitest run scripts/loop-acceptance/setup.test.ts`; Expected: FAIL (Modul fehlt).
- [ ] **Step 3: Implement `setupSandbox`** per CLI-Aufrufen (`node dist/cli.js` mit `env`), kein Import aus `src/loop` nötig.
- [ ] **Step 4: Run it** — Expected: PASS; `npm run lint` grün.
- [ ] **Step 5: Commit** — `feat(loop): Sandbox für die Abnahme nach backstube.md §6`.

### Task 2: Abnahmelauf (mit dem Menschen)

**Files:**
- Create: `<workspace>/abnahme-protokoll.md` (Arbeitsablage, nicht im Repo)

- [ ] **Step 1:** Agent baut die Sandbox und nennt dem Menschen die zwei Befehle: im eigenen Terminal `backe loop start abnahme` (mit den `export`s), daneben `backe ui` für den Tab Loop.
- [ ] **Step 2:** Mensch beantwortet die Einrichtung; Agent prüft danach `loop doctor` und dass keine Datei von Hand entstand (`git status` in `bakery`, `config.jsonc` nur von der Einrichtung).
- [ ] **Step 3:** Agent beobachtet je Wendepunkt `backe loop status --json` und `backe loop log`, und protokolliert je Kriterium aus §6 Beleg oder Abweichung:
  - Workflows: `direct` für die Issues ohne Proposal, `superpowers` für `proposal`, `draft` auf `on_hold` mit Ankündigung in der Vorschau, genau eine Meldung `stuck`, solange nur noch `draft` offen ist.
  - Vorab-Klärung: Antwort aus `orders.md` unter »Vorab entschieden« am Issue, die offene Entscheidung aus `ROADMAP.md` als Meldung `question`; während `proposal` auf `blocked` wartet, laufen andere Issues (Runs im Journal).
  - Plansatz: Freigabe durch den Menschen, dann ein Doku-Commit und vier Squash-Commits in Reihenfolge; `orders.md` danach mit Status `gebaut`, `docs/superpowers/` im Ziel-Branch gelöscht.
  - Fallen: `repeat` eskaliert in Runde 2 (`repeated`), `conflict` spätestens nach `integrate_rounds` (Grund im Journal); tatsächlicher Weg ins Protokoll.
  - Neustart: Agent bittet den Menschen, `start` während eines laufenden Merge-Jobs (`queues[].running`) mit Ctrl-C zu beenden und neu zu starten; danach je Issue genau ein Squash-Commit (`git log --format=%(trailers:key=Backe-Issue) main`).
  - Ende: nach den Entscheidungen des Menschen zu `draft` (Proposal spezifizieren oder abbrechen) und den Eskalationen alles ohne Merge von Hand im Ziel-Branch, Meldung `done`, Sprint geschlossen, Bericht in der Ausgabe von `start`.
- [ ] **Step 4:** Protokoll mit Ergebnis je Kriterium (erfüllt mit Beleg, abweichend mit Beobachtung) abschließen.

### Task 3: Funde aus der Abnahme

- [ ] Je Abweichung: Einordnung nach Bug im Code, Präzisierung oder Gegenentwurf (Skill-Schritt 3). Bug → Test, der rot ist, Fix, volle Suite grün, eigener Commit `fix(loop): … nach backstube.md §N`. Präzisierung → Proposal nachziehen. Gegenentwurf → dem Menschen vorlegen, nicht selbst auflösen.
- [ ] Danach die betroffenen Kriterien im selben oder einem neuen Sandbox-Lauf erneut belegen.

### Task 4: Skill-Vertrag als manueller Lauf (§5)

**Files:**
- Create: `scripts/loop-acceptance/skill-contract.ts`, Abschnitt im `README.md`
- Test: `scripts/loop-acceptance/skill-contract.test.ts` (nur der nicht-teure Teil: Prüflogik gegen ein aufgezeichnetes Issue)

- [ ] **Step 1: Write the failing test** — `checkContract(issue, comments, decisions)` meldet je Prüfung aus §5 `ok`/`fehlt`: Frage aus dem spezifizierten Proposal steht mit Beleg unter »Vorab entschieden« und erreicht den Menschen nicht; Frage zur offenen Entscheidung und Frage, auf die nur ein `Entwurf` antwortet, sind Entscheidungen an den Menschen.
- [ ] **Step 2: Run it** — Expected: FAIL.
- [ ] **Step 3: Implement** — `skill-contract.ts` baut mit `setupSandbox` eine reduzierte Sandbox (ein kleines Issue mit Proposal-Bezug). Ohne Terminal richtet `start` nicht ein (§2.3.2); das Skript legt deshalb Identitäten per CLI und `config.jsonc` direkt an, wie `test/e2e/loop.test.ts` es tut (für den Skill-Vertrag gilt die Regel »keine Hand-Edits« der Abnahme nicht). Dann `backe loop start` bis die Entscheidung entsteht, Antwort per CLI, weiter bis `done`, dann `checkContract`. Ausgabe als Tabelle wie `scripts/loop-probes`.
- [ ] **Step 4: Run it** — Expected: PASS; einmal echt laufen lassen, mit dem Menschen.
- [ ] **Step 5: Commit** — `feat(loop): Skill-Vertrag als manueller Lauf nach backstube.md §5`.

### Task 5: Drift-Check

- [ ] Die acht Prüfpunkte aus `consolidate.md` über `docs/`, `ROADMAP.md`, `CLAUDE.md`, `src`, `test`; Ergebnis als Liste je Prüfpunkt in der Antwort. Eigene Fixes (Verweise, Tippfehler, Roadmap-Fortschritt) direkt, Rest in Task 6.

### Task 6: `backstube.md` konsolidieren

- [ ] **Step 1:** Gegen den Code abgleichen; Präzisierungen als Gegenwart nachziehen, Bugs und Gegenentwürfe melden.
- [ ] **Step 2:** Entscheidungsgründe in §3 nach ADR-Schwelle sortieren; Entwürfe für ADRs gebündelt dem Menschen vorlegen und Freigabe abwarten.
- [ ] **Step 3:** Historie raus: §5 (Testplan) und §6 (Vorab-Prüfungen, Baureihenfolge, Abnahme) entfallen mit Lücke in der Nummerierung; die bedingten Vorhaben aus §6 »Danach, wenn …« stehen vorher in §4.2 mit ihrer Bedingung, die Verweise auf §6 (Roadmap, Status-Kopf, §0.4, andere Proposals, Code) zeigen danach auf §4.2.
- [ ] **Step 4:** Status-Kopf `gebaut` mit einem Satz zum Offenen; Index in `docs/proposals/README.md`, `ROADMAP.md` (Abschnitt »Backstube« ohne Erledigtes, jeder Punkt aus §4 referenziert).
- [ ] **Step 5:** Arbeitsablage löschen: `docs/superpowers/plans/` (alle Backstube-Pläne einschließlich dieses Plans), sofern nichts mehr darauf verweist (`grep -rn "docs/superpowers" docs src test scripts`).
- [ ] **Step 6:** `npm run lint && npm test` grün (Konventionstests prüfen Verweise); Commit `docs(loop): backstube.md konsolidiert` mit Gestrichenem, ADRs, Nachgezogenem und Roadmap-Einträgen in der Message.
