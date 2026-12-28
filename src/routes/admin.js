import crypto from 'node:crypto';
import path from 'node:path';
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { getSettings, many, one, pool, saveSettings } from '../db.js';
import { login, logout, requireAdmin, requireOwner } from '../lib/auth.js';
import { cleanEdit, ensureEdit, matchBrightness, previewPath, removeMasks, renderEdit, saveMask, shownFile } from '../lib/edits.js';
import { isNeutral } from '../lib/grade.js';
import { HttpError, notFound } from '../lib/errors.js';
import { upload, savePublicPhoto, saveClientPhoto, removePublicPhoto, removeClientPhoto, removeTmp } from '../lib/images.js';
import { removeLogo, saveLogo } from '../lib/logo.js';
import { loginRoutes } from './logins.js';

export const adminRoutes = Router();

const limitWrongTries = rateLimit({
  windowMs: 15 * 60 * 1000, limit: 10, skipSuccessfulRequests: true, standardHeaders: true, legacyHeaders: false,
  message: { error: 'Too many wrong tries. Wait 15 minutes.' },
});
adminRoutes.post('/login', limitWrongTries, login);
adminRoutes.post('/logout', logout);
adminRoutes.use(requireAdmin);
adminRoutes.use(loginRoutes(limitWrongTries));

const str = (max, required) => ({ kind: 'str', max, required });
const int = (max) => ({ kind: 'int', max });
const bool = { kind: 'bool' };
const date = { kind: 'date' };
const link = { kind: 'link' };

const TABLES = {
  ads: { title: str(120, true), body: str(300), button_text: str(40), link, starts_on: date, ends_on: date, active: bool, sort: int(9999) },
  packages: { name: str(80, true), price: int(99999999), unit: str(40), summary: str(300), includes: str(2000), featured: bool, active: bool, sort: int(9999) },
  shoots: { title: str(120, true), category: str(40, true), location: str(80), story: str(1000), active: bool, sort: int(9999) },
  galleries: { title: str(120, true), client_name: str(100, true), amount_due: int(99999999), paid: bool, download_enabled: bool },
};
const PHOTO_TABLES = {
  shoots: { table: 'shoot_photos', key: 'shoot_id', save: (source) => savePublicPhoto(source), remove: removePublicPhoto },
  galleries: { table: 'gallery_photos', key: 'gallery_id', save: saveClientPhoto, remove: removeClientPhoto },
};

