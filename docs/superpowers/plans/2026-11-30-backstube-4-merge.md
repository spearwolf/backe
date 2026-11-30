# Backstube Modul 4 — Merge: Implementierungsplan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fertig heißt gemergt: Merge-Worktree je Repo, serielle Merge-Queue mit `verify`, Squash und Compare-and-Swap auf das Ziel `default`, Phase `integrate` mit Feedback-Objekt und Circuit Breaker, Pfad-Gates mit Freigabe, Verify-Semaphor, Notbremse für Queues und Veröffentlichen, `backe loop revert` und `backe loop queue` — bis `backe loop start` einen Sprint aus `direct`-Issues ohne Rückfragen vollständig in den Ziel-Branch bringt (`backstube.md` §6).

**Architecture:** Die Queue ist ein eigener Bereich `src/loop/merge/`: reine Bausteine (Fingerprint, Feedback, Gates), Git-Bausteine (Anwenden, CAS, Trailer-Suche, Revert), der Merge-Worktree, Verify als Prozessgruppe mit Timeout und der Job-Runner, der die sechs Schritte aus §2.6.3 mit persistiertem `step` abläuft. Der Planer bekommt Regel 3.3 (Queues starten, Gates stellen, Freigaben einlösen) und erweitert Regel 2.4 um Rundengrenze, Wiederholung und Oszillation; Regel 3.1 startet nach einem gescheiterten Job die Phase `integrate`. Die Engine führt Jobs als Hintergrund-Promises in `activeJobs` aus und weckt die Schleife über den vorhandenen `wakeup`-Haken, wenn einer endet.

**Tech Stack:** TypeScript strict/ESM, Node 26 (`node:sqlite`, `node:child_process`, `node:crypto`, `path.matchesGlob`), System-`git`, Vitest + Fake Timers + fast-check. Keine neue Runtime-Abhängigkeit.

**Spec:** `docs/proposals/backstube.md` §2.6 (ohne Ziel `sprint` und ohne `merge.via: github-pr`), §2.7, §2.8 (Punkt 3, `integrate`), §2.9.1 (`merge_jobs`, `failures`, `kv`), §2.9.3 (Punkte 2.4, 2.5, 2.9, 3.1, 3.3), §2.9.4 (Wiederaufnahme, Reaper: Merge-Worktrees), §2.12, §2.13 (`queue`, `pause`/`resume`, `revert`, `doctor`), §2.14 (Lesemodell `queues`, `rounds`, `attention`), §5 »Merge-Queue gegen echte Git-Repos«, »Circuit Breaker tabellengetrieben«, »Property-Based«, »E2E«. Status: siehe Kopf von `backstube.md`. Gesamtplan: `docs/superpowers/plans/2026-11-28-backstube-gesamtplan.md`.

## Global Constraints

Alle aus dem Gesamtplan, dazu:

- Der »frische Stand vor dem Build« (§2.6.1) betrifft erst Workflows mit Doku-Phasen vor `build` und kommt mit Modul 6; in `direct` ist `build` die erste Phase. Modul 4 merged den Ziel-Branch nur vor `integrate` in den Issue-Branch (§2.6.4 Punkt 1).
- `backe loop kick` (§2.13) gehört nicht zu Modul 4 (§6); die Eskalation verweist im Kommentar weiter darauf.
- Ziel ist nur `default`: `default_ref` des Repos; `target` und `backstube.target` mit `sprint` bleiben abgewiesen wie bisher. `merge.via` ist nur `git`; `github-pr` wird beim Laden der Config mit `validation` abgewiesen, bis seine Bedingung eintritt (§6).
- Commit eines Issue-Jobs: Subject = Titel des Issues, Leerzeile, Trailer `Backe-Issue: <id>` (locale-unabhängig, nicht im Katalog). Autor und Committer ist die Identität `backstube` (Name und E-Mail aus deren Agent-Eintrag), gesetzt per `-c user.name=… -c user.email=…`, nie über die Git-Config des Menschen.
- Ein Revert-Job committet `Revert "<Titel>"`, Leerzeile, `This reverts commit <sha>.`, Leerzeile, `Backe-Revert: <id>`.
- Der Merge-Worktree liegt unter `<worktree-wurzel des repos>/_merge` und ist `--detach`; `_merge` ist nie eine Issue-ID (Issue-IDs enthalten keinen Unterstrich am Anfang) und wird von `traces()` und Reaper übergangen.
- `git clean -ffdx` bekommt je `keep`-Eintrag genau ein `-e <eintrag>`, unverändert (§2.6.2).
- Verify-Kommandos laufen nacheinander per `sh -c <kommando>` in einer eigenen Prozessgruppe (`detached: true`), Ende per `SIGTERM` an `-pgid`, nach 30 s `SIGKILL`; das erste rote Kommando beendet den Lauf. Timeout gilt für den ganzen Lauf: `limits.verify_timeout_min`.
- Env eines Merge-Jobs (§2.12): `BACKE_LOOP=1`, `BACKE_LOOP_ISSUE`, `BACKE_LOOP_PHASE=merge`, `BACKE_LOOP_PORT_BASE`; kein `BACKE_LOOP_SLOT`, kein `BACKE_USER`, keine weiteren geerbten `BACKE_*`.
- Port-Bereich des Merge-Worktrees eines Repos: `k = slots.length + 1 + i`, `i` = Index des Repos in `Object.keys(cfg.repos)`; ein Repo ohne Eintrag in `cfg.repos` hat keinen Merge-Worktree, denn ohne `verify` gibt es keinen Auto-Merge.
- Gekürzte Verify-Ausgabe im Feedback-Objekt (`summary`): höchstens 60 Zeilen und 8 KiB; die volle Ausgabe ist Anhang `verify-<job>.log` am Issue (`log_ref`).
- Glob-Abgleich für `gates.paths` mit `path.matchesGlob` gegen repo-relative Pfade mit `/`.
- Jede Git-Operation der Queue läuft im Merge-Worktree oder im Clone ohne dessen Checkout zu berühren: kein `checkout`, kein `reset`, kein `merge` im Arbeitsverzeichnis des Menschen.

