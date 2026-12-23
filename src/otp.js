// One-time SMS codes: phone verification before a public booking, and panel login without a password.
// Codes are never stored in plain text (HMAC with a per-process pepper), expire quickly, allow few tries,
// and are rate limited per phone. Request and verify answers do not reveal whether a panel account exists.
import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { AppError, bad } from './errors.js';
import { normalizePhone } from './phone.js';
import { latinDigits } from './text.js';
import { createSession, sha } from './auth.js';

export const OTP_LEN = 5;
export const OTP_TTL_MS = 2 * 60_000;
export const OTP_MAX_TRIES = 5;
export const OTP_RESEND_MS = 60_000;
export const OTP_PER_HOUR = 5;
export const PROOF_TTL_MS = 15 * 60_000;
export const PURPOSES = ['booking', 'panel_login'];

// Restarting the server invalidates codes in flight (they live 2 minutes); that is acceptable.
const PEPPER = process.env.OTP_PEPPER || randomBytes(32).toString('hex');
const hashCode = (phone, purpose, code) => createHmac('sha256', PEPPER).update(`${phone}|${purpose}|${code}`).digest();

export function otpText(code, baseUrl = '') {
  const lines = ['نوبت‌یار', `کد تأیید شما: ${code}`, 'این کد را به هیچ‌کس ندهید.'];
  // Origin-bound line lets Android Chrome fill the code automatically (WebOTP); only meaningful on https.
  try { const u = new URL(baseUrl); if (u.protocol === 'https:') lines.push('', `@${u.host} #${code}`); } catch { /* no base url */ }
  return lines.join('\n');
}

function phoneOf(input) {
  const p = normalizePhone(latinDigits(input ?? ''));
  if (!p) throw bad('bad_phone', 'Invalid phone number');
  return p;
}

/**
 * Creates and sends a code. `sms` is the SMS adapter: sendOtp({to, code}) if it has one, else send({to, body}).
 * For panel_login an unknown phone gets the same answer and the same limits, but no SMS is sent.
 */
export async function requestOtp(db, sms, input, { now = Date.now(), baseUrl = '' } = {}) {
  const purpose = PURPOSES.includes(input?.purpose) ? input.purpose : null;
  if (!purpose) throw bad('bad_purpose', 'Unknown OTP purpose');
  const phone = phoneOf(input.phone);
  const last = db.prepare('SELECT created_ms FROM otp_codes WHERE phone=? AND purpose=? ORDER BY created_ms DESC LIMIT 1').get(phone, purpose);
  if (last && now - last.created_ms < OTP_RESEND_MS) {
    throw new AppError(429, 'otp_cooldown', 'Wait before requesting another code', { retryAfterSec: Math.ceil((OTP_RESEND_MS - (now - last.created_ms)) / 1000) });
  }
  const { n } = db.prepare('SELECT COUNT(*) n FROM otp_codes WHERE phone=? AND created_ms>?').get(phone, now - 3_600_000);
  if (n >= OTP_PER_HOUR) throw new AppError(429, 'too_many_attempts', 'Too many codes requested for this number; try again later');

  const deliver = purpose === 'booking' || !!db.prepare('SELECT 1 FROM users WHERE phone=? AND active=1').get(phone);
  const code = String(randomInt(10 ** (OTP_LEN - 1), 10 ** OTP_LEN));
  db.prepare('UPDATE otp_codes SET used_ms=? WHERE phone=? AND purpose=? AND used_ms IS NULL').run(now, phone, purpose);
  const id = Number(db.prepare('INSERT INTO otp_codes(phone,purpose,code_hash,created_ms,expires_ms,sent) VALUES(?,?,?,?,?,?)')
    .run(phone, purpose, hashCode(phone, purpose, code).toString('hex'), now, now + OTP_TTL_MS, deliver ? 1 : 0).lastInsertRowid);
  if (deliver) {
    let r;
    const body = otpText(code, baseUrl);
    try { r = sms.sendOtp ? await sms.sendOtp({ to: phone, code, body }) : await sms.send({ to: phone, body }); }
    catch (e) { r = { ok: false, error: e.message }; }
    // Audit row without the code itself.
    db.prepare('INSERT INTO notifications(business_id,booking_id,channel,to_addr,body,status,created_ms) VALUES(NULL,NULL,?,?,?,?,?)')
      .run('sms', phone, `[otp:${purpose}]`, r.ok ? 'sent' : 'failed', now);
    if (!r.ok) {
      // Nothing reached the phone: drop the code so a retry is not blocked by the resend cooldown.
      db.prepare('DELETE FROM otp_codes WHERE id=?').run(id);
      if (r.error) console.error('[otp] SMS failed:', r.error);
      throw new AppError(502, 'sms_failed', 'Could not send the SMS');
    }
  }
  // Development honesty: say when the SMS setup (dry-run or SMS_ALLOWLIST) keeps the code in the server log.
  // Depends only on the adapter and the number, never on whether a panel account exists. Live without allowlist: never set.
  const devNotSent = sms.wouldSend ? !sms.wouldSend(phone) : false;
  return { ok: true, length: OTP_LEN, ttlSec: OTP_TTL_MS / 1000, resendSec: OTP_RESEND_MS / 1000, ...(devNotSent ? { devNotSent: true } : {}) };
}

