// One copy of the database per day next to it (DATA_DIR/backups/schwarzweiss-YYYY-MM-DD.db), the
// newest `keep` stay; the ones deploy.sh makes go after 30 days, so that nobody's data stays in them for good. VACUUM INTO writes a consistent copy while the app runs. Guards against
// a bug, not against a broken disk (that is the Pi's off-site backup). From Zahlma.
import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

export function dailyBackup(db, dir, day, keep = 14) {
  const target = join(dir, `schwarzweiss-${day}.db`);
  if (existsSync(target)) return false;
  mkdirSync(dir, { recursive: true });
  db.prepare('vacuum into ?').run(target);
  const old = readdirSync(dir).filter((f) => /^schwarzweiss-\d{4}-\d{2}-\d{2}\.db$/.test(f)).sort().slice(0, -keep);
  const deploys = readdirSync(dir).filter((f) => /^deploy-[\w-]+\.db$/.test(f) && statSync(join(dir, f)).mtimeMs < Date.now() - 30 * 86400000);
  for (const f of [...old, ...deploys]) unlinkSync(join(dir, f));
  return true;
}