## Review Focus

1. **Neustart zwischen erfolgreichem Push und Abschluss-Batch** → der nächste Versuch findet den Commit über den Trailer `Backe-Issue: <id>` in `<remote>/<ziel>` und schreibt nur den Batch; kein zweiter Commit, kein zweiter Push. Test in Task 7 (Absturzpunkt `published`) und Task 12 (E2E).
2. **Der Mensch pusht zwischen Fetch und CAS von Hand auf den Ziel-Branch** → Push abgelehnt, `push_attempts + 1`, Job beginnt bei Schritt 1 auf der neuen Spitze; nach `limits.push_retries` Runden `on_hold` mit Begründung, nie Force. Test in Task 7.
3. **Notbremse während Verify** → der Job endet vor dem Veröffentlichen, steht wieder auf `pending` ohne Fehlversuch und ohne Fingerprint; nach `resume` läuft er vom Fetch an neu. Test in Task 7.
4. **Repo ohne Remote, Ziel-Branch im Clone des Menschen ausgecheckt** → kein `update-ref`, das Issue geht mit Hinweis auf `on_hold`, `doctor` meldet dasselbe. Test in Task 3 und 11.
5. **Verify startet einen Dev-Server, der weiterläuft, oder hängt** → Timeout beendet die ganze Gruppe samt Kindern, Status `verify_failed` mit Fingerprint der Timeout-Zeile, kein verwaister Prozess. Test in Task 5.

---

## Dateien

| Datei | Verantwortung |
| --- | --- |
| `docs/proposals/backstube.md` §2.6.3, §2.6.5, §2.7.1, §2.9.1, §2.9.3, §2.12, §3 | Präzisierungen dieses Plans (Task 1), Ist nach dem Bau (Task 13) |
| `src/loop/merge/fingerprint.ts` | Normalisierung und SHA-256 nach §2.7.2, Wiederholung und Oszillation |
| `src/loop/merge/feedback.ts` | Feedback-Objekt nach §2.7.1, `summary` kürzen |
| `src/loop/merge/git.ts` | Basis und Remote, Anwenden je Strategie, Konfliktdateien, Diff-Pfade, CAS, Trailer-Suche, Revert, ausgecheckter Ziel-Branch |
| `src/loop/merge/worktree.ts` | Merge-Worktree anlegen, zurücksetzen mit `keep`, neu anlegen, `prepare` nach Hash |
| `src/loop/merge/verify.ts` | Verify als Prozessgruppe mit Timeout, Env und Log |
| `src/loop/merge/gates.ts` | Pfad-Gate, Freigabe eines Jobs |
| `src/loop/merge/runner.ts` | ein Job: Schritte 1–6, Journal, Pause vor dem Veröffentlichen, Wiederaufnahme |
| `src/loop/rules/merge-queues.ts` | Regel 3.3: Start, Gate, Freigabe, Semaphor, Pause |
| `src/loop/rules/budget.ts`, `rules/unblocked.ts`, `rules/continue.ts`, `rules/shared.ts` | Circuit Breaker in 2.4, Rücksetzung in 2.5, `integrate` in 3.1 |
| `src/loop/actions.ts`, `plan.ts`, `execute.ts`, `engine.ts`, `snapshot.ts` | neue Aktionen, Hintergrund-Jobs, Snapshot-Felder |
| `src/loop/workflows.ts`, `prompt.ts`, `session.ts`, `workdirs.ts`, `reaper.ts` | Phase `integrate`, Prompt-Zusätze, Port-Bereich der Merge-Worktrees, `_merge` übergehen |
| `src/loop/backlog-texts.ts` | Kommentare, Titel und Optionen der Merge-Freigabe, Eskalationsgründe |
| `src/loop/revert.ts` | `revert` einstellen, abhängige Issues, `--cascade` |
| `src/loop/read-model.ts`, `read-model-types.ts` | `attention.kind: merge_approval`, `queues[].paused` je Repo |
| `src/loop/doctor.ts` (+ `.messages.ts`) | `verify`, Merge-Worktrees, ausgecheckter Ziel-Branch, Push-Rechte, `--fix` |
| `src/cli/commands/loop.ts` (+ `.messages.ts`) | `queue`, `revert`, Texte von `pause`/`resume` |
| `skills/backstube-worker/SKILL.md` | Abschnitt `integrate` mit den Leitplanken aus §2.7.3, Reviewer nach `integrate` |
| `test/helpers/git.ts`, `test/helpers/loop.ts` | Repo mit lokalem Bare-Remote, Fake-Verify-Kommandos |

---

### Task 1: Spec-Präzisierungen

Der Plan trifft Entscheidungen, die §2.6 und §2.7 offenlassen. Sie stehen zuerst im Proposal, damit Code und Tests gegen den Spec geschrieben werden.

**Files:**
- Modify: `docs/proposals/backstube.md` §2.6.3, §2.6.5, §2.7.1, §2.7.4, §2.9.1 (Kommentar `kv`), §2.9.3 (Punkte 2.4, 3.1, 3.3), §2.12, §3 (neue Abschnitte ab §3.30)

