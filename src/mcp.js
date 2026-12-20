// MCP server (M2): Model Context Protocol over Streamable HTTP, JSON responses only (no SSE), stateless.
// One endpoint, POST /mcp, carrying JSON-RPC 2.0. Two kinds of caller:
//   - No Authorization header: public marketplace tools (three read-only, plus propose_booking, a level 2 write that only holds a time). An outside assistant can search listed businesses, read their
//     services and free times, and PROPOSE a time. A proposal never books: it keeps the time for a few minutes and returns
//     a link; the customer confirms on Nobatyar's booking page (phone code, deposit through Zarinpal). The assistant never
//     sees the customer's phone, a booking token or a payment.
//   - Authorization: Bearer nyk_… (a business API key): that business's registry tools, filtered by the key's scopes.
//     Only level 1 (read) and level 3 (request, owner approves) tools are offered here; level 2 writes stay on the REST
//     Agent API, which has Idempotency-Key support, so a retried MCP call can never book twice.
// Every tool call goes through a registry, so it is validated, scope-checked and written to agent_events.
import { getAvailability, getService } from './availability.js';
import { AppError } from './errors.js';
import { createHold } from './holds.js';
import { makeRegistry } from './agents/registry.js';
import { businessFacts, searchBusinesses } from './assistant/tools.js';
import { isDate } from './time.js';

export const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const SERVER_INFO = { name: 'nobatyar', title: 'نوبت‌یار', version: '0.2.0' };
const INSTRUCTIONS = 'Nobatyar is an Iranian booking marketplace (salons, clinics, studios). Use only what the tools return: never invent '
  + 'businesses, prices, ratings or free times. propose_booking does not book: give the customer the returned link; the booking exists only '
  + 'after they confirm on that page. Dates are Gregorian YYYY-MM-DD in the business time zone; prices are in toman.';

const SLUG = { type: 'string', pattern: '^[a-z0-9-]{2,60}$', description: 'Business slug from search_businesses' };
const DATE = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'Local date, YYYY-MM-DD (Gregorian)' };

/** Public marketplace tools. deps: { db, paymentsOn, baseUrl, holdMin, holdsPerRequester, holdsPerBusiness }. */
export function publicTools({ db, paymentsOn, baseUrl, holdMin, holdsPerRequester, holdsPerBusiness }) {
  const listed = slug => {
    const b = db.prepare('SELECT * FROM businesses WHERE slug=? AND listed=1').get(slug);
    if (!b) throw new AppError(404, 'business_not_found', 'No listed business with this slug');
    return b;
  };
  return [
    {
      name: 'search_businesses', scope: 'public', risk: 1,
      description: 'Search listed businesses on Nobatyar by service, name or place (Persian or English text). Returns up to 5 with slug, name, area, rating and price range.',
      input: { type: 'object', required: ['q'], additionalProperties: false, properties: { q: { type: 'string', maxLength: 100 } } },
      run: (i, ctx) => ({ results: searchBusinesses(db, { q: i.q }, ctx.now) }),
      auditDetail: (_, r) => ({ count: r.results.length }),
    },
    {
      name: 'get_business', scope: 'public', risk: 1,
      description: 'Facts about one listed business: address, opening hours, services (id, duration, price in toman), cancellation policy and deposit percent.',
      input: { type: 'object', required: ['slug'], additionalProperties: false, properties: { slug: SLUG } },
      run: (i, ctx) => ({ ...businessFacts(db, listed(i.slug), ctx.now, { paymentsOn }), bookingPage: `${baseUrl}/book/${i.slug}` }),
    },
    {
      name: 'get_availability', scope: 'public', risk: 1,
      description: 'Free start times of one service on one local date. Use the "start" value of a slot with propose_booking.',
      input: { type: 'object', required: ['slug', 'serviceId', 'date'], additionalProperties: false, properties: { slug: SLUG, serviceId: { type: 'integer', minimum: 1 }, date: DATE } },
      run: (i, ctx) => {
        const b = listed(i.slug);
        if (!isDate(i.date)) throw new AppError(400, 'bad_date', 'date must be YYYY-MM-DD');
        return { date: i.date, slots: getAvailability(db, b, getService(db, b.id, i.serviceId), i.date, null, ctx.now).map(s => ({ start: s.start, time: s.time })) };
      },
      auditDetail: (i, r) => ({ serviceId: i.serviceId, date: i.date, count: r.slots.length }),
    },
    {
      name: 'propose_booking', scope: 'public', risk: 2, // writes: keeps a time for a few minutes (reversible, expires by itself)
      description: `Keep one free time for about ${holdMin} minutes and get a link where the customer confirms it (phone code and any deposit happen there). `
        + 'This does NOT book. Tell the customer the booking exists only after they confirm on the link.',
      input: { type: 'object', required: ['slug', 'serviceId', 'start'], additionalProperties: false,
        properties: { slug: SLUG, serviceId: { type: 'integer', minimum: 1 }, start: { type: 'string', maxLength: 40, description: 'The "start" of a slot from get_availability' } } },
      run: (i, ctx) => {
        const b = listed(i.slug);
        const h = createHold(db, { business: b, serviceId: i.serviceId, start: i.start, requester: ctx.requester, nowMs: ctx.now, holdMin, perRequester: holdsPerRequester, perBusiness: holdsPerBusiness });
        const link = `${baseUrl}/book/${b.slug}?service=${i.serviceId}&start=${encodeURIComponent(h.start)}${h.held ? '&hold=' + h.token : ''}`;
        return h.held
          ? { held: true, confirmUrl: link, expiresAt: new Date(h.expiresMs).toISOString(), note: 'Not booked yet. The customer must open confirmUrl and confirm before expiresAt.' }
          : { held: false, confirmUrl: link, note: 'The time is free but could not be kept (hold limit). The customer can still try to book it on confirmUrl.' };
      },
      auditDetail: (i, r) => ({ serviceId: i.serviceId, start: i.start, held: r.held }),
    },
  ];
}

