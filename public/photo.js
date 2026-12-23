// Photo helpers for the panel (phase 6). The server has no image codec, so photos are cropped and resized HERE:
// centre-crop to the shape (cover 16:9, gallery 4:3, staff 1:1), then 400 / 800 / 1600 px wide WebP (JPEG where the
// browser cannot write WebP). The original file never leaves the device; the server checks type, size and shape again.
export const RATIOS = { cover: 16 / 9, gallery: 4 / 3, staff: 1 };
export const WIDTHS = [400, 800, 1600];
export const ACCEPT = 'image/jpeg,image/png,image/webp';
const QUALITY = 0.82, MAX_INPUT = 25 * 1024 * 1024;

export class PhotoError extends Error {}
const blobOf = (canvas, type) => new Promise(r => canvas.toBlob(r, type, QUALITY));

/** File → [{width, blob}] smallest first, all of one type. Throws PhotoError with a Persian message. */
export async function resizeForUpload(file, kind) {
  const ratio = RATIOS[kind];
  if (!file || !/^image\/(jpeg|png|webp)$/.test(file.type)) throw new PhotoError('فقط عکس JPEG، PNG یا WebP پذیرفته می‌شود.');
  if (file.size > MAX_INPUT) throw new PhotoError('این فایل خیلی بزرگ است (بیشتر از ۲۵ مگابایت).');
  let bmp;
  try { bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }); }
  catch { try { bmp = await createImageBitmap(file); } catch { throw new PhotoError('این عکس باز نشد؛ عکس دیگری انتخاب کنید.'); } }
  // Centre crop to the shape.
  let sx = 0, sy = 0, sw = bmp.width, sh = bmp.height;
  if (sw / sh > ratio) { const w = Math.round(sh * ratio); sx = Math.round((sw - w) / 2); sw = w; }
  else { const hh = Math.round(sw / ratio); sy = Math.round((sh - hh) / 2); sh = hh; }
  const widths = WIDTHS.filter(w => w <= sw);
  if (!widths.length) { bmp.close?.(); throw new PhotoError(`عکس کوچک است؛ عرض بخش بریده‌شده باید دست‌کم ${WIDTHS[0].toLocaleString('fa-IR')} پیکسل باشد.`); }
  const draw = (src, x, y, w0, h0, w) => {
    const c = document.createElement('canvas'); c.width = w; c.height = Math.round(w / ratio);
    const g = c.getContext('2d'); g.imageSmoothingEnabled = true; g.imageSmoothingQuality = 'high';
    g.drawImage(src, x, y, w0, h0, 0, 0, c.width, c.height); return c;
  };
  // Largest first, each smaller size drawn from the previous one (smoother than one big jump).
  const canvases = []; let prev = null;
  for (const w of [...widths].reverse()) { const c = prev ? draw(prev, 0, 0, prev.width, prev.height, w) : draw(bmp, sx, sy, sw, sh, w); canvases.unshift(c); prev = c; }
  bmp.close?.();
  const probe = await blobOf(canvases[0], 'image/webp');
  return encodeAll(canvases, probe && probe.type === 'image/webp' ? 'image/webp' : 'image/jpeg'); // older Safari cannot write WebP
}
async function encodeAll(canvases, type) {
  const out = [];
  for (const c of canvases) { const blob = await blobOf(c, type); if (!blob) throw new PhotoError('ساختن عکس انجام نشد؛ دوباره امتحان کنید.'); out.push({ width: c.width, blob }); }
  return out;
}

/** Blob → base64 (no data: prefix). */
export async function toBase64(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** A private photo (pending ones too) as an object URL, fetched with the session cookie (or a token, if given). */
export async function privateImageUrl(path, token = null) {
  // The panels send their HttpOnly session cookie automatically (same origin); a token is only for other callers.
  const r = await fetch(path, { credentials: 'same-origin', headers: token ? { authorization: 'Bearer ' + token } : {} });
  if (!r.ok) throw new Error('image ' + r.status);
  return URL.createObjectURL(await r.blob());
}
