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

test('N4: every HTML page sends a CSP with its inline-script hashes, frame-ancestors none and X-Frame-Options DENY', async () => {
  const { createHash } = await import('node:crypto');
  const { openDb } = await import('../src/db.js');
  const { seedSalon } = await import('../src/seed.js');
  const { createApp } = await import('../src/server.js');
  const db = openDb(); seedSalon(db);
  const app = createApp({ db });
  await new Promise(r => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try {
    for (const path of ['/', '/panel', '/platform', '/book/leila', '/m/1', '/s/leila']) {
      const r = await fetch(base + path); const html = await r.text();
      const csp = r.headers.get('content-security-policy') || '';
      assert.match(csp, /frame-ancestors 'none'/, path); assert.match(csp, /object-src 'none'/, path);
      assert.doesNotMatch(csp, /script-src[^;]*'unsafe-inline'/, `${path}: no unsafe-inline scripts`);
      assert.equal(r.headers.get('x-frame-options'), 'DENY', path);
      for (const m of html.matchAll(/<script(?![^>]*\bsrc=)(?![^>]*type=["']?application\/(?:ld\+)?json)[^>]*>([\s\S]*?)<\/script>/gi)) {
        const h = createHash('sha256').update(m[1].replace(/\r\n?/g, '\n')).digest('base64');
        assert.ok(csp.includes(`'sha256-${h}'`), `${path}: inline script allowed by hash`);
      }
    }
  } finally { app.server.close(); }
});

test('N4: the script hash ignores CRLF line endings, like the browser', async () => {
  const { pageHeaders } = await import('../src/server.js');
  const a = pageHeaders('<script type="module">a()\nb()</script>')['content-security-policy'];
  const b = pageHeaders('<script type="module">a()\r\nb()</script>')['content-security-policy'];
  assert.equal(a, b);
});
