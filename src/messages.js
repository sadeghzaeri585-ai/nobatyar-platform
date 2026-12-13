import { utcMsToLocal } from './time.js';
const fa = s => String(s).replace(/\d/g, d => '۰۱۲۳۴۵۶۷۸۹'[d]);
const jalali = (date) => new Intl.DateTimeFormat('fa-IR-u-ca-persian', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long', timeZone: 'UTC' }).format(new Date(date + 'T00:00:00Z'));
export function describe(b, business) {
  const l = utcMsToLocal(b.start_ms, business.timezone);
  return { day: jalali(l.date), time: fa(l.time) };
}
export function confirmationText(b, business, link) {
  const d = describe(b, business);
  return `${business.name}\nنوبت شما ثبت شد ✅\nخدمت: ${b.service_name}\n${d.day} ساعت ${d.time}\nلغو یا تغییر: ${link}`;
}
export function reminderText(b, business, kind, link) {
  const d = describe(b, business);
  const when = kind === '24h' ? 'فردا' : 'امروز، چند ساعت دیگر';
  return `${business.name}\nیادآوری: نوبت ${when} — ${b.service_name}\n${d.day} ساعت ${d.time}\nلغو یا تغییر: ${link}`;
}
export function cancelText(b, business) { return `${business.name}\nنوبت شما (${b.service_name}) لغو شد.`; }
export function reviewRequestText(b, business, link) {
  return `${business.name}\nممنون که به ما سر زدید. تجربه‌تان از «${b.service_name}» چطور بود؟\nثبت امتیاز کمتر از یک دقیقه طول می‌کشد: ${link}`;
}
