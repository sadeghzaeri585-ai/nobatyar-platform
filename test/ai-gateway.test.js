import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { seedSalon } from '../src/seed.js';
import { createApp } from '../src/server.js';
import { aiProviderFromEnv, makeAiGateway, makeOpenAiCompatible, parseModelOutput } from '../src/ai/gateway.js';

const NOW = Date.parse('2026-12-02T05:00:00Z');
const TODAY = '2026-12-02';

/** A fake provider that answers with fixed JSON and counts calls. */
function fakeProvider(answer, { ok = true, tokens = 40 } = {}) {
  const p = { name: 'fake', model: 'fake-1', calls: [] };
  p.complete = async a => { p.calls.push(a); return ok ? { ok: true, content: typeof answer === 'string' ? answer : JSON.stringify(answer), inputTokens: tokens, outputTokens: 10, costMicros: 7 } : { ok: false, error: 'http_500' }; };
  return p;
}

test('ai: model output is checked field by field; anything odd is rejected', () => {
  assert.deepEqual(parseModelOutput({ intent: 'book', date: '2026-12-04', time: { from: '17:00' }, earliest: true, nearby: false }, TODAY),
    { intent: 'book', date: '2026-12-04', time: { from: 1020 }, earliest: true });
  assert.deepEqual(parseModelOutput('{"intent":null,"date":null,"time":{"at":"10:30"}}', TODAY), { time: { at: 630 } });
  for (const bad of [
    'not json', '[]', { intent: 'delete_everything' }, { date: '2026-11-30' }, { date: '2027-12-30' }, { date: '04/12/2026' },
    { time: { at: '25:00' } }, { time: { at: '10:00', from: '09:00' } }, { time: 'evening' },
  ]) assert.equal(parseModelOutput(bad, TODAY), null, JSON.stringify(bad));
  const extra = parseModelOutput({ intent: 'cancel', yes: true, phone: '+989121112233', ordinal: 0 }, TODAY);
  assert.deepEqual(extra, { intent: 'cancel' }, 'yes / phone / choice are never taken from the model');
});

test('ai: the OpenAI-compatible adapter sends the key only in the header and maps errors', async () => {
  let seen;
  const fetchImpl = async (url, o) => { seen = { url, o, body: JSON.parse(o.body) }; return { status: 200, json: async () => ({ choices: [{ message: { content: '{"intent":"hours"}' } }], usage: { prompt_tokens: 100, completion_tokens: 20 } }) }; };
  const p = makeOpenAiCompatible({ baseUrl: 'https://llm.example/v1/', apiKey: 'sk-secret', model: 'm1', fetchImpl, priceInPerMTok: 1_000_000, priceOutPerMTok: 2_000_000 });
  const r = await p.complete({ system: 'S', user: 'U', maxTokens: 50 });
  assert.equal(seen.url, 'https://llm.example/v1/chat/completions');
  assert.equal(seen.o.headers.authorization, 'Bearer sk-secret');
  assert.ok(!seen.o.body.includes('sk-secret'));
  assert.deepEqual([seen.body.model, seen.body.temperature, seen.body.response_format.type, seen.body.messages[1].content], ['m1', 0, 'json_object', 'U']);
  assert.deepEqual([r.ok, r.content, r.inputTokens, r.outputTokens, r.costMicros], [true, '{"intent":"hours"}', 100, 20, 140]);
  const e1 = makeOpenAiCompatible({ baseUrl: 'https://x/v1', model: 'm', fetchImpl: async () => ({ status: 429, json: async () => ({}) }) });
  assert.deepEqual(await e1.complete({ system: '', user: '', maxTokens: 1 }), { ok: false, error: 'http_429' });
  const e2 = makeOpenAiCompatible({ baseUrl: 'https://x/v1', model: 'm', fetchImpl: async () => { throw new TypeError('fetch failed'); } });
  assert.deepEqual(await e2.complete({ system: '', user: '', maxTokens: 1 }), { ok: false, error: 'network_error' });
});

