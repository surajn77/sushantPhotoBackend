import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import sharp from 'sharp';
import { one, pool } from '../db.js';
import { HttpError } from './errors.js';
import { inspect } from './images.js';

/*
 * The logo is small, so it is kept in the settings table. That way every computer that shares the
 * database shows it, and no deploy can lose it. `logo` is its address, `logo_plate` the background it needs.
 */
const put = (values) => pool.query(
  `INSERT INTO settings SELECT * FROM unnest($1::text[], $2::text[]) ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
  [Object.keys(values), Object.values(values)],
);

/** A see-through logo needs a background: dark behind a pale logo, light behind any other. */
async function plateFor(png) {
  const { data } = await sharp(png).ensureAlpha().toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
  let solid = 0, light = 0;
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] < 128) continue;
    solid += 1;
    light += 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
  }
  if (!solid) throw new HttpError(400, 'That logo is completely see-through. Choose another file.');
  if (solid > (data.length / 4) * 0.97) return '';
  return light / solid > 170 ? 'dark' : 'light';
}

export async function saveLogo(source) {
  await inspect(source);
  const png = await sharp(await fs.readFile(source)).rotate().trim().toBuffer()
    .then((b) => sharp(b).resize(900, 360, { fit: 'inside', withoutEnlargement: true }).png({ compressionLevel: 9 }).toBuffer());
  const version = crypto.createHash('sha256').update(png).digest('hex').slice(0, 12);
  await put({ logo_data: png.toString('base64'), logo: `/api/logo?v=${version}`, logo_plate: await plateFor(png) });
}
export const removeLogo = () => pool.query("DELETE FROM settings WHERE key IN ('logo', 'logo_data', 'logo_plate')");
export async function readLogo() {
  const row = await one("SELECT value FROM settings WHERE key = 'logo_data'");
  return row && Buffer.from(row.value, 'base64');
}
