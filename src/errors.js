export class AppError extends Error {
  /** details: extra JSON fields sent with the error (e.g. { reason } for not_eligible). */
  constructor(status, code, message, details = null) { super(message); this.status = status; this.code = code; this.details = details; }
}
export const bad = (code, msg) => new AppError(400, code, msg);
export const notFound = (code, msg) => new AppError(404, code, msg);
export const conflict = (code, msg) => new AppError(409, code, msg);
export const forbidden = (code, msg) => new AppError(403, code, msg);
