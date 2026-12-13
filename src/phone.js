// Normalises phone numbers to E.164. Accepts Persian/Arabic digits, 09xxxxxxxxx, 00.., +..
const MAP = { '۰': 0, '۱': 1, '۲': 2, '۳': 3, '۴': 4, '۵': 5, '۶': 6, '۷': 7, '۸': 8, '۹': 9, '٠': 0, '١': 1, '٢': 2, '٣': 3, '٤': 4, '٥': 5, '٦': 6, '٧': 7, '٨': 8, '٩': 9 };
export function normalizePhone(input, defaultCountry = '98') {
  if (typeof input !== 'string') return null;
  let s = [...input].map(c => (c in MAP ? String(MAP[c]) : c)).join('').replace(/[\s\-().]/g, '');
  if (s.startsWith('00')) s = '+' + s.slice(2);
  else if (!s.startsWith('+')) {
    if (defaultCountry === '98' && /^09\d{9}$/.test(s)) s = '+98' + s.slice(1);
    else if (s.startsWith('0')) s = '+' + defaultCountry + s.slice(1);
    else s = '+' + s;
  }
  if (!/^\+\d{8,15}$/.test(s)) return null;
  if (s.startsWith('+98') && !/^\+989\d{9}$/.test(s)) return null; // Iranian numbers here must be mobiles
  return s;
}
