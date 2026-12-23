// Business-side tools for agents and API keys. Every tool works only on the caller's own business (ctx.businessId),
// wraps an existing engine function (no new booking logic), and returns compact JSON. Phone numbers are masked in outputs.
import { getAvailability, getService } from '../availability.js';
import * as admin from '../admin.js';
import { businessFacts, searchBusinesses } from '../assistant/tools.js';

const DATE = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'Local date, YYYY-MM-DD (Gregorian)' };
const mask = p => (p ? String(p).slice(0, 4) + '***' + String(p).slice(-3) : p);
const business = (db, id) => db.prepare('SELECT * FROM businesses WHERE id=?').get(id);

/**
 * deps: { db, approvals, paymentsOn, placeBooking(business, body, opts) } — placeBooking is the server's one public booking
 * path (deposit via the gateway, per-phone limits, confirmation message), so an agent can never skip the deposit (A1).
 * Scopes: business:read, availability:read, bookings:read, bookings:write, refunds:request.
 */
export function businessTools({ db, approvals, paymentsOn, placeBooking }) {
  return [
    {
      name: 'get_business_info', scope: 'business:read', risk: 1,
      description: 'Facts about this business: address, opening hours, services with duration and price, cancellation policy, deposit percent.',
      input: { type: 'object', properties: {}, additionalProperties: false },
      run: (_, ctx) => businessFacts(db, business(db, ctx.businessId), ctx.now, { paymentsOn }),
    },
    {
      name: 'get_availability', scope: 'availability:read', risk: 1,
      description: 'Free start times for one service on one day, optionally for one staff member.',
      input: { type: 'object', required: ['serviceId', 'date'], additionalProperties: false,
        properties: { serviceId: { type: 'integer', minimum: 1 }, date: DATE, staffId: { type: 'integer', minimum: 1 } } },
      run: (i, ctx) => {
        const b = business(db, ctx.businessId);
        return { date: i.date, slots: getAvailability(db, b, getService(db, b.id, i.serviceId), i.date, i.staffId ?? null, ctx.now) };
      },
      auditDetail: (i, r) => ({ serviceId: i.serviceId, date: i.date, count: r.slots.length }),
    },
    {
      name: 'list_bookings', scope: 'bookings:read', risk: 1,
      description: 'Bookings of this business on one local date, with status and payment status. Customer phones are masked.',
      input: { type: 'object', required: ['date'], additionalProperties: false, properties: { date: DATE } },
      run: (i, ctx) => {
        const r = admin.adminBookings(db, { businessId: ctx.businessId }, i.date, ctx.now);
        return { date: r.date, bookings: r.bookings.map(b => ({ id: b.id, time: b.time, status: b.status, payStatus: b.pay_status, service: b.service, staff: b.staff, customer: b.customer, phone: mask(b.phone) })) };
      },
      auditDetail: (i, r) => ({ date: i.date, count: r.bookings.length }),
    },
    {
      name: 'create_booking', scope: 'bookings:write', risk: 2,
      description: 'Book a free time for a customer (e.g. after a phone or chat request), with the same rules as the public booking page. If the business takes a deposit, the time is held for 15 minutes and the answer has payUrl and depositToman: send payUrl to the customer; the booking is confirmed only when they pay.',
      input: { type: 'object', required: ['serviceId', 'start', 'name', 'phone'], additionalProperties: false,
        properties: { serviceId: { type: 'integer', minimum: 1 }, start: { type: 'string', maxLength: 40, description: 'ISO time from get_availability' },
          name: { type: 'string', maxLength: 80 }, phone: { type: 'string', maxLength: 20 }, staffId: { type: 'integer', minimum: 1 },
          channel: { type: 'string', enum: ['phone', 'walkin', 'whatsapp', 'telegram', 'bale', 'eitaa', 'sms', 'web'] } } },
      run: async (i, ctx) => {
        // No customer OTP here (the business's own key vouches for the request), but the deposit, the notice time and the
        // per-phone limits are the public ones. The customer's private manage token is never handed to the agent.
        const { token, ...out } = await placeBooking(business(db, ctx.businessId), { ...i, channel: i.channel || 'phone' }, { requireProof: false });
        return out;
      },
      auditDetail: (_, r) => ({ bookingId: r.id }),
    },
    {
      name: 'request_refund', scope: 'refunds:request', risk: 3,
      description: 'Ask the owner to refund the whole deposit of a cancelled booking. Nothing is refunded until the owner approves in the panel.',
      input: { type: 'object', required: ['bookingId'], additionalProperties: false,
        properties: { bookingId: { type: 'integer', minimum: 1 }, reason: { type: 'string', maxLength: 200 } } },
      run: (i, ctx) => approvals.request({ businessId: ctx.businessId, action: 'refund_deposit', args: { bookingId: i.bookingId, reason: i.reason || '' },
        requestedBy: `${ctx.actorType}:${ctx.actorId}`, actorType: ctx.actorType, now: ctx.now }),
      auditDetail: i => ({ bookingId: i.bookingId }),
    },
    {
      name: 'search_businesses', scope: 'marketplace:read', risk: 1,
      description: 'Search listed businesses on the marketplace by text (service, name or place).',
      input: { type: 'object', required: ['q'], additionalProperties: false, properties: { q: { type: 'string', maxLength: 100 } } },
      run: (i, ctx) => ({ results: searchBusinesses(db, { q: i.q }, ctx.now) }),
      auditDetail: (_, r) => ({ count: r.results.length }),
    },
  ];
}

export const SCOPES = ['business:read', 'availability:read', 'bookings:read', 'bookings:write', 'refunds:request', 'marketplace:read'];
