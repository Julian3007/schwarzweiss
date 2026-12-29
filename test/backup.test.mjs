import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../server/db.mjs';
import { dailyBackup } from '../server/backup.mjs';

test('one copy per day, the newest ones stay', () => {
  const dir = mkdtempSync(join(tmpdir(), 'schwarzweiss-backup-'));
  const db = openDb(join(dir, 'schwarzweiss.db'));
  const backups = join(dir, 'backups');
  assert.equal(dailyBackup(db, backups, '2026-11-01', 2), true);
  assert.equal(dailyBackup(db, backups, '2026-11-01', 2), false);
  dailyBackup(db, backups, '2026-11-02', 2);
  for (const f of ['deploy-vor-2026-09-01-abc1234.db', 'deploy-vor-2026-11-02-abc1234.db']) writeFileSync(join(backups, f), 'x');
  utimesSync(join(backups, 'deploy-vor-2026-09-01-abc1234.db'), 0, 0);
  dailyBackup(db, backups, '2026-11-03', 2);
  assert.deepEqual(readdirSync(backups).sort(), ['deploy-vor-2026-11-02-abc1234.db', 'schwarzweiss-2026-11-02.db', 'schwarzweiss-2026-11-03.db']);
});

test('migrations run once and leave the version', () => {
  const dir = mkdtempSync(join(tmpdir(), 'schwarzweiss-db-'));
  const file = join(dir, 'x.db');
  openDb(file).close();
  const db = openDb(file);
  assert.equal(db.prepare('pragma user_version').get().user_version, 4);
});
