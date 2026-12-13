// SMS via Kavenegar's documented "sms/send" endpoint. NOT yet tested against the real service
// (needs an account + API key); the request/response handling is covered by a mock-fetch test.
// Human-readable hints for common Kavenegar status codes (from Kavenegar's docs, as remembered; the raw message is always shown too).
export const HINTS = { 401: 'حساب غیرفعال است', 403: 'کلید API نامعتبر است', 407: 'دسترسی به این خط/عملیات برای شما مجاز نیست', 411: 'شمارهٔ گیرنده نامعتبر است', 412: 'خط ارسال‌کننده نامعتبر است', 416: 'IP سرور با IPهای مجاز کلید نمی‌خواند', 418: 'اعتبار حساب کافی نیست' };
// OTP: with `otpTemplate` set, codes go through Kavenegar's "verify/lookup" (a template approved in the Kavenegar panel,
// delivered on the dedicated OTP route, also to numbers that block advertising lines). Without it, plain sms/send is used.
export function makeKavenegarAdapter({ apiKey, sender, otpTemplate, fetchImpl = fetch }) {
  if (!apiKey) throw new Error('Kavenegar apiKey is required');
  // Kavenegar wants the sender line without country code / plus sign (e.g. 2000660110, not +982000660110).
  const line = sender ? String(sender).trim().replace(/^\+98/, '').replace(/^\+/, '') : '';
  const receptorOf = to => (to.startsWith('+98') ? '0' + to.slice(3) : to.replace(/^\+/, ''));
  async function call(method, params) {
    let res, data;
    try {
      res = await fetchImpl(`https://api.kavenegar.com/v1/${encodeURIComponent(apiKey)}/${method}.json`, {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: params.toString(), signal: AbortSignal.timeout(10_000),
      });
      data = await res.json().catch(() => ({}));
    } catch (e) { return { ok: false, error: 'network error: ' + e.message }; }
    const ok = res.ok && data?.return?.status === 200;
    return { ok, id: ok ? String(data.entries?.[0]?.messageid ?? '') : undefined, error: ok ? undefined : `status ${data?.return?.status ?? res.status}: ${data?.return?.message ?? ''} ${HINTS[data?.return?.status] ? '— ' + HINTS[data?.return?.status] : ''}`.trim() };
  }
  const adapter = {
    name: 'sms',
    async send({ to, body }) {
      const params = new URLSearchParams({ receptor: receptorOf(to), message: body });
      if (line) params.set('sender', line);
      return call('sms/send', params);
    },
  };
  if (otpTemplate) adapter.sendOtp = ({ to, code }) => call('verify/lookup', new URLSearchParams({ receptor: receptorOf(to), token: code, template: otpTemplate }));
  return adapter;
}