function clean(fields, body = {}, partial) {
  const out = {};
  for (const [name, f] of Object.entries(fields)) {
    if (!(name in body)) {
      if (f.required && !partial) throw new HttpError(400, `Please fill in ${name.replace('_', ' ')}.`);
      continue;
    }
    const v = body[name];
    if (f.kind === 'bool') out[name] = Boolean(v);
    else if (f.kind === 'int') {
      const n = Number(v || 0);
      if (!Number.isInteger(n) || n < 0 || n > f.max) throw new HttpError(400, `Enter a whole number for ${name.replace('_', ' ')}.`);
      out[name] = n;
    } else {
      const s = String(v ?? '').trim();
      if (f.required && !s) throw new HttpError(400, `Please fill in ${name.replace('_', ' ')}.`);
      if (f.max && s.length > f.max) throw new HttpError(400, `Keep ${name.replace('_', ' ')} under ${f.max} characters.`);
      if (f.kind === 'date' && s && !/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new HttpError(400, 'Use a valid date.');
      if (f.kind === 'link' && s && !/^(https?:\/\/|\/(?!\/)|#|tel:|mailto:)/i.test(s)) {
        throw new HttpError(400, 'A link must start with https://, / or #.');
      }
      out[name] = f.kind === 'date' ? s || null : s;
    }
  }
  return out;
}

async function uniqueSlug(table, name) {
  const base = name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'item';
  let slug = base;
  for (let i = 2; await one(`SELECT 1 FROM ${table} WHERE slug = $1`, [slug]); i++) slug = `${base}-${i}`;
  return slug;
}
async function row(table, id) {
  const r = await one(`SELECT * FROM ${table} WHERE id = $1`, [id]);
  if (!r) throw notFound('Item');
  return r;
}
async function withPhotos(table, r) {
  const p = PHOTO_TABLES[table];
  if (!p) return r;
  const photos = await many(`SELECT * FROM ${p.table} WHERE ${p.key} = $1 ORDER BY id`, [r.id]);
  return { ...r, photos: photos.map((x) => ({
    id: x.id, edit: x.edit, clean: `/api/admin/${table}/${r.id}/photos/${x.id}/clean`, version: x.edited || 'original',
    url: table === 'shoots' ? `/media/${shownFile(x)}` : `/api/gallery/${r.token}/photos/${x.id}${x.edited ? `?v=${x.edited}` : ''}`,
  })) };
}

for (const [table, fields] of Object.entries(TABLES)) {
  const order = table === 'galleries' ? 'id DESC' : 'sort, id';
  adminRoutes.get(`/${table}`, async (_req, res) => {
    const rows = await many(`SELECT * FROM ${table} ORDER BY ${order}`);
    res.json(await Promise.all(rows.map((r) => withPhotos(table, r))));
  });
  adminRoutes.post(`/${table}`, async (req, res) => {
    const v = clean(fields, req.body);
    if (table === 'packages' || table === 'shoots') v.slug = await uniqueSlug(table, v.name || v.title);
    if (table === 'galleries') v.token = crypto.randomBytes(16).toString('base64url');
    const cols = Object.keys(v);
    const created = await one(`INSERT INTO ${table} (${cols}) VALUES (${cols.map((_, i) => `$${i + 1}`)}) RETURNING *`, Object.values(v));
    res.status(201).json(await withPhotos(table, created));
  });
  adminRoutes.patch(`/${table}/:id`, async (req, res) => {
    const { id } = await row(table, req.params.id);
    const v = clean(fields, req.body, true);
    const cols = Object.keys(v);
    if (cols.length) {
      await pool.query(`UPDATE ${table} SET ${cols.map((c, i) => `${c} = $${i + 2}`)} WHERE id = $1`, [id, ...Object.values(v)]);
    };
    res.json(await withPhotos(table, await row(table, id)));
  });
  adminRoutes.delete(`/${table}/:id`, async (req, res) => {
    const { id } = await row(table, req.params.id);
    const p = PHOTO_TABLES[table];
    const files = p ? await many(`SELECT id, file, edited FROM ${p.table} WHERE ${p.key} = $1`, [id]) : [];
    await pool.query(`DELETE FROM ${table} WHERE id = $1`, [id]);
    if (files.length) await removeMasks(table, files.map((f) => f.id));
    await Promise.all(files.flatMap((f) => [f.file, f.edited]).filter(Boolean).map((f) => p.remove(f)));
    res.json({ ok: true });
  });
}

for (const [table, p] of Object.entries(PHOTO_TABLES)) {
  const findPhoto = async (galleryId, id) => {
    const photo = await one(`SELECT * FROM ${p.table} WHERE id = $1 AND ${p.key} = $2`, [id, galleryId]);
    if (!photo) throw notFound('Photo');
    return photo;
  };
  /** For the colour tab: never watermarked. With ?original the photo as it was uploaded. */
  adminRoutes.get(`/${table}/:id/photos/:photoId/clean`, async (req, res) => {
    const photo = await findPhoto(req.params.id, req.params.photoId);
    if (!('original' in req.query)) await ensureEdit(table, photo);
    res.vary('Origin').set('Cache-Control', 'private, no-cache');
    const file = previewPath(table, 'original' in req.query ? photo.file : shownFile(photo));
    res.sendFile(path.basename(file), { root: path.dirname(file), cacheControl: false });
  });
  /** Saves one photo's colours. All settings at 0 removes the edit. The uploaded photo is never changed. */
  adminRoutes.put(`/${table}/:id/photos/:photoId/edit`, async (req, res) => {
    const photo = await findPhoto(req.params.id, req.params.photoId);
    let edit = cleanEdit(req.body?.edit);
    if (req.body?.match_to && String(req.body.match_to) !== String(photo.id)) {
      const reference = await findPhoto(req.params.id, req.body.match_to);
      edit = { ...edit, match: await matchBrightness(table, reference.file, photo.file, edit.match) };
    }
    if (isNeutral(edit)) edit = null;
    if (edit && req.body.mask) await saveMask(table, photo.id, req.body.mask);
    const edited = edit && `${crypto.randomUUID()}.jpg`;
    try {
      if (edit) await renderEdit(table, { ...photo, edit }, edited);
      const { rowCount } = await pool.query(`UPDATE ${p.table} SET edit = $1, edited = $2 WHERE id = $3 AND edited IS NOT DISTINCT FROM $4`, [edit, edited, photo.id, photo.edited]);
      if (!rowCount) throw new HttpError(409, 'Someone else changed this photo at the same time. Try again.');
    } catch (err) {
      if (edited) await p.remove(edited);
      throw err;
    }
    if (photo.edited) await p.remove(photo.edited);
    if (!edit) await removeMasks(table, [photo.id]);
    const saved = await withPhotos(table, await row(table, req.params.id));
    res.json(saved.photos.find((x) => x.id === photo.id));
  });
  adminRoutes.post(`/${table}/:id/photos`, upload.single('photo'), async (req, res) => {
    if (!req.file) throw new HttpError(400, 'Choose a photo to upload.');
    try {
      const { id, client_name } = await row(table, req.params.id);
      const saved = await p.save(req.file.path, client_name);
      if (table === 'galleries') {
        // Browsers send UTF-8 names; multer reads them as latin1.
        const name = path.basename(Buffer.from(req.file.originalname, 'latin1').toString('utf8')).replace(/[\x00-\x1f<>:"/\\|?*]/g, '_') || 'photo';
        await pool.query('INSERT INTO gallery_photos (gallery_id, file, original_name, width, height) VALUES ($1, $2, $3, $4, $5)',
          [id, saved.file, name, saved.width, saved.height]);
      } else {
        await pool.query('INSERT INTO shoot_photos (shoot_id, file, width, height) VALUES ($1, $2, $3, $4)', [id, saved.file, saved.width, saved.height]);
      }
      res.status(201).json(await withPhotos(table, await row(table, id)));
    } finally {
      await removeTmp(req.file.path);
    }
  });
  adminRoutes.delete(`/${table}/:id/photos/:photoId`, async (req, res) => {
    const photo = await one(`SELECT * FROM ${p.table} WHERE id = $1 AND ${p.key} = $2`, [req.params.photoId, req.params.id]);
    if (!photo) throw notFound('Photo');
    await pool.query(`DELETE FROM ${p.table} WHERE id = $1`, [photo.id]);
    await removeMasks(table, [photo.id]);
    await p.remove(photo.file);
    if (photo.edited) await p.remove(photo.edited);
    res.json(await withPhotos(table, await row(table, req.params.id)));
  });
}

adminRoutes.get('/enquiries', async (_req, res) => res.json(await many('SELECT * FROM enquiries ORDER BY id DESC')));
adminRoutes.patch('/enquiries/:id', async (req, res) => {
  const { id } = await row('enquiries', req.params.id);
  if (!['new', 'contacted', 'booked', 'closed'].includes(req.body?.status)) throw new HttpError(400, 'Unknown status.');
  await pool.query('UPDATE enquiries SET status = $1 WHERE id = $2', [req.body.status, id]);
  res.json(await row('enquiries', id));
});
adminRoutes.delete('/enquiries/:id', async (req, res) => {
  const { id } = await row('enquiries', req.params.id);
  await pool.query('DELETE FROM enquiries WHERE id = $1', [id]);
  res.json({ ok: true });
});

adminRoutes.get('/settings', async (_req, res) => res.json(await getSettings()));
adminRoutes.post('/logo', requireOwner, upload.single('logo'), async (req, res) => {
  if (!req.file) throw new HttpError(400, 'Choose a logo to upload.');
  try {
    await saveLogo(req.file.path);
    res.status(201).json(await getSettings());
  } finally {
    await removeTmp(req.file.path);
  }
});
adminRoutes.delete('/logo', requireOwner, async (_req, res) => {
  await removeLogo();
  res.json(await getSettings());
});
adminRoutes.put('/settings', requireOwner, async (req, res) => { // includes the UPI ID that receives payments
  const b = req.body || {};
  if (!String(b.studio_name ?? '').trim()) throw new HttpError(400, 'Please fill in the studio name.');
  if (b.upi_id && !/^[\w.-]+@[\w.-]+$/.test(String(b.upi_id).trim())) throw new HttpError(400, 'A UPI ID looks like name@bank.');
  if ([b.instagram, b.instagram_baby].some((x) => x && !/^https:\/\//.test(String(x).trim()))) throw new HttpError(400, 'Paste the full Instagram link, starting with https://.');
  await saveSettings(b);
  res.json(await getSettings());
});
