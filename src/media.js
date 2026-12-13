// Business photos (phase 6 of «کشف خدمات و جست‌وجوی هوشمند»): cover 16:9, gallery 4:3, staff 1:1.
// Node has no image codec and we add no packages, so the PANEL resizes in the browser (canvas → WebP, JPEG fallback)
// into up to three widths (400, 800, 1600). The server never decodes pixels: it checks the real file type from its
// first bytes (JPEG, PNG or WebP only; never SVG), the width and height written in the file header, the shape and the size.
// Files: <mediaDir>/<sha256 of the largest variant>/<width>.<ext>, on the same disk/volume as the database.
// Every upload waits for a moderator; /media/… serves approved photos only. Business photos are always scoped by business_id.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { AppError, bad } from './errors.js';
import { tx } from './db.js';

export const KINDS = { cover: 16 / 9, gallery: 4 / 3, staff: 1 };
export const WIDTHS = [400, 800, 1600];
export const LIMITS = { gallery: 12, pending: 20, fileBytes: 1_200_000, totalBytes: 2_500_000, alt: 120, reason: 200 };
const EXT = { 'image/webp': 'webp', 'image/jpeg': 'jpg', 'image/png': 'png' };
const MIME = Object.fromEntries(Object.entries(EXT).map(([m, e]) => [e, m]));
const KEY = /^[0-9a-f]{64}$/;

/** Real type and size from the file's first bytes: {mime, width, height}, or null for anything else (SVG, GIF, HTML, a renamed file…). */
export function sniffImage(b) {
  if (!Buffer.isBuffer(b) || b.length < 30) return null;
  // PNG: signature, then the IHDR chunk with width/height.
  if (b.readUInt32BE(0) === 0x89504e47 && b.readUInt32BE(4) === 0x0d0a1a0a && b.toString('latin1', 12, 16) === 'IHDR')
    return { mime: 'image/png', width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  // WebP: RIFF container; size in the VP8 / VP8L / VP8X chunk.
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') {
    const chunk = b.toString('latin1', 12, 16);
    if (chunk === 'VP8 ' && b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a) return { mime: 'image/webp', width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
    if (chunk === 'VP8L' && b[20] === 0x2f) return { mime: 'image/webp', width: 1 + (((b[22] & 0x3f) << 8) | b[21]), height: 1 + (((b[24] & 0x0f) << 10) | (b[23] << 2) | ((b[22] & 0xc0) >> 6)) };
    if (chunk === 'VP8X') return { mime: 'image/webp', width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) };
    return null;
  }
  // JPEG: walk the segments to the first frame header (SOF0–SOF15, not DHT/JPG/DAC).
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) return null;
      const m = b[i + 1];
      if (m === 0xff) { i++; continue; }
      if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
      const len = b.readUInt16BE(i + 2);
      if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) return { mime: 'image/jpeg', width: b.readUInt16BE(i + 7), height: b.readUInt16BE(i + 5) };
      if (len < 2) return null;
      i += 2 + len;
    }
  }
  return null;
}

const sha = b => createHash('sha256').update(b).digest('hex');
const variantsOf = row => row.variants.split(',').map(Number);
const ext = row => EXT[row.mime];

/** Public form of an approved photo: {src, srcset, width, height, alt}. */
export function imageView(row) {
  if (!row) return null;
  const ws = variantsOf(row), url = w => `/media/${row.storage_key}/${w}.${ext(row)}`;
  const mid = ws.filter(w => w <= 800).pop() || ws[0];
  return { src: url(mid), srcset: ws.map(w => `${url(w)} ${w}w`).join(', '), width: row.width, height: row.height, alt: row.alt_fa };
}

const COLS = 'id, business_id, kind, ref_id, storage_key, mime, width, height, bytes, variants, alt_fa, status, reject_reason, sort_order, created_ms, reviewed_ms';
/** Approved photos of a business for its public page: {cover, gallery[], staff: {staffId: view}}. */
export function publicImages(db, businessId) {
  const rows = db.prepare(`SELECT ${COLS} FROM images WHERE business_id=? AND status='approved' ORDER BY kind, sort_order, id`).all(businessId);
  const cover = rows.filter(r => r.kind === 'cover').pop();
  const staff = {};
  for (const r of rows.filter(x => x.kind === 'staff')) staff[r.ref_id] = imageView(r); // the newest approved wins
  return { cover: imageView(cover), gallery: rows.filter(r => r.kind === 'gallery').map(imageView), staff };
}
/** The approved cover only (search result cards). */
export function coverOf(db, businessId) {
  return imageView(db.prepare(`SELECT ${COLS} FROM images WHERE business_id=? AND kind='cover' AND status='approved' ORDER BY reviewed_ms DESC, id DESC LIMIT 1`).get(businessId));
}

