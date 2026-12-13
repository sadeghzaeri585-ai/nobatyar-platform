// Sends ONE test SMS and prints exactly what Kavenegar answered (never prints the key).
import { makeKavenegarAdapter } from './channels/kavenegar.js';
import { normalizePhone } from './phone.js';
const key = process.env.KAVENEGAR_API_KEY;
if (!key) { console.log('KAVENEGAR_API_KEY is not set. Did you create sms-settings.bat (not .example) and put the key in it?'); process.exit(1); }
const to = normalizePhone(process.argv[2] || '');
if (!to) { console.log('Phone number is invalid. Example: 09121234567'); process.exit(1); }
console.log(`Key found (${key.length} characters), sender line: ${process.env.KAVENEGAR_SENDER || '(none - default line)'}`);
const r = await makeKavenegarAdapter({ apiKey: key, sender: process.env.KAVENEGAR_SENDER }).send({ to, body: 'تست پیامک نوبت‌یار' }).catch(e => ({ ok: false, error: 'network error: ' + e.message }));
console.log(r.ok ? `OK: Kavenegar accepted the message (id ${r.id}). If it does not arrive, check the number/line in the Kavenegar panel.` : `FAILED: ${r.error}`);
