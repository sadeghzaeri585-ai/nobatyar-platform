// Business-side tools for agents and API keys. Every tool works only on the caller's own business (ctx.businessId),
// wraps an existing engine function (no new booking logic), and returns compact JSON. Phone numbers are masked in outputs.
import { getAvailability, getService } from '../availability.js';
import { publicView } from '../booking.js';
import * as admin from '../admin.js';
import { businessFacts, searchBusinesses } from '../assistant/tools.js';

const DATE = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'Local date, YYYY-MM-DD (Gregorian)' };
const mask = p => (p ? String(p).slice(0, 4) + '***' + String(p).slice(-3) : p);
const business = (db, id) => db.prepare('SELECT * FROM businesses WHERE id=?').get(id);

/**
 * deps: { db, approvals, paymentsOn, afterCreate(business, booking, token) } — afterCreate sends the usual confirmation.
 * Scopes: business:read, availability:read, bookings:read, bookings:write, refunds:request.
 */
export function businessTools({ db, approvals, paymentsOn, afterCreate }) {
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
      description: 'Book a free time for a customer (e.g. after a phone or chat request). Uses the same engine and checks as the panel; no deposit is taken.',
      input: { type: 'object', required: ['serviceId', 'start', 'name', 'phone'], additionalProperties: false,
        properties: { serviceId: { type: 'integer', minimum: 1 }, start: { type: 'string', maxLength: 40, description: 'ISO time from get_availability' },
          name: { type: 'string', maxLength: 80 }, phone: { type: 'string', maxLength: 20 }, staffId: { type: 'integer', minimum: 1 },
          channel: { type: 'string', enum: ['phone', 'walkin', 'whatsapp', 'telegram', 'bale', 'eitaa', 'sms', 'web'] } } },
      run: async (i, ctx) => {
        const { booking, token } = admin.adminCreateBooking(db, { businessId: ctx.businessId }, i, ctx.now);
        await afterCreate(business(db, ctx.businessId), booking, token);
        return publicView(booking);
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
