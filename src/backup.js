// SQLite backups with VACUUM INTO: a consistent, compacted copy taken while the server keeps running.
// CLI: `npm run backup [-- <dir>]` (dir defaults to BACKUP_DIR or ./backups). The server also runs it daily when BACKUP_DIR is set.
import { DatabaseSync } from 'node:sqlite';
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const NAME = /^nobatyar-\d{8}-\d{6}\.db$/;
const stamp = d => d.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);

/**
 * Copies the database at dbPath (or an open DatabaseSync) into dir and keeps the newest `keep` backups. Returns the new file path.
 * With mediaDir, business photos are copied into dir/media too. Photo files never change (named by content hash),
 * so only new ones are copied; this copy is shared by all database backups.
 */
export function backupDb(source, dir, { keep = 14, now = new Date(), mediaDir = null } = {}) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `nobatyar-${stamp(now)}.db`);
  const own = typeof source === 'string';
  const db = own ? new DatabaseSync(source, { readOnly: true }) : source;
  try { db.prepare('VACUUM INTO ?').run(file); } finally { if (own) db.close(); }
  if (mediaDir && existsSync(mediaDir)) cpSync(mediaDir, join(dir, 'media'), { recursive: true, force: false, errorOnExist: false });
  // Names sort by time, so everything before the newest `keep` is old.
  const old = readdirSync(dir).filter(f => NAME.test(f)).sort().slice(0, -keep);
  for (const f of old) rmSync(join(dir, f));
  return file;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = resolve(process.argv[2] || process.env.BACKUP_DIR || './backups');
  const keep = Number(process.env.BACKUP_KEEP || 14);
  const dbPath = process.env.DB_PATH || './nobatyar.db';
  const mediaDir = resolve(process.env.MEDIA_DIR || join(dirname(resolve(dbPath)), 'media'));
  console.log('Backup written:', backupDb(dbPath, dir, { keep, mediaDir }));
}
