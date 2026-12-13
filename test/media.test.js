// Phase 6: business photos. Real file type from the first bytes, shape/size checks, moderation, tenant scoping, /media, backup.
import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync, crc32 } from 'node:zlib';
import { mkdtempSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.js';
import { seedSalon, seedOwner } from '../src/seed.js';
import { createUser } from '../src/auth.js';
import { createApp } from '../src/server.js';
import { createPlatformAdmin } from '../src/platform.js';
import { publicProfile } from '../src/profile.js';
import { search } from '../src/search.js';
import { backupDb } from '../src/backup.js';
import { sniffImage, uploadImage, moderateImage, removeImage, adminImages, imageQueue, imageFile, publicMedia, publicImages, coverOf, LIMITS } from '../src/media.js';

/** A real (grey) PNG of w×h. */
function png(w, h) {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'latin1'), data]), c = Buffer.alloc(4); c.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(Buffer.alloc((w + 1) * h, 0x80))), chunk('IEND', Buffer.alloc(0))]);
}
const RATIO = { cover: 16 / 9, gallery: 4 / 3, staff: 1 };
/** The browser upload body for one photo: base64 PNG sizes of the right shape. */
const files = (kind, widths = [400, 800], shade = 0) => widths.map(w => {
  const b = png(w, Math.round(w / RATIO[kind])); b[b.length - 13] ^= shade; // vary the bytes → a different storage key
  return { width: w, data: b.toString('base64') };
});
const setup = () => {
  const db = openDb(), bid = seedSalon(db), dir = mkdtempSync(join(tmpdir(), 'ny-media-'));
  seedOwner(db, bid, '09121234567', 'pass-12345');
  const user = { id: 1, businessId: bid, role: 'owner' };
  const b2 = Number(db.prepare("INSERT INTO businesses(slug,name,timezone) VALUES('other','سالن دیگر','Asia/Tehran')").run().lastInsertRowid);
  const st2 = Number(db.prepare('INSERT INTO staff(business_id,name) VALUES(?,?)').run(b2, 'نگار').lastInsertRowid);
  const staff = db.prepare('SELECT id FROM staff WHERE business_id=? ORDER BY id').all(bid).map(r => r.id);
  return { db, bid, dir, user, other: { id: 2, businessId: b2, role: 'owner' }, st2, staff, done: () => rmSync(dir, { recursive: true, force: true }) };
};
const code = fn => { try { fn(); } catch (e) { return [e.status, e.code]; } return 'no error'; };

test('sniffImage reads the real type and size from the first bytes; anything else is refused', () => {
  assert.deepEqual(sniffImage(png(800, 450)), { mime: 'image/png', width: 800, height: 450 });
  // JPEG: APP0 and a DHT segment before the SOF2 frame header.
  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, ...Buffer.from('JFIF\0'), 1, 1, 0, 0, 1, 0, 1, 0, 0,
    0xff, 0xc4, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc2, 0x00, 0x11, 0x08, 0x01, 0x2c, 0x01, 0x90, 0x03, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(sniffImage(jpg), { mime: 'image/jpeg', width: 400, height: 300 });
  const riff = (chunk, body) => Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.from(chunk), Buffer.alloc(4), body, Buffer.alloc(8)]);
  const vp8 = Buffer.alloc(10); vp8[3] = 0x9d; vp8[4] = 0x01; vp8[5] = 0x2a; vp8.writeUInt16LE(1600, 6); vp8.writeUInt16LE(900, 8);
  assert.deepEqual(sniffImage(riff('VP8 ', vp8)), { mime: 'image/webp', width: 1600, height: 900 });
  const w1 = 399, h1 = 399, vp8l = Buffer.from([0x2f, w1 & 0xff, ((w1 >> 8) & 0x3f) | ((h1 & 3) << 6), (h1 >> 2) & 0xff, (h1 >> 10) & 0x0f]);
  assert.deepEqual(sniffImage(riff('VP8L', vp8l)), { mime: 'image/webp', width: 400, height: 400 });
  const vp8x = Buffer.alloc(10); vp8x.writeUIntLE(799, 4, 3); vp8x.writeUIntLE(599, 7, 3);
  assert.deepEqual(sniffImage(riff('VP8X', vp8x)), { mime: 'image/webp', width: 800, height: 600 });
  for (const bad of [
    Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="225"><script>alert(1)</script></svg>'),
    Buffer.from('<!doctype html><html><body>not a photo at all, just renamed</body></html>'),
    Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(40)]),
    Buffer.from([0x89, 0x50, 0x4e, 0x47]), 'not a buffer', null,
  ]) assert.equal(sniffImage(bad), null);
});

