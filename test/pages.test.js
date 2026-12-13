import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { seedSalon } from '../src/seed.js';
import { createApp } from '../src/server.js';

test('static pages are served, traversal is blocked, API info works', async () => {
  const db = openDb(); seedSalon(db);
  const app = createApp({ db });
  await new Promise(r => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try {
    for (const [p, type] of [['/panel', 'text/html'], ['/book/leila', 'text/html'], ['/m/5', 'text/html'], ['/assets/shared.js', 'text/javascript'], ['/assets/shared.css', 'text/css']]) {
      const r = await fetch(base + p); assert.equal(r.status, 200, p); assert.ok(r.headers.get('content-type').startsWith(type), p);
      assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    }
    for (const p of ['/../package.json', '/assets/../src/db.js', '/assets/%2e%2e/package.json', '/src/db.js', '/book/..%2f..%2fetc', '/book/a/b']) assert.equal((await fetch(base + p)).status, 404, p);
    const info = await (await fetch(base + '/api/b/leila/info')).json(); assert.equal(info.timezone, 'Asia/Tehran');
  } finally { app.server.close(); }
});
