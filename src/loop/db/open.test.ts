import { chmodSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import pkg from '../../../package.json' with { type: 'json' };
import { tempDir } from '../../../test/helpers/backlog.ts';
import { BackeError } from '../../core/errors.ts';
import { hasShiftTables, openStateDb, openStateDbReadOnly } from './open.ts';
import { MIGRATIONS } from './schema.ts';

const tableNames = (db: DatabaseSync) =>
  (
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as { name: string }[]
  ).map((r) => r.name);

const kvValue = (db: DatabaseSync, key: string) =>
  (db.prepare('SELECT value FROM kv WHERE key = ?').get(key) as { value: string } | undefined)
    ?.value;

test('neue Datenbank: WAL, synchronous FULL, foreign_keys, alle Tabellen, Version 3', async () => {
  const { db, fresh } = openStateDb(join(await tempDir(), 'loop/state.db'));
  expect(fresh).toBe(true);
  expect(db.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
  expect(db.prepare('PRAGMA synchronous').get()).toEqual({ synchronous: 2 });
  expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
  expect(tableNames(db)).toEqual([
    'failures',
    'kv',
    'merge_jobs',
    'orders',
    'runs',
    'shift_issues',
    'shifts',
    'step_events',
  ]);
  expect(kvValue(db, 'schema_version')).toBe('3');
  expect(kvValue(db, 'created_at')).toMatch(/^\d{4}-\d\d-\d\dT.*Z$/);
  db.close();
});

test('jede Verbindung wartet bis zu 5 s auf die Schreibsperre einer anderen', async () => {
  const path = join(await tempDir(), 'state.db');
  const busy = (db: DatabaseSync) => db.prepare('PRAGMA busy_timeout').get();
  const { db } = openStateDb(path);
  expect(busy(db)).toEqual({ timeout: 5000 });
  expect(busy(openStateDb(path).db)).toEqual({ timeout: 5000 });
  expect(busy(openStateDbReadOnly(path) as DatabaseSync)).toEqual({ timeout: 5000 });
  db.close();
});

test('zweites Öffnen migriert nicht erneut und ist nicht fresh', async () => {
  const path = join(await tempDir(), 'state.db');
  const first = openStateDb(path);
  const created = kvValue(first.db, 'created_at');
  first.db.close();
  const second = openStateDb(path);
  expect(second.fresh).toBe(false);
  expect(kvValue(second.db, 'created_at')).toBe(created);
  expect(kvValue(second.db, 'schema_version')).toBe('3');
  second.db.close();
});

test('neuere Schema-Version bricht mit unexpected ab und lässt die Datei unverändert', async () => {
  const path = join(await tempDir(), 'state.db');
  const { db } = openStateDb(path);
  db.prepare("UPDATE kv SET value = '4' WHERE key = 'schema_version'").run();
  db.close();
  const before = readFileSync(path);
  let caught: unknown;
  try {
    openStateDb(path);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(BackeError);
  expect((caught as BackeError).code).toBe('unexpected');
  expect((caught as BackeError).hint).toContain(pkg.version);
  expect(readFileSync(path).equals(before)).toBe(true);
});

test('unbrauchbare schema_version bricht mit unexpected ab', async () => {
  const path = join(await tempDir(), 'state.db');
  const { db } = openStateDb(path);
  db.prepare("UPDATE kv SET value = 'x' WHERE key = 'schema_version'").run();
  db.close();
  expect(() => openStateDb(path)).toThrow(expect.objectContaining({ code: 'unexpected' }));
});

test('fehlende schema_version-Zeile bei vorhandenen Tabellen scheitert und rollt zurück', async () => {
  const path = join(await tempDir(), 'state.db');
  const { db } = openStateDb(path);
  db.exec("DELETE FROM kv WHERE key = 'schema_version'");
  db.close();
  expect(() => openStateDb(path)).toThrow();
});

test('kaputte Datei wird nach state.db.corrupt-<zeit> verschoben und neu angelegt', async () => {
  const dir = await tempDir();
  const path = join(dir, 'state.db');
  writeFileSync(path, 'das ist kein SQLite, nur Müll-Bytes'.repeat(50));
  const { db, fresh } = openStateDb(path);
  expect(fresh).toBe(true);
  expect(kvValue(db, 'schema_version')).toBe('3');
  db.close();
  const names = readdirSync(dir);
  const corrupt = names.filter((n) => n.startsWith('state.db.corrupt-') && !n.endsWith('-wal'));
  expect(corrupt).toHaveLength(1);
  expect(corrupt[0]).not.toContain(':');
  expect(readFileSync(join(dir, corrupt[0] as string), 'utf8')).toContain('Müll-Bytes');
});

test('kaputte Datei nimmt ihre -wal/-shm-Geschwister mit in die Quarantäne', async () => {
  const dir = await tempDir();
  const path = join(dir, 'state.db');
  writeFileSync(path, 'das ist kein SQLite, nur Müll-Bytes'.repeat(50));
  writeFileSync(`${path}-wal`, 'wal-Rest');
  writeFileSync(`${path}-shm`, 'shm-Rest');
  const { db } = openStateDb(path);
  db.close();
  const aside = readdirSync(dir)
    .filter((n) => n.startsWith('state.db.corrupt-'))
    .sort();
  expect(aside).toHaveLength(3);
  const [main] = aside as [string];
  expect(aside).toEqual([main, `${main}-shm`, `${main}-wal`]);
  expect(readFileSync(join(dir, `${main}-wal`), 'utf8')).toBe('wal-Rest');
});

test('ein Fehler beim Öffnen, der keinen Defekt meldet, wird geworfen; die Datei bleibt', async () => {
  const dir = await tempDir();
  const path = join(dir, 'state.db');
  openStateDb(path).db.close();
  const before = readFileSync(path);
  chmodSync(path, 0);
  try {
    expect(() => openStateDb(path)).toThrow(expect.objectContaining({ errcode: 14 }));
  } finally {
    chmodSync(path, 0o644);
  }
  expect(readdirSync(dir).filter((n) => n.includes('corrupt'))).toEqual([]);
  expect(readFileSync(path).equals(before)).toBe(true);
});

test('lesende Verbindung sieht Writes der schreibenden (WAL)', async () => {
  const path = join(await tempDir(), 'state.db');
  const { db } = openStateDb(path);
  const reader = openStateDbReadOnly(path) as DatabaseSync;
  db.prepare("INSERT INTO kv (key, value) VALUES ('probe', 'a')").run();
  expect(kvValue(reader, 'probe')).toBe('a');
  expect(() => reader.exec("INSERT INTO kv (key, value) VALUES ('x', 'y')")).toThrow();
  reader.close();
  db.close();
});

test('vorhandene leere Datei wird aufgebaut und ist fresh', async () => {
  const dir = await tempDir();
  const path = join(dir, 'state.db');
  writeFileSync(path, '');
  const { db, fresh } = openStateDb(path);
  expect(fresh).toBe(true);
  expect(kvValue(db, 'schema_version')).toBe('3');
  db.close();
  expect(readdirSync(dir).filter((n) => n.includes('corrupt'))).toEqual([]);
});

test('openStateDbReadOnly ohne Datei liefert undefined und legt nichts an', async () => {
  const dir = await tempDir();
  expect(openStateDbReadOnly(join(dir, 'nope', 'state.db'))).toBeUndefined();
  expect(readdirSync(dir)).toEqual([]);
});

test('Migration 0 ist das DDL aus backstube.md §2.9.1, wörtlich; fremde Abschnitte mit Dateinamen', () => {
  const doc = readFileSync(
    join(import.meta.dirname, '../../../docs/proposals/backstube.md'),
    'utf8',
  );
  const block = doc.split('```sql\n')[1]?.split('```')[0] ?? '';
  const ddl = MIGRATIONS[0] ?? '';
  expect(ddl.trim()).toBe(block.trim());
  // Ein Verweis in ein anderes Proposal nennt dessen Datei (`backe.md §2.23`), kein Kürzel.
  expect(ddl).not.toMatch(/\b[A-Z]{2} §/);
});

test('migrations 1 and 2 are the DDL blocks of versions 2 and 3 in backstube.md §2.9.1, literally', () => {
  const doc = readFileSync(
    join(import.meta.dirname, '../../../docs/proposals/backstube.md'),
    'utf8',
  );
  const blocks = doc.split('```sql\n').map((b) => b.split('```')[0]?.trim());
  expect(MIGRATIONS[1]?.trim()).toBe(blocks[2]);
  expect(MIGRATIONS[2]?.trim()).toBe(blocks[3]);
});

test('eine Datenbank in Version 1 öffnet als Version 3; vorhandene Runs tragen die neuen Spalten als null', async () => {
  const path = join(await tempDir(), 'state.db');
  const old = new DatabaseSync(path);
  old.exec(MIGRATIONS[0] as string);
  old.exec("INSERT INTO kv (key, value) VALUES ('schema_version', '1')");
  old.exec(
    `INSERT INTO runs (id, issue_id, phase, slot, cwd, status, started_at, heartbeat_at)
     VALUES ('bs-x-build-1', 'x', 'build', 'bs-w1', '/tmp', 'running', 't', 't')`,
  );
  old.close();
  const { db } = openStateDb(path);
  expect(kvValue(db, 'schema_version')).toBe('3');
  expect(db.prepare('SELECT * FROM runs').get()).toMatchObject({
    id: 'bs-x-build-1',
    acp_session: null,
    resumed_from: null,
    asking_since: null,
  });
  db.close();
});

test('a state.db on version 2 migrates to 3 and keeps its rows', async () => {
  const path = join(await tempDir(), 'state.db');
  const old = new DatabaseSync(path);
  old.exec(MIGRATIONS[0] as string);
  old.exec(MIGRATIONS[1] as string);
  old.exec("INSERT INTO kv (key, value) VALUES ('schema_version', '2')");
  old.exec(
    `INSERT INTO runs (id, issue_id, phase, slot, cwd, status, started_at, heartbeat_at)
     VALUES ('bs-x-build-1', 'x', 'build', 'bs-w1', '/tmp', 'running', 't', 't')`,
  );
  old.close();
  const { db } = openStateDb(path);
  expect(kvValue(db, 'schema_version')).toBe('3');
  expect(db.prepare('SELECT id FROM runs').all()).toEqual([{ id: 'bs-x-build-1' }]);
  expect(db.prepare('SELECT * FROM shifts').all()).toEqual([]);
  expect(hasShiftTables(db)).toBe(true);
  db.close();
});

test('hasShiftTables is false on a version-2 file opened read-only', async () => {
  const path = join(await tempDir(), 'state.db');
  const old = new DatabaseSync(path);
  old.exec(MIGRATIONS[0] as string);
  old.exec(MIGRATIONS[1] as string);
  old.close();
  const db = openStateDbReadOnly(path) as DatabaseSync;
  expect(hasShiftTables(db)).toBe(false);
  db.close();
});
