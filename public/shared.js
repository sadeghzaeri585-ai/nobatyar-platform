// Tiny helpers shared by the pages. All user-provided text goes through textContent (no innerHTML => no XSS).
export const $ = (s, r = document) => r.querySelector(s);
export function h(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v; else if (k.startsWith('on')) e[k] = v; else if (v === true) e.setAttribute(k, ''); else if (v !== false && v != null) e.setAttribute(k, v);
  }
  for (const c of kids.flat()) if (c != null && c !== false) e.append(c.nodeType ? c : document.createTextNode(c));
  return e;
}
export const fa = n => Number(n).toLocaleString('fa-IR');
export const toman = n => fa(Math.round(n)) + ' تومان';
export const faDigits = s => String(s).replace(/\d/g, d => '۰۱۲۳۴۵۶۷۸۹'[d]);
export const latinDigits = s => String(s ?? '').replace(/[۰-۹]/g, d => '۰۱۲۳۴۵۶۷۸۹'.indexOf(d)).replace(/[٠-٩]/g, d => '٠١٢٣٤٥٦٧٨٩'.indexOf(d));
const jf = new Intl.DateTimeFormat('fa-IR-u-ca-persian', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
export const jalali = ymd => jf.format(new Date(ymd + 'T00:00:00Z'));
export const jalaliShort = ymd => new Intl.DateTimeFormat('fa-IR-u-ca-persian', { weekday: 'short', day: 'numeric', month: 'numeric', timeZone: 'UTC' }).format(new Date(ymd + 'T00:00:00Z'));
export const todayIn = tz => new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date());
export const addDays = (ymd, n) => new Date(Date.parse(ymd + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
export const timeIn = (iso, tz) => faDigits(new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(iso)));
export async function api(path, { method = 'GET', body, token, headers = {} } = {}) {
  const r = await fetch(path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}), ...headers }, body: body && JSON.stringify(body) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) { const { error, message, ...details } = data; const e = Object.assign(new Error(message || 'خطا'), details); e.code = error; e.status = r.status; throw e; }
  return data;
}
/** Text after an OTP request. devNotSent = development setup (dry-run or SMS_ALLOWLIST): no SMS left, the code is in the server log. */
export const otpSentNote = (r, phone) => r.devNotSent
  ? `حالت آزمایشی: پیامکی به ${faDigits(phone)} ارسال نشد (این شماره در فهرست مجاز پیامک نیست). کد ${fa(r.length)} رقمی در لاگ سرور چاپ شده و ${fa(Math.round(r.ttlSec / 60))} دقیقه معتبر است.`
  : `کد ${fa(r.length)} رقمی به ${faDigits(phone)} پیامک شد؛ تا ${fa(Math.round(r.ttlSec / 60))} دقیقه معتبر است.`;