const rpcError = (id, code, message, data) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data ? { data } : {}) } });
const toolResult = (data, isError = false) => ({ content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data, isError });
const asMcpTool = t => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, annotations: { readOnlyHint: t.risk === 1, destructiveHint: false, openWorldHint: false } });

/**
 * deps: { db, publicRegistry, businessRegistry }. handle(message, caller) → JSON-RPC response object, or null for a notification.
 * caller: { kind: 'public', requester } | { kind: 'key', key: { keyId, businessId, scopes } }; plus now.
 */
export function makeMcp({ db, publicRegistry, businessRegistry }) {
  const listFor = caller => caller.kind === 'key'
    ? businessRegistry.describe(caller.key.scopes).filter(t => t.risk !== 2).map(asMcpTool)
    : publicRegistry.describe(['public']).map(asMcpTool);

  async function callTool(params, caller, now) {
    const name = params?.name, args = params?.arguments ?? {};
    if (typeof name !== 'string') throw Object.assign(new Error('params.name is required'), { rpc: -32602 });
    if (caller.kind === 'key') {
      const t = businessRegistry.describe().find(x => x.name === name);
      if (!t || t.risk === 2) throw Object.assign(new Error(`Unknown tool: ${name}`), { rpc: -32602 });
      return businessRegistry.invoke(name, args, { businessId: caller.key.businessId, actorType: 'api_key', actorId: caller.key.keyId, agent: 'mcp', scopes: caller.key.scopes, now });
    }
    if (!publicRegistry.describe().some(x => x.name === name)) throw Object.assign(new Error(`Unknown tool: ${name}`), { rpc: -32602 });
    // The business (when the call names one) goes on the audit row, so its owner sees what assistants asked about it.
    const slug = typeof args?.slug === 'string' ? args.slug : null;
    const biz = slug ? db.prepare('SELECT id FROM businesses WHERE slug=? AND listed=1').get(slug) : null;
    return publicRegistry.invoke(name, args, { businessId: biz?.id ?? null, actorType: 'agent', actorId: 'mcp-public', agent: 'mcp', scopes: ['public'], requester: caller.requester, now });
  }

  async function handle(msg, caller, now) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return rpcError(msg?.id, -32600, 'Invalid Request');
    const isNotification = msg.id === undefined;
    if (isNotification) return null; // notifications/initialized, notifications/cancelled: nothing to answer
    const { id, method, params } = msg;
    try {
      if (method === 'initialize') {
        const asked = params?.protocolVersion;
        return { jsonrpc: '2.0', id, result: { protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } }, serverInfo: SERVER_INFO, instructions: INSTRUCTIONS } };
      }
      if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
      if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: listFor(caller) } };
      if (method === 'tools/call') {
        try { return { jsonrpc: '2.0', id, result: toolResult(await callTool(params, caller, now)) }; }
        catch (e) {
          if (e.rpc) throw e;
          if (e instanceof AppError) return { jsonrpc: '2.0', id, result: toolResult({ error: e.code, message: e.message }, true) };
          throw e;
        }
      }
      return rpcError(id, -32601, `Method not found: ${method}`);
    } catch (e) {
      if (e.rpc) return rpcError(id, e.rpc, e.message);
      console.error(e);
      return rpcError(id, -32603, 'Internal error');
    }
  }
  return { handle };
}

export const makePublicRegistry = (db, deps) => makeRegistry(db, publicTools({ db, ...deps }));
