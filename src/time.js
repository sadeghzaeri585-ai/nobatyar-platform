// Time helpers. All instants are stored as UTC ISO strings; each business has an IANA timezone.
export function tzOffsetMinutes(tz, utcMs) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
      .formatToParts(new Date(utcMs)).map(x => [x.type, x.value]));
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return Math.round((asUtc - Math.floor(utcMs / 1000) * 1000) / 60000);
}
/** Local wall-clock (date 'YYYY-MM-DD' + minutes since midnight) -> UTC ms. */
export function localToUtcMs(date, minutes, tz) {
  const [y, m, d] = date.split('-').map(Number);
  const naive = Date.UTC(y, m - 1, d, 0, minutes);
  let ms = naive - tzOffsetMinutes(tz, naive) * 60000;
  ms = naive - tzOffsetMinutes(tz, ms) * 60000;
  return ms;
}
export function weekdayOf(date) {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0 = Sunday
}
export function utcMsToLocal(ms, tz) {
  const off = tzOffsetMinutes(tz, ms);
  const d = new Date(ms + off * 60000);
  const pad = n => String(n).padStart(2, '0');
  return { date: `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`, time: `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}` };
}
export const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s + 'T00:00:00Z'));