/** Five stars as one image for screen readers ("۴ از ۵ ستاره"). */
export const stars = (n, cls = '') => h('span', { class: 'stars ' + cls, role: 'img', 'aria-label': `${fa(n)} از ۵ ستاره` }, ...[1, 2, 3, 4, 5].map(i => h('i', { class: i <= Math.round(n) ? 'on' : '' }, '★')));
const WORDS = ['', 'بد', 'ضعیف', 'معمولی', 'خوب', 'عالی'];
/** Native radio group styled as stars: arrow keys, screen readers and forms work as usual. */
export function starInput(name, value = 0) {
  const word = h('span', { class: 'word', 'aria-hidden': 'true' }, WORDS[value] || ''), s = h('span', { class: 's' });
  for (let i = 5; i >= 1; i--) {
    const inp = h('input', { type: 'radio', name, id: `${name}-${i}`, value: String(i), checked: i === value });
    inp.onchange = () => { word.textContent = WORDS[i]; };
    s.append(inp, h('label', { for: `${name}-${i}`, title: WORDS[i] }, '★', h('span', { class: 'vh' }, `${fa(i)} ستاره، ${WORDS[i]}`)));
  }
  return h('fieldset', { class: 'star-in' }, h('legend', {}, 'امتیاز شما'), s, word);
}
export const avg1 = a => Number(a).toLocaleString('fa-IR', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
export const jdate = ms => new Intl.DateTimeFormat('fa-IR-u-ca-persian', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Tehran' }).format(new Date(ms));
export const REPORT_REASONS = [['spam', 'تبلیغ یا هرزنامه'], ['offensive', 'توهین‌آمیز'], ['fake', 'جعلی یا غیرواقعی'], ['personal_info', 'اطلاعات شخصی'], ['conflict', 'تعارض منافع'], ['other', 'سایر']];
export const ERR = { already_reviewed: 'برای این نوبت قبلاً نظر ثبت شده است.', not_eligible: 'برای این نوبت امکان ثبت نظر نیست.', edit_window_closed: 'مهلت ویرایش این نظر تمام شده است.', bad_review: 'امتیاز یا متن نظر معتبر نیست.', has_review: 'مشتری برای این نوبت نظر ثبت کرده؛ وضعیت آن دیگر تغییر نمی‌کند.', not_published: 'فقط به نظرهای منتشرشده می‌توان پاسخ داد.', review_not_found: 'این نظر پیدا نشد.', bad_transition: 'این اقدام برای وضعیت فعلی نظر ممکن نیست.', slot_taken: 'این ساعت دیگر خالی نیست؛ لطفاً ساعت دیگری انتخاب کنید.', idempotency_in_progress: 'درخواست قبلی شما هنوز در حال انجام است؛ چند ثانیه صبر کنید.', idempotency_key_reused: 'این درخواست با درخواست قبلی فرق دارد؛ صفحه را دوباره باز کنید.', bad_idempotency_key: 'درخواست معتبر نیست.', booking_not_cancelled: 'اول نوبت را لغو کنید، بعد بیعانه را برگردانید.', not_refundable: 'برای این نوبت بیعانهٔ پرداخت‌شده‌ای نیست.', refund_exists: 'بیعانهٔ این نوبت قبلاً برگشت داده شده یا در حال برگشت است.', refund_failed: 'درگاه بازپرداخت را نپذیرفت؛ دوباره امتحان کنید یا از پنل درگاه برگردانید.', refund_not_found: 'این بازپرداخت پیدا نشد.', approval_not_found: 'این درخواست تأیید پیدا نشد.', approval_not_pending: 'این درخواست قبلاً بررسی شده یا منقضی شده است.', unknown_action: 'این اقدام قابل درخواست نیست.', bad_args: 'اطلاعات درخواست کامل نیست.', bad_decision: 'تصمیم معتبر نیست.', owner_only: 'این بخش فقط برای مدیر مجموعه است.', bad_key_name: 'برای کلید یک نام بنویسید.', bad_scopes: 'حداقل یک دسترسی انتخاب کنید.', too_many_keys: 'حداکثر ۲۰ کلید فعال؛ اول یک کلید قدیمی را باطل کنید.', key_not_found: 'این کلید پیدا نشد.', bad_api_key: 'کلید API معتبر نیست.', missing_scope: 'این کلید دسترسی لازم را ندارد.', unknown_tool: 'این ابزار وجود ندارد.', bad_input: 'ورودی ابزار معتبر نیست.', bad_phone: 'شمارهٔ موبایل درست نیست (مثال: ۰۹۱۲۱۲۳۴۵۶۷).', bad_name: 'نام را وارد کنید.', too_soon: 'این ساعت خیلی نزدیک است.', too_late_to_cancel: 'مهلت لغو گذشته؛ لطفاً با مجموعه تماس بگیرید.', too_late_to_change: 'مهلت تغییر گذشته؛ لطفاً با مجموعه تماس بگیرید.', bad_token: 'لینک معتبر نیست.', bad_credentials: 'شماره یا رمز اشتباه است.', too_many_attempts: 'تلاش‌های ناموفق زیاد بود؛ چند دقیقه بعد دوباره امتحان کنید.', unauthenticated: 'نشست شما تمام شد؛ دوباره وارد شوید.',
  otp_cooldown: 'کمی صبر کنید و بعد دوباره کد بخواهید.', otp_invalid: 'کد اشتباه است.', otp_expired: 'کد منقضی شده یا استفاده شده؛ دوباره کد بخواهید.', otp_locked: 'کد چند بار اشتباه وارد شد؛ کد تازه بخواهید.',
  phone_unverified: 'اول شمارهٔ موبایل را با کد پیامکی تأیید کنید.', sms_failed: 'ارسال پیامک ممکن نشد؛ کمی بعد دوباره امتحان کنید.' };
export const errText = e => ERR[e.code] || e.message || 'خطا';
/** Random Idempotency-Key for a write that may be retried (double click, flaky network). Works outside secure contexts too. */
export const newRequestKey = () => (globalThis.crypto?.randomUUID?.() || (Date.now().toString(36) + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2)));