test('upload checks storage, kind, description, staff owner, type, size, shape and limits', () => {
  const t = setup();
  try {
    const up = (input, u = t.user, dir = t.dir) => uploadImage(t.db, dir, u, { alt: 'فضای سالن', ...input }, 1000);
    assert.deepEqual(code(() => up({ kind: 'cover', files: files('cover') }, t.user, null)), [503, 'media_unavailable']);
    assert.deepEqual(code(() => up({ kind: 'logo', files: files('cover') })), [400, 'bad_image']);
    assert.deepEqual(code(() => up({ kind: 'cover', alt: ' ', files: files('cover') })), [400, 'bad_alt']);
    assert.deepEqual(code(() => up({ kind: 'cover', alt: 'x'.repeat(121), files: files('cover') })), [400, 'bad_alt']);
    assert.deepEqual(code(() => up({ kind: 'staff', refId: t.st2, files: files('staff') })), [400, 'bad_staff'], 'staff of another business');
    assert.deepEqual(code(() => up({ kind: 'cover', files: [] })), [400, 'bad_image']);
    assert.deepEqual(code(() => up({ kind: 'cover', files: [{ width: 400, data: 'not base64!' }] })), [400, 'bad_image']);
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="225"></svg>'.padEnd(64)).toString('base64');
    assert.deepEqual(code(() => up({ kind: 'cover', files: [{ width: 400, data: svg }] })), [400, 'bad_image_type']);
    assert.deepEqual(code(() => up({ kind: 'cover', files: [{ width: 400, data: Buffer.alloc(LIMITS.fileBytes + 1).toString('base64') }] })), [413, 'image_too_large']);
    assert.deepEqual(code(() => up({ kind: 'cover', files: files('gallery') })), [400, 'bad_image_shape'], '4:3 is not a cover');
    assert.deepEqual(code(() => up({ kind: 'cover', files: files('cover', [800]) })), [400, 'bad_image_size'], 'sizes start at 400');
    assert.deepEqual(code(() => up({ kind: 'cover', files: [{ ...files('cover', [800])[0], width: 400 }] })), [400, 'bad_image_size'], 'claimed width must match the file');
    assert.deepEqual(code(() => up({ kind: 'cover', files: [...files('cover', [400]), ...files('cover', [400])] })), [400, 'bad_image_size']);
    assert.deepEqual(code(() => up({ kind: 'staff', refId: t.staff[0], files: [{ width: 500, data: png(500, 500).toString('base64') }] })), [400, 'bad_image_size']);

    const row = up({ kind: 'cover', alt: '  نمای   ورودی سالن ', files: files('cover', [400, 800, 1600]) });
    assert.deepEqual([row.kind, row.status, row.alt, row.variants, row.width, row.height], ['cover', 'pending', 'نمای ورودی سالن', [400, 800, 1600], 1600, 900]);
    const key = t.db.prepare('SELECT storage_key FROM images WHERE id=?').get(row.id).storage_key;
    assert.match(key, /^[0-9a-f]{64}$/);
    assert.deepEqual(readdirSync(join(t.dir, key)).sort(), ['1600.png', '400.png', '800.png']);
    // A second cover replaces the one still waiting; only one pending cover remains.
    const row2 = up({ kind: 'cover', files: files('cover', [400], 1) });
    assert.deepEqual(adminImages(t.db, t.user).images.filter(i => i.kind === 'cover').map(i => [i.id, i.status]), [[row2.id, 'pending']]);
    // Gallery: at most 12 live photos.
    for (let i = 0; i < LIMITS.gallery; i++) up({ kind: 'gallery', files: files('gallery', [400], i + 2) });
    assert.deepEqual(code(() => up({ kind: 'gallery', files: files('gallery', [400], 99) })), [409, 'gallery_full']);
    // Too many waiting for review (20 per business).
    t.db.prepare("UPDATE images SET status='approved' WHERE kind='gallery'").run();
    for (let i = 0; i < LIMITS.pending - 1; i++) up({ kind: 'staff', refId: t.staff[i % 2], files: files('staff', [400], i) }); // replaces → stays 1 pending each
    const pend = n => t.db.prepare("INSERT INTO images(business_id,kind,storage_key,mime,width,height,bytes,variants,alt_fa,created_ms) VALUES(?,?,?,?,?,?,?,?,?,?)")
      .run(t.bid, 'gallery', 'k'.repeat(64), 'image/png', 400, 300, 1, '400', 'x' + n, 1);
    const now = t.db.prepare("SELECT COUNT(*) n FROM images WHERE business_id=? AND status='pending'").get(t.bid).n;
    for (let i = now; i < LIMITS.pending; i++) pend(i);
    assert.deepEqual(code(() => up({ kind: 'cover', files: files('cover', [400], 7) })), [409, 'too_many_pending']);
  } finally { t.done(); }
});

