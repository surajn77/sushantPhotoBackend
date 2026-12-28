import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { setImmediate as pause } from 'node:timers/promises';
import sharp from 'sharp';
import { dirs } from '../config.js';
import { HttpError } from './errors.js';
import { LIMITS, grader } from './grade.js';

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
  return match ? { ...edit, match } : edit;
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

async function draw(table, photo, name) {
  const source = await open(FILES[table].source(photo.file));
  const { exif } = await source.metadata();
  const { data, info } = await source.rotate().flatten({ background: '#fff' }).toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
  const pixels = new Uint8ClampedArray(data.buffer, data.byteOffset, data.length);
  const grade = grader(photo.edit);
  const total = info.width * info.height;
  for (let at = 0; at < total; at += 500_000) {
    grade(pixels, info.channels, at, Math.min(total, at + 500_000));
    await pause(); // let the server answer other visitors in between
  }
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
