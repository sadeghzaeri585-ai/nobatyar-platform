// Persian text normalization for search and content checks.
// Arabic letter variants become their Persian form, diacritics and tatweel are dropped,
// digits become ASCII, and spaces/ZWNJ are removed so "کوتاهی مو", "كوتاهي‌مو" and "کوتاهیمو" all compare equal.
const FA_DIGITS = '۰۱۲۳۴۵۶۷۸۹', AR_DIGITS = '٠١٢٣٤٥٦٧٨٩';

export const latinDigits = s => String(s ?? '').replace(/[۰-۹]/g, d => FA_DIGITS.indexOf(d)).replace(/[٠-٩]/g, d => AR_DIGITS.indexOf(d));

export function faNorm(s) {
  return latinDigits(s)
    .replace(/[يىئ]/g, 'ی').replace(/ك/g, 'ک').replace(/ة/g, 'ه').replace(/[أإٱ]/g, 'ا').replace(/ؤ/g, 'و')
    .replace(/[ً-ٰٟـ]/g, '')
    .replace(/[\s‌‍‎‏]+/g, '')
    .toLowerCase();
}
