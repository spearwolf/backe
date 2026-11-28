import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tempDir } from '../../../test/helpers/backlog.ts';
import { openStateDb } from './open.ts';
import { openDataVersionProbe } from './probe.ts';
import { kvSet } from './tables.ts';

test('without a file there is no probe', async () => {
  expect(openDataVersionProbe(join(await tempDir(), 'state.db'))).toBeUndefined();
});

test('data_version changes with a commit of another connection, not without', async () => {
  const path = join(await tempDir(), 'state.db');
  const { db } = openStateDb(path);
  const probe = openDataVersionProbe(path);
  try {
    const before = probe?.version();
    expect(before).toEqual(expect.any(Number));
    expect(probe?.version()).toBe(before);
    kvSet(db, 'last_tick', '2026-11-28T10:00:00.000Z');
    expect(probe?.version()).not.toBe(before);
  } finally {
    probe?.close();
    db.close();
  }
});

test('a file that is no database has no version, and close stays idempotent', async () => {
  const path = join(await tempDir(), 'state.db');
  await writeFile(path, 'this is not a database, just text that is long enough to have a header');
  const probe = openDataVersionProbe(path);
  expect(probe?.version()).toBeUndefined();
  probe?.close();
  probe?.close();
});
