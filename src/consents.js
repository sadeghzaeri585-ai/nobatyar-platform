// Customer consent for messages (Phase 1 step 2, N10). Three kinds of message:
//   transactional – confirmation of the customer's own booking, its cancellation, OTP codes: always sent (not governed here)
//   service       – reminders and "how was it?" review requests: allowed by default, the customer can stop them
//   marketing     – campaigns: only with explicit consent ("granted"); nothing is assumed
// customer_consents is append-only (the full history stays); the latest row per business, customer and purpose wins.
import { faNorm } from './text.js';

export const PURPOSES = ['service', 'marketing'];

const STOP = new Set(['stop', 'unsubscribe', 'لغو11', 'توقف', 'لغوپیامک', 'توقفپیامک']);
const START = new Set(['start', 'شروعپیامک']);
/**
 * A whole message that is exactly an opt-out or opt-in word: 'stop' | 'start' | null. A word inside a sentence never
 * counts ("نوبتم را لغو کن" cancels a booking, it is not an opt-out), and plain «لغو» or «شروع» are left to the assistant.
 */
export function parseConsentCommand(text) {
  const t = faNorm(String(text ?? '')).toLowerCase().replace(/[\s‌.!؟?]/g, '');
  if (STOP.has(t)) return 'stop';
  if (START.has(t)) return 'start';
  return null;
}

/** The latest recorded status: 'granted' | 'withdrawn' | null (never recorded). */
export function consentStatus(db, businessId, customerId, purpose) {
  return db.prepare('SELECT status FROM customer_consents WHERE business_id=? AND customer_id=? AND purpose=? ORDER BY id DESC LIMIT 1')
    .get(businessId, customerId, purpose)?.status ?? null;
}
/** May this business send a message of this purpose to this customer? Service: unless withdrawn. Marketing: only if granted. */
export function mayMessage(db, businessId, customerId, purpose) {
  if (!PURPOSES.includes(purpose)) throw new Error('unknown purpose ' + purpose);
  const s = consentStatus(db, businessId, customerId, purpose);
  return purpose === 'marketing' ? s === 'granted' : s !== 'withdrawn';
}

/** Records a status for one customer of one business; writes nothing when it is already the current status. */
export function setConsent(db, { businessId, customerId, purpose, status, source, now }) {
  if (!PURPOSES.includes(purpose) || !['granted', 'withdrawn'].includes(status)) throw new Error('bad consent');
  if (consentStatus(db, businessId, customerId, purpose) === status) return false;
  db.prepare('INSERT INTO customer_consents(business_id,customer_id,purpose,status,source,created_ms) VALUES(?,?,?,?,?,?)')
    .run(businessId, customerId, purpose, status, String(source).slice(0, 60), now);
  return true;
}

/** The customer's choices for one business, as shown to them and to the owner. */
export function preferences(db, businessId, customerId) {
  return { service: mayMessage(db, businessId, customerId, 'service'), marketing: mayMessage(db, businessId, customerId, 'marketing') };
}

/**
 * A STOP/START from a verified phone, applied to every business where that phone is a customer.
 * stop: withdraws service and marketing. start: allows service messages again (marketing still needs its own consent).
 * Returns { customers, changed }: how many businesses know this phone, and in how many the status changed.
 */
export function applyConsentCommand(db, { phone, command, source, now }) {
  const rows = db.prepare('SELECT id, business_id FROM customers WHERE phone=?').all(phone);
  let changed = 0;
  for (const r of rows) {
    let any = false;
    if (command === 'stop') for (const p of PURPOSES) any = setConsent(db, { businessId: r.business_id, customerId: r.id, purpose: p, status: 'withdrawn', source, now }) || any;
    else if (command === 'start') any = setConsent(db, { businessId: r.business_id, customerId: r.id, purpose: 'service', status: 'granted', source, now });
    if (any) changed++;
  }
  return { customers: rows.length, changed };
}