- [ ] **Step 1: Freigabe je Job** in §2.6.5 und §2.6.3 Schritt 3: Die Rückfrage »Mergen?« ist eine Entscheidung (`kind: decision`, Assignee `human`, `backstube.asked_by: <id>`) mit den Optionen `merge` und `hold`; das Arbeits-Issue geht nach `blocked` mit `blocked_by` darauf, der Job auf `gated`, die Zuordnung Job → Entscheidung steht in `kv` als `merge_gate:<job>`. Freigegeben ist der Job, wenn die Entscheidung `done` ist und `decision.chosen` `merge` lautet; jede andere Antwort, `cancelled` oder `rejected` setzt das Issue auf `on_hold` mit Begründung, der Job endet als `gated` ohne Nachfolger. Die Freigabe gilt dem Job, nicht dem Issue: Ein neuer Job nach einer `integrate`-Runde fragt erneut, denn er trägt neuen Code. `backstube.merge: manual` vom Menschen fragt vor dem ersten Schritt, ein Pfad-Gate nach Schritt 2. Satz in §3.30 »Freigabe gilt dem Job«.
- [ ] **Step 2: Verify-Semaphor** in §2.12 und §2.9.3 Punkt 3.3: Ein laufender Job belegt den Semaphor `limits.verify_concurrency` vom Start bis zum Ende, nicht nur in Schritt 4. Ein Satz warum: Fetch und Anwenden kosten Sekunden, und nur so prüft der Planer die Grenze ohne Zustand aus dem Runner.
- [ ] **Step 3: Port-Bereiche** in §2.12: Merge-Worktrees folgen hinter dem Reviewer in der Reihenfolge von `repos` der Host-Config (`k = |slots| + 1 + i`).
- [ ] **Step 4: Runde und Fingerprint** in §2.7.1, §2.7.4, §2.9.1: Der Runner schreibt beim Scheitern eines Jobs die Zeile in `failures` mit `round = backstube.round + 1` und ohne `feedback`; eine Zeile ohne `feedback` ist eine anstehende `integrate`-Runde. Regel 2.4 vergleicht ihren Fingerprint mit den früheren Zeilen und eskaliert mit Grund `integrate_rounds`, `repeated` oder `oscillation`; sonst setzt Regel 3.1 `feedback` beim Start der Runde. `backstube.round` zählt Review-Rückweisungen und Fix-Runden gemeinsam, wie §2.4 es beschreibt. Ist der Status `push_rejected` nach `push_retries` Runden, geht das Issue auf `on_hold` (§2.6.3 Schritt 5), ohne Zeile in `failures`.
- [ ] **Step 5: Reviewer nach `integrate`** in §2.6.4 Punkt 4 und §2.8: Der Start-Prompt des Reviewers nennt `, after integrate: feedback <anhang>, diff since <sha>`; `<sha>` ist die Spitze des Issue-Branches vor dem Sync aus §2.6.4 Punkt 1, gespeichert in `kv` als `integrate_head:<issue>`.
- [ ] **Step 6: Revert-Job** in §2.6.5: `merge_jobs.kind = revert`, `branch` = Squash-Commit des Issues (aus `repos` des Issues, sonst per Trailer gesucht); Schritte 1, 2 (`git revert --no-commit <sha>` plus Commit nach Global Constraints), 4, 5 wie ein Issue-Job, Schritt 3 entfällt, Schritt 6 ist der Reopen-Batch aus §2.6.5. Ein Konflikt oder rotes Verify bei einem Revert geht nicht nach `integrate`, sondern setzt das Issue mit Begründung auf `on_hold`.
- [ ] **Step 7: Commit** `docs: Präzisierungen der Merge-Queue vor Modul 4 nach backstube.md §2.6, §2.7` (Body nennt jede geänderte Stelle).

### Task 2: Fingerprint und Feedback-Objekt

**Files:**
- Create: `src/loop/merge/fingerprint.ts`, `src/loop/merge/feedback.ts`, Tests `src/loop/merge/fingerprint.test.ts`, `src/loop/merge/feedback.test.ts`

**Interfaces:**
- Produces:
  - `type FailureKind = 'conflict' | 'verify_failed'` (vorhanden in `db/schema.ts`, re-exportiert)
  - `normalizeErrorLines(text: string, repoRoot: string): string[]`
  - `conflictFingerprint(files: readonly string[]): string` — `sha256:<hex>` über die sortierte, mit `\n` verbundene Liste.
  - `verifyFingerprint(failed: { index: number; output: string }[], repoRoot: string): string`
  - `type LoopVerdict = 'repeated' | 'oscillation' | undefined`
  - `classify(next: string, history: readonly { round: number; fingerprint: string }[]): LoopVerdict` — gleich der jüngsten Runde → `repeated`; gleich einer früheren → `oscillation`.
  - `type FeedbackObject = { kind: FailureKind; round: number; base: string; files: string[]; summary: string; fingerprint: string; history: { round: number; kind: FailureKind; fingerprint: string }[]; since: string[]; log?: string }`
  - `buildFeedback(i: Omit<FeedbackObject, 'summary'> & { output: string }): FeedbackObject` — kürzt `output` nach Global Constraints auf `summary`.
  - `filesFromOutput(output: string, repoRoot: string): string[]` — repo-relative Pfade aus Fehlerzeilen, sortiert, ohne Dubletten.

- [ ] **Step 1: Failing Tests** tabellengetrieben (`it.each`), §5 »Circuit Breaker«: dieselbe Fehlermeldung mit anderem Zeitstempel (`2026-11-30T10:00:00Z`, `10:00:01`), anderer Dauer (`12ms`, `1.3s`), anderen Zeilen-/Spaltennummern (`a.ts:12:5`, `a.ts:40:1`), anderer Speicheradresse (`0x7ffd1234`), absolutem Pfad unter `repoRoot` statt relativem und ANSI-Farben ergibt denselben Fingerprint; ein anderer Testname ergibt einen anderen; Index des Kommandos geht ein (gleiche Ausgabe, anderer `index` → anderer Hash); `conflictFingerprint(['b','a'])` = `conflictFingerprint(['a','b'])`. `classify`: `[A]`+A → `repeated`; `[A,B]`+A → `oscillation`; `[A,B]`+C → `undefined`; leere Historie → `undefined`. `buildFeedback`: `summary` hat bei 500 Eingabezeilen höchstens 60 Zeilen und 8192 Bytes, beginnt mit den ersten Fehlerzeilen; Feldnamen exakt wie §2.7.1.
- [ ] **Step 2: Run** `pnpm vitest run src/loop/merge/` — FAIL.
- [ ] **Step 3: Implement** mit `node:crypto` (`createHash('sha256')`); Normalisierung als feste Folge von Regex-Ersetzungen in der Reihenfolge ANSI → Pfade → Zeitstempel → Dauern → Zeilen/Spalten → Adressen → Leerraum.
- [ ] **Step 4: Run** — PASS. **Step 5: Commit** `feat(loop): Fingerprint und Feedback-Objekt nach backstube.md §2.7.1, §2.7.2`.

