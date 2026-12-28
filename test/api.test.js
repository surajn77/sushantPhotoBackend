// Run with: TEST_DATABASE_URL=postgresql://... npm test   (use an empty throwaway database)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

if (!process.env.TEST_DATABASE_URL) throw new Error('Set TEST_DATABASE_URL to a throwaway database.');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-'));
Object.assign(process.env, {
  DATABASE_URL: process.env.TEST_DATABASE_URL, DATA_DIR: dataDir, FRONTEND_URL: 'http://site.test',
  ADMIN_USER: 'admin', ADMIN_PASSWORD: 'test-password', TRUST_PROXY: '0',
});
const { initDatabase, pool } = await import('../src/db.js');
const { restoreDemoPhotos, seedIfEmpty } = await import('../src/seed.js');
const { createFirstOwner } = await import('../src/lib/users.js');
const { app } = await import('../src/app.js');

let server, base, cookie;
const call = async (method, url, body, headers = {}) => {
  const form = body instanceof FormData;
  const res = await fetch(base + url, {
    method, headers: { ...(body && !form ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body && (form ? body : JSON.stringify(body)),
  });
  const json = res.headers.get('content-type')?.includes('json');
  return { status: res.status, headers: res.headers, body: json ? await res.json() : Buffer.from(await res.arrayBuffer()) };
};
const admin = (method, url, body, as = cookie) => call(method, `/api/admin${url}`, body, { cookie: as });
const logIn = async (username, password) => {
  const res = await call('POST', '/api/admin/login', { username, password });
  return { ...res, cookie: res.headers.get('set-cookie')?.split(';')[0] };
};

before(async () => {
  await initDatabase();
  await initDatabase(); // safe to run on every start
  await createFirstOwner();
  await createFirstOwner();
  await seedIfEmpty();
  await seedIfEmpty();
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  cookie = (await logIn('admin', 'test-password')).cookie;
});
after(async () => {
  server.close();
  server.closeAllConnections();
  await pool.end();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('home page data is complete and hides payment details', async () => {
  const { body } = await call('GET', '/api/site');
  assert.equal(body.shoots.length, 8);
  assert.equal(body.packages.length, 4);
  assert.equal(body.ads.length, 2);
  assert.ok(!('upi_id' in body.settings));
  assert.equal((await call('GET', body.shoots[0].cover.url)).status, 200);
});

test('admin routes need a login', async () => {
  for (const url of ['/enquiries', '/galleries', '/settings']) assert.equal((await call('GET', `/api/admin${url}`)).status, 401);
  assert.equal((await call('POST', '/api/admin/login', { username: 'admin', password: 'wrong' })).status, 401);
});

test('the first login is created once, and only a hash of its password is stored', async () => {
  const { rows } = await pool.query('SELECT * FROM users');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].role, 'owner');
  assert.match(rows[0].password_hash, /^scrypt\$/);
  assert.ok(!JSON.stringify(rows).includes('test-password'));
  const me = (await admin('GET', '/me')).body;
  assert.equal(me.username, 'admin');
  assert.equal(me.temporary_password, true);
  assert.ok(!('password_hash' in me));
  // Supabase publishes the public schema, so a table without row level security would be readable by anyone.
  const open = await pool.query("SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' AND NOT relrowsecurity");
  assert.deepEqual(open.rows, []);
});

test('you can log in with your mobile number, email or username, and change your password', async () => {
  assert.equal((await admin('PATCH', '/me', { phone: '12345' })).status, 400);
  assert.equal((await admin('PATCH', '/me', { username: '' })).status, 400, 'one way to log in must remain');
  const me = (await admin('PATCH', '/me', { name: 'Sushant', phone: '+91 98765 43210', email: 'Owner@Studio.test', role: 'staff' })).body;
  assert.deepEqual([me.name, me.phone, me.email, me.role], ['Sushant', '9876543210', 'owner@studio.test', 'owner']);
  const other = (await logIn('098765 43210', 'test-password')).cookie;
  for (const name of ['98765-43210', ' OWNER@studio.test', 'Admin']) assert.equal((await logIn(name, 'test-password')).status, 200, name);
  const unknown = await logIn('nobody@studio.test', 'test-password');
  assert.deepEqual([unknown.status, unknown.body], [401, (await logIn('admin', 'wrong')).body], 'the reply does not show which logins exist');

  assert.equal((await admin('POST', '/me/password', { current: 'wrong', password: 'my-own-password' })).status, 400);
  assert.equal((await admin('POST', '/me/password', { current: 'test-password', password: 'short' })).status, 400);
  assert.equal((await admin('POST', '/me/password', { current: 'test-password', password: 'my-own-password' })).status, 200);
  assert.equal((await admin('GET', '/me')).body.temporary_password, false);
  assert.equal((await admin('GET', '/me', null, other)).status, 401, 'other devices are logged out');
  await createFirstOwner(); // a restart must not bring the old password back
  assert.equal((await logIn('admin', 'test-password')).status, 401);
  assert.equal((await logIn('admin', 'my-own-password')).status, 200);
});

test('an owner manages the team, and staff cannot', async () => {
  const person = { name: 'Ravi', phone: '9000000001', email: '', username: '', role: 'staff', active: true, password: 'ravi-start' };
  const ravi = (await admin('POST', '/users', person)).body;
  assert.ok(!('password_hash' in ravi));
  assert.match((await admin('POST', '/users', { ...person, name: 'Copy' })).body.error, /mobile number/);
  assert.equal((await admin('POST', '/users', { ...person, phone: '' })).status, 400);
  assert.equal((await admin('POST', '/users', { ...person, phone: '9000000002', role: 'boss' })).status, 400);

  let staff = (await logIn('9000000001', 'ravi-start')).cookie;
  assert.equal((await admin('GET', '/galleries', null, staff)).status, 200);
  for (const [method, url, body] of [['GET', '/users'], ['POST', '/users', person], ['PATCH', `/users/${ravi.id}`, { role: 'owner' }], ['PUT', '/settings', { studio_name: 'x', upi_id: 'thief@bank' }]]) {
    assert.equal((await admin(method, url, body, staff)).status, 403, `${method} ${url}`);
  }
  assert.equal((await admin('PATCH', '/me', { role: 'owner', active: true }, staff)).body.role, 'staff');

  await admin('PATCH', `/users/${ravi.id}`, { password: 'ravi-second' });
  assert.equal((await admin('GET', '/me', null, staff)).status, 401, 'a new password logs the person out');
  staff = (await logIn('9000000001', 'ravi-second')).cookie;
  await admin('PATCH', `/users/${ravi.id}`, { active: false });
  assert.equal((await admin('GET', '/me', null, staff)).status, 401, 'a login that is turned off stops working');
  assert.equal((await logIn('9000000001', 'ravi-second')).status, 403);

  const me = (await admin('GET', '/me')).body;
  assert.equal((await admin('PATCH', `/users/${me.id}`, { active: false })).status, 400, 'an owner cannot lock themselves out');
  assert.equal((await admin('DELETE', `/users/${me.id}`)).status, 400);
  assert.equal((await admin('DELETE', `/users/${ravi.id}`)).status, 200);
  assert.equal((await admin('GET', '/users')).body.length, 1);
});

test('enquiries are checked, saved and updated', async () => {
  assert.equal((await call('POST', '/api/enquiries', { name: 'A', phone: '123' })).status, 400);
  assert.equal((await call('POST', '/api/enquiries', { name: 'A', phone: '9000000000', event_date: '2027-02-31' })).status, 400);
  assert.equal((await call('POST', '/api/enquiries', { name: 'Test', phone: '90000 00000', event_date: '2027-02-14', source: 'instagram / reel' })).status, 201);
  assert.equal((await call('POST', '/api/enquiries', { name: 'Bot', phone: '9000000000', website: 'spam' })).status, 201);
  const { body } = await admin('GET', '/enquiries');
  assert.equal(body.length, 1);
  assert.equal(body[0].event_date, '2027-02-14');
  assert.equal((await admin('PATCH', `/enquiries/${body[0].id}`, { status: 'booked' })).body.status, 'booked');
});

test('ads follow their dates and refuse unsafe links', async () => {
  assert.equal((await admin('POST', '/ads', { title: 'x', link: 'javascript:alert(1)' })).status, 400);
  const old = (await admin('POST', '/ads', { title: 'Old', ends_on: '2020-01-01', active: true })).body;
  assert.ok(!(await call('GET', '/api/site')).body.ads.some((a) => a.id === old.id));
  await admin('PATCH', `/ads/${old.id}`, { ends_on: '' });
  assert.ok((await call('GET', '/api/site')).body.ads.some((a) => a.id === old.id));
});

test('a gallery stays locked until the studio opens it', async () => {
  await admin('PUT', '/settings', { studio_name: 'Test Studio', upi_id: 'studio@bank' });
  const proofs = fs.readdirSync(path.join(dataDir, 'proof')).length;
  let g = (await admin('POST', '/galleries', { title: 'Asha & Ravi', client_name: 'Asha', amount_due: 5000 })).body;
  assert.ok(g.token.length >= 20);
  const original = fs.readFileSync(new URL('../seed-photos/1523275335684-37898b6baf30.jpg', import.meta.url));
  const form = new FormData();
  form.append('photo', new Blob([original]), 'फोटो.jpg');
  g = (await admin('POST', `/galleries/${g.id}/photos`, form)).body;
  const url = `/api/gallery/${g.token}`;
  const photo = `${url}/photos/${g.photos[0].id}`;

  assert.equal((await call('GET', '/api/gallery/demo-locked')).body.payment, null, 'demo must not take money');
  const locked = (await call('GET', url)).body;
  assert.match(locked.payment.link, /^upi:\/\/pay\?pa=studio%40bank&.*am=5000\.00/);
  const first = await call('GET', photo);
  await admin('PATCH', `/galleries/${g.id}`, { client_name: 'Asha Rao' });
  const proof = await call('GET', photo);
  assert.ok(!proof.body.equals(first.body), 'the watermark follows the client name');
  assert.equal(proof.status, 200);
  assert.equal((await call('GET', `${photo}/download`)).status, 403);
  assert.equal((await call('GET', `${url}/download`)).status, 403);

  await call('POST', `${url}/payment`, { reference: '123456789012' });
  assert.equal((await call('GET', `${photo}/download`)).status, 403, 'a client claim must not unlock');

  await admin('PATCH', `/galleries/${g.id}`, { paid: true, download_enabled: true });
  const clean = await call('GET', photo);
  assert.ok(!clean.body.equals(proof.body));
  const file = await call('GET', `${photo}/download`);
  assert.ok(file.body.equals(original), 'client gets the untouched original');
  const zip = await call('GET', `${url}/download`);
  assert.equal(zip.body.subarray(0, 2).toString(), 'PK');

  const other = (await call('GET', '/api/gallery/demo-paid')).body.photos[0].id;
  assert.equal((await call('GET', `${url}/photos/${other}`)).status, 404, 'no access to another gallery');

  const stored = fs.readdirSync(path.join(dataDir, 'originals')).length;
  await admin('DELETE', `/galleries/${g.id}`);
  assert.equal(fs.readdirSync(path.join(dataDir, 'originals')).length, stored - 1);
  assert.equal(fs.readdirSync(path.join(dataDir, 'proof')).length, proofs, 'its previews are deleted too');
  assert.equal((await call('GET', url)).status, 404);
});

test('before payment only the first three photos are clear', async () => {
  const sharp = (await import('sharp')).default;
  const g = (await admin('POST', '/galleries', { title: 'Blur', client_name: 'Asha' })).body;
  const original = fs.readFileSync(new URL('../seed-photos/1523275335684-37898b6baf30.jpg', import.meta.url));
  for (let i = 0; i < 4; i += 1) {
    const form = new FormData();
    form.append('photo', new Blob([original]), `${i}.jpg`);
    await admin('POST', `/galleries/${g.id}/photos`, form);
  }
  const url = `/api/gallery/${g.token}`;
  const { photos } = (await call('GET', url)).body;
  assert.deepEqual(photos.map((p) => p.blurred), [false, false, false, true]);
  const get = async (p) => (await call('GET', `${url}/photos/${p.id}`)).body;
  const [clear, third, blurred] = [await get(photos[0]), await get(photos[2]), await get(photos[3])];
  assert.ok(clear.equals(third));
  assert.ok(!blurred.equals(clear), 'the server itself sends a blurred copy');
  const size = async (b) => { const m = await sharp(b).metadata(); return [m.width, m.height]; };
  assert.deepEqual(await size(blurred), await size(clear));
  await admin('PATCH', `/galleries/${g.id}`, { download_enabled: true });
  assert.ok((await call('GET', url)).body.photos.every((p) => !p.blurred));
  assert.ok((await get(photos[3])).equals(await get(photos[0])), 'clear after unlocking');
  await admin('DELETE', `/galleries/${g.id}`);
});

test('a colour edit reaches the client, and removing it brings the upload back', async () => {
  const sharp = (await import('sharp')).default;
  const g = (await admin('POST', '/galleries', { title: 'Colour', client_name: 'Asha' })).body;
  const taken = { IFD2: { DateTimeOriginal: '2026:02:14 18:30:00' } };
  const shot = (grey) => sharp({ create: { width: 300, height: 200, channels: 3, background: { r: grey, g: grey, b: grey } } });
  const uploads = [await shot(120).jpeg().withExif(taken).withMetadata({ orientation: 6 }).toBuffer(), await shot(100).png().toBuffer(), await shot(140).greyscale().toColourspace('b-w').png().toBuffer()];
  let photos;
  for (const [i, u] of uploads.entries()) {
    const form = new FormData();
    form.append('photo', new Blob([u]), i ? `${i}.png` : 'a.jpg');
    photos = (await admin('POST', `/galleries/${g.id}/photos`, form)).body.photos;
  }
  const url = `/api/gallery/${g.token}/photos`;
  const save = (p, body) => admin('PUT', `/galleries/${g.id}/photos/${p.id}/edit`, body);
  const mean = async (file) => (await sharp(file).stats()).channels.map((c) => Math.round(c.mean));
  const proof = await call('GET', `${url}/${photos[0].id}`);

  const edit = { temperature: 60, exposure: 20, sharpen: 30 };
  for (const p of photos) assert.equal((await save(p, { edit, match_to: photos[0].id })).status, 200);
  assert.ok(!(await call('GET', `${url}/${photos[0].id}`)).body.equals(proof.body), 'the watermarked preview is redrawn');
  assert.equal((await call('GET', `${url}/${photos[0].id}/download`)).status, 403, 'an edit does not unlock');
  await admin('PATCH', `/galleries/${g.id}`, { download_enabled: true });
  const files = [];
  for (const p of photos) files.push(await call('GET', `${url}/${p.id}/download`));
  assert.match(files[1].headers.get('content-disposition'), /1\.jpg/);
  const [first, second, third] = await Promise.all(files.map((f) => mean(f.body)));
  assert.ok(first[0] > first[2] + 10, 'warmer');
  for (const other of [second, third]) other.forEach((v, i) => assert.ok(Math.abs(v - first[i]) < 12, `brightness matches: ${other} and ${first}`));
  const meta = await sharp(files[0].body).metadata();
  assert.deepEqual([meta.width, meta.height], [200, 300], 'turned upright once');
  assert.ok(meta.exif.includes('2026:02:14 18:30:00'), 'keeps the date taken');

  // The preview in the browser uses the same calculation.
  const { grader } = await import('../src/lib/grade.js');
  const pixel = new Uint8ClampedArray([120, 120, 120]);
  grader(edit)(pixel, 3);
  first.forEach((v, i) => assert.ok(Math.abs(v - pixel[i]) <= 2, `${first} and ${pixel}`));

  // Another computer shares the database but not the files.
  for (const d of ['originals', 'clean']) {
    const kept = (await pool.query('SELECT edited FROM gallery_photos WHERE id = $1', [photos[0].id])).rows[0].edited;
    fs.rmSync(path.join(dataDir, d, d === 'clean' ? `${kept}.jpg` : kept));
  }
  assert.equal((await call('GET', `${url}/${photos[0].id}/download`)).status, 200, 'drawn again when missing');

  assert.equal((await save(photos[0], { edit: { exposure: 900 } })).status, 400);
  assert.equal((await call('GET', `/api/admin/galleries/${g.id}/photos/${photos[0].id}/clean?original`)).status, 401);
  assert.equal((await save(photos[0], { edit: {} })).body.edit, null);
  assert.ok((await call('GET', `${url}/${photos[0].id}/download`)).body.equals(uploads[0]), 'the upload was never changed');
  await admin('DELETE', `/galleries/${g.id}`);
  const left = (d) => fs.readdirSync(path.join(dataDir, d)).length;
  assert.deepEqual([left('originals'), left('clean'), left('tmp')], [12, 12, 0], 'only the demo files remain');

  const shoot = (await admin('GET', '/shoots')).body[0];
  const before = shoot.photos[0].url;
  const look = (e) => admin('PUT', `/shoots/${shoot.id}/photos/${shoot.photos[0].id}/edit`, { edit: e });
  const after = (await look({ saturation: -100 })).body.url;
  assert.notEqual(after, before, 'a new address, because browsers keep website photos for 30 days');
  assert.equal((await call('GET', '/api/site')).body.shoots[0].cover.url, after);
  fs.rmSync(path.join(dataDir, 'public', path.basename(after)));
  assert.equal((await call('GET', after)).status, 200);
  assert.equal((await call('GET', '/media/nothing.jpg')).status, 404);
  assert.equal((await look({})).body.url, before);
});

test('the browser and the server grade with the same code', { skip: !fs.existsSync(new URL('../../PHFrontend/src/lib/grade.js', import.meta.url)) }, () => {
  const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  for (const f of ['grade', 'retouch']) assert.equal(read(`../../PHFrontend/src/lib/${f}.js`), read(`../src/lib/${f}.js`));
});

test('retouching follows the mask, erases spots and leaves the rest alone', async () => {
  const sharp = (await import('sharp')).default;
  const { findSource } = await import('../src/lib/retouch.js');
  // Stripes everywhere, a calm grey "person" in the middle, and one dark spot on it.
  const svg = `<svg width="600" height="400"><defs><pattern id="s" width="8" height="8" patternUnits="userSpaceOnUse"><rect width="4" height="8" fill="#fff"/><rect x="4" width="4" height="8" fill="#000"/></pattern></defs>
    <rect width="600" height="400" fill="url(#s)"/><rect x="200" width="200" height="400" fill="#969696"/><circle cx="300" cy="200" r="6" fill="#200"/></svg>`;
  const upload = await sharp(Buffer.from(svg)).png().toBuffer();
  const g = (await admin('POST', '/galleries', { title: 'Retouch', client_name: 'Asha', download_enabled: true })).body;
  const form = new FormData();
  form.append('photo', new Blob([upload]), 'a.png');
  const photo = (await admin('POST', `/galleries/${g.id}/photos`, form)).body.photos[0];
  const save = (body) => admin('PUT', `/galleries/${g.id}/photos/${photo.id}/edit`, body);
  const spread = async (left, top, size) => {
    const file = (await call('GET', `/api/gallery/${g.token}/photos/${photo.id}/download`)).body;
    const cut = await sharp(await sharp(file).extract({ left, top, width: size, height: size }).png().toBuffer()).stats();
    return cut.channels[0].stdev;
  };
  assert.equal((await save({ edit: { blur: 80 } })).status, 400, 'needs a mask');
  assert.equal((await save({ edit: { blur: 80 }, mask: 'bm90IGEgcGljdHVyZQ==' })).status, 400);
  assert.equal((await save({ edit: { spots: [{ x: 5, y: 0, r: 0.01, dx: 0, dy: 0 }] } })).status, 400);
  const plane = '<rect x="100" width="100" height="200" y="Y" fill="#fff"/>';
  const mask = (await sharp(Buffer.from(`<svg width="300" height="600"><rect width="300" height="600"/>${plane.replace('Y', 0)}</svg>`)).greyscale().jpeg().toBuffer()).toString('base64');
  const { data, info } = await sharp(upload).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const spot = findSource(data, info.channels, 600, 400, { x: 0.5, y: 0.5, r: 12 / 600 });
  assert.ok(await spread(290, 190, 20) > 30);
  assert.equal((await save({ edit: { blur: 80, spots: [spot] }, mask })).status, 200);
  assert.ok(await spread(20, 100, 60) < 20, 'the background is soft');
  assert.ok(await spread(290, 190, 20) < 4, 'the spot is gone');
  assert.equal((await save({ edit: { exposure: 10, spots: [spot] } })).status, 200);
  assert.ok(await spread(20, 100, 60) > 90, 'without blur the background is sharp again');
  await save({ edit: {} });
  assert.equal((await pool.query('SELECT 1 FROM photo_masks')).rowCount, 0);
  assert.ok((await call('GET', `/api/gallery/${g.token}/photos/${photo.id}/download`)).body.equals(upload));
  await admin('DELETE', `/galleries/${g.id}`);
});

test('an owner can add, replace and remove the logo', async () => {
  const sharp = (await import('sharp')).default;
  const send = (file, as) => { const form = new FormData(); form.append('logo', new Blob([file]), 'logo.png'); return admin('POST', '/logo', form, as); };
  // A wide mark with a lot of empty space around it.
  const mark = (colour) => sharp({ create: { width: 1200, height: 1200, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
    .composite([{ input: Buffer.from(`<svg width="600" height="200"><circle cx="100" cy="100" r="100" fill="${colour}"/><circle cx="500" cy="100" r="100" fill="${colour}"/></svg>`), left: 300, top: 500 }]).png().toBuffer();
  assert.equal((await call('GET', '/api/logo')).status, 404);
  assert.equal((await send(await mark('#111'), 'none')).status, 401);
  assert.equal((await send(Buffer.from('<svg onload="alert(1)"/>'))).status, 400);

  const dark = (await send(await mark('#111'))).body;
  assert.equal(dark.logo_plate, 'light');
  const site = (await call('GET', '/api/site')).body.settings;
  assert.equal(site.logo, dark.logo);
  assert.ok(!('logo_data' in site));
  assert.equal((await call('GET', '/api/gallery/demo-paid')).body.studio.logo, dark.logo);
  const file = await call('GET', dark.logo);
  const meta = await sharp(file.body).metadata();
  assert.deepEqual([file.headers.get('content-type'), meta.width, meta.height], ['image/png', 600, 200], 'empty space is cut off');

  const white = (await send(await mark('#fff'))).body;
  assert.equal(white.logo_plate, 'dark');
  assert.notEqual(white.logo, dark.logo, 'browsers fetch the new logo');
  const solid = await sharp({ create: { width: 400, height: 200, channels: 3, background: '#c2185b' } }).jpeg().toBuffer();
  assert.equal((await send(solid)).body.logo_plate, '');
  await admin('PUT', '/settings', { studio_name: 'Test Studio', logo: 'https://evil.test/x.png' });
  assert.match((await admin('GET', '/settings')).body.logo, /^\/api\/logo\?v=/, 'the details form cannot change it');
  assert.equal((await admin('DELETE', '/logo')).body.logo, '');
  assert.equal((await call('GET', '/api/logo')).status, 404);
  assert.equal(fs.readdirSync(path.join(dataDir, 'tmp')).length, 0);
});

test('the about text and both Instagram links reach the website', async () => {
  const details = { studio_name: 'Test Studio', about: 'Line one\nLine two', instagram: 'https://www.instagram.com/a/', instagram_baby: 'https://www.instagram.com/b/' };
  assert.equal((await admin('PUT', '/settings', { ...details, instagram_baby: 'javascript:alert(1)' })).status, 400);
  assert.equal((await admin('PUT', '/settings', details)).status, 200);
  const { settings } = (await call('GET', '/api/site')).body;
  for (const [k, v] of Object.entries(details)) assert.equal(settings[k], v);
});

test('files that are not photos are refused', async () => {
  const form = new FormData();
  form.append('photo', new Blob(['<svg onload="alert(1)"/>']), 'x.jpg');
  const shoot = (await admin('GET', '/shoots')).body[0];
  assert.equal((await admin('POST', `/shoots/${shoot.id}/photos`, form)).status, 400);
  assert.equal(fs.readdirSync(path.join(dataDir, 'tmp')).length, 0);
});

test('missing files give a clear error without server paths', async () => {
  const g = (await call('GET', '/api/gallery/demo-paid')).body;
  const names = fs.readdirSync(path.join(dataDir, 'clean'));
  fs.renameSync(path.join(dataDir, 'clean'), path.join(dataDir, 'clean-away'));
  fs.renameSync(path.join(dataDir, 'originals'), path.join(dataDir, 'originals-away'));
  try {
    assert.ok(names.length);
    for (const url of [`photos/${g.photos[0].id}`, `photos/${g.photos[0].id}/download`, 'download']) {
      const res = await call('GET', `/api/gallery/demo-paid/${url}`);
      assert.equal(res.status, 404, url);
      assert.ok(!/[\\/]|ENOENT/.test(res.body.error), res.body.error);
    }
  } finally {
    fs.renameSync(path.join(dataDir, 'clean-away'), path.join(dataDir, 'clean'));
    fs.renameSync(path.join(dataDir, 'originals-away'), path.join(dataDir, 'originals'));
  }
});

test('missing demo photos are restored under the same names, and nothing else changes', async () => {
  const dirsToCheck = ['public', 'originals', 'clean'];
  const list = () => dirsToCheck.map((d) => fs.readdirSync(path.join(dataDir, d)).sort());
  const before = list();
  assert.equal(await restoreDemoPhotos(), 0, 'nothing to do when complete');
  for (const d of dirsToCheck) for (const f of fs.readdirSync(path.join(dataDir, d))) fs.rmSync(path.join(dataDir, d, f));
  const g = (await admin('POST', '/galleries', { title: 'Real', client_name: 'Real client' })).body;
  await pool.query("INSERT INTO gallery_photos (gallery_id, file, original_name, width, height) VALUES ($1, 'real.jpg', 'demo-1.jpg', 10, 10)", [g.id]);
  assert.equal(await restoreDemoPhotos(), 33);
  assert.deepEqual(list(), before);
  await admin('DELETE', `/galleries/${g.id}`);
  const site = (await call('GET', '/api/site')).body;
  assert.equal((await call('GET', site.shoots[0].cover.url)).status, 200);
  assert.equal((await call('GET', '/api/gallery/demo-paid/download')).status, 200);
});

test('uploads survive a new deploy on Hostinger', async () => {
  const { resolveDataDir } = await import('../src/lib/dataDir.js');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'home-'));
  const build = (id) => path.join(home, 'domains', 'api.test', 'hbuilds', 'versions', id, 'app');
  const first = resolveDataDir(build('1'), '../photo-data');
  assert.equal(first, path.join(home, 'photo-data'));
  assert.equal(resolveDataDir(build('2'), '../photo-data'), first);
  assert.equal(resolveDataDir(build('2')), first);
  assert.equal(resolveDataDir(path.join(home, 'project'), './data'), path.join(home, 'project', 'data'));
  fs.rmSync(home, { recursive: true, force: true });
});

test('only the configured site may call the API with cookies', async () => {
  assert.equal((await call('GET', '/api/site', null, { origin: 'http://site.test' })).headers.get('access-control-allow-origin'), 'http://site.test');
  assert.equal((await call('GET', '/api/site', null, { origin: 'http://evil.test' })).headers.get('access-control-allow-origin'), null);
});