/** Checks a code; on success the code is spent and the normalized phone is returned. */
export function verifyOtp(db, input, now = Date.now()) {
  const purpose = PURPOSES.includes(input?.purpose) ? input.purpose : null;
  if (!purpose) throw bad('bad_purpose', 'Unknown OTP purpose');
  const phone = phoneOf(input.phone);
  const code = latinDigits(input.code ?? '').replace(/\D/g, '');
  // The try counter must be committed even when the code is wrong, so the outcome is decided inside and thrown after COMMIT.
  let outcome;
  db.exec('BEGIN IMMEDIATE');
  try {
    const row = db.prepare('SELECT * FROM otp_codes WHERE phone=? AND purpose=? AND used_ms IS NULL AND expires_ms>? ORDER BY created_ms DESC LIMIT 1').get(phone, purpose, now);
    if (!row) outcome = new AppError(400, 'otp_expired', 'No valid code; request a new one');
    else {
      const tries = row.tries + 1;
      const want = Buffer.from(row.code_hash, 'hex'), got = hashCode(phone, purpose, code);
      const match = code.length === OTP_LEN && row.sent === 1 && timingSafeEqual(want, got);
      const spent = match || tries >= OTP_MAX_TRIES;
      db.prepare('UPDATE otp_codes SET tries=?, used_ms=? WHERE id=?').run(tries, spent ? now : null, row.id);
      if (!match) outcome = tries >= OTP_MAX_TRIES ? new AppError(429, 'otp_locked', 'Too many wrong codes; request a new one')
        : new AppError(400, 'otp_invalid', 'Wrong code', { triesLeft: OTP_MAX_TRIES - tries });
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  if (outcome) throw outcome;
  return phone;
}

/** Booking: a verified phone gets a proof token, valid for a short time and only for that phone. */
export function issuePhoneProof(db, phone, now = Date.now()) {
  const token = randomBytes(32).toString('hex');
  db.prepare('DELETE FROM phone_proofs WHERE expires_ms<?').run(now);
  db.prepare('INSERT INTO phone_proofs(phone,token_hash,expires_ms) VALUES(?,?,?)').run(phone, sha(token), now + PROOF_TTL_MS);
  return { proof: token, expiresInSec: PROOF_TTL_MS / 1000 };
}
export function checkPhoneProof(db, proof, phoneInput, now = Date.now()) {
  const phone = normalizePhone(latinDigits(phoneInput ?? ''));
  const ok = phone && typeof proof === 'string' && /^[a-f0-9]{64}$/.test(proof)
    && db.prepare('SELECT 1 FROM phone_proofs WHERE token_hash=? AND phone=? AND expires_ms>?').get(sha(proof), phone, now);
  if (!ok) throw new AppError(403, 'phone_unverified', 'Verify the phone number with the SMS code first');
}

/**
 * A proof may place only a few bookings (it stays valid for reading, cancelling and rescheduling). Claims one use
 * atomically before the booking is made; the returned release() gives it back if the booking then fails.
 */
export const MAX_BOOKINGS_PER_PROOF = 3;
export function claimProofForBooking(db, proof, phoneInput, now = Date.now(), max = MAX_BOOKINGS_PER_PROOF) {
  const phone = normalizePhone(latinDigits(phoneInput ?? ''));
  const hash = typeof proof === 'string' ? sha(proof) : '';
  const r = db.prepare('UPDATE phone_proofs SET bookings=bookings+1 WHERE token_hash=? AND phone=? AND expires_ms>? AND bookings<?').run(hash, phone, now, max);
  if (r.changes !== 1) throw new AppError(429, 'proof_used_up', 'Too many bookings with one verification; verify the phone again');
  return () => db.prepare('UPDATE phone_proofs SET bookings=bookings-1 WHERE token_hash=? AND bookings>0').run(hash);
}

/** Panel login with an SMS code instead of a password. Wrong phone and wrong code look the same. */
export function otpLogin(db, input, now = Date.now()) {
  let phone;
  try { phone = verifyOtp(db, { ...input, purpose: 'panel_login' }, now); }
  catch (e) { if (e.code === 'bad_phone') throw new AppError(400, 'otp_invalid', 'Wrong code'); throw e; }
  const u = db.prepare('SELECT * FROM users WHERE phone=? AND active=1').get(phone);
  if (!u) throw new AppError(400, 'otp_invalid', 'Wrong code');
  return createSession(db, u, now);
}