### Task 3: Git-Bausteine der Queue

**Files:**
- Create: `src/loop/merge/git.ts`, `src/loop/merge/git.messages.ts`, Test `src/loop/merge/git.test.ts`
- Modify: `src/loop/worktree.ts` (`resolveBase` liefert zusätzlich `remote?: string`), `test/helpers/git.ts` (`bareRemoteRepo()`: Clone mit lokalem Bare-Remote `origin`, Hauptzweig `main`, ein Commit)

**Interfaces:**
- Consumes: `git` (`src/git/exec.ts`), `resolveBase` (`src/loop/worktree.ts`).
- Produces:
  - `type Base = { ref: string; remote?: string }` (erweitert)
  - `type Applied = { ok: true; sha: string } | { ok: false; conflicts: string[] }`
  - `applyIssue(i: { worktree: string; branch: string; strategy: 'squash' | 'rebase' | 'merge'; message: string; author: GitAuthor }): Promise<Applied>` — bei `conflict` ist der Merge-Worktree danach per `merge --abort`/`rebase --abort` sauber.
  - `applyRevert(i: { worktree: string; sha: string; message: string; author: GitAuthor }): Promise<Applied>`
  - `type GitAuthor = { name: string; email: string }`
  - `changedPaths(worktree: string, base: string, head: string): Promise<string[]>`
  - `type CasResult = 'published' | 'rejected'`
  - `publish(i: { clone: string; base: Base; target: string; baseSha: string; newSha: string }): Promise<CasResult>` — mit `base.remote`: `git push <remote> <newSha>:refs/heads/<target>` ohne Force, Ablehnung (Non-Fast-Forward, `stale info`) → `rejected`, jeder andere Fehler wirft `unexpected`; ohne Remote: `git update-ref refs/heads/<target> <newSha> <baseSha>`, Ablehnung → `rejected`.
  - `targetCheckedOut(clone: string, target: string): Promise<string | undefined>` — Pfad des Worktrees, der `refs/heads/<target>` ausgecheckt hat.
  - `findTrailer(clone: string, ref: string, trailer: 'Backe-Issue' | 'Backe-Revert', id: string, since?: string): Promise<string | undefined>` — `git log --format=%H%x00%(trailers:key=<trailer>,valueonly)` von `since` (exklusiv) bis `ref`.
  - `issuesSince(clone: string, from: string, to: string): Promise<string[]>` — IDs aus `Backe-Issue`-Trailern in `from..to`, älteste zuerst.
  - `mergeTargetInto(i: { worktree: string; ref: string; author: GitAuthor }): Promise<{ ok: true } | { ok: false; conflicts: string[] }>` — für `integrate`: Konfliktmarker bleiben stehen, kein Abort.

- [ ] **Step 1: Failing Tests** gegen echte Repos aus `bareRemoteRepo()` (§5 »Merge-Queue gegen echte Git-Repos«): Squash erzeugt genau einen Commit mit Subject = Titel und Trailer `Backe-Issue: bk-1`, Autor `backstube`; `rebase` legt die Commits einzeln auf; `merge` erzeugt einen Merge-Commit; Konflikt liefert die Konfliktdateien sortiert und hinterlässt `git status --porcelain` leer; `publish` mit Remote gelingt auf der Spitze, scheitert nach einem parallelen Push von Hand mit `rejected`; ohne Remote gelingt `update-ref` nur auf `baseSha`; `targetCheckedOut` findet den Clone des Menschen auf `main`; `findTrailer` findet einen veröffentlichten Commit und keinen vor `since`; `issuesSince` liest zwei Trailer in Reihenfolge; `mergeTargetInto` lässt Konfliktmarker im Arbeitsverzeichnis; `applyRevert` macht den Squash-Commit rückgängig.
- [ ] **Step 2: Run** `pnpm vitest run src/loop/merge/git.test.ts src/loop/worktree.test.ts` — FAIL.
- [ ] **Step 3: Implement.** Autor per `-c user.name -c user.email` am Aufruf; Commit-Message über `-F -` auf stdin.
- [ ] **Step 4: Run** — PASS. **Step 5: Commit** `feat(loop): Git-Bausteine der Merge-Queue nach backstube.md §2.6.3`.

### Task 4: Merge-Worktree und `prepare`

**Files:**
- Create: `src/loop/merge/worktree.ts`, Test `src/loop/merge/worktree.test.ts`
- Modify: `src/loop/workdirs.ts` (`traces()` und `cleanup` übergehen `_merge`), `src/loop/session.ts` (`mergePortBase`)

**Interfaces:**
- Consumes: `worktreeRoot` (`src/loop/workdirs.ts`), `kvGet`/`kvSet` (`db/tables.ts`).
- Produces:
  - `const MERGE_DIR = '_merge'`
  - `mergeWorktreePath(cfg: LoopConfig, paths: LoopPaths, homes: Homes, repo: string): string`
  - `resetMergeWorktree(i: { clone: string; path: string; baseSha: string; keep: readonly string[] }): Promise<void>` — fehlt er, `git worktree add --detach`; sonst `reset --hard`, `clean -ffdx -e …`; scheitert der Reset, entfernen und neu anlegen (§2.6.2 »Wegwerfbar«); scheitert auch das, wirft `unexpected`.
  - `prepareIfChanged(i: { db: DatabaseSync; repo: string; path: string; prepare: { run: string[]; when_changed: string[] } | undefined; env: Env; run: (cmd: string) => Promise<number> }): Promise<'skipped' | 'ran' | 'failed'>` — Hash `sha256` über Inhalt der `when_changed`-Dateien in `kv` `prepare_hash:<repo>`; läuft beim ersten Job, nach Neuanlage (Hash wird dann gelöscht) und bei geändertem Hash.
  - `mergePortBase(cfg: LoopConfig, repo: string): number` — nach Global Constraints, sonst `validation`.

