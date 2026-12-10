import { existsSync, mkdirSync, renameSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import pkg from '../../../package.json' with { type: 'json' };
import { BackeError } from '../../core/errors.ts';
import { m } from './open.messages.ts';
import { MIGRATIONS, SCHEMA_VERSION } from './schema.ts';

export type OpenedStateDb = { db: DatabaseSync; fresh: boolean };

/**
 * So lange wartet jede Verbindung auf die Schreibsperre einer anderen, wie beim Config-Lock
 * (`backe.md §2.15.1`): Ein zweiter Start, der kurz die Sperre hält, oder ein Write von
 * `backe loop` lässt die laufende Instanz warten statt mit `SQLITE_BUSY` abbrechen.
 */
export const BUSY_TIMEOUT_MS = 5000;

/**
 * Öffnet `state.db` (legt Verzeichnis und Datei an) und bringt das Schema auf `SCHEMA_VERSION`.
 * `fresh` ist wahr, wenn die Datei neu entstand oder nach einem Defekt neu aufgebaut wurde.
 */
export function openStateDb(path: string): OpenedStateDb {
  mkdirSync(dirname(path), { recursive: true });
  const db = existsSync(path)
    ? openExisting(path)
    : new DatabaseSync(path, { timeout: BUSY_TIMEOUT_MS });
  let built: boolean;
  try {
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = FULL');
    db.exec('PRAGMA foreign_keys = ON');
    built = migrate(db);
  } catch (error) {
    db.close();
    throw error;
  }
  return { db, fresh: built };
}

/** Lesende Verbindung; `undefined`, wenn die Datei fehlt. Legt nichts an und migriert nicht. */
export function openStateDbReadOnly(path: string): DatabaseSync | undefined {
  if (!existsSync(path)) return undefined;
  return new DatabaseSync(path, { readOnly: true, timeout: BUSY_TIMEOUT_MS });
}

/**
 * Schreibende Verbindung auf eine vorhandene Datei, ohne Migration, Integritätsprüfung und
 * Quarantäne; `undefined`, wenn die Datei fehlt. Für Eingriffe von außen (etwa `doctor --fix`),
 * die eine Datenbank nie umbauen oder beiseitelegen dürfen.
 */
export function openStateDbPlain(path: string): DatabaseSync | undefined {
  if (!existsSync(path)) return undefined;
  return new DatabaseSync(path, { timeout: BUSY_TIMEOUT_MS });
}

/** Leere Datenbank im Speicher mit aktuellem Schema: der Stand ohne `state.db`, ohne Datei. */
export function openMemoryStateDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  migrate(db);
  return db;
}

/** Tabellen, die eine Kopie für die Planung braucht, in der Reihenfolge ihrer Fremdschlüssel. */
const PLAN_TABLES = ['orders', 'runs', 'merge_jobs', 'failures'];

/**
 * Kopie von `src` im Speicher, ohne Journal: Darauf darf eine Planung schreiben (etwa die
 * Rekonstruktion von Runs), ohne `state.db` anzufassen.
 */
