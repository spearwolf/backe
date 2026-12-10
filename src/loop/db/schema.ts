/** Aktuelle Schema-Version von `state.db`; steht in `kv` unter `schema_version`. */
export const SCHEMA_VERSION = 3;

/**
 * Migrationen in Reihenfolge; Index `n` hebt das Schema von Version `n` auf `n + 1`.
 * Index 0 ist das DDL aus `backstube.md` §2.9.1, wörtlich.
 */
export const MIGRATIONS: readonly string[] = [
  `
CREATE TABLE runs (               -- eine Zeile je Phase eines Issues, die gerade läuft oder lief
  id            TEXT PRIMARY KEY, -- bs-<issue>-<phase>-<n>
  issue_id      TEXT NOT NULL,
  phase         TEXT NOT NULL,    -- Phase des Workflows
  slot          TEXT NOT NULL,
  harness       TEXT,             -- NULL bei role: backstube
  cwd           TEXT NOT NULL,
  handle        TEXT,             -- Prozessgruppe des ACP-Agents mit Startzeit (§3.28)
  status        TEXT NOT NULL,    -- running | done | failed | waiting | stalled | killed
  started_at    TEXT NOT NULL,
  heartbeat_at  TEXT NOT NULL,    -- letzter Tick, in dem alive(handle) wahr war
  ended_at      TEXT
);

CREATE TABLE step_events (        -- Journal: jede Aktion vor und nach der Ausführung
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tick          INTEGER NOT NULL,
  issue_id      TEXT,             -- NULL bei Aktionen ohne Issue (Reaper, Doctor)
  run_id        TEXT REFERENCES runs(id),
  action        TEXT NOT NULL,    -- spawn | kill | backe.batch | git.merge | verify | publish | …
  rule          TEXT NOT NULL,    -- Reconcile-Regel, die die Aktion ausgelöst hat (§2.9.3)
  status        TEXT NOT NULL,    -- started | succeeded | failed | skipped
  payload_json  TEXT,
  created_at    TEXT NOT NULL
);

CREATE TABLE merge_jobs (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  issue_id      TEXT NOT NULL,
  kind          TEXT NOT NULL DEFAULT 'issue', -- issue | docs | sprint | revert
  repo          TEXT NOT NULL,
  target        TEXT NOT NULL,
  branch        TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'pending', -- pending | running | merged | conflict | verify_failed | push_rejected
  step          TEXT,             -- bei running: base | apply | verify | publish | finish (Schritte 1–5 in §2.6.3)
  started_at    TEXT,             -- Beginn des laufenden Versuchs
  verify_started_at TEXT,
  base_sha      TEXT,
  new_sha       TEXT,
  push_attempts INTEGER NOT NULL DEFAULT 0,
  log_ref       TEXT,             -- Name des Anhangs mit der Verify-Ausgabe
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);

CREATE TABLE failures (           -- Fingerprint-Historie je Issue (§2.7.2)
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  issue_id      TEXT NOT NULL,
  round         INTEGER NOT NULL,
  kind          TEXT NOT NULL,    -- conflict | verify_failed
  fingerprint   TEXT NOT NULL,
  merge_job_id  INTEGER REFERENCES merge_jobs(id),
  feedback      TEXT,             -- Name des Feedback-Anhangs, integrate-<round>.json (§2.7.1)
  created_at    TEXT NOT NULL
);

CREATE TABLE kv (                 -- Instanz, letzter Tick, Pause-Zustand, Schema-Version, Hashes für prepare (§2.6.2), gemeldete hängende Issues (§2.3.3)
  key           TEXT PRIMARY KEY,
  value         TEXT NOT NULL
);

CREATE TABLE orders (             -- Aufträge aus backe loop start (§2.3.1); Reihenfolge der id = Priorität
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  kind          TEXT NOT NULL,    -- sprint | issue | project
  ref           TEXT NOT NULL,    -- Sprint-Slug, Issue-ID bzw. Projektpfad
  level         TEXT,             -- leaf | top wie bei backe next (backe.md §2.23)
  workflow      TEXT,             -- Default-Workflow des Auftrags
  target        TEXT,             -- default | sprint
  close         INTEGER NOT NULL DEFAULT 1, -- Sprint am Ende schließen; 0 bei --no-close
  state         TEXT NOT NULL DEFAULT 'active', -- active | stuck | done | stopped
  created_at    TEXT NOT NULL,
  ended_at      TEXT
);
`,
  // Version 2: Wiederaufnahme der ACP-Session nach einer Rückfrage (`rueckfragen.md` §2.10)
  `
ALTER TABLE runs ADD COLUMN acp_session TEXT;   -- ACP-Session-ID des Workers, zum Wiederaufnehmen
ALTER TABLE runs ADD COLUMN resumed_from TEXT REFERENCES runs(id); -- der geparkte Run, den dieser fortsetzt
ALTER TABLE runs ADD COLUMN asking_since TEXT;  -- Beginn der offenen Rückfrage, sonst NULL
`,
  // Version 3: Schichten und ihre Mitglieder (`backstube.md` §2.9.1)
  `
CREATE TABLE shifts (             -- eine Zeile je Schicht (backstube.md §2.9.1); höchstens eine offen
  id          TEXT PRIMARY KEY,   -- UUID
  started_at  TEXT NOT NULL,
  ended_at    TEXT                -- NULL: offen
);
CREATE UNIQUE INDEX shifts_open ON shifts ((1)) WHERE ended_at IS NULL;

CREATE TABLE shift_issues (       -- Issues, die in der Schicht offen im Bereich standen
  shift_id    TEXT NOT NULL REFERENCES shifts(id),
  issue_id    TEXT NOT NULL,
  seen_at     TEXT NOT NULL,      -- Tick, in dem das Issue zuerst offen im Bereich stand
  settled_at  TEXT,               -- Tick, in dem es zuerst erledigt gesehen wurde
  PRIMARY KEY (shift_id, issue_id)
);
`,
];