const ownerRow = r => ({ id: r.id, kind: r.kind, refId: r.ref_id, status: r.status, alt: r.alt_fa, rejectReason: r.reject_reason || null,
  width: r.width, height: r.height, variants: variantsOf(r), createdMs: r.created_ms });
/** Panel list: this business's photos that are not removed, newest first per kind. */
export function adminImages(db, user) {
  const rows = db.prepare(`SELECT ${COLS} FROM images WHERE business_id=? AND status<>'removed' ORDER BY kind, sort_order, id DESC`).all(user.businessId);
  return { images: rows.map(ownerRow), limits: { gallery: LIMITS.gallery, pending: LIMITS.pending, widths: WIDTHS, ratios: KINDS } };
}

/**
 * POST /api/admin/images {kind, refId?, alt, files:[{width, data: base64}]}. Owner only (checked by the router).
 * The files are the browser-resized variants of ONE photo. Returns the new pending row.
 */
export function uploadImage(db, mediaDir, user, input, now = Date.now()) {
  if (!mediaDir) throw new AppError(503, 'media_unavailable', 'Photo storage is not configured');
  const kind = input?.kind;
  if (!Object.hasOwn(KINDS, kind)) throw bad('bad_image', 'kind must be cover, gallery or staff');
  const alt = String(input.alt ?? '').trim().replace(/\s+/g, ' ');
  if (alt.length < 2 || alt.length > LIMITS.alt) throw bad('bad_alt', `A short description (2–${LIMITS.alt} characters) is required`);
  let refId = null;
  if (kind === 'staff') {
    refId = Number(input.refId);
    if (!db.prepare('SELECT 1 FROM staff WHERE id=? AND business_id=?').get(refId, user.businessId)) throw bad('bad_staff', 'Unknown staff member');
  }
  const files = Array.isArray(input.files) ? input.files : [];
  if (!files.length || files.length > WIDTHS.length) throw bad('bad_image', 'Send 1 to 3 sizes of the photo');
  let total = 0, mime = null;
  const parts = files.map(f => {
    const data = typeof f?.data === 'string' && /^[A-Za-z0-9+/]+={0,2}$/.test(f.data) ? Buffer.from(f.data, 'base64') : null;
    if (!data || !data.length) throw bad('bad_image', 'Photo data is missing');
    if (data.length > LIMITS.fileBytes) throw new AppError(413, 'image_too_large', 'Photo is too large');
    total += data.length;
    const s = sniffImage(data);
    if (!s) throw bad('bad_image_type', 'Only JPEG, PNG or WebP photos are accepted');
    if (mime && s.mime !== mime) throw bad('bad_image', 'All sizes must have the same format');
    mime = s.mime;
    if (s.width !== Number(f.width) || !WIDTHS.includes(s.width)) throw bad('bad_image_size', `Width must be one of ${WIDTHS.join(', ')}`);
    if (Math.abs(s.width / s.height - KINDS[kind]) / KINDS[kind] > 0.02) throw bad('bad_image_shape', 'The photo is not cropped to the right shape');
    return { ...s, data };
  });
  if (total > LIMITS.totalBytes) throw new AppError(413, 'image_too_large', 'Photo is too large');
  parts.sort((a, b) => a.width - b.width);
  if (new Set(parts.map(p => p.width)).size !== parts.length || parts[0].width !== WIDTHS[0]) throw bad('bad_image_size', 'Sizes must start at 400 and not repeat');
  const largest = parts[parts.length - 1], key = sha(largest.data);

  // Limits are checked before anything is written.
  const live = db.prepare("SELECT kind, status, COUNT(*) n FROM images WHERE business_id=? AND status IN ('pending','approved') GROUP BY kind, status").all(user.businessId);
  const count = (k, s) => live.filter(r => (!k || r.kind === k) && (!s || r.status === s)).reduce((n, r) => n + r.n, 0);
  if (count(null, 'pending') >= LIMITS.pending) throw new AppError(409, 'too_many_pending', 'Too many photos are waiting for review');
  if (kind === 'gallery' && count('gallery') >= LIMITS.gallery) throw new AppError(409, 'gallery_full', `The gallery holds at most ${LIMITS.gallery} photos`);

  const dir = join(mediaDir, key);
  mkdirSync(dir, { recursive: true });
  for (const p of parts) { const f = join(dir, `${p.width}.${EXT[mime]}`); if (!existsSync(f)) writeFileSync(f, p.data); }

  return tx(db, () => {
    // A new cover / staff photo replaces one still waiting for review (the approved one stays until the new one is approved).
    if (kind !== 'gallery') db.prepare("UPDATE images SET status='removed' WHERE business_id=? AND kind=? AND ref_id IS ? AND status='pending'").run(user.businessId, kind, refId);
    const order = kind === 'gallery' ? (db.prepare("SELECT MAX(sort_order) m FROM images WHERE business_id=? AND kind='gallery'").get(user.businessId).m ?? 0) + 1 : 0;
    const id = Number(db.prepare(`INSERT INTO images(business_id, kind, ref_id, storage_key, mime, width, height, bytes, variants, alt_fa, status, sort_order, created_ms)
      VALUES(?,?,?,?,?,?,?,?,?,?,'pending',?,?)`).run(user.businessId, kind, refId, key, mime, largest.width, largest.height, total,
      parts.map(p => p.width).join(','), alt, order, now).lastInsertRowid);
    return ownerRow(db.prepare(`SELECT ${COLS} FROM images WHERE id=?`).get(id));
  });
}

