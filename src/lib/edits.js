import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { Worker } from 'node:worker_threads';
import sharp from 'sharp';
import { dirs } from '../config.js';
import { one, pool } from '../db.js';
import { HttpError } from './errors.js';
import { LIMITS } from './grade.js';
import { SMALL, needsMask } from './retouch.js';

/*
 * An edited photo is a second set of files, named in the `edited` column. The uploaded photo is never
 * changed, so every edit starts from it and can be removed again.
 */
const FILES = {
  shoots: { source: (f) => path.join(dirs.public, f), preview: (f) => path.join(dirs.public, f) },
  galleries: { source: (f) => path.join(dirs.originals, f), preview: (f) => path.join(dirs.clean, `${f}.jpg`) },
};
// Read into memory first: on Windows, a file that sharp has open cannot be deleted.
const open = async (file) => sharp(await fs.readFile(file));
export const shownFile = (photo) => photo.edited || photo.file;
export const previewPath = (table, file) => FILES[table].preview(file);

export function cleanEdit(body) {
  const edit = {};
  for (const [name, [min, max]] of Object.entries(LIMITS)) {
    const n = Number(body?.[name] ?? 0);
    if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(400, `Choose a ${name} between ${min} and ${max}.`);
    edit[name] = n;
  }
  const match = Number(body?.match ?? 0);
  if (!Number.isFinite(match) || Math.abs(match) > MAX_MATCH) throw new HttpError(400, 'That brightness match is out of range.');
  if (match) edit.match = match;
  const spots = body?.spots ?? [];
  if (!Array.isArray(spots) || spots.length > 80) throw new HttpError(400, 'Erase at most 80 spots on one photo.');
  if (spots.length) {
    edit.spots = spots.map((s) => {
      const spot = Object.fromEntries(['x', 'y', 'r', 'dx', 'dy'].map((k) => [k, Number(s?.[k])]));
      if (!Object.values(spot).every((v) => Math.abs(v) <= 1) || spot.x < 0 || spot.y < 0 || !(spot.r > 0 && spot.r <= 0.1)) throw new HttpError(400, 'One of the erased spots is out of range.');
      return spot;
    });
  }
  // Areas painted with the Keep sharp brush. They are already part of the mask, and kept for the next visit.
  const keep = body?.keep ?? [];
  if (!Array.isArray(keep) || keep.length > 300) throw new HttpError(400, 'That is too much painting for one photo.');
  if (keep.length) {
    edit.keep = keep.map((k) => ({ x: Number(k?.x), y: Number(k?.y), r: Number(k?.r) }));
    if (!edit.keep.every((k) => [k.x, k.y, k.r].every((v) => v >= 0 && v <= 1))) throw new HttpError(400, 'The painting is out of range.');
  }
  return edit;
}

/** The mask from the browser: a small grey picture with three planes above each other. See retouch.js. */
export async function saveMask(table, id, base64) {
  let mask;
  try {
    const { data, info } = await sharp(Buffer.from(String(base64), 'base64'), { limitInputPixels: 640 * 1920 }).greyscale().jpeg({ quality: 82 }).toBuffer({ resolveWithObject: true });
    if (info.height % 3 === 0) mask = data;
  } catch { /* reported below */ }
  if (!mask) throw new HttpError(400, 'The outline of the people could not be read. Try again.');
  await pool.query('INSERT INTO photo_masks (kind, photo_id, mask) VALUES ($1, $2, $3) ON CONFLICT (kind, photo_id) DO UPDATE SET mask = excluded.mask', [table, id, mask]);
}
export const removeMasks = (table, ids) => pool.query('DELETE FROM photo_masks WHERE kind = $1 AND photo_id = ANY($2)', [table, ids]);
async function readMask(table, id) {
  const row = await one('SELECT mask FROM photo_masks WHERE kind = $1 AND photo_id = $2', [table, id]);
  if (!row) throw new HttpError(400, 'Open this photo in the editor and save it again, so the people in it can be found.');
  const { data, info } = await sharp(row.mask).greyscale().raw().toBuffer({ resolveWithObject: true });
  return { data, w: info.width, h: info.height / 3 };
}

