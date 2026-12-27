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
const admin = (method, url, body) => call(method, `/api/admin${url}`, body, { cookie });

before(async () => {
  await initDatabase();
  await initDatabase(); // safe to run on every start
  await seedIfEmpty();
  await seedIfEmpty();
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  const res = await call('POST', '/api/admin/login', { username: 'admin', password: 'test-password' });
  cookie = res.headers.get('set-cookie').split(';')[0];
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