- [ ] **Step 1: Failing Tests:** Reset erhält `node_modules/x` bei `keep: ['node_modules']`, auch `packages/web/node_modules/y`; mit `keep: ['/node_modules']` bleibt nur das an der Wurzel; untracked `dist/` verschwindet; ein Lock in `.git/worktrees/_merge/locked` oder ein gelöschtes Verzeichnis führt zur Neuanlage; `prepareIfChanged` läuft beim ersten Mal, nicht beim zweiten mit gleichem Lockfile, wieder nach Änderung des Lockfiles und nach Neuanlage; `mergePortBase` mit `slots: ['a','b']`, Repos `x, y` → `base + 3·span`, `base + 4·span`; `traces()` meldet `_merge` nicht.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat(loop): Merge-Worktree mit keep und prepare nach Bedarf nach backstube.md §2.6.2`.

### Task 5: Verify

**Files:**
- Create: `src/loop/merge/verify.ts`, Test `src/loop/merge/verify.test.ts`

**Interfaces:**
- Produces:
  - `type VerifyResult = { ok: true; log: string } | { ok: false; reason: 'failed' | 'timeout' | 'aborted'; failed: { index: number; output: string }[]; log: string }`
  - `runVerify(i: { cwd: string; commands: readonly string[]; env: Env; timeoutMs: number; signal: AbortSignal; graceMs?: number; timers?: { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout } }): Promise<VerifyResult>` — Ausgabe von stdout und stderr verschränkt, je Kommando mit Kopfzeile `$ <kommando>`; bei Timeout trägt `failed` als letzte Zeile `verify timed out after <n> min` (stabil für den Fingerprint).
  - `mergeEnv(i: { issue: string; portBase: number; base: Env }): Env` — nach Global Constraints.

- [ ] **Step 1: Failing Tests** mit echten `sh`-Kommandos, Zeit nur über Fake Timers (`vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })`): `['true', 'true']` → `ok`; `['true', 'echo boom >&2; exit 3', 'touch never']` → `failed` mit `index: 1`, `never` existiert nicht; `['sleep 3600 & echo $! > pid; wait']` + Timeout per `vi.advanceTimersByTime` → `timeout`, die PID aus `pid` lebt danach nicht mehr (Prozessgruppe), Grace über injizierte Timer; `signal.abort()` → `aborted`; `mergeEnv` streicht ein geerbtes `BACKE_USER` und `BACKE_FOO`, setzt die fünf Variablen.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement** mit `spawn('sh', ['-c', cmd], { detached: true })`. **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat(loop): Verify als Prozessgruppe mit Timeout nach backstube.md §2.6.3, §2.12`.

### Task 6: Gates und Merge-Freigabe

**Files:**
- Create: `src/loop/merge/gates.ts`, Test `src/loop/merge/gates.test.ts`
- Modify: `src/loop/backlog-texts.ts` (`mergeApprovalTitle(id)`, `mergeApprovalBody({ issue, paths?, manual })` mit Optionen `merge` und `hold` im Format der Entscheidungsvorlage aus `backe.md` §2.25, `mergeHeldText`), `src/loop/props.ts` (keine neue Property; `decision.chosen` ist BK)

**Interfaces:**
- Produces:
  - `gatedPaths(paths: readonly string[], patterns: readonly string[]): string[]`
  - `type Approval = 'none' | 'pending' | 'approved' | 'declined'`
  - `approvalOf(decision: Issue | undefined): Approval` — fehlt → `none`; offen → `pending`; `done` mit `props['decision.chosen'] === 'merge'` → `approved`; sonst erledigt → `declined`.
  - `const MERGE_GATE_PREFIX = 'merge_gate:'`