export function openMemoryCopy(src: DatabaseSync): DatabaseSync {
  const db = openMemoryStateDb();
  for (const table of ['kv', ...PLAN_TABLES]) {
    const verb = table === 'kv' ? 'INSERT OR REPLACE' : 'INSERT';
    for (const row of src.prepare(`SELECT * FROM ${table}`).all()) {
      const columns = Object.keys(row);
      db.prepare(
        `${verb} INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
      ).run(...columns.map((c) => row[c] as SQLInputValue));
    }
  }
  return db;
}

/** Primäre SQLite-Fehlercodes, die einen Defekt der Datei melden: `SQLITE_CORRUPT`, `SQLITE_NOTADB`. */
const CORRUPT_CODES = [11, 26];

/**
 * Meldet der Fehler eine kaputte Datei? Erweiterte Codes zählen über ihren primären Code. Genau
 * diese Fehler beantwortet `openStateDb` mit Quarantäne und Neuaufbau.
 */
export function isCorrupt(error: unknown): boolean {
  const code = (error as { errcode?: unknown } | null)?.errcode;
  return typeof code === 'number' && CORRUPT_CODES.includes(code & 0xff);
}

/**
 * Öffnet eine vorhandene Datei. Ist sie kaputt (Defekt-Code oder Integritätsprüfung nicht `ok`),
 * wandert sie in die Quarantäne, und eine neue entsteht; jeder andere Fehler (gesperrt, keine
 * Rechte, zu viele offene Dateien) wird geworfen, und die Datei bleibt, wo sie ist. Die Quarantäne
 * läuft vor dem Schließen der kaputten Verbindung: Beim Schließen löscht SQLite `-wal` und `-shm`.
 */
function openExisting(path: string): DatabaseSync {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, { timeout: BUSY_TIMEOUT_MS });
    const row = db.prepare('PRAGMA integrity_check').get() as { integrity_check?: string };
    if (row.integrity_check === 'ok') return db;
  } catch (error) {
    if (!isCorrupt(error)) {
      db?.close();
      throw error;
    }
  }
  quarantine(path);
  db?.close();
  return new DatabaseSync(path, { timeout: BUSY_TIMEOUT_MS });
}

/** Verschiebt eine kaputte Datei samt `-wal`/`-shm` nach `state.db.corrupt-<Zeit>`. */
function quarantine(path: string): void {
  const stamp = new Date().toISOString().replaceAll(':', '-');
  for (const suffix of ['', '-wal', '-shm']) {
    if (existsSync(path + suffix)) renameSync(path + suffix, `${path}.corrupt-${stamp}${suffix}`);
  }
}

/** Wendet fehlende Migrationen in einer Transaktion an; wahr, wenn das Schema von Version 0 aufgebaut wurde. Eine neuere Version bricht ab. */
function migrate(db: DatabaseSync): boolean {
  db.exec('BEGIN IMMEDIATE');
  try {
    const current = readVersion(db);
    if (current > SCHEMA_VERSION) {
      throw new BackeError('unexpected', m.newerSchema(current, SCHEMA_VERSION), {
        hint: m.newerSchemaHint(pkg.version),
      });
    }
    for (let i = current; i < SCHEMA_VERSION; i++) {
      db.exec(MIGRATIONS[i] as string);
      if (i === 0) {
        db.prepare("INSERT INTO kv (key, value) VALUES ('created_at', ?)").run(
          new Date().toISOString(),
        );
      }
      db.prepare(
        "INSERT INTO kv (key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      ).run(String(i + 1));
    }
    db.exec('COMMIT');
    return current === 0;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/**
 * Hat die Datenbank eine `kv`-Tabelle? Ohne sie ist sie leer (etwa eine Datei mit 0 Bytes), und
 * `openStateDb` baut das Schema von vorn auf.
 */
export function hasKvTable(db: DatabaseSync): boolean {
  return (
    db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'kv'").get() !==
    undefined
  );
}

/** Hat die Datenbank die Schicht-Tabellen (Schema-Version 3)? Eine ältere, nur lesend geöffnete Datei hat sie nicht. */
export function hasShiftTables(db: DatabaseSync): boolean {
  return (
    db
      .prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'shifts'")
      .get() !== undefined
  );
}

/** 0 für eine Datenbank ohne `kv`-Tabelle (leer), sonst der Wert aus `schema_version`. */
function readVersion(db: DatabaseSync): number {
  if (!hasKvTable(db)) return 0;
  const row = db.prepare("SELECT value FROM kv WHERE key = 'schema_version'").get() as
    | { value: string }
    | undefined;
  if (row === undefined) return 0;
  const n = Number(row.value);
  if (!Number.isInteger(n) || n < 0) {
    throw new BackeError('unexpected', m.badVersion(row.value), { hint: m.badVersionHint });
  }
  return n;
}
