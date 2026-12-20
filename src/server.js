import http from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { openDb } from './db.js';
import { backupDb } from './backup.js';
import { AppError } from './errors.js';
import { getAvailability, getBusiness, getService } from './availability.js';
import { cancelBooking, createBooking, getBooking, publicView, rescheduleBooking } from './booking.js';
import { defaultAdapters, restrictTo } from './channels/index.js';
import { normalizePhone } from './phone.js';
import { makeKavenegarAdapter } from './channels/kavenegar.js';
import { authenticate, login, logout, makeLimiter, makeRateLimit } from './auth.js';
import { checkPhoneProof, issuePhoneProof, otpLogin, requestOtp, verifyOtp } from './otp.js';
import * as admin from './admin.js';
import * as reviews from './reviews.js';
import { platformAuth, platformLogin, platformLogout } from './platform.js';
import { catalogAdminTree, saveCategory, saveCatalogService } from './catalog-admin.js';
import { paymentsReport } from './reports.js';
import { publicProfile } from './profile.js';
import { discover } from './discover.js';
import { search } from './search.js';
import { understandSearch } from './understand.js';
import { adminImages, imageFile, imageQueue, moderateImage, publicMedia, removeImage, uploadImage } from './media.js';
import { categoryTree } from './catalog.js';
import { makeMockGateway, makeZarinpal } from './payments/zarinpal.js';
import { depositAmount, expirePending, handleCallback, startPayment } from './payments/service.js';
import { listRefunds, markRefundDone, refundDeposit } from './payments/refunds.js';
import { bookingWhatsAppLink, notifyCancel, notifyConfirmation, runDueReminders, runReviewRequests } from './notifier.js';
import { makeAssistant } from './assistant/engine.js';
import { withIdempotency } from './idempotency.js';
import { listEvents, logEvent, pruneEvents } from './agents/audit.js';
import { makeApprovals } from './agents/approvals.js';
import { makeRegistry } from './agents/registry.js';
import { businessTools, SCOPES } from './agents/tools.js';
import { authenticateKey, createKey, listKeys, revokeKey } from './agents/apikeys.js';
import { aiProviderFromEnv, makeAiGateway } from './ai/gateway.js';
import { bad } from './errors.js';
import { holdView, pruneHolds, findLiveHold } from './holds.js';
import { makeMcp, makePublicRegistry } from './mcp.js';
import { listProducts, getProduct, saveProduct, adjustStock, stockHistory } from './products.js';
import { preview as builderPreview, apply as builderApply, snapshot } from './builder/ops.js';
import { interpret, describe } from './builder/interpret.js';
import { ownerStorefront, publish, unpublish, publicStorefront, storefrontHead } from './storefront.js';
import { placeOrder, setOrderStatus, listOrders, orderView, customerOrder, customerCancel, expireOrders } from './orders.js';

// Fixed allowlist of static files (no path traversal possible).
const PUB = fileURLToPath(new URL('../public/', import.meta.url));
const FILES = {
  '/assets/shared.css': ['shared.css', 'text/css'], '/assets/shared.js': ['shared.js', 'text/javascript'], '/assets/map.js': ['map.js', 'text/javascript'],
  '/assets/assistant.js': ['assistant.js', 'text/javascript'], '/assets/voice.js': ['voice.js', 'text/javascript'], '/assets/photo.js': ['photo.js', 'text/javascript'],
  '/panel': ['panel.html', 'text/html'], '/': ['discover.html', 'text/html'], '/near': ['discover.html', 'text/html'],
  '/platform': ['platform.html', 'text/html'],
};
// Map provider for the discovery page and the panel's location picker. OSM needs no key; Neshan is used once a key is set.
const NESHAN_SDK = 'https://static.neshan.org/sdk/leaflet/1.4.0/leaflet';
/** SMS adapter from env: real Kavenegar only with the key AND SMS_LIVE=1; SMS_ALLOWLIST limits real sending to listed numbers. */
export function smsFromEnv(env = process.env) {
  const live = !!env.KAVENEGAR_API_KEY && env.SMS_LIVE === '1';
  const allow = (env.SMS_ALLOWLIST || '').split(',').map(s => normalizePhone(s.trim())).filter(Boolean);
  if (!live) {
    console.log(`SMS      : dry-run (${env.KAVENEGAR_API_KEY ? 'key set; SMS_LIVE=1 to send for real' : 'no KAVENEGAR_API_KEY'})`);
    return defaultAdapters().sms;
  }
  console.log(`SMS      : kavenegar live${env.KAVENEGAR_OTP_TEMPLATE ? ', OTP template ' + env.KAVENEGAR_OTP_TEMPLATE : ', OTP via plain sms/send'}${allow.length ? `, only to ${allow.length} allowlisted number(s)` : ''}`);
  return restrictTo(makeKavenegarAdapter({ apiKey: env.KAVENEGAR_API_KEY, sender: env.KAVENEGAR_SENDER, otpTemplate: env.KAVENEGAR_OTP_TEMPLATE }), allow);
}
/**
 * Startup checks of secrets that must be stable and long in production. Returns warning lines (empty = fine).
 * REPORT_SALT hashes client IPs for review-report de-duplication and the MCP hold limits; without it a random salt is
 * used and both reset at every restart.
 */
