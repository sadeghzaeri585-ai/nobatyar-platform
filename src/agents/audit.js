// Agent activity log (audit). One row per tool call or sensitive action, by anyone: a customer through the assistant,
// an owner, an API key or (later) an AI agent. No message text, no secrets; phone numbers are masked before they get here.
// The owner sees their own business's rows in the panel.

export const ACTORS = ['customer', 'owner', 'staff', 'api_key', 'agent', 'system'];
export const OUTCOMES = ['ok', 'denied', 'error', 'pending_approval', 'approved', 'rejected'];

const MAX_DETAIL = 2000;
/** Keep the detail small and free of obvious secrets: drop token/proof/password/key fields, mask phone numbers. */
export function safeDetail(detail) {
  if (detail === undefined || detail === null) return null;
  const clean = JSON.stringify(detail, (k, v) => {
    if (/token|proof|password|secret|key|code/i.test(k)) return undefined;
    if (typeof v === 'string' && /^\+?\d{10,13}$/.test(v)) return v.slice(0, 4) + '***' + v.slice(-3);
    return v;
  });
  return clean.length > MAX_DETAIL ? clean.slice(0, MAX_DETAIL) : clean;
}

export function logEvent(db, { businessId = null, actorType, actorId = '', agent = '', tool, scope = '', risk = 1, outcome, detail, approvalId = null, costMicros = 0, now }) {
  if (!ACTORS.includes(actorType)) throw new Error(`bad actorType ${actorType}`);
  if (!OUTCOMES.includes(outcome)) throw new Error(`bad outcome ${outcome}`);
  db.prepare(`INSERT INTO agent_events(business_id,actor_type,actor_id,agent,tool,scope,risk,outcome,detail,approval_id,cost_micros,created_ms)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(businessId, actorType, String(actorId), agent, tool, scope, risk, outcome, safeDetail(detail), approvalId, costMicros, now);
}

/**
 * Retention: delete rows older than `days` (never less than 30), oldest first, at most `batch` rows per call so the
 * database is never locked for long. Ids grow with time, so the oldest rows are found first. Returns rows deleted.
 */
export function pruneEvents(db, nowMs, { days = 90, batch = 5000 } = {}) {
  const keep = Math.max(30, Math.floor(Number(days) || 90));
  return db.prepare('DELETE FROM agent_events WHERE id IN (SELECT id FROM agent_events WHERE created_ms < ? ORDER BY id LIMIT ?)')
    .run(nowMs - keep * 86400000, Math.max(1, Math.floor(batch))).changes;
}

/** Newest first, for one business. `before` = id cursor for paging. */
export function listEvents(db, businessId, { limit = 50, before = null } = {}) {
  const n = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const rows = before
    ? db.prepare('SELECT * FROM agent_events WHERE business_id=? AND id<? ORDER BY id DESC LIMIT ?').all(businessId, Number(before), n)
    : db.prepare('SELECT * FROM agent_events WHERE business_id=? ORDER BY id DESC LIMIT ?').all(businessId, n);
  return {
    events: rows.map(r => ({ id: r.id, actorType: r.actor_type, actorId: r.actor_id, agent: r.agent, tool: r.tool, scope: r.scope, risk: r.risk,
      outcome: r.outcome, detail: r.detail ? JSON.parse(r.detail) : null, approvalId: r.approval_id, costMicros: r.cost_micros, createdMs: r.created_ms })),
    nextBefore: rows.length === n ? rows[rows.length - 1].id : null,
  };
}
