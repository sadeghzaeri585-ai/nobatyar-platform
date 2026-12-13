import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDb } from '../src/db.js';
import { seedSalon } from '../src/seed.js';
import { clientIp, createApp } from '../src/server.js';
import { backupDb } from '../src/backup.js';

const req = (xff, remote = '172.18.0.3') => ({ headers: xff == null ? {} : { 'x-forwarded-for': xff }, socket: { remoteAddress: remote } });

test('clientIp: ignores X-Forwarded-For unless the proxy is trusted, then takes the entry the proxy added', () => {
  assert.equal(clientIp(req('1.2.3.4')), '172.18.0.3', 'not trusted: a client cannot pick its own address');
  assert.equal(clientIp(req('5.6.7.8'), true), '5.6.7.8');
  assert.equal(clientIp(req('9.9.9.9, 5.6.7.8'), true), '5.6.7.8', 'forged leading entries are ignored');
  assert.equal(clientIp(req(null), true), '172.18.0.3', 'no header: socket address');
  assert.equal(clientIp(req(' , '), true), '172.18.0.3');
});

test('HTTP behind a trusted proxy: rate limits are per client, not per proxy', async () => {
  const db = openDb(); seedSalon(db);
  const app = createApp({ db, trustProxy: true, limits: { discover: 1 } });
  await new Promise(r => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const get = ip => fetch(base + '/api/discover?q=', { headers: { 'x-forwarded-for': ip } }).then(r => r.status);
  try {
    assert.equal(await get('5.5.5.1'), 200);
    assert.equal(await get('5.5.5.2'), 200, 'another client through the same proxy is not blocked');
    assert.equal(await get('5.5.5.1'), 429);
    assert.equal(await get('6.6.6.6, 5.5.5.1'), 429, 'prepending a fake address does not escape the limit');
  } finally { app.server.close(); }
});

test('backupDb: consistent copy from a path or an open connection, keeps the newest N', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nby-bk-'));
  try {
    const src = join(dir, 'live.db');
    const db = openDb(src); seedSalon(db);
    const out = join(dir, 'backups');
    const files = [];
    for (let i = 0; i < 4; i++) files.push(backupDb(i % 2 ? db : src, out, { keep: 3, now: new Date(Date.UTC(2026, 11, 4, 3, 0, i)) }));
    db.close();
    assert.deepEqual(readdirSync(out).sort(), files.slice(1).map(f => f.split(/[\\/]/).pop()), 'oldest removed');
    const copy = new DatabaseSync(files[3], { readOnly: true });
    assert.equal(copy.prepare('SELECT slug FROM businesses').get().slug, 'leila');
    copy.close();
    writeFileSync(join(out, 'notes.txt'), 'x');
    backupDb(src, out, { keep: 1, now: new Date(Date.UTC(2026, 11, 5)) });
    assert.ok(existsSync(join(out, 'notes.txt')), 'only its own files are pruned');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('server process: starts with a backup, answers health, and exits cleanly on SIGTERM/SIGINT', { timeout: 20_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nby-srv-'));
  const port = 30000 + Math.floor(Math.random() * 20000);
  const env = { ...process.env, DB_PATH: join(dir, 'n.db'), PORT: String(port), BACKUP_DIR: join(dir, 'bk'), TRUST_PROXY: '1', SMS_LIVE: '0', NODE_ENV: 'test' };
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/server.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { out += d; });
  try {
    await new Promise((ok, fail) => {
      const t = setTimeout(() => fail(new Error('no start:\n' + out)), 10_000);
      child.stdout.on('data', () => { if (out.includes(`on :${port}`)) { clearTimeout(t); ok(); } });
    });
    assert.deepEqual(await (await fetch(`http://127.0.0.1:${port}/api/health`)).json(), { ok: true });
    assert.equal(readdirSync(join(dir, 'bk')).length, 1, 'backup taken at start');
    assert.match(out, /TRUST_PROXY=1/);
    const code = await new Promise(r => { child.on('exit', c => r(c)); child.kill(process.platform === 'win32' ? 'SIGINT' : 'SIGTERM'); });
    // Windows cannot deliver a catchable signal to a child, so there the process is just killed; elsewhere it must exit 0.
    if (process.platform !== 'win32') { assert.equal(code, 0, out); assert.match(out, /shutting down/); }
  } finally { if (child.exitCode === null) child.kill('SIGKILL'); rmSync(dir, { recursive: true, force: true }); }
});
