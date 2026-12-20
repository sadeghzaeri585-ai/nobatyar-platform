// Human approval for Level 3 actions (پرداخت، بازپرداخت، کمپین عمومی، تغییر سیاست، ...).
// An agent or API key asks; the request waits in the owner's queue; on "approve" the registered executor runs once.
// The claim (pending -> approved) is a single conditional UPDATE, so two clicks cannot run the action twice.
import { AppError, bad, notFound } from '../errors.js';
import { logEvent } from './audit.js';

const DEFAULT_TTL_MS = 72 * 3_600_000;

const view = r => r && ({ id: r.id, action: r.action, args: JSON.parse(r.args), summary: r.summary, requestedBy: r.requested_by,
  status: r.status, decidedBy: r.decided_by, decidedMs: r.decided_ms, result: r.result ? JSON.parse(r.result) : null,
  createdMs: r.created_ms, expiresMs: r.expires_ms });

/**
 * executors: { [action]: { summary(args) -> Persian text, run(args, ctx) -> result } }.
 * Only registered actions can be requested, so a caller cannot invent new powers.
 */
export function makeApprovals(db, executors) {
  function expire(now) {
    db.prepare("UPDATE approvals SET status='expired' WHERE status='pending' AND expires_ms<=?").run(now);
  }
  return {
    actions: Object.keys(executors),
    request({ businessId, action, args = {}, requestedBy, actorType, now, ttlMs = DEFAULT_TTL_MS }) {
      const ex = executors[action];
      if (!ex) throw bad('unknown_action', 'This action cannot be requested');
      if (typeof args !== 'object' || args === null || Array.isArray(args)) throw bad('bad_args', 'args must be an object');
      if (ex.validate) ex.validate(args);
      const summary = String(ex.summary(args)).slice(0, 300);
      const id = db.prepare(`INSERT INTO approvals(business_id,action,args,summary,requested_by,status,created_ms,expires_ms)
        VALUES(?,?,?,?,?,'pending',?,?)`).run(businessId, action, JSON.stringify(args), summary, String(requestedBy), now, now + ttlMs).lastInsertRowid;
      logEvent(db, { businessId, actorType, actorId: requestedBy, tool: action, risk: 3, outcome: 'pending_approval', detail: args, approvalId: Number(id), now });
      return view(db.prepare('SELECT * FROM approvals WHERE id=?').get(id));
    },
    list(businessId, { status = 'pending', now }) {
      expire(now);
      const ok = ['pending', 'approved', 'rejected', 'expired', 'failed', 'all'];
      if (!ok.includes(status)) throw bad('bad_status', 'Unknown status');
      const rows = status === 'all'
        ? db.prepare('SELECT * FROM approvals WHERE business_id=? ORDER BY id DESC LIMIT 100').all(businessId)
        : db.prepare('SELECT * FROM approvals WHERE business_id=? AND status=? ORDER BY id DESC LIMIT 100').all(businessId, status);
      return rows.map(view);
    },
    /** Owner decision. decision: 'approve' | 'reject'. */
    async decide({ businessId, id, decision, deciderId, now, ctx = {} }) {
      if (!['approve', 'reject'].includes(decision)) throw bad('bad_decision', 'decision must be approve or reject');
      expire(now);
      const row = db.prepare('SELECT * FROM approvals WHERE id=? AND business_id=?').get(Number(id), businessId);
      if (!row) throw notFound('approval_not_found', 'Approval request not found');
      const to = decision === 'approve' ? 'approved' : 'rejected';
      const claimed = db.prepare("UPDATE approvals SET status=?, decided_by=?, decided_ms=? WHERE id=? AND status='pending'")
        .run(to, `owner:${deciderId}`, now, row.id).changes === 1;
      if (!claimed) throw new AppError(409, 'approval_not_pending', `This request is already ${row.status}`);
      logEvent(db, { businessId, actorType: 'owner', actorId: deciderId, tool: row.action, risk: 3, outcome: to, approvalId: row.id, now });
      if (to === 'rejected') return view(db.prepare('SELECT * FROM approvals WHERE id=?').get(row.id));
      try {
        const result = await executors[row.action].run(JSON.parse(row.args), { ...ctx, businessId, approvalId: row.id, now });
        db.prepare('UPDATE approvals SET result=? WHERE id=?').run(JSON.stringify(result ?? null), row.id);
        logEvent(db, { businessId, actorType: 'system', actorId: `approval:${row.id}`, tool: row.action, risk: 3, outcome: 'ok', approvalId: row.id, now });
      } catch (e) {
        const err = { error: e?.code || 'server_error', message: e instanceof AppError ? e.message : 'Internal error' };
        db.prepare("UPDATE approvals SET status='failed', result=? WHERE id=?").run(JSON.stringify(err), row.id);
        logEvent(db, { businessId, actorType: 'system', actorId: `approval:${row.id}`, tool: row.action, risk: 3, outcome: 'error', detail: err, approvalId: row.id, now });
        if (!(e instanceof AppError)) console.error(e);
      }
      return view(db.prepare('SELECT * FROM approvals WHERE id=?').get(row.id));
    },
  };
}
