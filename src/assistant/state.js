// Conversation state for the customer assistant, kept in SQLite so a restart does not lose a conversation (N9).
//
// Stored (table conversations): only what the conversation needs to go on — the current task without its free text,
// the last list of options offered, the salon in focus, whether a confirm card is open. The row is keyed by a hash of
// the conversation id. This does not make the id a secret in the database: assistant_events and assistant_confirmations
// still hold it in plain form.
// Never stored: message text, the phone number, the phone proof (a bearer secret), the customer's name or location.
// Those stay in this process's memory only; after a restart the customer verifies the phone again and the flow goes on.
import { randomBytes } from 'node:crypto';
import { sha } from '../auth.js';

const ID = /^[a-f0-9]{32}$/;
const PRIVATE = ['phone', 'proof', 'proofUntil', 'name', 'location'];
const STORED = ['task', 'list', 'slug', 'infoKind', 'awaitingConfirm'];

export const freshConversation = () => ({ id: randomBytes(16).toString('hex'), task: null, list: null, slug: null, infoKind: null,
  phone: null, proof: null, proofUntil: 0, name: null, location: null, awaitingConfirm: false });

/** Nothing worth remembering: no task, no open list, no focus, nothing private. Such a conversation is not written. */
const isEmpty = c => !c.task && !c.list && !c.slug && !c.infoKind && !c.awaitingConfirm && PRIVATE.every(k => !c[k]);

export function makeConversationStore(db, { now = () => Date.now(), ttlMs = 30 * 60_000, maxPrivate = 5000 } = {}) {
  const priv = new Map(); // conversation id -> private fields + the task's free text; Map order = least recently used first
  const locks = new Map(); // conversation id -> tail of its request chain

  function load(id) {
    if (typeof id !== 'string' || !ID.test(id)) return freshConversation();
    const t = now();
    const row = db.prepare('SELECT state FROM conversations WHERE id=? AND expires_ms>?').get(sha(id), t);
    const p = priv.get(id);
    if (!row && !p) return freshConversation();
    const c = { ...freshConversation(), id };
    if (row) {
      let s = {};
      try { s = JSON.parse(row.state); } catch { /* unreadable row: start over */ }
      for (const k of STORED) if (s[k] !== undefined) c[k] = s[k];
    }
    if (p && t - p.at <= ttlMs) {
      for (const k of PRIVATE) c[k] = p[k];
      if (c.task) c.task.text = p.taskText || '';
    } else if (c.task) c.task.text = '';
    return c;
  }

  function save(c) {
    const t = now();
    const taskText = c.task?.text || '';
    const p = { at: t, taskText };
    for (const k of PRIVATE) p[k] = c[k];
    priv.delete(c.id); priv.set(c.id, p);
    while (priv.size > maxPrivate) priv.delete(priv.keys().next().value);
    if (isEmpty(c)) { db.prepare('DELETE FROM conversations WHERE id=?').run(sha(c.id)); return; }
    const s = {};
    for (const k of STORED) s[k] = c[k];
    if (s.task) s.task = { ...s.task, text: '' }; // the customer's words are never written
    db.prepare(`INSERT INTO conversations(id,state,created_ms,updated_ms,expires_ms) VALUES(?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET state=excluded.state, updated_ms=excluded.updated_ms, expires_ms=excluded.expires_ms`)
      .run(sha(c.id), JSON.stringify(s), t, t, t + ttlMs);
  }

  /** Runs fn for one conversation at a time (two quick taps must not overwrite each other's state). */
  async function serialize(id, fn) {
    const key = typeof id === 'string' && ID.test(id) ? id : null;
    if (!key) return fn();
    const prev = locks.get(key) || Promise.resolve();
    let release;
    const mine = new Promise(r => { release = r; });
    const tail = prev.then(() => mine);
    locks.set(key, tail);
    await prev;
    try { return await fn(); }
    finally { release(); if (locks.get(key) === tail) locks.delete(key); }
  }

  /** Deletes expired conversations (and forgets their private part). Returns the number of rows deleted. */
  function prune(t = now()) {
    for (const [k, p] of priv) { if (t - p.at > ttlMs) priv.delete(k); else break; }
    return Number(db.prepare('DELETE FROM conversations WHERE expires_ms<=?').run(t).changes);
  }

  return { load, save, serialize, prune, ttlMs };
}
