// Customer assistant on the homepage. Talks only to POST /api/assistant/message and the existing OTP endpoints.
// Voice (experimental, approved 2026-12-04): the browser's own speech recognition (Web Speech API) fills the message box;
// the customer reviews the text and presses send. No audio reaches Nobatyar's server and nothing is recorded here.
// Replies to a spoken message are read aloud only with a Persian voice installed on the device (speechSynthesis).
// Every card comes from the server; this file only renders it and sends back the button the customer pressed.
// User and server text always goes through textContent (h()), never innerHTML.
import { $, h, api, fa, faDigits, latinDigits, errText, otpSentNote } from '/assets/shared.js';
import { locate } from '/assets/map.js';

const SEND_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 4 9 15"/><path d="M20 4l-6 16-3-7-7-3z"/></svg>';
const MIC_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg>';
const icon = svg => { const s = h('span', { class: 'as-ic', 'aria-hidden': 'true' }); s.innerHTML = svg; return s; }; // static markup only
const safeHref = u => (typeof u === 'string' && (/^https?:\/\//.test(u) || /^\/[^/]/.test(u)) ? u : null);

export function mountAssistant(root) {
  let conv = null, busy = false;
  const log = h('div', { class: 'as-log', role: 'log', 'aria-live': 'polite', 'aria-relevant': 'additions' },
    h('p', { class: 'as-empty' }, 'سلام! بنویسید چه می‌خواهید؛ مثلاً «فردا بعد از ساعت ۵ کوتاهی مو» یا «نوبت‌های من».'));
  const input = h('input', { id: 'as-q', type: 'text', maxlength: '300', autocomplete: 'off', enterkeyhint: 'send', placeholder: 'پیام خود را بنویسید…' });
  const sendBtn = h('button', { class: 'as-send', type: 'submit', 'aria-label': 'ارسال' }, icon(SEND_ICON));
  const form = h('form', { class: 'as-composer' }, h('label', { class: 'as-sr', for: 'as-q' }, 'پیام به دستیار'), input, sendBtn);
  const sugs = h('div', { class: 'as-sugs' });
  const state = h('span', { class: 'as-state' }, h('i'), 'آماده');
  const Rec = window.SpeechRecognition || window.webkitSpeechRecognition;
  const mic = h('button', { class: 'as-mic', type: 'button', disabled: !Rec, 'aria-pressed': 'false', 'aria-label': 'صحبت با دستیار (آزمایشی)', 'aria-describedby': 'as-soon' },
    h('span', { class: 'as-ring' }), h('span', { class: 'as-ring' }), icon(MIC_ICON));
  const soon = h('p', { class: 'as-soon', id: 'as-soon', 'aria-live': 'polite' },
    Rec ? 'برای صحبت روی میکروفون بزنید (آزمایشی).' : 'مرورگر شما تشخیص گفتار ندارد؛ لطفاً بنویسید.');
  const okVoice = h('button', { class: 'btn sm', type: 'button' }, 'قبول و شروع');
  const noVoice = h('button', { class: 'btn sm g', type: 'button' }, 'نه، می‌نویسم');
  const consent = h('div', { class: 'as-consent', hidden: true, role: 'dialog', 'aria-label': 'درباره‌ی صدای شما' },
    h('p', {}, 'صدای شما را سرویس تشخیص گفتار مرورگرتان به متن تبدیل می‌کند (در کروم، Google). نوبت‌یار صدا را دریافت یا ذخیره نمی‌کند و متن را پیش از ارسال می‌بینید.'),
    h('div', { class: 'as-row' }, okVoice, noVoice));

  root.replaceChildren(
    h('div', { class: 'as-head' },
      h('div', {}, h('h2', { class: 'as-title' }, 'نوبتت را بگو، بقیه‌اش با ما'),
        h('p', { class: 'as-lead' }, 'دستیار نوبت‌یار برایتان وقت پیدا می‌کند، نوبت می‌گیرد، جابه‌جا یا لغو می‌کند و به سؤال‌هایتان جواب می‌دهد.')),
      state),
    h('div', { class: 'as-grid' },
      h('div', { class: 'as-stage' },
        mic, soon, consent,
        sugs,
        h('p', { class: 'as-foot' }, 'هیچ کاری بدون تأیید شما انجام نمی‌شود. نوبت‌یار شماره‌ی کارت یا رمز شما را نمی‌پرسد.')),
      h('div', { class: 'as-conv' },
        h('div', { class: 'as-conv-h' }, 'گفت‌وگو', h('button', { class: 'as-reset', type: 'button', onclick: () => { if (busy) return; log.replaceChildren(); send({ action: { type: 'reset' } }); } }, 'شروع دوباره')),
        log, form)));

  const chipsTo = (box, items) => box.replaceChildren(...items.map(t => h('button', { class: 'as-sug', type: 'button', onclick: () => send({ text: t }, t) }, t)));
  chipsTo(sugs, ['زودترین نوبت کوتاهی مو', 'نوبت‌های من', 'سالن‌های نزدیک من', 'ساعت کاری سالن لیلا']);

  form.onsubmit = e => {
    e.preventDefault(); const t = input.value.trim(); if (!t || busy) return;
    const spoken = viaVoice; viaVoice = false; input.value = ''; send({ text: t }, t, spoken);
  };

  // ---------- voice (experimental) ----------
  const VOICE_OK = 'ny-voice-ok';
  const VOICE_ERR = {
    'not-allowed': 'اجازه‌ی میکروفون داده نشد. از تنظیمات مرورگر اجازه بدهید یا بنویسید.',
    'service-not-allowed': 'مرورگر اجازه‌ی تشخیص گفتار را نداد؛ لطفاً بنویسید.',
    network: 'سرویس تشخیص گفتار مرورگر در دسترس نیست (ممکن است از داخل ایران باز نشود). لطفاً بنویسید.',
    'no-speech': 'صدایی شنیده نشد؛ دوباره امتحان کنید.',
    'audio-capture': 'میکروفونی پیدا نشد.',
    'language-not-supported': 'مرورگر شما تشخیص گفتار فارسی ندارد؛ لطفاً بنویسید.',
  };
  let rec = null, listening = false, viaVoice = false;
  const synth = window.speechSynthesis;
  const faVoice = () => synth?.getVoices().find(v => /^fa/i.test(v.lang));
  function setListening(on) {
    listening = on; mic.setAttribute('aria-pressed', String(on));
    root.dataset.s = on ? 'listening' : 'idle'; state.lastChild.textContent = on ? 'در حال شنیدن…' : 'آماده';
  }
  mic.onclick = () => {
    synth?.cancel();
    if (listening) return rec?.stop();
    if (localStorage.getItem(VOICE_OK) !== '1') { consent.hidden = false; return okVoice.focus(); }
    listen();
  };
  okVoice.onclick = () => { localStorage.setItem(VOICE_OK, '1'); consent.hidden = true; listen(); };
  noVoice.onclick = () => { consent.hidden = true; soon.textContent = 'باشه؛ می‌توانید بنویسید.'; input.focus(); };
  function listen() {
    if (busy || !Rec) return;
    rec = new Rec();
    rec.lang = 'fa-IR'; rec.interimResults = true; rec.continuous = false; rec.maxAlternatives = 1;
    let done = '', failed = false;
    rec.onstart = () => { setListening(true); soon.textContent = 'گوش می‌دهم… حرفتان که تمام شد کمی صبر کنید یا دوباره روی میکروفون بزنید.'; };
    rec.onresult = e => {
      let interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) { const r = e.results[i]; if (r.isFinal) done += r[0].transcript; else interim += r[0].transcript; }
      input.value = (done + ' ' + interim).replace(/\s+/g, ' ').trim();
    };
    rec.onerror = e => { if (e.error === 'aborted') return; failed = true; soon.textContent = VOICE_ERR[e.error] || 'تشخیص گفتار انجام نشد؛ لطفاً بنویسید.'; };
    rec.onend = () => {
      setListening(false);
      if (input.value.trim()) { viaVoice = true; soon.textContent = 'متن را بررسی کنید و اگر درست است «ارسال» را بزنید.'; input.focus({ preventScroll: true }); }
      else if (!failed) soon.textContent = 'صدایی شنیده نشد؛ دوباره امتحان کنید.';
    };
    try { rec.start(); } catch { setListening(false); soon.textContent = 'تشخیص گفتار شروع نشد؛ لطفاً بنویسید.'; }
  }
  /** Reads the assistant's text aloud, only after a spoken message and only with a Persian voice on this device. */
  function speak(texts) {
    const v = faVoice();
    if (!v || !texts.length) return;
    synth.cancel();
    const u = new SpeechSynthesisUtterance(texts.join('. ')); u.voice = v; u.lang = v.lang; synth.speak(u);
  }

  function add(node) { log.querySelector('.as-empty')?.remove(); log.append(node); log.scrollTo({ top: log.scrollHeight, behavior: 'smooth' }); return node; } // scroll the chat, not the page
  const bubble = (who, text) => add(h('div', { class: 'as-msg ' + who }, h('span', { class: 'as-who' }, who === 'u' ? 'شما' : 'دستیار'), text));
  function setBusy(on) {
    busy = on; input.disabled = on; sendBtn.disabled = on; mic.disabled = on || !Rec;
    state.lastChild.textContent = on ? 'در حال فکر کردن…' : 'آماده'; root.dataset.s = on ? 'thinking' : 'idle';
  }
  /** Older cards stop being clickable once the conversation moved on (the server would refuse them anyway). */
  function retire() {
    for (const c of log.querySelectorAll('.as-card:not(.as-old)')) {
      c.classList.add('as-old');
      c.querySelectorAll('button, input').forEach(el => { el.disabled = true; });
    }
  }

  async function send(body, echo, spoken = false) {
    if (busy) return;
    if (listening) rec?.abort();
    if (echo) bubble('u', echo);
    setBusy(true);
    const typing = add(h('div', { class: 'as-typing', 'aria-label': 'در حال نوشتن' }, h('i'), h('i'), h('i')));
    try {
      const r = await api('/api/assistant/message', { method: 'POST', body: { conversationId: conv, ...body } });
      conv = r.conversationId;
      // A text-only reply (e.g. "press the confirm button") leaves the current card usable; a new card replaces it.
      typing.remove(); if (r.reply.some(x => x.kind !== 'text')) retire();
      for (const item of r.reply) render(item);
      if (spoken) speak(r.reply.filter(x => x.kind === 'text').map(x => x.text));
    } catch (e) {
      typing.remove();
      bubble('a', e.status === 429 ? 'پیام‌ها زیاد شد؛ یک دقیقه صبر کنید و دوباره بنویسید.' : 'ارتباط برقرار نشد؛ دوباره امتحان کنید.');
    } finally { setBusy(false); if (!log.querySelector('.as-card:not(.as-old) input:not(:disabled)')) input.focus({ preventScroll: true }); }
  }
  const act = (action, echo) => send({ action }, echo);

  // ---------- cards ----------
  function render(it) {
    const card = (cls, ...kids) => add(h('div', { class: 'as-card ' + cls }, ...kids));
    switch (it.kind) {
      case 'text': return bubble('a', it.text);
      case 'chips': { const box = h('div', { class: 'as-chips' }); chipsTo(box, it.items); return card('as-c-chips', box); }
      case 'options':
        return card('', h('div', { class: 'as-opts' }, ...it.items.map(o =>
          h('button', { class: 'as-opt', type: 'button', onclick: () => act({ type: 'pick', list: it.list, i: o.i }, o.title) }, h('b', {}, o.title), o.sub ? h('span', {}, o.sub) : null))));
      case 'slots':
        return card('', ...it.groups.map(g => h('div', { class: 'as-day' }, h('h3', {}, g.day),
          h('div', { class: 'as-slots' }, ...g.items.map(s => h('button', { class: 'as-slot', type: 'button', onclick: () => act({ type: 'pick', list: it.list, i: s.i }, `${g.day}، ساعت ${s.label}`) }, s.label))))));
      case 'bookings':
        return card('', ...it.items.map(b => h('div', { class: 'as-bk' },
          h('div', {}, h('b', {}, b.title), h('span', {}, b.sub), b.status ? h('span', { class: 'as-status' + (b.status.includes('پرداخت شده') ? ' ok' : ' wait') }, b.status) : null),
          h('div', { class: 'as-row' },
            ...b.ops.map(o => h('button', { class: 'btn sm' + (o.op === 'cancel' ? ' g as-danger' : ' g'), type: 'button', onclick: () => act({ type: 'pick', list: it.list, i: b.i, op: o.op }, `${o.label}: ${b.title}`) }, o.label)),
            safeHref(b.href) ? h('a', { class: 'btn sm g', href: safeHref(b.href) }, 'جزئیات') : null))));
      case 'confirm': return confirmCard(it, card);
      case 'verify': return verifyCard(it, card);
      case 'name': {
        const n = h('input', { type: 'text', maxlength: '80', autocomplete: 'name', placeholder: 'نام و نام خانوادگی', 'aria-label': 'نام' });
        const go = h('button', { class: 'btn sm', type: 'submit' }, 'ثبت نام');
        const f = h('form', { class: 'as-row' }, n, go);
        f.onsubmit = e => { e.preventDefault(); const v = n.value.trim(); if (v.length < 2) return n.focus(); act({ type: 'name', name: v }, v); };
        card('', f); return n.focus({ preventScroll: true });
      }
      case 'location': {
        const b = h('button', { class: 'btn sm', type: 'button' }, 'اجازه‌ی دسترسی به موقعیت');
        const note = h('p', { class: 'as-note', 'aria-live': 'polite' });
        b.onclick = async () => {
          b.disabled = true;
          try { const [lat, lng] = await locate(); act({ type: 'location', lat: Math.round(lat * 1000) / 1000, lng: Math.round(lng * 1000) / 1000 }, 'موقعیتم را فرستادم'); }
          catch { b.disabled = false; note.textContent = 'به موقعیت دسترسی داده نشد. می‌توانید نام محله یا خدمت را بنویسید.'; }
        };
        return card('', b, note);
      }
      case 'pay': {
        const href = safeHref(it.href);
        return card('as-c-pay', h('h3', {}, it.title), rowsOf(it.rows), h('p', { class: 'as-amount' }, 'مبلغ بیعانه: ', h('b', {}, it.amount)),
          href ? h('a', { class: 'btn', href }, 'رفتن به درگاه پرداخت') : null, h('p', { class: 'as-note' }, it.note));
      }
      case 'result': {
        const href = safeHref(it.link?.href);
        return card('as-c-result ' + (it.ok ? 'ok' : 'bad'), h('h3', {}, h('span', { class: 'as-mark', 'aria-hidden': 'true' }, it.ok ? '✓' : '!'), it.title),
          it.rows ? rowsOf(it.rows) : null, it.text ? h('p', {}, it.text) : null, href ? h('a', { class: 'btn sm g', href }, it.link.label) : null);
      }
      case 'link': { const href = safeHref(it.href); return href ? card('as-c-link', h('a', { class: 'btn sm g', href }, it.label)) : null; }
      default: return null;
    }
  }
  const rowsOf = rows => h('dl', { class: 'as-sum' }, ...rows.flatMap(([k, v]) => [h('dt', {}, k), h('dd', {}, v)]));

  function confirmCard(it, card) {
    const ok = h('button', { class: 'btn' + (it.danger ? ' as-danger-solid' : ''), type: 'button' }, it.confirmLabel || 'تأیید');
    const no = h('button', { class: 'btn g', type: 'button' }, 'انصراف');
    const timer = h('span', { class: 'as-timer' });
    const end = Date.now() + (it.expiresInSec || 300) * 1000;
    const tick = () => {
      const s = Math.max(0, Math.round((end - Date.now()) / 1000));
      timer.textContent = s ? `اعتبار: ${faDigits(Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'))}` : 'مهلت تمام شد';
      if (!s || el.classList.contains('as-old')) clearInterval(iv);
    };
    ok.onclick = () => { ok.disabled = no.disabled = true; act({ type: 'confirm', id: it.id }, it.confirmLabel || 'تأیید'); };
    no.onclick = () => { ok.disabled = no.disabled = true; act({ type: 'dismiss', id: it.id }, 'انصراف'); };
    const el = card('as-c-confirm' + (it.danger ? ' danger' : ''), h('h3', {}, it.title), rowsOf(it.rows), h('p', { class: 'as-guard' }, it.guard), h('div', { class: 'as-row' }, ok, no, timer));
    const iv = setInterval(tick, 1000); tick();
    return el;
  }

  function verifyCard(it, card) {
    const phone = h('input', { type: 'tel', inputmode: 'tel', autocomplete: 'tel', class: 'ltr', placeholder: '۰۹۱۲۳۴۵۶۷۸۹', 'aria-label': 'شماره موبایل', value: it.phone ? faDigits(it.phone) : '' });
    const name = it.needName ? h('input', { type: 'text', maxlength: '80', autocomplete: 'name', placeholder: 'نام و نام خانوادگی', 'aria-label': 'نام' }) : null;
    const code = h('input', { type: 'text', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: '6', class: 'ltr as-otp', placeholder: '•••••', 'aria-label': 'کد پیامک‌شده', hidden: true });
    const go = h('button', { class: 'btn sm', type: 'submit' }, 'ارسال کد');
    const note = h('p', { class: 'as-note', 'aria-live': 'polite' }, 'کد تأیید به همین شماره پیامک می‌شود.');
    let sentTo = null;
    const f = h('form', { class: 'as-verify' }, name, phone, code, h('div', { class: 'as-row' }, go), note);
    phone.addEventListener('input', () => { if (sentTo && latinDigits(phone.value) !== sentTo) { sentTo = null; code.hidden = true; go.textContent = 'ارسال کد'; } });
    f.onsubmit = async e => {
      e.preventDefault();
      const p = latinDigits(phone.value).replace(/\s|-/g, '');
      if (name && name.value.trim().length < 2) { note.textContent = 'نام خود را بنویسید.'; return name.focus(); }
      go.disabled = true;
      try {
        if (!sentTo) {
          const r = await api('/api/otp/request', { method: 'POST', body: { phone: p, purpose: 'booking' } });
          sentTo = p; code.hidden = false; go.textContent = 'تأیید کد'; code.focus({ preventScroll: true });
          note.textContent = otpSentNote(r, p);
        } else {
          const r = await api('/api/otp/verify', { method: 'POST', body: { phone: p, purpose: 'booking', code: latinDigits(code.value) } });
          f.querySelectorAll('input,button').forEach(x => { x.disabled = true; });
          note.textContent = '✓ شماره تأیید شد.';
          act({ type: 'verified', phone: p, proof: r.proof, ...(name ? { name: name.value.trim() } : {}) }, 'شماره‌ام را تأیید کردم');
          return;
        }
      } catch (err) {
        if (err.code === 'otp_cooldown') { sentTo = p; code.hidden = false; go.textContent = 'تأیید کد'; note.textContent = `کمی صبر کنید؛ ${fa(err.retryAfterSec || 60)} ثانیه‌ی دیگر می‌توانید کد تازه بخواهید. اگر کد قبلی را دارید، وارد کنید.`; }
        else if (err.code === 'otp_invalid') note.textContent = `کد اشتباه است${err.triesLeft ? ` (${fa(err.triesLeft)} تلاش دیگر)` : ''}.`;
        else { note.textContent = errText(err); if (['otp_locked', 'otp_expired'].includes(err.code)) { sentTo = null; code.value = ''; code.hidden = true; go.textContent = 'ارسال دوباره‌ی کد'; } }
      } finally { go.disabled = false; }
    };
    card('as-c-verify', h('h3', {}, 'تأیید شماره موبایل'), f);
    (name || phone).focus({ preventScroll: true });
  }
}

if ($('#assistant')) mountAssistant($('#assistant'));
