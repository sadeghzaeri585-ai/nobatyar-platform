// Tool registry: the only door through which an agent, an API key or (later) an MCP client can act.
// Each tool declares a JSON schema for its input, the permission scope it needs and its risk level:
//   1 = read and recommend, 2 = a predefined reversible action, 3 = needs the owner's approval (never runs directly).
// invoke() validates the input, checks the scope, runs the tool with the caller's business (never one taken from the
// input), and writes one agent_events row for every call, allowed or not.
import { AppError, bad } from '../errors.js';
import { logEvent } from './audit.js';

/** Minimal JSON-schema check for the shapes tools use: object, string, integer, number, boolean, enum, required. */
export function validate(schema, value, path = 'input') {
  if (schema.type === 'object') {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw bad('bad_input', `${path} must be an object`);
    const props = schema.properties || {};
    for (const k of schema.required || []) if (value[k] === undefined) throw bad('bad_input', `${path}.${k} is required`);
    for (const k of Object.keys(value)) {
      if (!props[k]) { if (schema.additionalProperties === false) throw bad('bad_input', `${path}.${k} is not allowed`); continue; }
      validate(props[k], value[k], `${path}.${k}`);
    }
    return;
  }
  if (schema.enum && !schema.enum.includes(value)) throw bad('bad_input', `${path} must be one of ${schema.enum.join(', ')}`);
  if (schema.type === 'string') {
    if (typeof value !== 'string') throw bad('bad_input', `${path} must be a string`);
    if (schema.maxLength && value.length > schema.maxLength) throw bad('bad_input', `${path} is too long`);
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) throw bad('bad_input', `${path} has the wrong format`);
  } else if (schema.type === 'integer') {
    if (!Number.isInteger(value)) throw bad('bad_input', `${path} must be an integer`);
    if (schema.minimum !== undefined && value < schema.minimum) throw bad('bad_input', `${path} is too small`);
  } else if (schema.type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) throw bad('bad_input', `${path} must be a number`);
  } else if (schema.type === 'boolean') {
    if (typeof value !== 'boolean') throw bad('bad_input', `${path} must be true or false`);
  }
}

export function makeRegistry(db, tools) {
  const byName = new Map();
  for (const t of tools) {
    if (!/^[a-z][a-z0-9_]{2,40}$/.test(t.name)) throw new Error(`bad tool name ${t.name}`);
    if (![1, 2, 3].includes(t.risk)) throw new Error(`tool ${t.name}: risk must be 1, 2 or 3`);
    if (!t.scope || !t.input || typeof t.run !== 'function') throw new Error(`tool ${t.name}: scope, input and run are required`);
    if (byName.has(t.name)) throw new Error(`duplicate tool ${t.name}`);
    byName.set(t.name, t);
  }
  return {
    /** Tool descriptions (name, description, JSON schema, scope, risk), optionally only those a caller's scopes allow. */
    describe(scopes = null) {
      return [...byName.values()].filter(t => !scopes || scopes.includes(t.scope))
        .map(t => ({ name: t.name, description: t.description, inputSchema: t.input, scope: t.scope, risk: t.risk }));
    },
    /**
     * ctx: { businessId, actorType, actorId, agent?, scopes: string[], now }. Returns the tool's JSON result.
     * Risk-3 tools only file an approval request (their run() must do exactly that).
     */
    async invoke(name, input, ctx) {
      const t = byName.get(name);
      const base = { businessId: ctx.businessId, actorType: ctx.actorType, actorId: ctx.actorId, agent: ctx.agent || '', tool: name, now: ctx.now };
      if (!t) { logEvent(db, { ...base, outcome: 'denied', detail: { error: 'unknown_tool' } }); throw new AppError(404, 'unknown_tool', 'No such tool'); }
      const ev = { ...base, scope: t.scope, risk: t.risk };
      if (!ctx.scopes?.includes(t.scope)) {
        logEvent(db, { ...ev, outcome: 'denied', detail: { error: 'missing_scope' } });
        throw new AppError(403, 'missing_scope', `This key needs the ${t.scope} scope`, { scope: t.scope });
      }
      try {
        validate(t.input, input ?? {});
        const result = await t.run(input ?? {}, ctx);
        logEvent(db, { ...ev, outcome: 'ok', detail: t.auditDetail ? t.auditDetail(input, result) : null, approvalId: t.risk === 3 ? result?.id ?? null : null });
        return result;
      } catch (e) {
        logEvent(db, { ...ev, outcome: 'error', detail: { error: e?.code || 'server_error' } });
        throw e;
      }
    },
  };
}