- [ ] **Step 1: Failing Tests** (`it.each`): `**/migrations/**` trifft `db/migrations/001.sql`, nicht `db/migration.ts`; `pnpm-lock.yaml` trifft nur die Wurzel; `.github/workflows/**` trifft `.github/workflows/ci.yml`; leere Muster → `[]`; `approvalOf` für alle vier Fälle samt `cancelled` und `rejected` → `declined` und `done` mit `decision.chosen: 'hold'` → `declined`.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat(loop): Pfad-Gates und Merge-Freigabe nach backstube.md §2.6.5`.

### Task 7: Job-Runner

**Files:**
- Create: `src/loop/merge/runner.ts`, `src/loop/merge/runner.messages.ts`, Test `src/loop/merge/runner.test.ts`
- Modify: `test/helpers/loop.ts` (`mergeFixture()`: lokaler Hub, Backlog mit Repo `webapp` auf `bareRemoteRepo()`, Host-Config mit `verify`, Issue mit Branch `backstube/<id>` und einem Commit)

**Interfaces:**
- Consumes: Tasks 2–6; `insertFailure`, `updateMergeJob`, `kvSet` (`db/tables.ts`); `journaled` (`src/loop/journal.ts`); Service-Layer-Batch und `addAttachment` (`src/services/batch.ts`, `src/services/attachments.ts`) im Kontext `as('backstube')`; `Workdirs.cleanup`; `readPaused`.
- Produces:
  - `type JobPoint = 'applied' | 'verified' | 'published'` (Testhaken wie `CrashPoint`)
  - `type JobOutcome = { status: 'merged' | 'conflict' | 'verify_failed' | 'push_rejected' | 'gated' | 'pending' | 'held'; newSha?: string }`
  - `runMergeJob(job: MergeJobRow, deps: EngineDeps & { signal: AbortSignal; hooks?: { jobPoint?: (job: number, p: JobPoint) => void } }): Promise<JobOutcome>`

Ablauf je Versuch, `step` in `merge_jobs` vor jedem Schritt geschrieben, je Schritt ein Journal-Eintrag (`git.fetch`, `git.merge`, `gate`, `verify`, `publish`, `backe.batch`, Regel `'3.3'`):

1. `base`: `resolveBase`, `baseSha` = `rev-parse <base.ref>`; vorher `findTrailer(<base.ref>, 'Backe-Issue', id, <letzter baseSha des Jobs>)` — Treffer heißt veröffentlicht → direkt `finish` mit diesem Commit. Ohne Remote und `targetCheckedOut` → `held` mit Hinweis. Merge-Worktree zurücksetzen.
2. `apply`: Konflikt → `failures`-Zeile (Task 1 Step 4), Status `conflict`.
3. `gate`: nur Issue-Jobs. `gatedPaths` nicht leer und keine Freigabe für diesen Job → `backstube.merge: manual`, Entscheidung, `blocked`, `kv` `merge_gate:<job>`, Status `gated`.
4. `verify`: `prepareIfChanged`, `runVerify`; rot oder Timeout → Log als Anhang `verify-<job>.log`, `log_ref`, `failures`-Zeile, Status `verify_failed`; `aborted` → Status `pending`.
5. `publish`: erst `readPaused` — pausiert (alles oder dieses Repo) → `pending`. `rejected` → `push_attempts + 1`; unter `push_retries` neuer Versuch ab Schritt 1 im selben Aufruf, sonst Status `push_rejected` und `held`.
6. `finish`: ein Batch als `backstube`: `issue.link` `<repo>@<newSha>`, Kommentar mit Commit und Verify-Ergebnis, `issue.move` → `done`, `backstube.status` entfernt; danach `Workdirs.cleanup(id)`, gelöschte Branches ins Journal; `failures` des Issues bleiben. Revert-Jobs schreiben stattdessen den Reopen-Batch (Task 10).

- [ ] **Step 1: Failing Tests** gegen `mergeFixture()` (§5 »Merge-Queue gegen echte Git-Repos«): grünes Verify → ein Commit im Remote-`main`, Issue `done`, `repos` = `webapp@<sha>`, Branch und Worktree weg; Konflikt → `conflict`, `failures`-Zeile mit `round: 1`, Konfliktdatei; rotes Verify → `verify_failed`, Anhang `verify-<job>.log`, `log_ref`; Timeout → `verify_failed`; paralleler Push von Hand zwischen `verified` und Publish (über `jobPoint`) → zweiter Versuch auf neuer Basis gelingt, `push_attempts: 1`; mit `push_retries: 1` und dauernd abgelehntem Push → `held`, Issue `on_hold`; Pfad-Gate mit `gates.paths: ['db/**']` → `gated`, Entscheidung mit `backstube.asked_by`, Issue `blocked`; dieselbe Entscheidung `done` mit `merge` → nächster Lauf merged ohne neue Frage; Pause gesetzt bei `verified` → `pending`, kein Commit; Absturz bei `published` (Hook wirft) und neuer Lauf → genau ein Commit mit Trailer, nur der Batch; ohne Remote: `update-ref` gelingt, mit ausgechecktem `main` im Clone → `held`; ein Issue-Worktree, der nach dem Merge entsteht, zweigt vom neuen Remote-Stand ab, nicht vom alten lokalen `main`.
- [ ] **Step 2: Run** `pnpm vitest run src/loop/merge/runner.test.ts` — FAIL.
- [ ] **Step 3: Implement.** **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat(loop): Merge-Job mit Verify und Compare-and-Swap nach backstube.md §2.6.3`.

### Task 8: Regel 3.3 und Hintergrund-Jobs in der Engine

**Files:**
- Create: `src/loop/rules/merge-queues.ts`, Test in `src/loop/plan.test.ts`
- Modify: `src/loop/actions.ts`, `src/loop/plan.ts` (`RULES` nach `claim`, `afterBooking`), `src/loop/snapshot.ts`, `src/loop/execute.ts`, `src/loop/engine.ts`, `src/loop/run-loop.ts`, Tests `src/loop/engine.test.ts`, `src/loop/plan.property.test.ts`

**Interfaces:**
- Consumes: `runMergeJob` (Task 7), `approvalOf`, `MERGE_GATE_PREFIX` (Task 6).
- Produces:
  - `LoopSnapshot.gates: Map<number, Issue>` — Job-ID → Entscheidung aus `kv` `merge_gate:<job>`, gelesen aus der Arbeitskopie von `backstube`.
  - Aktionen: `{ kind: 'start_job'; job: number; issue: string }`, `{ kind: 'gate_job'; job: number; issue: string; paths: string[] }` (Frage ohne Pfade bei `backstube.merge: manual`), `{ kind: 'ungate_job'; job: number; issue: string }` (→ `pending`), `{ kind: 'drop_job'; job: number; issue: string; reason: string }` (abgelehnte Freigabe → `on_hold`).
  - `Engine.jobs(): Promise<void>` — wartet auf alle laufenden Jobs; `stop()` bricht sie per `AbortSignal` ab und wartet.

Regel 3.3 je Queue (Repo, Ziel) in ID-Reihenfolge: keine Aktion, wenn ein Job der Queue `running` ist oder die Queue pausiert ist (`paused.all` oder Repo). Ein `gated` Job mit Entscheidung `approved` → `ungate_job`, `declined` → `drop_job`. Der älteste `pending` Job → bei `backstube.merge: manual` ohne `approved` für diesen Job `gate_job`, sonst `start_job`, solange `running`-Jobs aller Queues plus geplante Starts unter `limits.verify_concurrency` bleiben. Jobs eines Issues auf `on_hold`, `cancelled` oder `rejected` startet sie nicht (Regel 2.1 gilt).

`start_job` setzt `status: running`, `started_at`, trägt die ID in `activeJobs` ein und startet `runMergeJob` ohne `await`; das Ende schreibt den Status, entfernt die ID und ruft den `wakeup`-Haken. Regel 2.1 bricht einen laufenden Job eines angehaltenen Issues per `AbortSignal` ab (vorhandene Aktion `kill` bekommt eine Job-Variante `{ kind: 'abort_job'; job: number; issue: string }`).

