import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { getSettings, many, one, pool } from '../db.js';
import { HttpError, notFound } from '../lib/errors.js';
import { readLogo } from '../lib/logo.js';

export const publicRoutes = Router();

const text = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const toPhoto = (p) => ({ id: p.id, url: `/media/${p.edited || p.file}`, width: p.width, height: p.height });

/** Everything the home page needs. */
publicRoutes.get('/site', async (_req, res) => {
  const { upi_id, upi_name, ...settings } = await getSettings(); // payment details only appear inside a gallery
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  const ads = await many(`SELECT id, title, body, button_text, link, ends_on FROM ads WHERE active
    AND (starts_on IS NULL OR starts_on <= $1) AND (ends_on IS NULL OR ends_on >= $1) ORDER BY sort, id`, [today]);
  const packages = (await many('SELECT * FROM packages WHERE active ORDER BY sort, id'))
    .map((p) => ({ ...p, includes: p.includes.split('\n').filter(Boolean) }));
  const allPhotos = await many('SELECT * FROM shoot_photos ORDER BY id');
  const shoots = (await many('SELECT * FROM shoots WHERE active ORDER BY sort, id')).map((s) => {
    const photos = allPhotos.filter((p) => p.shoot_id === s.id);
    return { ...s, cover: photos[0] ? toPhoto(photos[0]) : null, photo_count: photos.length };
  }).filter((s) => s.cover);
  const demos = await many(`SELECT g.token, g.download_enabled, min(p.id) AS photo_id FROM galleries g
    JOIN gallery_photos p ON p.gallery_id = g.id WHERE g.is_demo GROUP BY g.id ORDER BY g.id`);
  res.json({ settings, ads, packages, shoots, demos });
});

publicRoutes.get('/logo', async (_req, res) => {
  const logo = await readLogo();
  if (!logo) throw notFound('Logo');
  res.set('Cache-Control', 'public, max-age=31536000, immutable').type('png').send(logo); // a new logo gets a new address
});

publicRoutes.get('/shoots/:slug', async (req, res) => {
  const shoot = await one('SELECT * FROM shoots WHERE slug = $1 AND active', [req.params.slug]);
  if (!shoot) throw notFound('Shoot');
  const photos = await many('SELECT * FROM shoot_photos WHERE shoot_id = $1 ORDER BY id', [shoot.id]);
  res.json({ ...shoot, photos: photos.map(toPhoto) });
});

const enquiryLimit = rateLimit({
  windowMs: 60 * 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false,
  message: { error: 'Too many enquiries from this connection. Please try again in an hour.' },
});
publicRoutes.post('/enquiries', enquiryLimit, async (req, res) => {
  const b = req.body || {};
  if (text(b.website, 200)) return res.status(201).json({ ok: true }); // hidden field: only bots fill it
  const name = text(b.name, 100);
  const phone = text(b.phone, 20);
  const email = text(b.email, 150);
  const date = text(b.event_date, 10);
  if (!name) throw new HttpError(400, 'Please enter your name.');
  if (!/^\+?[\d\s-]+$/.test(phone) || phone.replace(/\D/g, '').length < 10) {
    throw new HttpError(400, 'Please enter a phone number with at least 10 digits.');
  }
  if (email && !/^\S+@\S+\.\S+$/.test(email)) throw new HttpError(400, 'That email address looks incomplete.');
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new HttpError(400, 'Please pick a valid event date.');
  await pool.query(`INSERT INTO enquiries (name, phone, email, event_type, event_date, city, package, message, source)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`, [name, phone, email, text(b.event_type, 60), date || null, text(b.city, 80),
    text(b.package, 80), text(b.message, 2000), text(b.source, 120)]);
  res.status(201).json({ ok: true });
});