test('moderation: nothing is public until approved; approving a cover retires the old one; reject needs a reason', () => {
  const t = setup();
  try {
    const admin = { id: createPlatformAdmin(t.db, { phone: '09350000000', name: 'ناظر', password: 'admin-pass-2026' }) }, biz =t.db.prepare('SELECT * FROM businesses WHERE id=?').get(t.bid);
    t.db.prepare('UPDATE businesses SET listed=1, lat=35.7, lng=51.4 WHERE id=?').run(t.bid);
    const a = uploadImage(t.db, t.dir, t.user, { kind: 'cover', alt: 'کاور اول', files: files('cover') }, 1);
    const key = id => t.db.prepare('SELECT storage_key FROM images WHERE id=?').get(id).storage_key;
    assert.equal(publicProfile(t.db, biz, { paymentsOn: false }).cover, null);
    assert.equal(publicMedia(t.db, t.dir, `/media/${key(a.id)}/400.png`), null, 'pending photos are not served');
    assert.equal(imageQueue(t.db, new URLSearchParams()).images[0].business, 'سالن لیلا');

    assert.deepEqual(code(() => moderateImage(t.db, admin, a.id, { action: 'reject' })), [400, 'bad_reason']);
    assert.deepEqual(code(() => moderateImage(t.db, admin, a.id, { action: 'delete' })), [400, 'bad_action']);
    assert.deepEqual(moderateImage(t.db, admin, a.id, { action: 'approve' }, 5), { id: a.id, status: 'approved' });
    const prof = publicProfile(t.db, biz, { paymentsOn: false });
    assert.equal(prof.cover.alt, 'کاور اول');
    assert.equal(prof.cover.src, `/media/${key(a.id)}/800.png`);
    assert.equal(prof.cover.srcset, `/media/${key(a.id)}/400.png 400w, /media/${key(a.id)}/800.png 800w`);
    assert.deepEqual(coverOf(t.db, t.bid), prof.cover);
    assert.equal(publicMedia(t.db, t.dir, `/media/${key(a.id)}/800.png`).type, 'image/png');
    for (const p of [`/media/${key(a.id)}/1600.png`, `/media/${key(a.id)}/800.webp`, `/media/${key(a.id)}/../x/800.png`, '/media/abc/400.png'])
      assert.equal(publicMedia(t.db, t.dir, p), null, p);
    const hit = search(t.db, new URLSearchParams(), 10).results.find(r => r.slug === 'leila');
    assert.equal(hit.cover.src, prof.cover.src, 'search cards carry the approved cover');

    // A new cover waits; the approved one stays public until the new one is approved.
    const b = uploadImage(t.db, t.dir, t.user, { kind: 'cover', alt: 'کاور دوم', files: files('cover', [400], 3) }, 6);
    assert.equal(publicProfile(t.db, biz, { paymentsOn: false }).cover.alt, 'کاور اول');
    moderateImage(t.db, admin, b.id, { action: 'approve' }, 7);
    assert.equal(publicProfile(t.db, biz, { paymentsOn: false }).cover.alt, 'کاور دوم');
    assert.equal(t.db.prepare('SELECT status FROM images WHERE id=?').get(a.id).status, 'removed');

    // Staff photo and gallery; a rejected photo keeps its reason for the owner and is never public.
    const s = uploadImage(t.db, t.dir, t.user, { kind: 'staff', refId: t.staff[0], alt: 'لیلا', files: files('staff', [400], 4) }, 8);
    const g = uploadImage(t.db, t.dir, t.user, { kind: 'gallery', alt: 'نمونه‌کار', files: files('gallery', [400], 5) }, 9);
    moderateImage(t.db, admin, s.id, { action: 'approve' }, 10);
    moderateImage(t.db, admin, g.id, { action: 'reject', reason: 'عکس قبل و بعد درمانی' }, 11);
    const p2 = publicProfile(t.db, biz, { paymentsOn: false });
    assert.equal(p2.staff.find(x => x.id === t.staff[0]).photo.alt, 'لیلا');
    assert.equal(p2.staff.find(x => x.id === t.staff[1]).photo, null);
    assert.deepEqual(p2.gallery, []);
    assert.equal(adminImages(t.db, t.user).images.find(i => i.id === g.id).rejectReason, 'عکس قبل و بعد درمانی');
    assert.equal(imageQueue(t.db, new URLSearchParams('status=rejected')).images[0].id, g.id);
    // The owner removes a photo: gone from the page and from /media.
    removeImage(t.db, t.user, s.id);
    assert.deepEqual(publicImages(t.db, t.bid).staff, {});
    assert.deepEqual(code(() => moderateImage(t.db, admin, s.id, { action: 'approve' })), [404, 'not_found']);
  } finally { t.done(); }
});