- [ ] **Step 1: Failing Tests** in `plan.test.ts` (`it.each`): zwei Queues, `verify_concurrency: 1` → ein `start_job`; laufender Job in Queue A → in A nichts, in B nichts (Semaphor); Pause nur für Repo A → B startet; `manual` ohne Freigabe → `gate_job` ohne `paths`; `gated` + `approved` → `ungate_job`; `gated` + `declined` → `drop_job`; Issue `on_hold` mit laufendem Job → `abort_job`. Property in `plan.property.test.ts`: nie mehr `running` plus `start_job` als `verify_concurrency`, je Queue höchstens ein laufender Job. In `engine.test.ts`: `start_job` läuft im Hintergrund, `tick` kehrt vor dem Job-Ende zurück, das Ende weckt die Schleife; `stop()` während Verify lässt den Job auf `running`, der nächste Start setzt ihn per Regel 2.9 auf `pending`.
- [ ] **Step 2: Run** `pnpm vitest run src/loop/plan.test.ts src/loop/plan.property.test.ts src/loop/engine.test.ts` — FAIL.
- [ ] **Step 3: Implement.** `execute.ts` bleibt ein erschöpfender `switch`. **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat(loop): Merge-Queues im Dispatch nach backstube.md §2.9.3 Punkt 3.3`.

### Task 9: Circuit Breaker und Phase `integrate`

**Files:**
- Modify: `src/loop/rules/budget.ts`, `src/loop/rules/unblocked.ts`, `src/loop/rules/continue.ts`, `src/loop/rules/shared.ts`, `src/loop/actions.ts`, `src/loop/plan.ts` (`afterBooking` für `start_integrate`), `src/loop/execute.ts`, `src/loop/workflows.ts`, `src/loop/prompt.ts`, `src/loop/backlog-texts.ts`, `skills/backstube-worker/SKILL.md`, Tests `src/loop/plan.test.ts`, `src/loop/prompt.test.ts`, `src/loop/execute.test.ts`, `src/loop/workflows.test.ts`

**Interfaces:**
- Consumes: `classify`, `buildFeedback`, `issuesSince`, `mergeTargetInto` (Tasks 2, 3).
- Produces:
  - `EscalationReason = 'attempts' | 'review_rounds' | 'integrate_rounds' | 'repeated' | 'oscillation'`; `Action['escalate'].reason` ebenso, `fingerprint?: string`.
  - `pendingFailure(s: LoopSnapshot, issue: string): FailureRow | undefined` — jüngste Zeile ohne `feedback`, deren Job der jüngste des Issues ist.
  - `INTEGRATE_PHASE: PhaseDef = { name: 'integrate', role: 'slot', skills: [] }`; `resolveStart` löst `backstube.phase: integrate` auf; seine Übergänge: next = die Phase mit `role: reviewer` vor `merge`, state after `review`.
  - Aktion `{ kind: 'start_integrate'; issue: string; slot: string; plan: StartPlan; failure: number }`.
  - `startPrompt` nimmt optional `afterIntegrate?: { feedback: string; since: string }`.

Regel 2.4: für ein Issue mit `pendingFailure` `classify(fingerprint, frühere Zeilen)` → `repeated`/`oscillation`; sonst `round ≥ limits.integrate_rounds` → `integrate_rounds`. Regel 2.5 setzt `round` auf 0 für jeden Grund außer `attempts` (§2.7.4). Regel 3.1: `pendingFailure` ohne Eskalation → `start_integrate` im Slot des Assignees (wartet wie jeder Start auf freie Identität und Pause). Der Executor: `kv` `integrate_head:<issue>` = Branch-Spitze; Issue-Worktree per `Workdirs.prepare`; `mergeTargetInto` mit der frisch geholten Basis; Feedback-Objekt mit `since` aus `issuesSince(<Abzweig>, <basis>)` als Anhang `integrate-<round>.json`; `failures.feedback` setzen; dann ein Batch: `backstube.phase: integrate`, `backstube.round: round + 1`, `backstube.attempts: 0`, State `in_progress`; dann `startPhase` wie bisher. Der nächste Review-Start nach `integrate` bekommt `afterIntegrate`.

- [ ] **Step 1: Failing Tests:** Regel 2.4 tabellengetrieben (§5 »Circuit Breaker«): Runde 1 Konflikt A → `start_integrate`; Historie `[A]` + A → `escalate` `repeated`; `[A, B]` + A → `oscillation`; `round: 3` mit `integrate_rounds: 3` + neuer Fingerprint C → `integrate_rounds`; kein weiteres `start_integrate` nach erkannter Oszillation (Property in `plan.property.test.ts`). Regel 2.5 nach `repeated` → `resetRound: true`. `prompt.test.ts`: `integrate` in `direct` → `next phase \`review\`, state after \`review\``; Reviewer mit `afterIntegrate` endet auf `, after integrate: feedback \`integrate-2.json\`, diff since \`abc1234\``. `execute.test.ts`: `start_integrate` hängt den Anhang vor dem Batch an, Konfliktmarker stehen im Worktree, `failures.feedback` gesetzt, Issue `in_progress` mit `round + 1`. Eskalationskommentar nennt Grund, Runde und Fingerprint.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.**
- [ ] **Step 4: Skill.** Abschnitt »Phase integrate« in `skills/backstube-worker/SKILL.md`: jüngstes `integrate-<round>.json` lesen, die drei Leitplanken aus §2.7.3 wörtlich sinngemäß auf Englisch, lokales `verify` vor dem Abschluss, Abschluss-Batch mit Phase und State aus dem Prompt; Abschnitt »Review after integrate«: Integrations-Diff gegen die drei Leitplanken prüfen. `skills.test.ts` pinnt beide Überschriften.
- [ ] **Step 5: Run** `pnpm vitest run src/loop` — PASS.
- [ ] **Step 6: Commit** `feat(loop): Phase integrate mit Feedback-Objekt und Circuit Breaker nach backstube.md §2.6.4, §2.7`.

### Task 10: `backe loop revert`

