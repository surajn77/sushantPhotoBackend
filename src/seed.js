import fs from 'node:fs';
import path from 'node:path';
import { ROOT, dirs } from './config.js';
import { many, one, pool } from './db.js';
import { saveClientPhoto, savePublicPhoto } from './lib/images.js';

const photo = (id) => path.join(ROOT, 'seed-photos', `${id}.jpg`);

// Demo photos from Unsplash (free licence). Replace them with your own from the admin page.
const SHOOTS = [
  ['baraat-night', 'Baraat Night', 'Wedding', 'Demo shoot', 'Colour, noise and family, from the first dhol to the last varmala photo.',
    ['1610173827002-62c0f1f05d04', '1587271407850-8d438ca9fdf2', '1597157639073-69284dc0fdaf']],
  ['hillside-promises', 'Hillside Promises', 'Pre-wedding', 'Demo shoot', 'One hour of evening light, two people and a long walk.',
    ['1604017011826-d3b4c23f8914', '1532712938310-34cb3982ef74', '1516589178581-6cd7833ae3b2']],
  ['confetti-day', 'Confetti Day', 'Wedding', 'Demo shoot', 'A garden ceremony with everyone they love in the frame.',
    ['1583939003579-730e3918a45a', '1595407753234-0882f1e77954', '1511285560929-80b456fea0bc', '1465495976277-4387d4b0b4c6']],
  ['sunday-family', 'Sunday Family', 'Family', 'Demo shoot', 'No stiff poses. We play, they laugh, we shoot.',
    ['1609220136736-443140cffec6', '1511895426328-dc8714191300']],
  ['tiny-feet', 'Tiny Feet', 'Baby', 'Demo shoot', 'A calm session at home, planned around nap time.',
    ['1555252333-9f8e92e65df9', '1519689680058-324335c77eba']],
  ['by-the-sea', 'By the Sea', 'Pre-wedding', 'Demo shoot', 'Wind, waves and a very long veil.',
    ['1537633552985-df8429e8048b', '1606216794074-735e91aa2c92', '1519741497674-611481863552']],
  ['cake-and-balloons', 'Cake and Balloons', 'Birthday', 'Demo shoot', 'Details first, chaos after the candles.',
    ['1530103862676-de8c9debad1d', '1464349095431-e9a21285b5f3']],
  ['clean-cuts', 'Clean Cuts', 'Product', 'Demo shoot', 'Catalogue and ad photos for online sellers.',
    ['1505740420928-5e560c06d30e', '1523275335684-37898b6baf30']],
];
const PACKAGES = [
  ['mini-shoot', 'Mini Shoot', 9500, 'per session', 'Family, baby, birthday or portraits.',
    ['90 minutes, one location', '25 edited photos', 'Private online gallery'], false],
  ['pre-wedding', 'Pre-wedding', 24000, 'per day', 'A relaxed day for the two of you.',
    ['6 hours, two locations', '60 edited photos', 'One-minute reel', 'Private online gallery'], false],
  ['wedding-day', 'Wedding Day', 65000, 'per day', 'The full day, from getting ready to the send-off.',
    ['Two photographers and a videographer', '400 edited photos', 'Five-minute highlight film', 'Private online gallery'], true],
  ['full-wedding', 'Full Wedding', 145000, 'for 3 days', 'Haldi, mehndi, sangeet, wedding and reception.',
    ['Team of four with drone', '1,000 edited photos', 'Full film and three reels', '40-page printed album', 'Private online gallery'], false],
];
const GALLERY_PHOTOS = ['1610173827002-62c0f1f05d04', '1597157639073-69284dc0fdaf', '1587271407850-8d438ca9fdf2', '1465495976277-4387d4b0b4c6', '1519225421980-715cb0215aed', '1515934751635-c81c6bc9a2d8'];
const GALLERIES = [
  ['demo-locked', 'Demo wedding: payment pending', 65000, false],
  ['demo-paid', 'Demo wedding: paid', 65000, true],
];

