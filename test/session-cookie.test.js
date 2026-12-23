import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openDb } from '../src/db.js';
import { seedSalon, seedOwner } from '../src/seed.js';
import { createApp } from '../src/server.js';
import { createPlatformAdmin } from '../src/platform.js';

// N4 part 2: the panels keep their session in an HttpOnly, SameSite=Strict cookie, never in page storage.
async function boot(baseUrl) {
  const db = openDb(); const bid = seedSalon(db); seedOwner(db, bid, '09121234567', 'pass-12345');
  createPlatformAdmin(db, { phone: '09350000000', name: 'ناظر', password: 'admin-pass-123456' });
  const app = createApp({ db, ...(baseUrl ? { baseUrl } : {}) });
  await new Promise(r => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const origin = new URL(baseUrl || 'http://localhost:3000').origin;
  const req = async (path, { method = 'GET', body, headers = {} } = {}) => {
    const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...headers }, body: body && JSON.stringify(body) });
    return { status: r.status, data: await r.json().catch(() => ({})), cookie: r.headers.get('set-cookie') };
  };
  return { db, req, origin, close: () => app.server.close() };
}
const jar = setCookie => setCookie.split(';')[0]; // "ny_sess=…"

test('owner login with X-Session: cookie sets an HttpOnly SameSite=Strict cookie and keeps the token out of the JSON', async () => {
  const s = await boot();
  try {
    const r = await s.req('/api/auth/login', { method: 'POST', headers: { 'x-session': 'cookie' }, body: { phone: '09121234567', password: 'pass-12345' } });
    assert.equal(r.status, 200);
    assert.equal(r.data.token, undefined, 'no token for page scripts'); assert.equal(r.data.user.role, 'owner');
    assert.match(r.cookie, /^ny_sess=[a-f0-9]{64}; Path=\/api; HttpOnly; SameSite=Strict; Max-Age=43200$/);
    const c = jar(r.cookie);
    const me = await s.req('/api/admin/me', { headers: { cookie: c } });
    assert.equal(me.status, 200); assert.equal(me.data.via, undefined, 'internal auth detail is not sent');
    // A change with the cookie must come from this site.
    const keyBody = { name: 'پذیرش', scopes: ['business:read'] };
    assert.equal((await s.req('/api/admin/api-keys', { method: 'POST', headers: { cookie: c, origin: s.origin }, body: keyBody })).status, 201);
    const evil = await s.req('/api/admin/api-keys', { method: 'POST', headers: { cookie: c, origin: 'https://evil.example' }, body: keyBody });
    assert.equal(evil.status, 403); assert.equal(evil.data.error, 'bad_origin');
    assert.equal((await s.req('/api/admin/api-keys', { method: 'POST', headers: { cookie: c }, body: keyBody })).status, 403, 'no Origin header: refused');
    // Logout deletes the session and clears the cookie.
    const out = await s.req('/api/auth/logout', { method: 'POST', headers: { cookie: c, origin: s.origin } });
    assert.equal(out.status, 200); assert.match(out.cookie, /^ny_sess=; Path=\/api; HttpOnly; SameSite=Strict; Max-Age=0$/);
    assert.equal((await s.req('/api/admin/me', { headers: { cookie: c } })).status, 401);
  } finally { s.close(); }
});

test('Bearer clients are unchanged: token in the JSON, no cookie, no Origin needed', async () => {
  const s = await boot();
  try {
    const r = await s.req('/api/auth/login', { method: 'POST', body: { phone: '09121234567', password: 'pass-12345' } });
    assert.match(r.data.token, /^[a-f0-9]{64}$/); assert.equal(r.cookie, null);
    const k = await s.req('/api/admin/api-keys', { method: 'POST', headers: { authorization: 'Bearer ' + r.data.token }, body: { name: 'اسکریپت', scopes: ['business:read'] } });
    assert.equal(k.status, 201);
  } finally { s.close(); }
});

test('platform admin cookie is separate: path /api/platform, and owner and admin cookies never cross', async () => {
  const s = await boot();
  try {
    const a = await s.req('/api/platform/login', { method: 'POST', headers: { 'x-session': 'cookie' }, body: { phone: '09350000000', password: 'admin-pass-123456' } });
    assert.equal(a.status, 200); assert.equal(a.data.token, undefined);
    assert.match(a.cookie, /^ny_admin=[a-f0-9]{64}; Path=\/api\/platform; HttpOnly; SameSite=Strict; Max-Age=28800$/);
    const ac = jar(a.cookie);
    assert.equal((await s.req('/api/platform/me', { headers: { cookie: ac } })).status, 200);
    assert.equal((await s.req('/api/admin/me', { headers: { cookie: ac } })).status, 401, 'an admin cookie is not an owner session');
    const o = await s.req('/api/auth/login', { method: 'POST', headers: { 'x-session': 'cookie' }, body: { phone: '09121234567', password: 'pass-12345' } });
    assert.equal((await s.req('/api/platform/me', { headers: { cookie: jar(o.cookie) } })).status, 401, 'an owner cookie is not an admin session');
    const bad = await s.req('/api/platform/reviews/1/moderate', { method: 'POST', headers: { cookie: ac, origin: 'https://evil.example' }, body: { action: 'hide' } });
    assert.equal(bad.status, 403);
    const out = await s.req('/api/platform/logout', { method: 'POST', headers: { cookie: ac, origin: s.origin } });
    assert.match(out.cookie, /^ny_admin=; Path=\/api\/platform; .*Max-Age=0/);
    assert.equal((await s.req('/api/platform/me', { headers: { cookie: ac } })).status, 401);
  } finally { s.close(); }
});

test('cookies are marked Secure when the site runs on https', async () => {
  const s = await boot('https://nobat.example');
  try {
    const r = await s.req('/api/auth/login', { method: 'POST', headers: { 'x-session': 'cookie' }, body: { phone: '09121234567', password: 'pass-12345' } });
    assert.match(r.cookie, /; Secure$/);
  } finally { s.close(); }
});

test('the panel pages never write a session token to browser storage', () => {
  for (const f of ['public/panel.html', 'public/platform.html']) {
    const html = readFileSync(f, 'utf8');
    assert.doesNotMatch(html, /(session|local)Storage\.setItem\(['"]ny-(tok|admin)/, f);
    assert.match(html, /'x-session':\s*'cookie'/, `${f} asks for a cookie session`);
  }
});
