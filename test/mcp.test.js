import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { seedSalon, seedOwner } from '../src/seed.js';
import { createApp } from '../src/server.js';

const NOW = Date.parse('2026-12-02T05:00:00Z'); // Wednesday 08:30 in Tehran
const DAY = '2026-12-03'; // Thursday, a working day
const COLOR = 3; // «رنگ مو»: only لیلا does it, so one hold makes the time busy for everyone else

async function boot({ limits, ip } = {}) {
  const db = openDb(); const bid = seedSalon(db);
  db.prepare("UPDATE businesses SET listed=1, lat=35.7, lng=51.4, city='تهران' WHERE id=?").run(bid);
  seedOwner(db, bid, '09121234567', 'pass-12345');
  db.prepare("INSERT INTO businesses(slug,name,listed) VALUES('hidden','Hidden',0)").run();
  let now = NOW;
  const app = createApp({ db, now: () => now, limits, baseUrl: 'https://nobatyar.example', trustProxy: true });
  await new Promise(r => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  let n = 0;
  const raw = async (body, headers = {}, method = 'POST') => {
    const r = await fetch(base + '/mcp', { method, headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-forwarded-for': ip || '10.0.0.1', ...headers }, body: method === 'POST' ? JSON.stringify(body) : undefined });
    const text = await r.text();
    return [r.status, text ? JSON.parse(text) : null];
  };
  const rpc = async (method, params, headers) => (await raw({ jsonrpc: '2.0', id: ++n, method, params }, headers))[1];
  const call = async (name, args, headers) => (await rpc('tools/call', { name, arguments: args }, headers)).result;
  const j = async (p, o = {}) => {
    const r = await fetch(base + p, { method: o.method || 'GET', headers: { 'content-type': 'application/json', ...(o.token ? { authorization: 'Bearer ' + o.token } : {}) }, body: o.body && JSON.stringify(o.body) });
    return [r.status, await r.json()];
  };
  const owner = (await j('/api/auth/login', { method: 'POST', body: { phone: '09121234567', password: 'pass-12345' } }))[1].token;
  return { db, bid, raw, rpc, call, j, owner, setNow: v => { now = v; }, close: () => app.server.close() };
}

test('mcp: initialize negotiates the version and the public caller sees only the four marketplace tools', async () => {
  const s = await boot();
  try {
    const init = await s.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    assert.equal(init.result.protocolVersion, '2025-06-18');
    assert.ok(init.result.capabilities.tools);
    assert.equal(init.result.serverInfo.name, 'nobatyar');
    assert.equal((await s.rpc('initialize', { protocolVersion: '1999-01-01' })).result.protocolVersion, '2025-11-25');
    const [st] = await s.raw({ jsonrpc: '2.0', method: 'notifications/initialized' });
    assert.equal(st, 202);
    const tools = (await s.rpc('tools/list')).result.tools;
    assert.deepEqual(tools.map(t => t.name).sort(), ['get_availability', 'get_business', 'propose_booking', 'search_businesses']);
    assert.ok(tools.every(t => t.inputSchema?.type === 'object' && t.description));
    assert.equal((await s.rpc('ping')).result && true, true);
  } finally { s.close(); }
});

test('mcp: protocol errors — bad request, unknown method, unknown tool, GET, foreign Origin', async () => {
  const s = await boot();
  try {
    assert.equal((await s.raw({ hello: 1 }))[1].error.code, -32600);
    assert.equal((await s.rpc('resources/list')).error.code, -32601);
    assert.equal((await s.rpc('tools/call', { name: 'drop_tables', arguments: {} })).error.code, -32602);
    assert.equal((await s.raw(null, {}, 'GET'))[0], 405);
    const [st, body] = await s.raw({ jsonrpc: '2.0', id: 1, method: 'ping' }, { origin: 'https://evil.example' });
    assert.equal(st, 403); assert.equal(body.error, 'bad_origin');
    assert.equal((await s.raw({ jsonrpc: '2.0', id: 1, method: 'ping' }, { origin: 'https://nobatyar.example' }))[0], 200);
  } finally { s.close(); }
});

test('mcp: public tools read only listed businesses; bad input comes back as a tool error, not a crash', async () => {
  const s = await boot();
  try {
    const found = await s.call('search_businesses', { q: 'رنگ مو' });
    assert.equal(found.isError, false);
    assert.ok(found.structuredContent.results.some(r => r.slug === 'leila'));
    assert.equal(JSON.parse(found.content[0].text).results.length, found.structuredContent.results.length);
    const info = (await s.call('get_business', { slug: 'leila' })).structuredContent;
    assert.equal(info.name, 'سالن لیلا'); assert.equal(info.services.length, 3); assert.equal(info.bookingPage, 'https://nobatyar.example/book/leila');
    const hidden = await s.call('get_business', { slug: 'hidden' });
    assert.equal(hidden.isError, true); assert.equal(hidden.structuredContent.error, 'business_not_found');
    const bad = await s.call('get_availability', { slug: 'leila', serviceId: 'one', date: DAY });
    assert.equal(bad.isError, true); assert.equal(bad.structuredContent.error, 'bad_input');
    const slots = (await s.call('get_availability', { slug: 'leila', serviceId: COLOR, date: DAY })).structuredContent.slots;
    assert.ok(slots.length > 0); assert.deepEqual(Object.keys(slots[0]).sort(), ['start', 'time']);
    // every call is in the activity log; those that name a business are on that business's log
    const ev = s.db.prepare("SELECT tool, outcome, business_id FROM agent_events WHERE agent='mcp' ORDER BY id").all();
    assert.equal(ev.length, 5);
    assert.equal(ev.find(e => e.tool === 'get_availability' && e.outcome === 'ok').business_id, s.bid);
  } finally { s.close(); }
});

test('mcp: propose_booking keeps the time, hides it from others, and only the booking page books it', async () => {
  const s = await boot();
  try {
    const [slot] = (await s.call('get_availability', { slug: 'leila', serviceId: COLOR, date: DAY })).structuredContent.slots;
    const p = (await s.call('propose_booking', { slug: 'leila', serviceId: COLOR, start: slot.start })).structuredContent;
    assert.equal(p.held, true);
    assert.match(p.confirmUrl, /^https:\/\/nobatyar\.example\/book\/leila\?service=3&start=.+&hold=[a-f0-9]{32}$/);
    assert.equal(Date.parse(p.expiresAt), NOW + 10 * 60000);
    assert.equal(s.db.prepare('SELECT COUNT(*) n FROM bookings').get().n, 0, 'a proposal never books');
    const token = new URL(p.confirmUrl).searchParams.get('hold');
    assert.ok(!s.db.prepare('SELECT 1 FROM booking_holds WHERE token_hash=?').get(token), 'only the hash is stored');
    // others no longer see it or book it; the holder does
    const others = (await s.call('get_availability', { slug: 'leila', serviceId: COLOR, date: DAY })).structuredContent.slots;
    assert.ok(!others.some(x => x.start === slot.start));
    const [, mine] = await s.j(`/api/b/leila/availability?service=${COLOR}&date=${DAY}&hold=${token}`);
    assert.ok(mine.some(x => x.start === slot.start));
    const [, view] = await s.j(`/api/b/leila/holds/${token}`);
    assert.equal(view.serviceId, COLOR); assert.equal(view.start, slot.start); assert.equal(view.date, DAY);
    const form = { serviceId: COLOR, start: slot.start, name: 'مریم', phone: '09121111111' };
    const [st1, taken] = await s.j('/api/b/leila/bookings', { method: 'POST', body: form });
    assert.equal(st1, 409); assert.equal(taken.error, 'slot_taken');
    const [st2, booked] = await s.j('/api/b/leila/bookings', { method: 'POST', body: { ...form, holdToken: token } });
    assert.equal(st2, 201, JSON.stringify(booked)); assert.equal(booked.start, slot.start);
    const h = s.db.prepare('SELECT used_ms, booking_id FROM booking_holds').get();
    assert.equal(h.booking_id, booked.id); assert.equal(h.used_ms, NOW);
    assert.equal((await s.j(`/api/b/leila/holds/${token}`))[0], 404, 'a used hold is gone');
  } finally { s.close(); }
});

test('mcp: an expired hold frees the time; limits per requester and per business return a link without a hold', async () => {
  const s = await boot({ limits: { holdsPerRequester: 2, holdsPerBusiness: 3 } });
  try {
    const slots = (await s.call('get_availability', { slug: 'leila', serviceId: COLOR, date: DAY })).structuredContent.slots;
    // «رنگ مو» lasts 2 hours, so 09:00, 11:00, 13:00 and 15:00 do not overlap
    const at = t => slots.find(x => x.time === t).start;
    const propose = (t, ip) => s.call('propose_booking', { slug: 'leila', serviceId: COLOR, start: at(t) }, { 'x-forwarded-for': ip });
    assert.equal((await propose('09:00', '10.0.0.1')).structuredContent.held, true);
    assert.equal((await propose('11:00', '10.0.0.1')).structuredContent.held, true);
    const third = (await propose('13:00', '10.0.0.1')).structuredContent;
    assert.equal(third.held, false); assert.ok(!third.confirmUrl.includes('hold='));
    assert.equal((await propose('13:00', '10.0.0.2')).structuredContent.held, true);
    assert.equal((await propose('15:00', '10.0.0.3')).structuredContent.held, false, 'business limit (3)');
    // the same time twice: the second proposal finds it taken
    const again = await propose('09:00', '10.0.0.4');
    assert.equal(again.isError, true); assert.equal(again.structuredContent.error, 'slot_taken');
    s.setNow(NOW + 10 * 60000 + 1);
    const free = (await s.call('get_availability', { slug: 'leila', serviceId: COLOR, date: DAY })).structuredContent.slots;
    assert.ok(free.some(x => x.start === at('09:00')), 'expired hold blocks nothing');
    assert.equal((await propose('09:00', '10.0.0.4')).structuredContent.held, true);
  } finally { s.close(); }
});

test('mcp: with an API key the business sees its own read and approval tools, never the level 2 writes', async () => {
  const s = await boot();
  try {
    const [, key] = await s.j('/api/admin/api-keys', { method: 'POST', token: s.owner, body: { name: 'MCP', scopes: ['business:read', 'bookings:read', 'bookings:write', 'refunds:request'] } });
    const auth = { authorization: 'Bearer ' + key.secret };
    const names = (await s.rpc('tools/list', {}, auth)).result.tools.map(t => t.name).sort();
    assert.deepEqual(names, ['get_business_info', 'list_bookings', 'request_refund']);
    assert.equal((await s.rpc('tools/call', { name: 'create_booking', arguments: {} }, auth)).error.code, -32602);
    const info = await s.call('get_business_info', {}, auth);
    assert.equal(info.isError, false); assert.equal(info.structuredContent.slug, 'leila');
    const noScope = await s.call('get_availability', { serviceId: 1, date: DAY }, auth);
    assert.equal(noScope.isError, true); assert.equal(noScope.structuredContent.error, 'missing_scope');
    const [st] = await s.raw({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { authorization: 'Bearer nyk_' + '0'.repeat(40) });
    assert.equal(st, 401);
    const row = s.db.prepare("SELECT actor_type, business_id FROM agent_events WHERE tool='get_business_info'").get();
    assert.equal(row.actor_type, 'api_key'); assert.equal(row.business_id, s.bid);
  } finally { s.close(); }
});
