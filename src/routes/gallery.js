import fs from 'node:fs';
import path from 'node:path';
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { ZipArchive } from 'archiver';
import QRCode from 'qrcode';
import { dirs } from '../config.js';
import { getSettings, many, one, pool } from '../db.js';
import { HttpError, notFound } from '../lib/errors.js';
import { ensureEdit, shownFile } from '../lib/edits.js';
import { proofFor } from '../lib/images.js';

/** Private client links: anyone with the token can view; only unlocked galleries can download. */
export const galleryRoutes = Router();

/** Before payment only the first photos are clear (with a watermark). The rest are sent blurred. */
const CLEAR_PHOTOS = 3;

async function find(token) {
  const g = await one('SELECT * FROM galleries WHERE token = $1', [token]);
  if (!g) throw notFound('Gallery');
  return g;
}
async function findPhoto(gallery, id) {
  const p = await one('SELECT * FROM gallery_photos WHERE id = $1 AND gallery_id = $2', [id, gallery.id]);
  if (!p) throw notFound('Photo');
  return p;
}
/** Edited photos are always JPG, whatever the upload was. */
const downloadName = (p) => (p.edited ? `${path.parse(p.original_name).name}.jpg` : p.original_name);
function mustBeUnlocked(gallery) {
  if (!gallery.download_enabled) throw new HttpError(403, 'Download opens once the studio confirms your payment.');
}

galleryRoutes.get('/:token', async (req, res) => {
  const g = await find(req.params.token);
  const s = await getSettings();
  const photos = await many('SELECT id, width, height FROM gallery_photos WHERE gallery_id = $1 ORDER BY id', [g.id]);
  let payment = null;
  // Demo galleries are public, so they must never ask a visitor for real money.
  if (!g.is_demo && !g.paid && g.amount_due > 0 && s.upi_id) {
    const link = `upi://pay?pa=${encodeURIComponent(s.upi_id)}&pn=${encodeURIComponent(s.upi_name || s.studio_name)}` +
      `&am=${g.amount_due}.00&cu=INR&tn=${encodeURIComponent(`Gallery ${g.id}`)}`;
    payment = { link, upi_id: s.upi_id, qr: await QRCode.toDataURL(link, { margin: 1, width: 360 }) };
  }
  res.set('Cache-Control', 'no-store').json({
    title: g.title, client_name: g.client_name, amount_due: g.amount_due, paid: !!g.paid,
    download_enabled: !!g.download_enabled, payment_sent: !!g.payment_ref, is_demo: !!g.is_demo,
    studio: { name: s.studio_name, logo: s.logo, logo_plate: s.logo_plate, whatsapp: s.whatsapp, phone: s.phone }, payment,
    photos: photos.map((p, i) => ({ ...p, blurred: !g.download_enabled && i >= CLEAR_PHOTOS })),
  });
});

const refLimit = rateLimit({
  windowMs: 60 * 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false,
  message: { error: 'Too many tries. Please try again in an hour.' },
});
/** The client reports a UPI reference. This never unlocks anything: the studio checks its bank first. */
galleryRoutes.post('/:token/payment', refLimit, async (req, res) => {
  const g = await find(req.params.token);
  const ref = String(req.body?.reference ?? '').replace(/\s/g, '');
  if (!/^[A-Za-z0-9]{6,35}$/.test(ref)) throw new HttpError(400, 'Enter the UPI reference number from your payment app.');
  if (!g.paid && !g.is_demo) await pool.query('UPDATE galleries SET payment_ref = $1 WHERE id = $2', [ref, g.id]);
  res.json({ ok: true });
});

galleryRoutes.get('/:token/photos/:id', async (req, res) => {
  const g = await find(req.params.token);
  const p = await findPhoto(g, req.params.id);
  await ensureEdit('galleries', p);
  res.set('Cache-Control', 'private, no-cache');
  if (g.download_enabled) return res.sendFile(`${shownFile(p)}.jpg`, { root: dirs.clean, cacheControl: false });
  const { before } = await one('SELECT count(*)::int AS before FROM gallery_photos WHERE gallery_id = $1 AND id < $2', [g.id, p.id]);
  res.sendFile(await proofFor(shownFile(p), g.client_name, before >= CLEAR_PHOTOS), { root: dirs.proof, cacheControl: false });
});

galleryRoutes.get('/:token/photos/:id/download', async (req, res) => {
  const g = await find(req.params.token);
  mustBeUnlocked(g);
  const p = await findPhoto(g, req.params.id);
  await ensureEdit('galleries', p);
  res.download(shownFile(p), downloadName(p), { root: dirs.originals });
});

galleryRoutes.get('/:token/download', async (req, res, next) => {
  const g = await find(req.params.token);
  mustBeUnlocked(g);
  const photos = await many('SELECT * FROM gallery_photos WHERE gallery_id = $1 ORDER BY id', [g.id]);
  if (!photos.length) throw notFound('Photo');
  for (const p of photos) await ensureEdit('galleries', p);
  if (photos.some((p) => !fs.existsSync(path.join(dirs.originals, shownFile(p))))) {
    throw new HttpError(404, 'Some photos are missing on the server. Please tell the studio.');
  }
  res.attachment(`${g.title.replace(/[^\p{L}\p{N} _-]/gu, '').trim() || 'photos'}.zip`);
  const zip = new ZipArchive({ store: true }); // photos are already compressed
  zip.on('error', next);
  res.on('close', () => zip.abort());
  zip.pipe(res);
  photos.forEach((p, i) => zip.file(path.join(dirs.originals, shownFile(p)), { name: `${String(i + 1).padStart(3, '0')}-${downloadName(p)}` }));
  zip.finalize();
});
