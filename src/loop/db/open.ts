import { existsSync, mkdirSync, renameSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import pkg from '../../../package.json' with { type: 'json' };
import { BackeError } from '../../core/errors.ts';
import { m } from './open.messages.ts';
import { MIGRATIONS, SCHEMA_VERSION } from './schema.ts';

export type OpenedStateDb = { db: DatabaseSync; fresh: boolean };

/**
 * Öffnet `state.db` (legt Verzeichnis und Datei an) und bringt das Schema auf `SCHEMA_VERSION`.
 * `fresh` ist wahr, wenn die Datei neu entstand oder nach einem Defekt neu aufgebaut wurde.
 */
export function openStateDb(path: string): OpenedStateDb {
  mkdirSync(dirname(path), { recursive: true });
  const existed = existsSync(path);
  const healthy = existed ? openIfHealthy(path) : undefined;
  if (healthy === undefined && existed) quarantine(path);
  const db = healthy ?? new DatabaseSync(path);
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
  return new DatabaseSync(path, { readOnly: true });
}

/** Leere Datenbank im Speicher mit aktuellem Schema: der Stand ohne `state.db`, ohne Datei. */
export function openMemoryStateDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  migrate(db);
  return db;
}

/** Die geöffnete Datenbank, wenn sie ein lesbares SQLite mit bestandener Integritätsprüfung ist. */
function openIfHealthy(path: string): DatabaseSync | undefined {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path);
    const row = db.prepare('PRAGMA integrity_check').get() as { integrity_check?: string };
    if (row.integrity_check === 'ok') return db;
  } catch {
    // Müll-Bytes: `DatabaseSync` oder die Prüfung wirft; die Datei gilt als kaputt.
  }
  db?.close();
  return undefined;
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

/** 0 für eine Datenbank ohne `kv`-Tabelle (leer), sonst der Wert aus `schema_version`. */
function readVersion(db: DatabaseSync): number {
  const hasKv = db
    .prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'kv'")
    .get();
  if (hasKv === undefined) return 0;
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