/** Fills a new database with demo content, once. Prices and offers are examples. */
export async function seedIfEmpty() {
  if (await one("SELECT 1 FROM settings WHERE key = 'seeded'")) return;
  console.log('Adding demo content. This takes a few seconds.');
  // Resize first, so a failure here leaves the database untouched.
  const shoots = await Promise.all(SHOOTS.map(async (s) => ({ s, saved: await Promise.all(s[5].map((p) => savePublicPhoto(photo(p)))) })));
  const galleries = await Promise.all(GALLERIES.map(async (g) => ({ g, saved: await Promise.all(GALLERY_PHOTOS.map((p) => saveClientPhoto(photo(p), 'Demo client'))) })));

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const [i, { s, saved }] of shoots.entries()) {
      const { rows } = await client.query(
        'INSERT INTO shoots (slug, title, category, location, story, is_demo, sort) VALUES ($1, $2, $3, $4, $5, TRUE, $6) RETURNING id', [...s.slice(0, 5), i]);
      for (const p of saved) await client.query('INSERT INTO shoot_photos (shoot_id, file, width, height) VALUES ($1, $2, $3, $4)', [rows[0].id, p.file, p.width, p.height]);
    }
    for (const [i, p] of PACKAGES.entries()) {
      await client.query('INSERT INTO packages (slug, name, price, unit, summary, includes, featured, sort) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
        [...p.slice(0, 5), p[5].join('\n'), p[6], i]);
    }
    await client.query(`INSERT INTO ads (title, body, button_text, link, sort) VALUES
      ('Free one-minute reel', 'With every wedding day booked this season. Example offer: edit it in admin.', 'Claim the offer', '/?package=wedding-day#enquiry', 0),
      ('Product photos for online sellers', 'Clean catalogue shots, ready for your store and your ads.', 'See the shoot', '/shoots/clean-cuts', 1)`);
    for (const { g, saved } of galleries) {
      const { rows } = await client.query(
        "INSERT INTO galleries (token, title, client_name, amount_due, paid, download_enabled, is_demo) VALUES ($1, $2, 'Demo client', $3, $4, $4, TRUE) RETURNING id", g);
      for (const [i, p] of saved.entries()) {
        await client.query('INSERT INTO gallery_photos (gallery_id, file, original_name, width, height) VALUES ($1, $2, $3, $4, $5)',
          [rows[0].id, p.file, `demo-${i + 1}.jpg`, p.width, p.height]);
      }
    }
    await client.query("INSERT INTO settings VALUES ('seeded', '1')");
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Recreates demo photos whose files are missing, for example when an existing database is used on a
 * new server. File names stay the same. Photos added by the studio cannot be recreated and are left alone.
 */
export async function restoreDemoPhotos() {
  const missing = (dir, file) => !fs.existsSync(path.join(dir, file));
  let restored = 0;

  const shootRows = await many(`SELECT s.slug, p.file, p.width, p.height FROM shoot_photos p
    JOIN shoots s ON s.id = p.shoot_id WHERE s.is_demo ORDER BY p.id`);
  for (const [slug, , , , , sources] of SHOOTS) {
    const rows = shootRows.filter((r) => r.slug === slug);
    if (rows.length !== sources.length) continue; // edited by the studio: the order is no longer certain
    for (const [i, row] of rows.entries()) {
      if (!missing(dirs.public, row.file)) continue;
      await savePublicPhoto(photo(sources[i]), row.file);
      restored += 1;
    }
  }

  const galleryRows = await many(`SELECT g.client_name, p.file, p.original_name FROM gallery_photos p
    JOIN galleries g ON g.id = p.gallery_id WHERE g.is_demo ORDER BY p.id`);
  for (const row of galleryRows) {
    const source = GALLERY_PHOTOS[Number(row.original_name.match(/^demo-(\d+)\.jpg$/)?.[1]) - 1];
    if (!source || (!missing(dirs.originals, row.file) && !missing(dirs.clean, `${row.file}.jpg`))) continue;
    await saveClientPhoto(photo(source), row.client_name, row.file);
    restored += 1;
  }
  if (restored) console.log(`Restored ${restored} demo photos.`);
  return restored;
}
