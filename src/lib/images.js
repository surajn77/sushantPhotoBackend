import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import multer from 'multer';
import sharp from 'sharp';
import { ROOT, dirs } from '../config.js';
import { getSettings } from '../db.js';
import { HttpError } from './errors.js';

export const upload = multer({ dest: dirs.tmp, limits: { fileSize: 60 * 1024 * 1024, files: 1 } });

const FORMATS = { jpeg: 'jpg', png: 'png', webp: 'webp', tiff: 'tif', heif: 'heic' };
const escapeXml = (s) => s.replace(/[<>&'"]/g, (c) => `&#${c.charCodeAt(0)};`);

export async function inspect(file) {
  try {
    const meta = await sharp(file).metadata();
    if (FORMATS[meta.format]) return FORMATS[meta.format];
  } catch {
    /* not an image: reported below */
  }
  throw new HttpError(400, 'That file is not a photo we can read. Use JPG, PNG, WebP or TIFF.');
}

const PROOF_VERSION = 5; // raise this to redraw every watermark
const PROOF_SIZE = 800;
const BLUR_SIZE = 20; // a blurred copy keeps only this many pixels on the long side, so nothing can be sharpened back

// The font comes with the app, because a server may have no fonts at all and would draw empty boxes.
const FONT = path.join(ROOT, 'fonts', 'NotoSansDevanagari-Bold.ttf');
async function drawText(text, size, colour) {
  const { data, info } = await sharp({
    text: { text: `<span foreground="${colour}">${escapeXml(text)}</span>`, font: `Noto Sans Devanagari Bold ${size}`, fontfile: FONT, dpi: 72, rgba: true },
  }).png().toBuffer({ resolveWithObject: true });
  return { width: info.width, height: info.height, href: `data:image/png;base64,${data.toString('base64')}` };
}

async function watermark(width, height, studio, client) {
  const size = Math.round(Math.max(width, height) / 27);
  // A dark copy just behind the white one keeps the text readable on light and dark photos.
  const lines = await Promise.all([`${studio} • PROOF`, `For ${client} • Not paid`]
    .map((text) => Promise.all([drawText(text, size, 'black'), drawText(text, size, 'white')])));
  const stepX = Math.max(...lines.map(([, t]) => t.width)) + size * 1.5;
  const stepY = size * 4.4;
  const line = (x, y, [dark, light]) => `<image x="${x + 1.5}" y="${y + 1.5}" width="${dark.width}" height="${dark.height}" opacity=".4" href="${dark.href}"/>
      <image x="${x}" y="${y}" width="${light.width}" height="${light.height}" opacity=".6" href="${light.href}"/>`;
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
    <defs><pattern id="p" width="${stepX}" height="${stepY}" patternUnits="userSpaceOnUse" patternTransform="rotate(-28)">
      ${line(0, size * 0.4, lines[0])}
      ${line(size * 0.5, size * 2.6, lines[1])}
    </pattern></defs><rect width="100%" height="100%" fill="url(#p)"/></svg>`);
}

const drawing = new Map();
/**
 * File name of the watermarked preview. The name depends on the studio, the client and the design,
 * so a missing or outdated watermark is drawn again when it is needed. With `blurred` the photo cannot be recognised.
 */
export async function proofFor(file, client, blurred = false) {
  const { studio_name } = await getSettings();
  const key = crypto.createHash('sha256').update(JSON.stringify([PROOF_VERSION, studio_name, client, ...(blurred ? ['blur', BLUR_SIZE] : [])])).digest('hex').slice(0, 12);
  const name = `${file}.${key}.jpg`;
  const target = path.join(dirs.proof, name);
  if (await fs.access(target).then(() => true, () => false)) return name;
  if (!drawing.has(name)) {
    drawing.set(name, (async () => {
      let { data, info } = await sharp(path.join(dirs.clean, `${file}.jpg`))
        .resize(PROOF_SIZE, PROOF_SIZE, { fit: 'inside', withoutEnlargement: true }).toBuffer({ resolveWithObject: true });
      if (blurred) {
        const tiny = await sharp(data).resize(BLUR_SIZE, BLUR_SIZE, { fit: 'inside' }).png().toBuffer();
        data = await sharp(tiny).resize(info.width, info.height, { fit: 'fill', kernel: 'cubic' }).blur(12).png().toBuffer();
      }
      const tmp = path.join(dirs.tmp, crypto.randomUUID());
      await sharp(data).composite([{ input: await watermark(info.width, info.height, studio_name, client) }]).jpeg({ quality: 68 }).toFile(tmp);
      await fs.rename(tmp, target);
    })().finally(() => drawing.delete(name)));
  }
  await drawing.get(name);
  return name;
}

/** Website photo: one resized public copy. */
export async function savePublicPhoto(source, file = `${crypto.randomUUID()}.jpg`) {
  await inspect(source);
  const info = await sharp(source).rotate().resize(1800, 1800, { fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 82, mozjpeg: true }).toFile(path.join(dirs.public, file));
  return { file, width: info.width, height: info.height };
}

/** Client photo: untouched original plus a clean and a watermarked preview. */
export async function saveClientPhoto(source, client, name) {
  const ext = await inspect(source);
  const file = name || `${crypto.randomUUID()}.${ext}`;
  const preview = `${file}.jpg`;
  const { data, info } = await sharp(source).rotate()
    .resize(1400, 1400, { fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 84 }).toBuffer({ resolveWithObject: true });
  await fs.writeFile(path.join(dirs.clean, preview), data);
  await proofFor(file, client);
  await fs.copyFile(source, path.join(dirs.originals, file));
  return { file, width: info.width, height: info.height };
}

const remove = (...parts) => fs.rm(path.join(...parts), { force: true });
export const removePublicPhoto = (file) => remove(dirs.public, file);
export async function removeClientPhoto(file) {
  const proofs = (await fs.readdir(dirs.proof)).filter((f) => f.startsWith(file));
  await Promise.all([remove(dirs.originals, file), remove(dirs.clean, `${file}.jpg`), ...proofs.map((f) => remove(dirs.proof, f))]);
}
export const removeTmp = (file) => fs.rm(file, { force: true });
