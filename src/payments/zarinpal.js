// Zarinpal (زرین‌پال) payment gateway, API v4. Zero dependencies (global fetch).
// Amounts are sent in RIAL (1 toman = 10 rial). Docs: https://docs.zarinpal.com
// NOTE: written from the public API description and tested here only against a mocked fetch,
// not against the live gateway. Try it with ZARINPAL_SANDBOX=1 first.
const HOSTS = { live: 'https://payment.zarinpal.com', sandbox: 'https://sandbox.zarinpal.com' };
const ERRORS = {
  '-9': 'اطلاعات ارسالی درگاه نامعتبر است (مرچنت‌کد یا مبلغ یا آدرس بازگشت)',
  '-10': 'آی‌پی سرور یا مرچنت‌کد پذیرنده معتبر نیست',
  '-11': 'مرچنت‌کد فعال نیست',
  '-12': 'تلاش بیش از حد؛ کمی بعد دوباره امتحان کنید',
  '-15': 'درگاه معلق شده است',
  '-16': 'سطح تأیید پذیرنده پایین‌تر از حد مجاز است',
  '-50': 'مبلغ پرداخت‌شده با مبلغ درخواست یکی نیست',
  '-51': 'پرداخت ناموفق بود',
  '-53': 'این پرداخت متعلق به این مرچنت‌کد نیست',
  '-54': 'درخواست پرداخت نامعتبر است',
};
export const gatewayMessage = code => ERRORS[String(code)] || `خطای درگاه (کد ${code})`;

export function makeZarinpal({ merchantId, sandbox = false, fetchImpl = globalThis.fetch, timeoutMs = 15000 }) {
  if (!/^[0-9a-f-]{36}$/i.test(merchantId || '')) throw new Error('ZARINPAL_MERCHANT_ID must be a 36-character merchant id');
  const host = sandbox ? HOSTS.sandbox : HOSTS.live;
  async function post(path, payload) {
    const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const r = await fetchImpl(host + path, { method: 'POST', signal: ctrl.signal, headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ merchant_id: merchantId, ...payload }) });
      const j = await r.json().catch(() => ({}));
      const errCode = Array.isArray(j.errors) ? undefined : j.errors?.code; // v4 returns [] on success, {code,message} on error
      return { data: j.data && !Array.isArray(j.data) ? j.data : null, errCode, status: r.status };
    } finally { clearTimeout(t); }
  }
  return {
    name: 'zarinpal',
    async request({ amountRial, description, callbackUrl, mobile }) {
      try {
        const r = await post('/pg/v4/payment/request.json', { amount: amountRial, description, callback_url: callbackUrl, ...(mobile ? { metadata: { mobile } } : {}) });
        if (r.data?.code === 100 && r.data.authority) return { ok: true, authority: r.data.authority, payUrl: `${host}/pg/StartPay/${r.data.authority}` };
        const code = r.errCode ?? r.data?.code ?? r.status;
        return { ok: false, error: gatewayMessage(code), code };
      } catch (e) { return { ok: false, error: 'اتصال به درگاه برقرار نشد', code: 'network' }; }
    },
    async verify({ amountRial, authority }) {
      try {
        const r = await post('/pg/v4/payment/verify.json', { amount: amountRial, authority });
        // 100 = verified now, 101 = already verified earlier (still a successful payment)
        if (r.data && (r.data.code === 100 || r.data.code === 101)) return { ok: true, refId: String(r.data.ref_id), repeated: r.data.code === 101 };
        const code = r.errCode ?? r.data?.code ?? r.status;
        return { ok: false, error: gatewayMessage(code), code };
      } catch (e) { return { ok: false, error: 'اتصال به درگاه برقرار نشد', code: 'network', retry: true }; }
    },
  };
}

/** Local stand-in for development: NEVER enable in production (anyone could "pay" for free). */
export function makeMockGateway({ baseUrl }) {
  let n = 0;
  return {
    name: 'mock',
    async request() { const authority = 'MOCK' + String(Date.now()).slice(-8) + String(++n).padStart(4, '0'); return { ok: true, authority, payUrl: `${baseUrl}/pay/mock?authority=${authority}` }; },
    // A mock payment is only ever "paid" by the customer pressing the success link on the mock page (the callback), so the
    // expiry check (reconcile) always hears "not paid" and an abandoned demo booking is released, never auto-confirmed.
    async verify({ authority, reconcile }) {
      if (reconcile) return { ok: false, error: 'پرداخت انجام نشده', code: -51 };
      return { ok: true, refId: String(900000000 + n), repeated: false, authority };
    },
    async refund() { return { ok: true, refId: 'MOCKREF' + String(++n).padStart(6, '0') }; },
  };
}
