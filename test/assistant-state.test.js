import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { seedSalon } from '../src/seed.js';
import { issuePhoneProof } from '../src/otp.js';
import { makeAssistant } from '../src/assistant/engine.js';
import { makeConversationStore } from '../src/assistant/state.js';

// Phase 1, step 1 (N9): the assistant's conversation state survives a restart, without storing private data.
const NOW = Date.parse('2026-12-02T05:00:00Z'); // Wednesday 08:30 in Tehran
const PHONE = '09121112233', E164 = '+989121112233';

function setup() {
  const db = openDb(); seedSalon(db);
  db.prepare("UPDATE businesses SET listed=1, lat=35.7575, lng=51.4098, city='تهران', address='خیابان نمونه'").run();
  let now = NOW;
  const placeBooking = async () => { throw new Error('not used in these tests'); };
  const boot = () => makeAssistant({ db, now: () => now, placeBooking }); // a new instance = a server restart
  return { db, boot, setNow: v => { now = v; }, rows: () => db.prepare('SELECT * FROM conversations').all() };
}
const cardOf = (reply, kind) => reply.find(r => r.kind === kind);

test('a conversation goes on after a restart: the offered list and the task are still there', async () => {
  const s = setup();
  const before = s.boot();
  const r1 = await before.handle({ text: 'فردا بعد از ساعت ۵ کوتاهی مو' });
  const slots = cardOf(r1.reply, 'slots');
  assert.ok(slots, 'times were offered');

  const after = s.boot(); // the process restarted: nothing in memory
  const r2 = await after.handle({ conversationId: r1.conversationId, action: { type: 'pick', list: slots.list, i: 0 } });
  assert.equal(r2.conversationId, r1.conversationId, 'same conversation');
  assert.ok(cardOf(r2.reply, 'verify'), 'the picked time leads on to phone verification, not to "this list is old"');
});

test('stored state holds no message text, phone, proof, name or raw conversation id', async () => {
  const s = setup();
  const a = s.boot();
  const r1 = await a.handle({ text: 'فردا بعد از ساعت ۵ کوتاهی مو لطفا سریع' });
  const slots = cardOf(r1.reply, 'slots');
  await a.handle({ conversationId: r1.conversationId, action: { type: 'pick', list: slots.list, i: 0 } });
  const { proof } = issuePhoneProof(s.db, E164, NOW);
  const r3 = await a.handle({ conversationId: r1.conversationId, action: { type: 'verified', phone: PHONE, proof, name: 'مریم احمدی' } });
  assert.ok(cardOf(r3.reply, 'confirm'), 'flow reached the confirm card');

  const rows = s.rows();
  assert.equal(rows.length, 1);
  const dump = JSON.stringify(rows);
  for (const secret of [proof, '1112233', 'مریم', 'لطفا', 'سریع', r1.conversationId]) assert.ok(!dump.includes(secret), `not stored: ${secret}`);
  assert.equal(JSON.parse(rows[0].state).task.text, '', "the customer's words are dropped");
});

test('after a restart the phone must be verified again (proof and phone live only in memory)', async () => {
  const s = setup();
  const a = s.boot();
  const r1 = await a.handle({ text: 'نوبت‌های من' });
  assert.ok(cardOf(r1.reply, 'verify'));
  const { proof } = issuePhoneProof(s.db, E164, NOW);
  const r2 = await a.handle({ conversationId: r1.conversationId, action: { type: 'verified', phone: PHONE, proof } });
  assert.ok(!cardOf(r2.reply, 'verify'), 'verified in the running process');

  const b = s.boot();
  const r3 = await b.handle({ conversationId: r1.conversationId, text: 'نوبت‌های من' });
  assert.ok(cardOf(r3.reply, 'verify'), 'a new process asks again');
});

test('a button on an old card never picks from a newer list, even after the state was emptied in between', async () => {
  const s = setup();
  // A second salon with the same services, so a search offers a choice of salons.
  const copy = (table, row, over) => {
    const { id, ...r } = { ...row, ...over }, k = Object.keys(r);
    return s.db.prepare(`INSERT INTO ${table}(${k}) VALUES(${k.map(() => '?')})`).run(...Object.values(r)).lastInsertRowid;
  };
  const first = s.db.prepare('SELECT * FROM businesses').get();
  const second = Number(copy('businesses', first, { slug: 'second', name: 'سالن دوم' }));
  for (const sv of s.db.prepare('SELECT * FROM services WHERE business_id=?').all(first.id)) copy('services', sv, { business_id: second });

  const a = s.boot();
  const r1 = await a.handle({ text: 'کوتاهی مو می‌خوام' }), oldList = cardOf(r1.reply, 'options').list;
  await a.handle({ conversationId: r1.conversationId, text: 'نه' });
  assert.equal(s.rows().length, 0, 'the declined search left nothing stored');
  const r3 = await a.handle({ conversationId: r1.conversationId, text: 'رنگ مو می‌خوام' }), newList = cardOf(r3.reply, 'options').list;
  assert.notEqual(newList, oldList);
  const r4 = await a.handle({ conversationId: r1.conversationId, action: { type: 'pick', list: oldList, i: 0 } });
  assert.match(r4.reply[0].text, /قدیمی/);
  assert.ok(!cardOf(r4.reply, 'slots'));
  const r5 = await a.handle({ conversationId: r1.conversationId, action: { type: 'pick', list: newList, i: 0 } });
  assert.doesNotMatch(r5.reply[0].text, /قدیمی/, 'the current card still works');
});

test('expired conversations are deleted and an old id starts a new conversation', async () => {
  const s = setup();
  const a = s.boot();
  const r1 = await a.handle({ text: 'فردا بعد از ساعت ۵ کوتاهی مو' });
  assert.equal(s.rows().length, 1);
  s.setNow(NOW + 29 * 60_000); assert.equal(a.prune(NOW + 29 * 60_000), 0, 'still alive inside 30 minutes');
  s.setNow(NOW + 31 * 60_000);
  assert.equal(a.prune(NOW + 31 * 60_000), 1);
  assert.equal(s.rows().length, 0);
  const r2 = await s.boot().handle({ conversationId: r1.conversationId, text: 'سلام' });
  assert.notEqual(r2.conversationId, r1.conversationId);
});

test('a conversation with nothing to remember is not written', async () => {
  const s = setup();
  const r = await s.boot().handle({});
  assert.ok(r.conversationId);
  assert.equal(s.rows().length, 0);
});

test('requests of one conversation run one at a time, in order', async () => {
  const db = openDb();
  const store = makeConversationStore(db, { now: () => NOW });
  const id = 'a'.repeat(32), seen = [];
  const slow = (tag, ms) => store.serialize(id, async () => { seen.push(tag + '>'); await new Promise(r => setTimeout(r, ms)); seen.push('<' + tag); });
  await Promise.all([slow('1', 30), slow('2', 0), slow('3', 10)]);
  assert.deepEqual(seen, ['1>', '<1', '2>', '<2', '3>', '<3']);
});

test('an unreadable or forged conversation id gets a fresh conversation', async () => {
  const s = setup();
  for (const id of ['x', 'Z'.repeat(32), 12, null]) {
    const r = await s.boot().handle({ conversationId: id });
    assert.match(r.conversationId, /^[a-f0-9]{32}$/);
  }
});