/** Owner removes one of their photos (any status). The row stays as 'removed' for the record; it is no longer served. */
export function removeImage(db, user, id) {
  const r = db.prepare("UPDATE images SET status='removed' WHERE id=? AND business_id=? AND status<>'removed'").run(id, user.businessId);
  if (!r.changes) throw new AppError(404, 'not_found', 'Photo not found');
  return { ok: true };
}

/** Moderator queue: photos waiting for review (or another status), oldest first, with the business and staff name. */
export function imageQueue(db, params) {
  const status = params.get('status') || 'pending';
  if (!['pending', 'approved', 'rejected'].includes(status)) throw bad('bad_query', 'Unknown status');
  return { images: db.prepare(`SELECT i.id, i.kind, i.ref_id, i.width, i.height, i.variants, i.alt_fa, i.status, i.reject_reason, i.created_ms,
      b.name AS business, b.slug, st.name AS staff FROM images i JOIN businesses b ON b.id=i.business_id LEFT JOIN staff st ON st.id=i.ref_id AND i.kind='staff'
      WHERE i.status=? ORDER BY i.created_ms ${status === 'pending' ? 'ASC' : 'DESC'}, i.id LIMIT 100`).all(status)
    .map(r => ({ id: r.id, kind: r.kind, business: r.business, slug: r.slug, staff: r.staff || null, alt: r.alt_fa, width: r.width, height: r.height,
      variants: r.variants.split(',').map(Number), status: r.status, rejectReason: r.reject_reason || null, createdMs: r.created_ms })) };
}

/** POST /api/platform/images/:id {action: approve|reject, reason?}. Approving a cover or staff photo retires the one it replaces. */
export function moderateImage(db, admin, id, input, now = Date.now()) {
  const action = input?.action;
  if (!['approve', 'reject'].includes(action)) throw bad('bad_action', 'action must be approve or reject');
  const reason = String(input.reason ?? '').trim().slice(0, LIMITS.reason) || null;
  if (action === 'reject' && !reason) throw bad('bad_reason', 'Say why the photo is rejected (the owner sees it)');
  return tx(db, () => {
    const row = db.prepare(`SELECT ${COLS} FROM images WHERE id=?`).get(id);
    if (!row || row.status === 'removed') throw new AppError(404, 'not_found', 'Photo not found');
    if (action === 'approve' && row.kind !== 'gallery')
      db.prepare("UPDATE images SET status='removed' WHERE business_id=? AND kind=? AND ref_id IS ? AND status='approved' AND id<>?").run(row.business_id, row.kind, row.ref_id, id);
    db.prepare('UPDATE images SET status=?, reject_reason=?, reviewed_ms=?, reviewed_by=? WHERE id=?')
      .run(action === 'approve' ? 'approved' : 'rejected', action === 'reject' ? reason : null, now, admin.id, id);
    return { id, status: action === 'approve' ? 'approved' : 'rejected' };
  });
}

/** Bytes of one size of a photo, for the panel and moderator previews (any status; the caller checks who may see it). */
export function imageFile(db, mediaDir, id, width, businessId = null) {
  const row = db.prepare(`SELECT ${COLS} FROM images WHERE id=?${businessId != null ? ' AND business_id=?' : ''}`).get(...(businessId != null ? [id, businessId] : [id]));
  if (!row || !mediaDir) throw new AppError(404, 'not_found', 'Photo not found');
  const ws = variantsOf(row), w = ws.includes(width) ? width : ws[0];
  return { body: readFileSync(join(mediaDir, row.storage_key, `${w}.${ext(row)}`)), type: row.mime };
}

/** GET /media/<key>/<width>.<ext>: only files of an approved photo. Returns {body, type} or null. */
export function publicMedia(db, mediaDir, path) {
  const m = /^\/media\/([0-9a-f]{64})\/(\d{3,4})\.(webp|jpg|png)$/.exec(path);
  if (!m || !mediaDir || !KEY.test(m[1])) return null;
  const row = db.prepare("SELECT variants, mime FROM images WHERE storage_key=? AND status='approved' LIMIT 1").get(m[1]);
  if (!row || MIME[m[3]] !== row.mime || !row.variants.split(',').includes(m[2])) return null;
  try { return { body: readFileSync(join(mediaDir, m[1], `${m[2]}.${m[3]}`)), type: row.mime }; } catch { return null; }
}