test('ai: off unless AI_ASSISTANT=1 with a full provider config', () => {
  const warn = console.warn; console.warn = () => {};
  try {
    assert.equal(aiProviderFromEnv({}), null);
    assert.equal(aiProviderFromEnv({ AI_ASSISTANT: '1', AI_PROVIDER: 'openai-compatible', AI_MODEL: 'm' }), null);
    assert.equal(aiProviderFromEnv({ AI_PROVIDER: 'openai-compatible', AI_BASE_URL: 'https://x', AI_MODEL: 'm' }), null);
    assert.equal(aiProviderFromEnv({ AI_ASSISTANT: '1', AI_PROVIDER: 'openai-compatible', AI_BASE_URL: 'https://x', AI_MODEL: 'm' }).model, 'm');
  } finally { console.warn = warn; }
});

test('ai: daily cap per business; errors and budget stops are logged without message text', async () => {
  const db = openDb(); const bid = seedSalon(db);
  const p = fakeProvider({ intent: 'hours' });
  const ai = makeAiGateway({ db, provider: p, dailyCalls: 2, now: () => NOW });
  assert.deepEqual(await ai.understand('یه سوال دارم دربارهٔ ساعتا', { today: TODAY, businessId: bid }), { intent: 'hours' });
  await ai.understand('دوباره', { today: TODAY, businessId: bid });
  assert.equal(await ai.understand('سومی', { today: TODAY, businessId: bid }), null);
  assert.equal(p.calls.length, 2);
  assert.deepEqual({ ...db.prepare('SELECT calls, tokens, cost_micros FROM ai_usage WHERE bucket=?').get(`b${bid}`) }, { calls: 2, tokens: 100, cost_micros: 14 });
  const ev = db.prepare("SELECT outcome, detail, cost_micros FROM agent_events WHERE tool='ai_understand' ORDER BY id").all();
  assert.deepEqual(ev.map(e => e.outcome), ['ok', 'ok', 'denied']);
  assert.ok(!ev.some(e => (e.detail || '').includes('ساعت')), 'no message text in the log');
  const down = makeAiGateway({ db, provider: fakeProvider(null, { ok: false }), now: () => NOW });
  assert.equal(await down.understand('x', { today: TODAY }), null);
  assert.equal(await makeAiGateway({ db, provider: null }).understand('x', { today: TODAY }), null);
});

async function bootAssistant(provider) {
  const db = openDb(); seedSalon(db);
  const app = createApp({ db, now: () => NOW, aiProvider: provider });
  await new Promise(r => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  let conv;
  const say = async text => {
    const r = await fetch(base + '/api/assistant/message', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ conversationId: conv, text }) });
    const d = await r.json(); assert.equal(r.status, 200, JSON.stringify(d)); conv = d.conversationId; return d.reply;
  };
  return { db, say, close: () => app.server.close() };
}

test('ai in the assistant: asked only when the rules understand nothing; it can never confirm a booking', async () => {
  const p = fakeProvider({ intent: 'book', date: '2026-12-05', earliest: true, yes: true });
  const s = await bootAssistant(p);
  try {
    await s.say('سلام'); // the rules understand a greeting: no model call
    assert.equal(p.calls.length, 0);
    const reply = await s.say('یه چیزی برای شنبه می‌خواستم ولی نمی‌دونم چی');
    assert.equal(p.calls.length, 1);
    assert.ok(!p.calls[0].system.includes('یه چیزی'), 'the message goes as user content, not into the instructions');
    assert.equal(p.calls[0].user, 'یه چیزی برای شنبه می‌خواستم ولی نمی‌دونم چی');
    assert.ok(Array.isArray(reply) || typeof reply === 'object');
    assert.equal(s.db.prepare('SELECT COUNT(*) n FROM bookings').get().n, 0, 'nothing booked by the model');
    assert.equal(s.db.prepare('SELECT COUNT(*) n FROM assistant_confirmations WHERE used_ms IS NOT NULL').get().n, 0);
    const ev = s.db.prepare("SELECT detail FROM assistant_events WHERE action='understand' ORDER BY id DESC LIMIT 1").get();
    assert.equal(JSON.parse(ev.detail).via, 'ai');
  } finally { s.close(); }
});

test('ai in the assistant: a failing provider falls back to the rules without an error', async () => {
  const p = fakeProvider(null, { ok: false });
  const s = await bootAssistant(p);
  try {
    const reply = await s.say('یه چیزی می‌خواستم ولی نمی‌دونم چی');
    assert.equal(p.calls.length, 1);
    assert.ok(reply);
  } finally { s.close(); }
});
