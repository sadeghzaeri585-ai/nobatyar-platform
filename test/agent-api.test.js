import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { seedSalon, seedOwner } from '../src/seed.js';
import { createUser } from '../src/auth.js';
import { createApp } from '../src/server.js';
import { makeRegistry, validate } from '../src/agents/registry.js';

const NOW = Date.parse('2026-12-02T05:00:00Z');

async function boot({ limits, gateway = null } = {}) {
  const db = openDb(); const bid = seedSalon(db);
  seedOwner(db, bid, '09121234567', 'pass-12345');
  createUser(db, { businessId: bid, phone: '09127654321', name: 'سارا', password: 'pass-12345', role: 'staff' });
  const other = db.prepare("INSERT INTO businesses(slug,name) VALUES('other','Other')").run().lastInsertRowid;
  createUser(db, { businessId: other, phone: '09129999999', name: 'دیگری', password: 'pass-12345' });
  let now = NOW;
  const app = createApp({ db, now: () => now, limits, gateway });
  await new Promise(r => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const j = async (p, o = {}) => {
    const r = await fetch(base + p, { method: o.method || 'GET', headers: { 'content-type': 'application/json', ...(o.token ? { authorization: 'Bearer ' + o.token } : {}), ...(o.key ? { 'idempotency-key': o.key } : {}) }, body: o.body && JSON.stringify(o.body) });
    return [r.status, await r.json(), r];
  };
  const login = async phone => (await j('/api/auth/login', { method: 'POST', body: { phone, password: 'pass-12345' } }))[1].token;
  const s = { db, j, bid, other, setNow: v => { now = v; }, owner: await login('09121234567'), staff: await login('09127654321'), otherOwner: await login('09129999999'), close: () => app.server.close() };
  s.newKey = async (scopes, token = s.owner) => (await j('/api/admin/api-keys', { method: 'POST', token, body: { name: 'پذیرش واتساپ', scopes } }))[1];
  s.tool = (secret, name, input, extra = {}) => j(`/api/agent/v1/tools/${name}`, { method: 'POST', token: secret, body: { input }, ...extra });
  return s;
}

test('api keys: the owner creates a key; the secret is shown once and only its hash is stored', async () => {
  const s = await boot();
  try {
    const [st, k] = await s.j('/api/admin/api-keys', { method: 'POST', token: s.owner, body: { name: 'پذیرش', scopes: ['business:read', 'business:read', 'availability:read'] } });
    assert.equal(st, 201); assert.match(k.secret, /^nyk_[a-f0-9]{40}$/); assert.deepEqual(k.scopes, ['business:read', 'availability:read']);
    const row = s.db.prepare('SELECT * FROM api_keys WHERE id=?').get(k.id);
    assert.notEqual(row.key_hash, k.secret); assert.ok(!JSON.stringify(row).includes(k.secret));
    const [, list] = await s.j('/api/admin/api-keys', { token: s.owner });
    assert.equal(list.keys.length, 1); assert.equal(list.keys[0].secret, undefined); assert.equal(list.keys[0].prefix, k.secret.slice(0, 12));
    assert.ok(list.tools.some(t => t.name === 'create_booking' && t.risk === 2 && t.inputSchema.required.includes('serviceId')));
    for (const body of [{ name: '', scopes: ['business:read'] }, { name: 'x', scopes: [] }, { name: 'x', scopes: ['admin:all'] }]) {
      const [bs, be] = await s.j('/api/admin/api-keys', { method: 'POST', token: s.owner, body });
      assert.equal(bs, 400); assert.ok(['bad_key_name', 'bad_scopes'].includes(be.error));
    }
    assert.equal((await s.j('/api/admin/api-keys', { token: s.staff }))[0], 403); // owner only
    assert.equal((await s.j('/api/admin/api-keys', { method: 'POST', token: s.staff, body: { name: 'x', scopes: ['business:read'] } }))[0], 403);
  } finally { s.close(); }
});

test('api keys: a key lists and runs only the tools its scopes allow; a missing scope is 403 and logged', async () => {
  const s = await boot();
  try {
    const k = await s.newKey(['business:read', 'availability:read']);
    const [, d] = await s.j('/api/agent/v1/tools', { token: k.secret });
    assert.deepEqual(d.tools.map(t => t.name).sort(), ['get_availability', 'get_business_info']);
    const [is, info] = await s.tool(k.secret, 'get_business_info', {});
    assert.equal(is, 200); assert.equal(info.result.slug, 'leila');
    const [as, av] = await s.tool(k.secret, 'get_availability', { serviceId: 1, date: '2026-12-05' });
    assert.equal(as, 200); assert.ok(av.result.slots.length > 0);
    const [ms, me] = await s.tool(k.secret, 'list_bookings', { date: '2026-12-05' });
    assert.equal(ms, 403); assert.equal(me.error, 'missing_scope'); assert.equal(me.scope, 'bookings:read');
    const [, act] = await s.j('/api/admin/activity', { token: s.owner });
    const denied = act.events.find(e => e.tool === 'list_bookings');
    assert.equal(denied.outcome, 'denied'); assert.equal(denied.actorType, 'api_key'); assert.equal(denied.actorId, String(k.id));
    assert.ok(act.events.some(e => e.tool === 'get_availability' && e.outcome === 'ok' && e.detail.count > 0));
  } finally { s.close(); }
});

test('api keys: input is validated against the schema; unknown tools are 404', async () => {
  const s = await boot();
  try {
    const k = await s.newKey(['availability:read']);
    for (const input of [{}, { serviceId: '1', date: '2026-12-05' }, { serviceId: 1, date: 'tomorrow' }, { serviceId: 1, date: '2026-12-05', businessId: 99 }]) {
      const [st, e] = await s.tool(k.secret, 'get_availability', input);
      assert.equal(st, 400, JSON.stringify(input)); assert.equal(e.error, 'bad_input');
    }
    const [us, ue] = await s.tool(k.secret, 'drop_tables', {});
    assert.equal(us, 404); assert.equal(ue.error, 'unknown_tool');
  } finally { s.close(); }
});

test('api keys: a key only ever sees its own business; it cannot open the owner panel', async () => {
  const s = await boot();
  try {
    const k = await s.newKey(['bookings:read', 'bookings:write']);
    const [, slots] = await s.j('/api/b/leila/availability?service=1&date=2026-12-05');
    await s.j('/api/b/leila/bookings', { method: 'POST', body: { serviceId: 1, start: slots[0].start, name: 'مریم', phone: '09121111111', channel: 'web' } });
    const theirs = await s.newKey(['bookings:read'], s.otherOwner);
    const [, mine] = await s.tool(k.secret, 'list_bookings', { date: '2026-12-05' });
    assert.equal(mine.result.bookings.length, 1); assert.match(mine.result.bookings[0].phone, /^\+989\*\*\*111$/); // masked
    const [, other] = await s.tool(theirs.secret, 'list_bookings', { date: '2026-12-05' });
    assert.equal(other.result.bookings.length, 0);
    assert.equal((await s.j('/api/admin/bookings?date=2026-12-05', { token: k.secret }))[0], 401);
    assert.equal((await s.j('/api/admin/me', { token: k.secret }))[0], 401);
  } finally { s.close(); }
});

test('api keys: create_booking uses the engine (conflicts, confirmation SMS) and honours Idempotency-Key', async () => {
  const s = await boot();
  try {
    const k = await s.newKey(['bookings:write', 'availability:read']);
    const [, av] = await s.tool(k.secret, 'get_availability', { serviceId: 1, date: '2026-12-05', staffId: 1 });
    const input = { serviceId: 1, start: av.result.slots[0].start, name: 'نرگس', phone: '09122222222', staffId: 1, channel: 'whatsapp' };
    const [s1, b1] = await s.tool(k.secret, 'create_booking', input, { key: 'agent-book-0001' });
    const [s2, b2, r2] = await s.tool(k.secret, 'create_booking', input, { key: 'agent-book-0001' });
    assert.deepEqual([s1, s2], [200, 200]); assert.equal(b2.result.id, b1.result.id); assert.equal(r2.headers.get('idempotent-replay'), 'true');
    assert.equal(s.db.prepare("SELECT COUNT(*) n FROM bookings WHERE status='confirmed'").get().n, 1);
    assert.equal(s.db.prepare('SELECT channel FROM bookings WHERE id=?').get(b1.result.id).channel, 'whatsapp');
    assert.equal(s.db.prepare('SELECT COUNT(*) n FROM notifications WHERE booking_id=?').get(b1.result.id).n, 1);
    const [cs, ce] = await s.tool(k.secret, 'create_booking', { ...input, phone: '09123333333' }); // same staff, same time
    assert.equal(cs, 409); assert.equal(ce.error, 'slot_taken');
  } finally { s.close(); }
});

test('api keys: request_refund only files an approval for the owner', async () => {
  const s = await boot();
  try {
    const k = await s.newKey(['refunds:request']);
    const [, slots] = await s.j('/api/b/leila/availability?service=1&date=2026-12-05');
    const [, bk] = await s.j('/api/b/leila/bookings', { method: 'POST', body: { serviceId: 1, start: slots[0].start, name: 'مریم', phone: '09121111111', channel: 'web' } });
    const [st, r] = await s.tool(k.secret, 'request_refund', { bookingId: bk.id, reason: 'لغو از طرف سالن' });
    assert.equal(st, 200); assert.equal(r.result.status, 'pending'); assert.equal(r.result.requestedBy, `api_key:${k.id}`);
    const [, pend] = await s.j('/api/admin/approvals', { token: s.owner });
    assert.equal(pend.length, 1); assert.equal(pend[0].args.bookingId, bk.id);
    assert.equal(s.db.prepare('SELECT COUNT(*) n FROM refunds').get().n, 0);
  } finally { s.close(); }
});

test('api keys: revoked or malformed keys are refused; agent API calls are rate limited per key', async () => {
  const s = await boot({ limits: { agentApi: 3 } });
  try {
    const k = await s.newKey(['business:read']);
    for (let i = 0; i < 3; i++) assert.equal((await s.tool(k.secret, 'get_business_info', {}))[0], 200);
    const [rs, re] = await s.tool(k.secret, 'get_business_info', {});
    assert.equal(rs, 429, JSON.stringify(re));
    const k2 = await s.newKey(['business:read']);
    await s.j(`/api/admin/api-keys/${k2.id}/revoke`, { method: 'POST', token: s.owner, body: {} });
    s.setNow(NOW + 120_000); // next rate-limit window
    const [vs, ve] = await s.tool(k2.secret, 'get_business_info', {});
    assert.equal(vs, 401); assert.equal(ve.error, 'bad_api_key');
    assert.equal((await s.tool('nyk_' + '0'.repeat(40), 'get_business_info', {}))[0], 401);
    assert.equal((await s.tool('not-a-key', 'get_business_info', {}))[0], 401);
    const [os] = await s.j(`/api/admin/api-keys/${k2.id}/revoke`, { method: 'POST', token: s.otherOwner, body: {} });
    assert.equal(os, 404);
  } finally { s.close(); }
});

test('registry: rejects malformed tool definitions; validate() covers the schema shapes', () => {
  const db = openDb();
  const t = { name: 'ok_tool', scope: 'x:read', risk: 1, input: { type: 'object' }, run: () => 1 };
  assert.throws(() => makeRegistry(db, [{ ...t, risk: 4 }]));
  assert.throws(() => makeRegistry(db, [{ ...t, name: 'Bad Name' }]));
  assert.throws(() => makeRegistry(db, [t, t]));
  const schema = { type: 'object', required: ['a'], additionalProperties: false, properties: { a: { type: 'integer', minimum: 1 }, b: { type: 'string', enum: ['x', 'y'] }, c: { type: 'boolean' } } };
  validate(schema, { a: 2, b: 'x', c: true });
  for (const bad of [{ a: 0 }, { a: 1.5 }, { a: 1, b: 'z' }, { a: 1, c: 'yes' }, { a: 1, d: 1 }, null, []]) assert.throws(() => validate(schema, bad), e => e.code === 'bad_input');
});

test('A1: create_booking takes the deposit like the public page: held booking, payUrl for the customer, no token for the agent', async () => {
  const calls = [];
  const gateway = { name: 'fake', async request(a) { calls.push(a); return { ok: true, authority: 'AGENT1', payUrl: 'https://pay.example/StartPay/AGENT1' }; },
    async verify() { return { ok: true, refId: '1' }; } };
  const s = await boot({ gateway });
  try {
    s.db.prepare('UPDATE businesses SET deposit_percent=30 WHERE id=?').run(s.bid);
    const k = await s.newKey(['bookings:write', 'availability:read']);
    const [, av] = await s.tool(k.secret, 'get_availability', { serviceId: 1, date: '2026-12-05', staffId: 1 });
    const [st, r] = await s.tool(k.secret, 'create_booking', { serviceId: 1, start: av.result.slots[0].start, name: 'نرگس', phone: '09122222222', staffId: 1 });
    assert.equal(st, 200);
    assert.equal(r.result.payUrl, 'https://pay.example/StartPay/AGENT1'); assert.ok(r.result.depositToman > 0);
    assert.equal(r.result.token, undefined, 'the customer manage token never goes to the agent');
    assert.equal(calls.length, 1); assert.equal(calls[0].amountRial, r.result.depositToman * 10);
    const b = s.db.prepare('SELECT status, pay_status FROM bookings WHERE id=?').get(r.result.id);
    assert.equal(b.pay_status, 'pending', 'confirmed only after the customer pays');
    assert.equal(s.db.prepare('SELECT COUNT(*) n FROM notifications WHERE booking_id=?').get(r.result.id).n, 0, 'no confirmation before payment');
  } finally { s.close(); }
});

test('A1: with a deposit but no payment gateway, an agent booking is refused (never silently without deposit)', async () => {
  const s = await boot();
  try {
    s.db.prepare('UPDATE businesses SET deposit_percent=30 WHERE id=?').run(s.bid);
    const k = await s.newKey(['bookings:write', 'availability:read']);
    const [, av] = await s.tool(k.secret, 'get_availability', { serviceId: 1, date: '2026-12-05', staffId: 1 });
    const [st, e] = await s.tool(k.secret, 'create_booking', { serviceId: 1, start: av.result.slots[0].start, name: 'نرگس', phone: '09122222222', staffId: 1 });
    assert.equal(st, 503); assert.equal(e.error, 'payments_unavailable');
    assert.equal(s.db.prepare('SELECT COUNT(*) n FROM bookings').get().n, 0);
  } finally { s.close(); }
});