test('tenant isolation: another business cannot see, preview or remove a photo', () => {
  const t = setup();
  try {
    const a = uploadImage(t.db, t.dir, t.user, { kind: 'gallery', alt: 'فضا', files: files('gallery') }, 1);
    assert.deepEqual(adminImages(t.db, t.other).images, []);
    assert.deepEqual(code(() => removeImage(t.db, t.other, a.id)), [404, 'not_found']);
    assert.deepEqual(code(() => imageFile(t.db, t.dir, a.id, 400, t.other.businessId)), [404, 'not_found']);
    assert.equal(imageFile(t.db, t.dir, a.id, 800, t.bid).type, 'image/png');
    assert.equal(imageFile(t.db, t.dir, a.id, 1234, t.bid).body.length, Buffer.from(files('gallery')[0].data, 'base64').length, 'unknown width → smallest');
    assert.equal(adminImages(t.db, t.user).images.length, 1);
  } finally { t.done(); }
});

test('backup copies the photo files next to the database copy', () => {
  const t = setup(), out = mkdtempSync(join(tmpdir(), 'ny-bk-'));
  try {
    const a = uploadImage(t.db, t.dir, t.user, { kind: 'cover', alt: 'کاور', files: files('cover') }, 1);
    const key = t.db.prepare('SELECT storage_key FROM images WHERE id=?').get(a.id).storage_key;
    backupDb(t.db, out, { mediaDir: t.dir });
    assert.ok(existsSync(join(out, 'media', key, '800.png')));
    backupDb(t.db, out, { mediaDir: t.dir, now: new Date(Date.now() + 1000) }); // again: existing files are kept, no error
    assert.equal(readdirSync(out).filter(f => f.endsWith('.db')).length, 2);
  } finally { t.done(); rmSync(out, { recursive: true, force: true }); }
});

