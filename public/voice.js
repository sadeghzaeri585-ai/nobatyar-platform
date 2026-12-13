// Speech → text with the browser's own recognition (Web Speech API). Used by the homepage search box.
// No audio reaches Nobatyar's server and nothing is recorded here: the browser's speech service returns text only.
// The one-time consent is shared with the assistant (same localStorage key and wording).
export const VOICE_OK = 'ny-voice-ok';
export const VOICE_CONSENT = 'صدای شما را سرویس تشخیص گفتار مرورگرتان به متن تبدیل می‌کند (در کروم، Google). نوبت‌یار صدا را دریافت یا ذخیره نمی‌کند و متن را در کادر می‌بینید.';
export const VOICE_ERR = {
  'not-allowed': 'اجازهٔ میکروفون داده نشد. از تنظیمات مرورگر اجازه بدهید یا بنویسید.',
  'service-not-allowed': 'مرورگر اجازهٔ تشخیص گفتار را نداد؛ لطفاً بنویسید.',
  network: 'سرویس تشخیص گفتار مرورگر در دسترس نیست (ممکن است از داخل ایران باز نشود). لطفاً بنویسید.',
  'no-speech': 'صدایی شنیده نشد؛ دوباره امتحان کنید.',
  'audio-capture': 'میکروفونی پیدا نشد.',
  'language-not-supported': 'مرورگر شما تشخیص گفتار این زبان را ندارد؛ لطفاً بنویسید.',
};
export const NO_VOICE = 'مرورگر شما تشخیص گفتار ندارد؛ لطفاً بنویسید.';
const Rec = () => window.SpeechRecognition || window.webkitSpeechRecognition;
export const voiceSupported = () => !!Rec();
export const voiceAllowed = () => localStorage.getItem(VOICE_OK) === '1';
export const allowVoice = () => localStorage.setItem(VOICE_OK, '1');

/**
 * Listens once. onText(text, final) gets the running transcript; onEnd(text) the final one ('' when nothing was heard);
 * onError(message) a Persian message. Returns {stop, abort}.
 */
export function listen({ lang = 'fa-IR', onStart, onText, onEnd, onError }) {
  const R = Rec();
  if (!R) { onError?.(NO_VOICE); return { stop() {}, abort() {} }; }
  const rec = new R();
  rec.lang = lang; rec.interimResults = true; rec.continuous = false; rec.maxAlternatives = 1;
  let done = '', last = '', failed = false;
  rec.onstart = () => onStart?.();
  rec.onresult = e => {
    let interim = '';
    for (let i = e.resultIndex; i < e.results.length; i++) { const r = e.results[i]; if (r.isFinal) done += r[0].transcript; else interim += r[0].transcript; }
    last = (done + ' ' + interim).replace(/\s+/g, ' ').trim();
    onText?.(last);
  };
  rec.onerror = e => { if (e.error === 'aborted') return; failed = true; onError?.(VOICE_ERR[e.error] || 'تشخیص گفتار انجام نشد؛ لطفاً بنویسید.'); };
  rec.onend = () => onEnd?.(failed ? '' : last, failed);
  try { rec.start(); } catch { failed = true; onError?.('تشخیص گفتار شروع نشد؛ لطفاً بنویسید.'); onEnd?.('', true); }
  return { stop: () => rec.stop(), abort: () => rec.abort() };
}
