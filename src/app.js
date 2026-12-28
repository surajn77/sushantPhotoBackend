import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import multer from 'multer';
import { config, dirs } from './config.js';
import { one } from './db.js';
import { ensureEdit } from './lib/edits.js';
import { notFound } from './lib/errors.js';
import { publicRoutes } from './routes/public.js';
import { galleryRoutes } from './routes/gallery.js';
import { adminRoutes } from './routes/admin.js';

export const app = express();
app.disable('x-powered-by');
if (config.trustProxy) app.set('trust proxy', config.trustProxy);

app.use((req, res, next) => {
  res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'X-Frame-Options': 'SAMEORIGIN' });
  const { origin } = req.headers;
  if (origin && config.frontendUrls.includes(origin)) {
    res.set({ 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Credentials': 'true', Vary: 'Origin' });
    if (req.method === 'OPTIONS') {
      return res.set({ 'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE', 'Access-Control-Allow-Headers': 'Content-Type' }).sendStatus(204);
    }
  }
  next();
});
app.use(express.json({ limit: '100kb' }));

app.use('/media', express.static(dirs.public, { maxAge: '30d', immutable: true }));
app.get('/media/:file', async (req, res) => { // an edited photo whose file is not on this server yet
  const photo = await one('SELECT * FROM shoot_photos WHERE edited = $1', [req.params.file]);
  if (!photo) throw notFound('Photo');
  await ensureEdit('shoots', photo);
  res.sendFile(photo.edited, { root: dirs.public });
});
app.use('/api/admin', adminRoutes);
app.use('/api/gallery', galleryRoutes);
app.use('/api', publicRoutes);
app.use('/api', (_req, res) => res.status(404).json({ error: 'Not found.' }));

if (config.frontendDist && fs.existsSync(path.join(config.frontendDist, 'index.html'))) {
  app.use(express.static(config.frontendDist));
  app.get('/{*any}', (_req, res) => res.sendFile('index.html', { root: config.frontendDist }));
}

app.use((err, _req, res, next) => {
  if (res.headersSent) return next(err);
  if (err instanceof multer.MulterError) {
    return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'Each photo must be under 60 MB.' : err.message });
  }
  // Badly formed ids or impossible dates in a request, reported by PostgreSQL.
  if (['22P02', '22003', '22007', '22008'].includes(err.code)) return res.status(400).json({ error: 'That request has a value we cannot read.' });
  if (['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENETUNREACH'].includes(err.code) || /connection timeout|Connection terminated/i.test(err.message)) {
    console.error('Database connection failed:', err.message);
    return res.status(503).json({ error: 'The studio database cannot be reached right now. Please try again in a minute.' });
  }
  // A photo listed in the database whose file is missing. The original message contains server paths.
  if (err.code === 'ENOENT' || /Input file is missing/.test(err.message)) {
    console.error('Photo file missing:', err.message);
    return res.status(404).json({ error: 'This photo is missing on the server. Please tell the studio.' });
  }
  const status = err.status || 500;
  if (status >= 500) console.error(err);
  res.status(status).json({ error: status >= 500 ? 'Something went wrong on our side. Please try again.' : err.message });
});