export function configWarnings(env = process.env) {
  const out = [], prod = env.NODE_ENV === 'production';
  const salt = env.REPORT_SALT || '';
  if (!salt) out.push(`REPORT_SALT is not set; a random salt is used, so review-report de-duplication and MCP hold limits reset on every restart${prod ? ' (set it before going live: openssl rand -hex 32)' : ''}`);
  else if (salt.length < 32) out.push('REPORT_SALT is shorter than 32 characters; use a long random value (openssl rand -hex 32)');
  return out;
}
export function mapConfigFromEnv(env = process.env) {
  if (!env.NESHAN_MAP_KEY) return { provider: 'osm' };
  const sdk = env.NESHAN_SDK_URL || NESHAN_SDK;
  return { provider: 'neshan', key: env.NESHAN_MAP_KEY, maptype: env.NESHAN_MAPTYPE || 'dreamy', js: sdk + '.js', css: sdk + '.css' };
}
/**
 * Client address for rate limits. Behind our own reverse proxy (trustProxy) it is the LAST X-Forwarded-For entry:
 * the proxy appends the address it saw, while earlier entries come from the client and can be forged.
 * Only enable trustProxy when the app port is reachable solely through that proxy.
 */
export function clientIp(req, trustProxy = false) {
  if (trustProxy) {
    const hops = String(req.headers['x-forwarded-for'] || '').split(',').map(s => s.trim()).filter(Boolean);
    if (hops.length) return hops[hops.length - 1];
  }
  return req.socket.remoteAddress || '';
}
const PAGES = [[/^\/book\/[a-z0-9-]+$/, 'book.html'], [/^\/m\/\d+$/, 'manage.html'], [/^\/o\/\d+$/, 'order.html']];
function staticFile(path) {
  const f = FILES[path] || (PAGES.find(([re]) => re.test(path)) && [PAGES.find(([re]) => re.test(path))[1], 'text/html']);
  if (!f) return null;
  return { body: readFileSync(PUB + f[0]), type: f[1] + '; charset=utf-8' };
}
export function createApp({ db, adapters = defaultAdapters(), gateway = null, baseUrl = 'http://localhost:3000', now = () => Date.now(), map = { provider: 'osm' },
  reviewBlocklist = [], reportSalt = reviews.randomSalt(), limits = {}, bookingOtp = false, trustProxy = false, mediaDir = null, aiProvider = null }) {
  const limiter = makeLimiter(), adminLimiter = makeLimiter();
  // Per-IP limits on public endpoints. Behind a reverse proxy, set trustProxy so the real client address is used (see clientIp).
  // OTP limits are generous per IP because Iranian mobile networks put many users behind one address; per-phone limits live in otp.js.
  const rl = { discover: makeRateLimit(limits.discover ?? 120, 60_000), reviewWrite: makeRateLimit(limits.reviewWrite ?? 20, 3_600_000), report: makeRateLimit(limits.report ?? 10, 3_600_000),
    otpSend: makeRateLimit(limits.otpSend ?? 30, 3_600_000), otpVerify: makeRateLimit(limits.otpVerify ?? 60, 600_000),
    assistant: makeRateLimit(limits.assistant ?? 40, 60_000), upload: makeRateLimit(limits.upload ?? 40, 3_600_000),
    agentApi: makeRateLimit(limits.agentApi ?? 120, 60_000), mcp: makeRateLimit(limits.mcp ?? 60, 60_000), order: makeRateLimit(limits.order ?? 20, 3_600_000) };
  const reviewOpts = { blocklist: reviewBlocklist };
  /** The one public booking path (booking page and assistant): phone proof, deposit via the gateway, confirmation message. */
  async function placeBooking(business, body, { requireProof = bookingOtp } = {}) {
    if (requireProof) checkPhoneProof(db, body.phoneProof, body.phone, now());
    const wanted = depositAmount(business, getService(db, business.id, Number(body.serviceId)));
    if (wanted > 0) {
      if (!gateway) throw new AppError(503, 'payments_unavailable', 'Online payment is not configured');
      const { booking, token } = createBooking(db, business.slug, body, now(), { pendingPayment: true });
      const r = await startPayment(db, gateway, { booking, amountToman: wanted, baseUrl, now: now() });
      if (!r.ok) throw new AppError(502, 'gateway_error', r.error);
      return { ...publicView(booking), token, payUrl: r.payUrl, depositToman: wanted };
    }
    const { booking, token } = createBooking(db, business.slug, body, now());
    await notifyConfirmation(db, adapters, business, booking, token, baseUrl, now());
    return { ...publicView(booking), token, whatsapp: bookingWhatsAppLink(business, booking) };
  }
  /** New order: the customer gets the order link, the owner a short note. SMS goes through the same guarded adapter as bookings. */
  async function notifyOrder(business, order, token) {
    const sms = adapters.sms; if (!sms) return;
    const link = `${baseUrl}/o/${order.id}?t=${token}`;
    const fa = n => String(n).replace(/\d/g, d => '۰۱۲۳۴۵۶۷۸۹'[d]);
    const owner = db.prepare("SELECT phone FROM users WHERE business_id=? AND role='owner' AND active=1 ORDER BY id LIMIT 1").get(business.id)?.phone;
    const msgs = [[order.phone, `${business.name}: سفارش ${fa(order.id)} ثبت شد و منتظر تأیید است. پیگیری: ${link}`]];
    if (owner) msgs.push([owner, `سفارش تازه ${fa(order.id)} از ${order.customer} — ${fa(order.items.length)} قلم، ${fa(order.total.toLocaleString('en-US'))} تومان. پنل نوبت‌یار › سفارش‌ها`]);
    for (const [to, body] of msgs) {
      let status = 'sent';
      try { const r = await sms.send({ to, body }); if (!r.ok) status = 'failed'; } catch { status = 'failed'; }
      db.prepare('INSERT INTO notifications(business_id,booking_id,channel,to_addr,body,status,created_ms) VALUES(?,NULL,?,?,?,?,?)').run(business.id, 'sms', to, body, status, now());
    }
  }
  // Level 3 actions that an agent or API key may ask for; they run only after the owner approves in the panel.
  const approvals = makeApprovals(db, {
    refund_deposit: {
      validate: a => { if (!(Number.isInteger(Number(a.bookingId)) && Number(a.bookingId) > 0)) throw bad('bad_args', 'bookingId is required'); },
      summary: a => `بازپرداخت کامل بیعانهٔ نوبت ${Number(a.bookingId)}${a.reason ? ` — ${String(a.reason).slice(0, 120)}` : ''}`,
      run: (a, ctx) => refundDeposit(db, gateway, { businessId: ctx.businessId, bookingId: a.bookingId, reason: a.reason, actor: `approval:${ctx.approvalId}`, now: ctx.now }),
    },
  });
  // Business tools for agents and API keys (one registry: schema, scope, risk, audit on every call).
  const tools = makeRegistry(db, businessTools({ db, approvals, paymentsOn: !!gateway,
    afterCreate: (business, booking, token) => notifyConfirmation(db, adapters, business, booking, token, baseUrl, now()) }));
  // MCP server (M2): public marketplace tools for outside assistants, or a business's own tools with an API key.
  const mcp = makeMcp({ db, businessRegistry: tools, publicRegistry: makePublicRegistry(db, { paymentsOn: !!gateway, baseUrl,
    holdMin: limits.holdMin ?? 10, holdsPerRequester: limits.holdsPerRequester ?? 2, holdsPerBusiness: limits.holdsPerBusiness ?? 5 }) });
  const baseOrigin = new URL(baseUrl).origin;
  // Activity-log retention runs with the reminders, at most every 6 hours.
  const PRUNE_EVERY_MS = 6 * 3600_000; let lastEventPrune = -Infinity;
  // Customer assistant: always requires an OTP-verified phone for private data and changes, whatever bookingOtp says.
  const ai = makeAiGateway({ db, provider: aiProvider, now, dailyCalls: limits.aiDailyCalls ?? 300, dailyTokens: limits.aiDailyTokens ?? 150_000 });
  const assistant = makeAssistant({ db, now, paymentsOn: !!gateway, placeBooking, ai,
    afterCancel: b => notifyCancel(db, adapters, db.prepare('SELECT * FROM businesses WHERE id=?').get(b.business_id), b, now()) });
  async function handle(req, res) {
    const url = new URL(req.url, baseUrl);
    const parts = url.pathname.split('/').filter(Boolean);
    const body = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readJson(req, url.pathname === '/api/admin/images' ? UPLOAD_MAX : 100_000) : {};
    const send = (status, data) => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(data)); };
    // Private photo previews (pending ones too): never cached by shared caches.
    const sendFile = f => { res.writeHead(200, { 'content-type': f.type, 'x-content-type-options': 'nosniff', 'cache-control': 'private, no-store' }); res.end(f.body); };
    const ip = clientIp(req, trustProxy);
    try {
      if (req.method === 'GET' && url.pathname === '/pay/callback' && gateway) {
        const r = await handleCallback(db, gateway, { authority: url.searchParams.get('Authority'), status: url.searchParams.get('Status') }, now());
        if (r.result === 'unknown') throw new AppError(404, 'not_found', 'Not found');
        if (r.result === 'paid' && !r.again) {
          const business = db.prepare('SELECT * FROM businesses WHERE id=?').get(r.booking.business_id);
          await notifyConfirmation(db, adapters, business, r.booking, r.token, baseUrl, now());
        }
        res.writeHead(302, { location: `/m/${r.booking.id}?t=${r.token}&pay=${r.result}`, 'cache-control': 'no-store' });
        return res.end();
      }
      if (req.method === 'GET' && url.pathname === '/pay/mock' && gateway?.name === 'mock') {
        const au = (url.searchParams.get('authority') || '').replace(/[^A-Za-z0-9]/g, '');
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(`<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><body style="font-family:Tahoma;max-width:420px;margin:40px auto;padding:0 16px" dir=rtl><h2>درگاه آزمایشی (فقط توسعه)</h2><p>این صفحه جایگزین زرین‌پال است و پولی جابه‌جا نمی‌شود.</p><p><a href="/pay/callback?Authority=${au}&Status=OK">پرداخت موفق</a></p><p><a href="/pay/callback?Authority=${au}&Status=NOK">پرداخت ناموفق</a></p>`);
      }
      if (url.pathname === '/mcp') {
        if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST', 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: 'method_not_allowed', message: 'Use POST (stateless MCP, JSON responses)' })); }
        // A browser page from another site must not drive this endpoint (DNS rebinding); server-side MCP clients send no Origin.
        if (req.headers.origin && req.headers.origin !== baseOrigin) throw new AppError(403, 'bad_origin', 'Origin not allowed');
        let caller;
        if (req.headers.authorization) {
          rl.agentApi.hit(`ip:${ip}`, now());
          const key = authenticateKey(db, req, now());
          rl.agentApi.hit(`k${key.keyId}`, now());
          caller = { kind: 'key', key };
        } else {
          rl.mcp.hit(ip, now());
          caller = { kind: 'public', requester: reviews.reporterKey(reportSalt, ip) };
        }
        const reply = await mcp.handle(body, caller, now());
        if (!reply) { res.writeHead(202); return res.end(); }
        return send(200, reply);
      }
      if (req.method === 'GET' && parts[0] === 'media') { // approved business photos only
        const m = publicMedia(db, mediaDir, url.pathname);
        if (!m) throw new AppError(404, 'not_found', 'Not found');
        res.writeHead(200, { 'content-type': m.type, 'x-content-type-options': 'nosniff', 'cache-control': 'public, max-age=86400' });
        return res.end(m.body);
      }
      if (req.method === 'GET' && parts[0] === 's' && /^[a-z0-9-]+$/.test(parts[1] || '') && !parts[2]) { // public storefront, share previews filled on the server
        let data = null;
        try { data = publicStorefront(db, getBusiness(db, parts[1])); } catch (e) { if (e.status !== 404) throw e; }
        const page = readFileSync(PUB + 'store.html', 'utf8').replace('<!--OG-->', data ? storefrontHead(data, baseUrl) : '<title>پیدا نشد</title>');
        res.writeHead(data ? 200 : 404, { 'content-type': 'text/html; charset=utf-8', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cache-control': 'no-cache' });
        return res.end(page);
      }
      if (parts[0] !== 'api') {
        const f = req.method === 'GET' && staticFile(url.pathname);
        if (!f) throw new AppError(404, 'not_found', 'Not found');
        res.writeHead(200, { 'content-type': f.type, 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cache-control': 'no-cache' });
        return res.end(f.body);
      }
      if (req.method === 'GET' && parts[1] === 'health') return send(200, { ok: true });
      if (req.method === 'GET' && parts[1] === 'discover' && !parts[2]) { rl.discover.hit(ip, now()); return send(200, discover(db, url.searchParams, now())); }
      if (req.method === 'GET' && parts[1] === 'search' && !parts[2]) { rl.discover.hit(ip, now()); return send(200, search(db, url.searchParams, now())); }
      // Smart/voice search: sentence → search parameters (+ one clarifying question). Read-only; the text is not stored or logged.
      if (req.method === 'POST' && parts[1] === 'search' && parts[2] === 'understand' && !parts[3]) { rl.discover.hit(ip, now()); return send(200, understandSearch(db, body, now())); }
      if (req.method === 'GET' && parts[1] === 'catalog' && parts[2] === 'categories' && !parts[3]) { rl.discover.hit(ip, now()); return send(200, categoryTree(db, url.searchParams.get('lang') || 'fa')); }
      if (req.method === 'POST' && parts[1] === 'reviews' && parts[3] === 'report') {
        rl.report.hit(ip, now());
        reviews.reportReview(db, Number(parts[2]), body, { kind: 'public', key: reviews.reporterKey(reportSalt, ip), actor: 'public' }, now());
        return send(202, { ok: true });
      }
      // Agent API (v1): API key in Authorization, tools from the registry. Never reaches the owner panel routes.
      if (parts[1] === 'agent' && parts[2] === 'v1') {
        rl.agentApi.hit(`ip:${ip}`, now()); // before the key check, so guessing keys is rate limited too
        const key = authenticateKey(db, req, now());
        rl.agentApi.hit(`k${key.keyId}`, now());
        if (req.method === 'GET' && parts[3] === 'tools' && !parts[4]) return send(200, { tools: tools.describe(key.scopes) });
        if (req.method === 'POST' && parts[3] === 'tools' && parts[4] && !parts[5]) {
          const ctx = { businessId: key.businessId, actorType: 'api_key', actorId: key.keyId, scopes: key.scopes, now: now() };
          const r = await withIdempotency(db, { businessId: key.businessId, key: req.headers['idempotency-key'], request: { tool: parts[4], input: body.input ?? {} }, now: now(), status: 200 },
            async () => ({ result: await tools.invoke(parts[4], body.input ?? {}, ctx) }));
          if (r.replayed) res.setHeader('idempotent-replay', 'true');
          return send(r.status, r.body);
        }
        throw new AppError(404, 'not_found', 'Not found');
      }
      if (parts[1] === 'platform') {
        if (req.method === 'POST' && parts[2] === 'login') return send(200, platformLogin(db, adminLimiter, body, ip, now()));
        if (req.method === 'POST' && parts[2] === 'logout') { platformLogout(db, req); return send(200, { ok: true }); }
        const pa = platformAuth(db, req, now());
        if (req.method === 'GET' && parts[2] === 'me') return send(200, pa);
        if (req.method === 'GET' && parts[2] === 'queue') return send(200, reviews.moderationQueue(db, url.searchParams));
        if (req.method === 'POST' && parts[2] === 'reviews' && parts[4] === 'moderate') return send(200, reviews.moderate(db, pa, Number(parts[3]), body, now()));
        if (parts[2] === 'images') { // photo review (phase 6)
          if (req.method === 'GET' && !parts[3]) return send(200, imageQueue(db, url.searchParams));
          if (req.method === 'GET' && parts[4] === 'file') return sendFile(imageFile(db, mediaDir, Number(parts[3]), Number(url.searchParams.get('w')) || 400));
          if (req.method === 'POST' && parts[3] && !parts[4]) return send(200, moderateImage(db, pa, Number(parts[3]), body, now()));
        }
        if (parts[2] === 'catalog') { // taxonomy management (phase 3)
          if (req.method === 'GET' && !parts[3]) return send(200, catalogAdminTree(db));
          if (req.method === 'POST' && ['categories', 'services'].includes(parts[3]) && !parts[5]) {
            const save = parts[3] === 'categories' ? saveCategory : saveCatalogService;
            return send(parts[4] ? 200 : 201, save(db, parts[4] || '', body));
          }
        }
        throw new AppError(404, 'not_found', 'Not found');
      }
      if (req.method === 'GET' && parts[1] === 'map-config') return send(200, map);
      if (req.method === 'POST' && parts[1] === 'assistant' && parts[2] === 'message') { rl.assistant.hit(ip, now()); return send(200, await assistant.handle(body)); }
      if (req.method === 'POST' && parts[1] === 'otp' && parts[2] === 'request') {
        rl.otpSend.hit(ip, now());
        return send(200, await requestOtp(db, adapters.sms, body, { now: now(), baseUrl }));
      }
      if (req.method === 'POST' && parts[1] === 'otp' && parts[2] === 'verify') {
        rl.otpVerify.hit(ip, now());
        if (body.purpose !== 'booking') throw new AppError(400, 'bad_purpose', 'Use /api/auth/otp for panel login');
        return send(200, issuePhoneProof(db, verifyOtp(db, body, now()), now()));
      }
      if (req.method === 'POST' && parts[1] === 'auth' && parts[2] === 'otp') { rl.otpVerify.hit(ip, now()); return send(200, otpLogin(db, body, now())); }
      if (req.method === 'POST' && parts[1] === 'auth' && parts[2] === 'login') return send(200, login(db, limiter, body, ip, now()));
      if (req.method === 'POST' && parts[1] === 'auth' && parts[2] === 'logout') { logout(db, req); return send(200, { ok: true }); }
      if (parts[1] === 'admin') {
        const user = authenticate(db, req, now());
        const a = parts[2];
        if (req.method === 'GET' && a === 'me') return send(200, { ...user, business: db.prepare('SELECT slug,name,timezone,whatsapp,deposit_percent AS depositPercent,about,address,city,phone,category,lat,lng,listed FROM businesses WHERE id=?').get(user.businessId) });
        if (req.method === 'GET' && a === 'bookings') return send(200, admin.adminBookings(db, user, url.searchParams.get('date'), now()));
        if (req.method === 'POST' && a === 'bookings' && !parts[3]) {
          const { booking, token } = admin.adminCreateBooking(db, user, body, now());
          const business = db.prepare('SELECT * FROM businesses WHERE id=?').get(user.businessId);
          await notifyConfirmation(db, adapters, business, booking, token, baseUrl, now());
          return send(201, publicView(booking));
        }
        if (req.method === 'POST' && a === 'bookings' && parts[4] === 'status') return send(200, admin.adminSetStatus(db, user, Number(parts[3]), body.status, now()));
        // Deposit refunds: owner only, cancelled bookings only, whole deposit, at most once per payment.
        if (req.method === 'POST' && a === 'bookings' && parts[4] === 'refund') {
          admin.requireOwner(user);
          const ev = { businessId: user.businessId, actorType: 'owner', actorId: user.id, tool: 'refund_deposit', risk: 3, detail: { bookingId: Number(parts[3]) } };
          try {
            const r = await refundDeposit(db, gateway, { businessId: user.businessId, bookingId: parts[3], reason: body.reason, actor: `owner:${user.id}`, now: now() });
            logEvent(db, { ...ev, outcome: 'ok', detail: { bookingId: r.bookingId, status: r.status }, now: now() });
            return send(200, r);
          } catch (e) { logEvent(db, { ...ev, outcome: 'error', detail: { bookingId: Number(parts[3]), error: e.code }, now: now() }); throw e; }
        }
        if (a === 'approvals') { // Level 3 queue: only the owner sees and decides
          admin.requireOwner(user);
          if (req.method === 'GET' && !parts[3]) return send(200, approvals.list(user.businessId, { status: url.searchParams.get('status') || 'pending', now: now() }));
          if (req.method === 'POST' && parts[4] === 'decide') return send(200, await approvals.decide({ businessId: user.businessId, id: parts[3], decision: body.decision, deciderId: user.id, now: now() }));
        }
        if (a === 'api-keys') { // owner only; the secret is returned once, at creation
          admin.requireOwner(user);
          if (req.method === 'GET' && !parts[3]) return send(200, { keys: listKeys(db, user.businessId), scopes: SCOPES, tools: tools.describe() });
          if (req.method === 'POST' && !parts[3]) {
            const k = createKey(db, { businessId: user.businessId, userId: user.id, name: body.name, scopes: body.scopes, allowed: SCOPES, now: now() });
            logEvent(db, { businessId: user.businessId, actorType: 'owner', actorId: user.id, tool: 'create_api_key', risk: 3, outcome: 'ok', detail: { keyId: k.id, scopes: k.scopes }, now: now() });
            return send(201, k);
          }
          if (req.method === 'POST' && parts[4] === 'revoke') {
            const k = revokeKey(db, { businessId: user.businessId, id: parts[3], now: now() });
            logEvent(db, { businessId: user.businessId, actorType: 'owner', actorId: user.id, tool: 'revoke_api_key', risk: 2, outcome: 'ok', detail: { keyId: k.id }, now: now() });
            return send(200, k);
          }
        }
        if (req.method === 'GET' && a === 'activity') { admin.requireOwner(user); return send(200, listEvents(db, user.businessId, { before: url.searchParams.get('before'), limit: url.searchParams.get('limit') })); }
        if (a === 'refunds') {
          admin.requireOwner(user);
          if (req.method === 'GET' && !parts[3]) return send(200, listRefunds(db, user.businessId));
          if (req.method === 'POST' && parts[4] === 'done') return send(200, markRefundDone(db, { businessId: user.businessId, refundId: parts[3], gatewayRef: body.gatewayRef, now: now() }));
        }
        if (a === 'reviews') {
          admin.requireOwner(user);
          if (req.method === 'GET' && !parts[3]) return send(200, reviews.ownerReviews(db, user, url.searchParams));
          if (req.method === 'POST' && parts[4] === 'reply') return send(200, reviews.ownerReply(db, user, Number(parts[3]), body, now()));
          if (req.method === 'POST' && parts[4] === 'report') {
            reviews.reportReview(db, Number(parts[3]), body, { kind: 'owner', key: `owner:${user.id}`, actor: `owner:${user.id}`, businessId: user.businessId }, now());
            return send(202, { ok: true });
          }
        }
        if (req.method === 'GET' && a === 'services') return send(200, admin.adminServices(db, user));
        if (req.method === 'POST' && a === 'services') { admin.requireOwner(user); return send(200, admin.adminSaveService(db, user, parts[3] ? Number(parts[3]) : 0, body)); }
        if (req.method === 'GET' && a === 'staff') return send(200, admin.adminStaff(db, user));
        if (req.method === 'POST' && a === 'staff') { admin.requireOwner(user); return send(200, admin.adminSaveStaff(db, user, parts[3] ? Number(parts[3]) : 0, body)); }
        if (req.method === 'POST' && a === 'settings') { admin.requireOwner(user); return send(200, admin.adminSaveSettings(db, user, body)); }
        if (a === 'categories' && !parts[3]) {
          if (req.method === 'GET') return send(200, admin.adminCategories(db, user));
          if (req.method === 'POST') { admin.requireOwner(user); return send(200, admin.adminSaveCategories(db, user, body)); }
        }
        if (a === 'images') { // photos (phase 6): owner uploads, a moderator approves
          if (req.method === 'GET' && !parts[3]) return send(200, adminImages(db, user));
          if (req.method === 'GET' && parts[4] === 'file') return sendFile(imageFile(db, mediaDir, Number(parts[3]), Number(url.searchParams.get('w')) || 400, user.businessId));
          admin.requireOwner(user);
          if (req.method === 'POST' && !parts[3]) {
            if (body[TOO_LARGE]) throw new AppError(413, 'image_too_large', 'Photo is too large');
            rl.upload.hit(`b${user.businessId}`, now());
            return send(201, uploadImage(db, mediaDir, user, body, now()));
          }
          if ((req.method === 'DELETE' && parts[3] && !parts[4]) || (req.method === 'POST' && parts[4] === 'delete')) return send(200, removeImage(db, user, Number(parts[3])));
        }
        if (a === 'builder') { // Voice-to-Business V1: understand → preview (rolled back) → apply (owner only, all or nothing)
          admin.requireOwner(user);
          if (req.method === 'POST' && parts[3] === 'interpret' && !parts[4]) {
            const text = String(body.text ?? '');
            if (!text.trim() || text.length > 2000) throw new AppError(400, 'bad_text', 'Say or type what you want, up to 2000 characters');
            return send(200, interpret(text, { currentModel: snapshot(db, user.businessId).model, pending: Array.isArray(body.pending) ? body.pending : [] }));
          }
          if (req.method === 'POST' && parts[3] === 'preview' && !parts[4]) return send(200, { storefront: builderPreview(db, user, body.ops, now()), summary: (body.ops || []).map(describe) });
          if (req.method === 'POST' && parts[3] === 'apply' && !parts[4]) {
            try {
              const s = builderApply(db, user, body.ops, now());
              logEvent(db, { businessId: user.businessId, actorType: 'owner', actorId: String(user.id), agent: 'builder', tool: 'builder_apply', risk: 2, outcome: 'ok', detail: { ops: body.ops.map(o => o.op) }, now: now() });
              return send(200, { storefront: s });
            } catch (e) { logEvent(db, { businessId: user.businessId, actorType: 'owner', actorId: String(user.id), agent: 'builder', tool: 'builder_apply', risk: 2, outcome: 'error', detail: { error: e.code || 'error' }, now: now() }); throw e; }
          }
        }
        if (a === 'storefront' && !parts[4]) {
          if (req.method === 'GET' && !parts[3]) return send(200, ownerStorefront(db, user.businessId, baseUrl));
          admin.requireOwner(user);
          if (req.method === 'POST' && parts[3] === 'publish') return send(200, publish(db, user.businessId, now()));
          if (req.method === 'POST' && parts[3] === 'unpublish') return send(200, unpublish(db, user.businessId));
        }
        if (a === 'orders') { // C1b: staff may follow orders; only the owner cancels
          if (req.method === 'GET' && !parts[3]) return send(200, listOrders(db, user.businessId, { status: url.searchParams.get('status') || undefined }));
          if (req.method === 'GET' && parts[3] && !parts[4]) return send(200, orderView(db, user.businessId, parts[3]));
          if (req.method === 'POST' && parts[4] === 'status' && !parts[5]) {
            if (body.status === 'cancelled') admin.requireOwner(user);
            return send(200, setOrderStatus(db, user.businessId, parts[3], body.status, { actor: `${user.role}:${user.id}`, note: body.note, now: now() }));
          }
        }
        if (a === 'products') { // C1a: staff may read the catalogue; only the owner changes it
          if (req.method === 'GET' && !parts[3]) return send(200, listProducts(db, user.businessId, { status: url.searchParams.get('status') || undefined }));
          if (req.method === 'GET' && parts[3] && !parts[4]) return send(200, getProduct(db, user.businessId, parts[3]));
          admin.requireOwner(user);
          if (req.method === 'POST' && !parts[4]) {
            const p = saveProduct(db, { businessId: user.businessId, actor: `owner:${user.id}`, now: now() }, parts[3] ? Number(parts[3]) : 0, body);
            return send(parts[3] ? 200 : 201, p);
          }
        }
        if (a === 'variants' && parts[3] && parts[4] === 'stock') {
          admin.requireOwner(user);
          if (req.method === 'GET') return send(200, stockHistory(db, user.businessId, parts[3], url.searchParams.get('limit')));
          if (req.method === 'POST') return send(200, adjustStock(db, { businessId: user.businessId, actor: `owner:${user.id}`, now: now() }, parts[3], body));
        }
        if (req.method === 'GET' && a === 'customers') return send(200, admin.adminCustomers(db, user));
        if (req.method === 'GET' && a === 'payments') { admin.requireOwner(user); return send(200, paymentsReport(db, user, url.searchParams.get('days') || 30, now())); }
        throw new AppError(404, 'not_found', 'Not found');
      }
      if (parts[1] === 'b' && parts[2]) {
        const business = getBusiness(db, parts[2]);
        if (req.method === 'GET' && parts[3] === 'info') return send(200, { ...publicProfile(db, business, { paymentsOn: !!gateway, now: now() }), otpRequired: bookingOtp });
        if (req.method === 'GET' && parts[3] === 'reviews') return send(200, reviews.publicReviews(db, business, url.searchParams));
        if (req.method === 'GET' && parts[3] === 'storefront' && !parts[4]) return send(200, { ...publicStorefront(db, business), otpRequired: bookingOtp });
        if (req.method === 'GET' && parts[3] === 'services')
          return send(200, db.prepare('SELECT id,name,duration_min,price FROM services WHERE business_id=? AND active=1 ORDER BY id').all(business.id));
        if (req.method === 'GET' && parts[3] === 'availability') {
          const svc = getService(db, business.id, Number(url.searchParams.get('service')));
          const staff = url.searchParams.get('staff');
          const hold = url.searchParams.get('hold') ? findLiveHold(db, business.id, url.searchParams.get('hold'), now()) : null; // the holder sees its own held time
          return send(200, getAvailability(db, business, svc, url.searchParams.get('date') || '', staff ? Number(staff) : null, now(), { ignoreHoldId: hold?.id ?? 0 }));
        }
        if (req.method === 'POST' && parts[3] === 'orders' && !parts[4]) { // C1b: pay-later order from the storefront
          rl.order.hit(ip, now());
          if (!snapshot(db, business.id).modules.includes('cart')) throw new AppError(409, 'ordering_off', 'This shop does not take online orders');
          if (bookingOtp) checkPhoneProof(db, body.phoneProof, body.phone, now());
          const { phoneProof, ...request } = body;
          const r = await withIdempotency(db, { businessId: business.id, key: req.headers['idempotency-key'], request, now: now() }, async () => {
            const { order, token } = placeOrder(db, business, body, now());
            await notifyOrder(business, order, token);
            return { id: order.id, status: order.status, total: order.total, token, link: `/o/${order.id}?t=${token}` };
          });
          if (r.replayed) res.setHeader('idempotent-replay', 'true');
          return send(r.status, r.body);
        }
        if (req.method === 'GET' && parts[3] === 'holds' && parts[4] && !parts[5]) { rl.discover.hit(ip, now()); return send(200, holdView(db, business, parts[4], now())); }
        if (req.method === 'POST' && parts[3] === 'bookings') {
          // Optional Idempotency-Key header: a retry with the same key and body returns the first answer, never a second booking.
          // The phone proof is checked first, so a replay never hands out a booking without the same verified phone.
          if (bookingOtp) checkPhoneProof(db, body.phoneProof, body.phone, now());
          const { phoneProof, ...request } = body;
          const r = await withIdempotency(db, { businessId: business.id, key: req.headers['idempotency-key'], request, now: now() }, () => placeBooking(business, body));
          if (r.replayed) res.setHeader('idempotent-replay', 'true');
          return send(r.status, r.body);
        }
      }
      if (parts[1] === 'orders' && parts[2] && /^\d+$/.test(parts[2])) { // the customer's own order, through the secret link
        const token = url.searchParams.get('t') || body.token;
        if (req.method === 'GET' && !parts[3]) return send(200, customerOrder(db, parts[2], token));
        if (req.method === 'POST' && parts[3] === 'cancel' && !parts[4]) return send(200, customerCancel(db, parts[2], token, now()));
      }
      if (parts[1] === 'bookings' && parts[2]) {
        const id = Number(parts[2]);
        if (req.method === 'GET' && parts.length === 3) {
          const b = getBooking(db, id);
          if (url.searchParams.get('token') !== b.token) throw new AppError(403, 'bad_token', 'Invalid booking token');
          return send(200, publicView(b));
        }
        if (req.method === 'POST' && parts[3] === 'cancel') {
          const b = cancelBooking(db, id, body.token, now());
          await notifyCancel(db, adapters, db.prepare('SELECT * FROM businesses WHERE id=?').get(b.business_id), b, now());
          return send(200, publicView(b));
        }
        if (req.method === 'POST' && parts[3] === 'reschedule') return send(200, publicView(rescheduleBooking(db, id, body.token, body.start, now())));
        if (parts[3] === 'review') {
          if (req.method === 'GET' && !parts[4]) return send(200, reviews.reviewState(db, id, url.searchParams.get('token'), now()));
          if (req.method === 'POST') {
            rl.reviewWrite.hit(ip, now());
            if (!parts[4]) return send(201, reviews.submitReview(db, id, body, now(), reviewOpts));
            if (parts[4] === 'edit') return send(200, reviews.editReview(db, id, body, now(), reviewOpts));
            if (parts[4] === 'delete') return send(200, reviews.deleteOwnReview(db, id, body.token, now()));
          }
        }
      }
      throw new AppError(404, 'not_found', 'Not found');
    } catch (e) {
      if (e instanceof AppError) return send(e.status, { ...(e.details || {}), error: e.code, message: e.message });
      console.error(e); return send(500, { error: 'server_error', message: 'Internal error' });
    }
  }
  const server = http.createServer((req, res) => { handle(req, res).catch(e => { console.error(e); res.writeHead(500); res.end(); }); });
  return {
    server,
    approvals, // for agents and API-key routes (and tests)
    tools,
    runReminders: async () => {
      expirePending(db, now());
      pruneHolds(db, now());
      expireOrders(db, now());
      if (now() - lastEventPrune >= PRUNE_EVERY_MS) { lastEventPrune = now(); pruneEvents(db, now(), { days: limits.eventRetentionDays ?? 90 }); }
      reviews.autoComplete(db, now());
      return (await runDueReminders(db, adapters, baseUrl, now())) + (await runReviewRequests(db, adapters, baseUrl, now()));
    },
  };
}
/**
 * JSON body up to `max` bytes. A larger body is not kept or parsed: {[TOO_LARGE]: true} (the photo upload route answers 413).
 * The rest is read and dropped so the 413 reaches the client; a body far past the limit closes the connection.
 */
async function readJson(req, max = 100_000) {
  if (Number(req.headers['content-length']) > max * 4) { req.destroy(); return { [TOO_LARGE]: true }; }
  const chunks = []; let n = 0;
  for await (const c of req) { n += c.length; if (n > max * 4) { req.destroy(); break; } if (n <= max) chunks.push(c); }
  if (n > max) return { [TOO_LARGE]: true };
  try { return n ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}; } catch { return {}; }
}
const TOO_LARGE = Symbol('tooLarge');
const UPLOAD_MAX = 4_000_000; // three browser-resized sizes of one photo, base64 (see media.js LIMITS)

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const db = openDb(process.env.DB_PATH || './nobatyar.db');
  const port = Number(process.env.PORT || 3000);
  const adapters = defaultAdapters();
  // Real SMS needs the key AND SMS_LIVE=1, so a development database full of sample numbers never texts strangers by accident.
  adapters.sms = smsFromEnv();
  const bookingOtp = process.env.BOOKING_OTP !== '0';
  console.log(`OTP      : panel login by SMS code on; booking phone verification ${bookingOtp ? 'on' : 'off (BOOKING_OTP=0)'}`);
  const baseUrl = process.env.BASE_URL || `http://localhost:${port}`;
  let gateway = null;
  if (process.env.ZARINPAL_MERCHANT_ID) gateway = makeZarinpal({ merchantId: process.env.ZARINPAL_MERCHANT_ID, sandbox: process.env.ZARINPAL_SANDBOX === '1' });
  else if (process.env.PAYMENT_MODE === 'mock') gateway = makeMockGateway({ baseUrl });
  console.log(gateway ? `Payments : ${gateway.name}${process.env.ZARINPAL_SANDBOX === '1' ? ' (sandbox)' : ''}` : 'Payments : off (set ZARINPAL_MERCHANT_ID to enable deposits)');
  const map = mapConfigFromEnv();
  console.log(`Maps     : ${map.provider}${map.provider === 'osm' ? ' (set NESHAN_MAP_KEY to use Neshan)' : ''}`);
  const reviewBlocklist = (process.env.REVIEW_BLOCKLIST || '').split(',').map(s => s.trim()).filter(Boolean);
  for (const w of configWarnings()) console.warn('Warning  : ' + w);
  const trustProxy = process.env.TRUST_PROXY === '1';
  if (trustProxy) console.log('Proxy    : client IP taken from X-Forwarded-For (TRUST_PROXY=1)');
  if (!baseUrl.startsWith('https://') && process.env.NODE_ENV === 'production') console.warn('Warning  : BASE_URL is not https; payment callbacks and SMS code autofill need https');
  // Photos sit next to the database (in Docker: /data/media on the same volume) unless MEDIA_DIR says otherwise.
  const mediaDir = resolve(process.env.MEDIA_DIR || join(dirname(resolve(process.env.DB_PATH || './nobatyar.db')), 'media'));
  console.log(`Media    : ${mediaDir}`);
  const aiProvider = aiProviderFromEnv();
  console.log(aiProvider ? `AI       : ${aiProvider.name} (${aiProvider.model}), fallback to rules` : 'AI       : off (rule-based assistant; AI_ASSISTANT=1 to enable)');
  const limits = { aiDailyCalls: Number(process.env.AI_DAILY_CALLS) || undefined, aiDailyTokens: Number(process.env.AI_DAILY_TOKENS) || undefined,
    eventRetentionDays: Number(process.env.AGENT_EVENTS_RETENTION_DAYS) || undefined };
  const app = createApp({ db, adapters, gateway, baseUrl, map, reviewBlocklist, reportSalt: process.env.REPORT_SALT || undefined, bookingOtp, trustProxy, mediaDir, aiProvider, limits });
  app.server.listen(port, () => console.log(`Nobatyar API on :${port}`));
  const timers = [
    setInterval(() => app.runReminders().catch(console.error), 60_000),
    // Nightly-ish integrity check of the rating cache (every 6 h; logs and repairs any drift).
    setInterval(() => { try { const f = reviews.recomputeRatings(db); if (f.length) console.error('Rating cache repaired for businesses', f); } catch (e) { console.error(e); } }, 6 * 3600_000),
  ];
  if (process.env.BACKUP_DIR) {
    const keep = Number(process.env.BACKUP_KEEP || 14);
    const run = () => { try { console.log('Backup   :', backupDb(db, process.env.BACKUP_DIR, { keep, mediaDir })); } catch (e) { console.error('Backup failed:', e); } };
    console.log(`Backup   : daily into ${process.env.BACKUP_DIR}, keeping ${keep}`);
    run();
    timers.push(setInterval(run, 24 * 3600_000));
  }
  // `docker stop` sends SIGTERM: finish in-flight requests, then close the database cleanly.
  let stopping = false;
  const shutdown = sig => {
    if (stopping) return; stopping = true;
    console.log(`${sig}: shutting down`);
    timers.forEach(clearInterval);
    setTimeout(() => { console.error('Forced exit after 10 s'); process.exit(1); }, 10_000).unref();
    app.server.close(() => { try { db.close(); } catch { /* already closed */ } process.exit(0); });
    app.server.closeIdleConnections?.();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}
