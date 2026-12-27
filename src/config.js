import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { resolveDataDir } from './lib/dataDir.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const envFile = path.join(ROOT, '.env');

if (!fs.existsSync(envFile) && !process.env.ADMIN_PASSWORD) {
  const password = crypto.randomBytes(9).toString('base64url');
  const text = fs
    .readFileSync(path.join(ROOT, '.env.example'), 'utf8')
    .replace(/^#.*creates one.*\n/m, '')
    .replace('change-this-to-a-long-password', password);
  fs.writeFileSync(envFile, text);
  console.log('Created PHBackend/.env. The admin login is in that file.');
}
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

const env = process.env;
if (!env.ADMIN_PASSWORD || env.ADMIN_PASSWORD.length < 8) {
  throw new Error('Set ADMIN_PASSWORD (8 characters or more) in PHBackend/.env');
}

if (!env.DATABASE_URL) throw new Error('Set DATABASE_URL in PHBackend/.env');

export const config = {
  databaseUrl: env.DATABASE_URL,
  databaseCa: env.DATABASE_CA ? fs.readFileSync(path.resolve(ROOT, env.DATABASE_CA), 'utf8') : null,
  port: /^\d+$/.test(env.PORT || '5000') ? Number(env.PORT || 5000) : env.PORT, // some hosts give a socket path
  frontendUrls: (env.FRONTEND_URL || 'http://localhost:5173').split(',').map((s) => s.trim().replace(/\/$/, '')),
  adminUser: env.ADMIN_USER || 'admin',
  adminPassword: env.ADMIN_PASSWORD,
  dataDir: resolveDataDir(ROOT, env.DATA_DIR || undefined),
  frontendDist: env.FRONTEND_DIST ? path.resolve(ROOT, env.FRONTEND_DIST) : null,
  trustProxy: Number(env.TRUST_PROXY || 0),
};

export const dirs = {
  public: path.join(config.dataDir, 'public'), // website photos, served to everyone
  originals: path.join(config.dataDir, 'originals'), // client originals, never served directly
  clean: path.join(config.dataDir, 'clean'), // client previews without watermark
  proof: path.join(config.dataDir, 'proof'), // client previews with watermark
  tmp: path.join(config.dataDir, 'tmp'),
};
for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