test('HTTP: owner uploads, staff cannot, moderator approves, /media serves approved photos only', async () => {
  const t = setup();
  createUser(t.db, { businessId: t.bid, phone: '09129998877', name: 'سارا', password: 'staff-pass-1', role: 'staff' });
  createPlatformAdmin(t.db, { phone: '09350000000', name: 'ناظر', password: 'admin-pass-2026' });
  const app = createApp({ db: t.db, mediaDir: t.dir, limits: { upload: 2 } }); // the 403 and 413 attempts are refused before the limiter
  await new Promise(r => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const j = async (path, { token, body, raw } = {}) => {
    const r = await fetch(base + path, { method: body || raw ? 'POST' : 'GET', headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: raw ?? (body && JSON.stringify(body)) });
    return [r.status, await r.json()];
  };
  try {
    const [, { token }] = await j('/api/auth/login', { body: { phone: '09121234567', password: 'pass-12345' } });
    const [, { token: st }] = await j('/api/auth/login', { body: { phone: '09129998877', password: 'staff-pass-1' } });
    const [, { token: pa }] = await j('/api/platform/login', { body: { phone: '09350000000', password: 'admin-pass-2026' } });
    const body = { kind: 'cover', alt: 'نمای سالن', files: files('cover', [400, 800, 1600]) };
    assert.equal((await j('/api/admin/images', { body }))[0], 401);
    const [s0, e0] = await j('/api/admin/images', { token: st, body });
    assert.deepEqual([s0, e0.error], [403, 'owner_only']);
    const [s1, img] = await j('/api/admin/images', { token, body });
    assert.deepEqual([s1, img.status], [201, 'pending']);
    const [s2, big] = await j('/api/admin/images', { token, raw: JSON.stringify({ ...body, pad: 'x'.repeat(4_100_000) }) });
    assert.deepEqual([s2, big.error], [413, 'image_too_large']);
    assert.equal((await j('/api/admin/images', { token: st }))[1].images.length, 1, 'staff may see the list');

    const prev = await fetch(`${base}/api/admin/images/${img.id}/file?w=800`, { headers: { authorization: 'Bearer ' + token } });
    assert.deepEqual([prev.status, prev.headers.get('content-type'), prev.headers.get('cache-control')], [200, 'image/png', 'private, no-store']);
    assert.equal((await fetch(`${base}/api/admin/images/${img.id}/file`)).status, 401);

    assert.equal((await j('/api/platform/images', { token }))[0], 401, 'an owner token is not a moderator token');
    const [s3, q] = await j('/api/platform/images', { token: pa });
    assert.deepEqual([s3, q.images.map(i => i.id)], [200, [img.id]]);
    assert.equal((await fetch(`${base}/api/platform/images/${img.id}/file?w=400`, { headers: { authorization: 'Bearer ' + pa } })).status, 200);

    const info0 = (await j('/api/b/leila/info'))[1];
    assert.equal(info0.cover, null);
    const [s4] = await j(`/api/platform/images/${img.id}`, { token: pa, body: { action: 'approve' } });
    assert.equal(s4, 200);
    const info = (await j('/api/b/leila/info'))[1];
    assert.equal(info.cover.alt, 'نمای سالن');
    const pub = await fetch(base + info.cover.src);
    assert.deepEqual([pub.status, pub.headers.get('content-type'), pub.headers.get('cache-control'), pub.headers.get('x-content-type-options')],
      [200, 'image/png', 'public, max-age=86400', 'nosniff']);

    // A pending one is 404 at /media; the owner can delete; the upload limit is per business per hour.
    const [, g] = await j('/api/admin/images', { token, body: { kind: 'gallery', alt: 'گالری', files: files('gallery', [400], 9) } });
    const gkey = t.db.prepare('SELECT storage_key FROM images WHERE id=?').get(g.id).storage_key;
    assert.equal((await fetch(`${base}/media/${gkey}/400.png`)).status, 404);
    assert.equal((await j(`/api/admin/images/${g.id}/delete`, { token: st, body: {} }))[0], 403);
    assert.deepEqual(await j(`/api/admin/images/${g.id}/delete`, { token, body: {} }), [200, { ok: true }]);
    const [s5, lim] = await j('/api/admin/images', { token, body: { kind: 'gallery', alt: 'گالری', files: files('gallery', [400], 10) } });
    assert.equal(s5, 429, JSON.stringify(lim));
  } finally { app.server.close(); t.done(); }
});
