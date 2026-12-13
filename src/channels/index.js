// Channel adapters. Every adapter has: send({ to, body }) -> Promise<{ ok, id? }>.
// Optional wouldSend(to) -> false when a message to that number would not really leave (dry-run or not allowlisted).
// Real providers (SMS gateway, Bale/Eitaa/Telegram bots) plug in here later; until then "console"
// only records the message in the notifications table, so nothing is actually sent.
export function makeConsoleAdapter(name) {
  const a = { name, dryRun: true, wouldSend: () => false, async send({ to, body }) { return { ok: true, id: `${name}-dry-run` }; } };
  // Development only: with no real SMS provider the code is printed to the server log, never returned by the API.
  if (name === 'sms') a.sendOtp = async ({ to, code }) => { if (process.env.NODE_ENV !== 'test') console.log(`[otp dry-run] ${to} code ${code}`); return { ok: true, id: 'sms-dry-run' }; };
  return a;
}
/**
 * Testing guard: with an allowlist, only those numbers get real SMS; every other number is treated as dry-run.
 * Lets you switch on real sending against a database full of sample numbers.
 */
export function restrictTo(adapter, allow) {
  if (!allow.length) return adapter;
  const ok = to => allow.includes(to);
  const skip = to => { console.log(`[sms] not sent to ${to} (not in SMS_ALLOWLIST)`); return { ok: true, id: 'sms-skipped' }; };
  const wrapped = { ...adapter, send: m => (ok(m.to) ? adapter.send(m) : skip(m.to)), wouldSend: to => ok(to) && (adapter.wouldSend ? adapter.wouldSend(to) : true) };
  wrapped.sendOtp = m => {
    if (!ok(m.to)) { console.log(`[otp dry-run] ${m.to} code ${m.code} (not in SMS_ALLOWLIST)`); return { ok: true, id: 'sms-skipped' }; }
    return adapter.sendOtp ? adapter.sendOtp(m) : adapter.send({ to: m.to, body: m.body });
  };
  return wrapped;
}
export function whatsappLink(number, text) {
  const n = String(number || '').replace(/[^\d]/g, '');
  if (!n) return null;
  return `https://wa.me/${n}?text=${encodeURIComponent(text)}`;
}
export function defaultAdapters() {
  return { sms: makeConsoleAdapter('sms'), bale: makeConsoleAdapter('bale'), eitaa: makeConsoleAdapter('eitaa'), telegram: makeConsoleAdapter('telegram') };
}
