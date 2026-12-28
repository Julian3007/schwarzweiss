// The database part of the rollback that deploy.sh prints, on throwaway files.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../deploy.sh', import.meta.url));

/** The database part of the printed rollback, run in a folder that stands for the volume. cp: what stands in for cp. */
function rollback(dir, cp = '') {
  const [, part] = readFileSync(SCRIPT, 'utf8').match(/\n +docker run --rm -v schwarzweiss_schwarzweiss-data:\/data schwarzweiss-rollback:\$LABEL sh -c '([^']+)' &&\n/);
  return spawnSync('sh', ['-c', cp + part.replaceAll('$LABEL', 'x').replace('cd /data;', `cd "${dir}";`)], { encoding: 'utf8' }).status;
}
test('the rollback swaps in the backup and keeps the newer database; a failed copy leaves everything as it was', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'schwarzweiss-rollback-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = () => readdirSync(dir).sort();
  const text = (f) => readFileSync(join(dir, f), 'utf8');
  mkdirSync(join(dir, 'backups'));
  for (const f of ['schwarzweiss.db', 'schwarzweiss.db-wal', 'schwarzweiss.db-shm']) writeFileSync(join(dir, f), `new ${f}`);
  const before = files();
  assert.notEqual(rollback(dir), 0); // no backup
  writeFileSync(join(dir, 'backups/deploy-x.db'), '');
  assert.notEqual(rollback(dir), 0); // an empty one
  writeFileSync(join(dir, 'backups/deploy-x.db'), 'old');
  assert.notEqual(rollback(dir, 'cp() { printf o > "$2"; return 1; }; '), 0); // the disk is full halfway
  assert.deepEqual([files(), text('schwarzweiss.db')], [before, 'new schwarzweiss.db']);
  assert.equal(rollback(dir), 0); // and it can simply run again
  assert.deepEqual([files(), text('schwarzweiss.db')], [['schwarzweiss.db', 'backups', 'before-rollback-x'].sort(), 'old']);
  for (const f of ['schwarzweiss.db', 'schwarzweiss.db-wal', 'schwarzweiss.db-shm']) assert.equal(text(`before-rollback-x/${f}`), `new ${f}`);
  assert.notEqual(rollback(dir), 0); // a second time overwrites nothing
  assert.deepEqual([text('schwarzweiss.db'), text('before-rollback-x/schwarzweiss.db')], ['old', 'new schwarzweiss.db']);
});