async function brightness(table, file) {
  // stats() reads the input, not the result of the pipeline, so the small grey copy is made first.
  const small = await (await open(FILES[table].preview(file))).resize(200, 200, { fit: 'inside' }).greyscale().png().toBuffer();
  const { channels } = await sharp(small).stats();
  return Math.max(channels[0].mean / 255, 0.02) ** 2.2;
}
/** How many stops brighter `file` must become to match `reference`. The limit keeps bright photos from turning grey next to a night photo. */
const MAX_MATCH = 0.7;
export async function matchBrightness(table, reference, file, already = 0) {
  const stops = Math.log2(await brightness(table, reference) / await brightness(table, file));
  return Math.round(Math.max(-MAX_MATCH, Math.min(MAX_MATCH, already + stops)) * 100) / 100;
}

function editPixels(raw, job) {
  const buffer = new ArrayBuffer(raw.length);
  new Uint8Array(buffer).set(raw);
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./editWorker.js', import.meta.url), { workerData: { ...job, buffer }, transferList: [buffer] });
    worker.once('message', (done) => resolve(Buffer.from(done)));
    worker.once('error', reject);
    worker.once('exit', (code) => reject(new Error(`The photo editor stopped with code ${code}.`))); // no effect after a result
  });
}

async function draw(table, photo, name) {
  const source = await open(FILES[table].source(photo.file));
  const { exif } = await source.metadata();
  const { data: raw, info } = await source.rotate().flatten({ background: '#fff' }).toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
  const { width, height, channels } = info;
  const job = { width, height, channels, edit: photo.edit };
  if (needsMask(photo.edit)) {
    job.mask = await readMask(table, photo.id);
    const small = await sharp(raw, { raw: { width, height, channels } }).resize(SMALL, SMALL, { fit: 'inside', withoutEnlargement: true }).raw().toBuffer({ resolveWithObject: true });
    job.small = { data: small.data, ch: small.info.channels, w: small.info.width, h: small.info.height };
  }
  const data = await editPixels(raw, job);
  const image = () => {
    const s = sharp(data, { raw: { width: info.width, height: info.height, channels: info.channels } });
    const amount = photo.edit.sharpen / 100;
    return amount ? s.sharpen({ sigma: 1, m1: amount, m2: amount * 3 }) : s;
  };
  const save = async (picture, target) => {
    const tmp = path.join(dirs.tmp, crypto.randomUUID());
    try {
      await picture.toFile(tmp);
      await fs.rename(tmp, target);
    } finally {
      await fs.rm(tmp, { force: true });
    }
  };
  if (table === 'shoots') return save(image().jpeg({ quality: 84, mozjpeg: true }), FILES.shoots.source(name));
  // Keep the date the photo was taken, so phones sort the download correctly.
  const dates = exif?.toString('latin1').match(/\d{4}:\d\d:\d\d \d\d:\d\d:\d\d/g);
  const full = image().jpeg({ quality: 93, chromaSubsampling: '4:4:4' });
  if (dates) full.withExif({ IFD0: { DateTime: dates[0] }, IFD2: { DateTimeOriginal: dates[1] || dates[0] } });
  await save(full, FILES.galleries.source(name));
  return save((await open(FILES.galleries.source(name))).resize(1400, 1400, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 84 }), FILES.galleries.preview(name));
}

// One photo at a time: a full-size photo needs a lot of memory while it is open.
let queue = Promise.resolve();
export function renderEdit(table, photo, name) {
  const job = queue.then(() => draw(table, photo, name));
  queue = job.catch(() => {});
  return job;
}

const exists = (file) => fs.access(file).then(() => true, () => false);
const restoring = new Map();
/** Draws an edited photo again if its files are missing, for example when it was edited on another computer. */
export async function ensureEdit(table, photo) {
  if (!photo.edited) return;
  const { source, preview } = FILES[table];
  if (await exists(source(photo.edited)) && await exists(preview(photo.edited))) return;
  if (!restoring.has(photo.edited)) {
    restoring.set(photo.edited, renderEdit(table, photo, photo.edited).finally(() => restoring.delete(photo.edited)));
  }
  await restoring.get(photo.edited);
}