**Files:**
- Create: `src/loop/revert.ts`, `src/loop/revert.messages.ts`, Test `src/loop/revert.test.ts`
- Modify: `src/loop/merge/runner.ts` (Revert-Zweig), `src/loop/index.ts`, `src/cli/commands/loop.ts` (+ `.messages.ts`)

**Interfaces:**
- Produces:
  - `requestRevert(i: { homes: Homes; backlog: string; issue: string; cascade: boolean }): Promise<{ jobs: { id: number; issue: string }[] } | { dependents: string[] }>` — schreibt nur `merge_jobs` (wie `setPaused` nur `kv`), wirkt ohne laufende Instanz; ein Issue, das nicht `done` ist oder keinen Squash-Commit hat → `validation`; mit Dependents ohne `cascade` → `{ dependents }` und Exit-Code `validation`; mit `cascade` Revert-Jobs in umgekehrter Merge-Reihenfolge.
- Reopen-Batch nach §2.6.5: `issue.reopen`, `issue.move` → `on_hold` mit Kommentar, `backstube.phase` und `backstube.status` entfernt, `round` und `attempts` 0.

- [ ] **Step 1: Failing Tests** (§5): Revert ohne Abhängige → Revert-Commit mit Trailer `Backe-Revert`, Issue `on_hold` ohne Phase, kein erneuter Dispatch im nächsten Tick; mit abhängigem erledigtem Issue → `dependents`, nichts eingestellt; mit `--cascade` → zwei Jobs, Abhängiges zuerst; Konflikt beim Revert → `on_hold` mit Begründung, kein `integrate`.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement**, CLI `backe loop revert <id> [--cascade]` mit `--format json` und Texten en + de. **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat(loop): backe loop revert über die Merge-Queue nach backstube.md §2.6.5`.

### Task 11: `queue`, Lesemodell, `doctor`

**Files:**
- Modify: `src/loop/read-model.ts`, `src/loop/read-model-types.ts`, `src/loop/doctor.ts` (+ `.messages.ts`), `src/cli/commands/loop.ts` (+ `.messages.ts`), Tests dazu, Golden-Dateien unter `test/e2e/golden/`

**Interfaces:**
- Produces:
  - `attention` bekommt `{ kind: 'merge_approval', reason: 'Waiting for merge approval <decision>' }` für Entscheidungen aus `merge_gate:*` statt `decision`.
  - `readQueues(i: { homes: Homes; backlog: string; repo?: string }): Promise<LoopState['queues']>` — dieselbe Funktion wie `queues` im Lesemodell, gefiltert.
  - Doctor-IDs: `loop.repos.verify` (warn ohne `verify`), `loop.merge.worktree` (fehlt oder kaputt: warn, `--fix` legt neu an; ersetzt `loop.fix.worktrees`), `loop.merge.checked_out` (fail: Repo ohne Remote mit ausgechecktem Ziel-Branch), `loop.merge.push` (warn: `git push --dry-run <remote> <sha>:refs/heads/<ziel>` scheitert an Rechten).

- [ ] **Step 1: Failing Tests:** `backe loop queue` zeigt je Queue wartende Jobs, laufenden Job mit `baseSha` und `step`, letzten Merge; `--repo` filtert; `--format json` gleicht `queues` aus `status --format json`; `attention` unterscheidet `merge_approval` von `escalated`; `pause`/`resume`-Texte nennen Queues und Dispatch; jede Doctor-ID mit `ok` und Befund, `--fix` legt einen gelöschten Merge-Worktree neu an.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement**, Texte en + de. **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat(loop): backe loop queue, Merge-Freigaben im Lesemodell und doctor für Merge-Worktrees nach backstube.md §2.13, §2.14`.

### Task 12: E2E

**Files:**
- Modify: `test/e2e/loop.test.ts`, `test/helpers/loop-runtime.ts`, `test/helpers/fake-acp-agent.ts` (Turn mit Datei-Edit und Commit im Worktree)

- [ ] **Step 1: Failing Tests** (§5 »E2E«, mit lokalem Hub und Fake-ACP-Agent): ein Sprint aus drei `direct`-Issues, eines per `depends_on` abhängig, zwei ändern dieselbe Datei → `backe loop start <sprint>` bringt alle drei als Squash-Commits in den Remote-`main`, das abhängige startet erst nach dem Merge seines Vorgängers und zweigt von dessen Commit ab; der Konflikt der zweiten Überschneidung läuft durch `integrate` → `review` → Merge; ein dauerhaft unlösbarer Konflikt mit gleichem Fingerprint eskaliert in Runde 2 (`repeated`); ein Neustart der Engine mitten im Verify (Abbruch über `stop()`) erzeugt keinen Doppel-Commit.
- [ ] **Step 2: Run** `pnpm vitest run test/e2e/loop.test.ts` — FAIL. **Step 3: Implement** fehlende Verdrahtung. **Step 4: Run** `mise run check` — PASS.
- [ ] **Step 5: Commit** `test(e2e): Sprint aus direct-Issues bis in den Ziel-Branch nach backstube.md §6`.

### Task 13: Doku nach Modul 4

**Files:**
- Modify: `docs/proposals/backstube.md` (Status-Satz, §1, Entscheidungen unterwegs in §3), `ROADMAP.md` (Stand Backstube), `docs/superpowers/plans/2026-11-28-backstube-gesamtplan.md` (Modul 4 abgehakt)

- [ ] **Step 1:** Status-Satz: Modul 4 gebaut, mit dem, was fehlt (`kick` nach §2.13 ist kein Teil von Modul 4 und bleibt offen; Ziel `sprint` und `github-pr` mit Bedingung). §1 um das Gebaute ergänzen. Präzisierungen aus der Umsetzung als Aussage über das, was gilt.
- [ ] **Step 2:** `ROADMAP.md`: »als Nächstes kommt Modul 5 (Rückfragen)«; `kick` als Eintrag mit Verweis auf §2.13, falls nicht schon vorhanden.
- [ ] **Step 3: Commit** `docs: backstube.md und Roadmap nach Modul 4`.
