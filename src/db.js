import pg from 'pg';
import { config } from './config.js';

pg.types.setTypeParser(pg.types.builtins.DATE, (v) => v); // keep dates as YYYY-MM-DD text

// With a CA certificate, the connection is encrypted and the server's identity is checked.
const ssl = config.databaseCa ? { ca: config.databaseCa } : undefined;
export const pool = new pg.Pool({ connectionString: config.databaseUrl, ssl, connectionTimeoutMillis: 15000 });
pool.on('error', (err) => console.error('PostgreSQL connection lost:', err.message));

export const many = async (sql, params) => (await pool.query(sql, params)).rows;
export const one = async (sql, params) => (await pool.query(sql, params)).rows[0];

async function createDatabaseIfMissing() {
  const url = new URL(config.databaseUrl);
  const name = decodeURIComponent(url.pathname.slice(1));
  url.pathname = '/postgres';
  const client = new pg.Client({ connectionString: url.href, ssl });
  await client.connect();
  try {
    const { rowCount } = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
    if (!rowCount) {
      await client.query(`CREATE DATABASE ${client.escapeIdentifier(name)}`);
      console.log(`Created PostgreSQL database "${name}".`);
    }
  } finally {
    await client.end();
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, expires_at TIMESTAMPTZ NOT NULL);
CREATE TABLE IF NOT EXISTS users (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name TEXT NOT NULL,
  username TEXT UNIQUE, email TEXT UNIQUE, phone TEXT UNIQUE,
  password_hash TEXT NOT NULL, temporary_password BOOLEAN NOT NULL DEFAULT TRUE,
  role TEXT NOT NULL DEFAULT 'staff' CHECK (role IN ('owner', 'staff')), active BOOLEAN NOT NULL DEFAULT TRUE,
  last_login_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT users_can_log_in CHECK (num_nonnulls(username, email, phone) > 0)
);
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS user_id INTEGER REFERENCES users(id) ON DELETE CASCADE;

CREATE TABLE IF NOT EXISTS ads (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '',
  button_text TEXT NOT NULL DEFAULT '', link TEXT NOT NULL DEFAULT '', starts_on DATE, ends_on DATE,
  active BOOLEAN NOT NULL DEFAULT TRUE, sort INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS packages (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
  price INTEGER NOT NULL DEFAULT 0, unit TEXT NOT NULL DEFAULT '', summary TEXT NOT NULL DEFAULT '',
  includes TEXT NOT NULL DEFAULT '', featured BOOLEAN NOT NULL DEFAULT FALSE,
  active BOOLEAN NOT NULL DEFAULT TRUE, sort INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS shoots (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY, slug TEXT NOT NULL UNIQUE, title TEXT NOT NULL,
  category TEXT NOT NULL, location TEXT NOT NULL DEFAULT '', story TEXT NOT NULL DEFAULT '',
  is_demo BOOLEAN NOT NULL DEFAULT FALSE, active BOOLEAN NOT NULL DEFAULT TRUE, sort INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS shoot_photos (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  shoot_id INTEGER NOT NULL REFERENCES shoots(id) ON DELETE CASCADE,
  file TEXT NOT NULL, width INTEGER NOT NULL, height INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS shoot_photos_shoot ON shoot_photos(shoot_id);
CREATE TABLE IF NOT EXISTS enquiries (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name TEXT NOT NULL, phone TEXT NOT NULL,
  email TEXT NOT NULL DEFAULT '', event_type TEXT NOT NULL DEFAULT '', event_date DATE,
  city TEXT NOT NULL DEFAULT '', package TEXT NOT NULL DEFAULT '', message TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'contacted', 'booked', 'closed'))
);
CREATE TABLE IF NOT EXISTS galleries (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY, token TEXT NOT NULL UNIQUE, title TEXT NOT NULL,
  client_name TEXT NOT NULL, amount_due INTEGER NOT NULL DEFAULT 0, paid BOOLEAN NOT NULL DEFAULT FALSE,
  download_enabled BOOLEAN NOT NULL DEFAULT FALSE, payment_ref TEXT NOT NULL DEFAULT '',
  is_demo BOOLEAN NOT NULL DEFAULT FALSE, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS gallery_photos (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  gallery_id INTEGER NOT NULL REFERENCES galleries(id) ON DELETE CASCADE,
  file TEXT NOT NULL, original_name TEXT NOT NULL, width INTEGER NOT NULL, height INTEGER NOT NULL
);
-- Where the people are in a photo, for retouching. Kept apart because photo lists do not need it.
CREATE TABLE IF NOT EXISTS photo_masks (kind TEXT NOT NULL, photo_id INTEGER NOT NULL, mask BYTEA NOT NULL, PRIMARY KEY (kind, photo_id));
CREATE INDEX IF NOT EXISTS gallery_photos_gallery ON gallery_photos(gallery_id);
-- Colour edits: the settings, and the name of the edited files. See lib/edits.js.
ALTER TABLE shoot_photos ADD COLUMN IF NOT EXISTS edit JSONB, ADD COLUMN IF NOT EXISTS edited TEXT;
ALTER TABLE gallery_photos ADD COLUMN IF NOT EXISTS edit JSONB, ADD COLUMN IF NOT EXISTS edited TEXT;

-- Supabase publishes the public schema through its own API. Row level security with no
-- policies closes that door; this server owns the tables, so it is not affected.
ALTER TABLE settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE ads ENABLE ROW LEVEL SECURITY;
ALTER TABLE packages ENABLE ROW LEVEL SECURITY;
ALTER TABLE shoots ENABLE ROW LEVEL SECURITY;
ALTER TABLE shoot_photos ENABLE ROW LEVEL SECURITY;
ALTER TABLE enquiries ENABLE ROW LEVEL SECURITY;
ALTER TABLE galleries ENABLE ROW LEVEL SECURITY;
ALTER TABLE gallery_photos ENABLE ROW LEVEL SECURITY;
ALTER TABLE photo_masks ENABLE ROW LEVEL SECURITY;
`;

export async function initDatabase() {
  try {
    await pool.query('SELECT 1');
  } catch (err) {
    if (err.code !== '3D000') throw err; // 3D000: database does not exist yet
    await createDatabaseIfMissing();
  }
  await pool.query(SCHEMA);
}

export const SETTING_DEFAULTS = {
  studio_name: 'Saath Photography',
  city: 'Pune',
  phone: '',
  whatsapp: '',
  email: '',
  instagram: '',
  instagram_baby: '',
  about: '',
  upi_id: '',
  upi_name: '',
};

const LOGO = { logo: '', logo_plate: '' }; // changed only by lib/logo.js

export async function getSettings() {
  const all = { ...SETTING_DEFAULTS, ...LOGO };
  const rows = await many('SELECT key, value FROM settings WHERE key = ANY($1)', [Object.keys(all)]);
  return { ...all, ...Object.fromEntries(rows.map((r) => [r.key, r.value])) };
}
export async function saveSettings(values) {
  const keys = Object.keys(SETTING_DEFAULTS).filter((k) => k in values);
  if (!keys.length) return;
  await pool.query(
    `INSERT INTO settings SELECT * FROM unnest($1::text[], $2::text[])
     ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
    [keys, keys.map((k) => String(values[k] ?? '').trim())],
  );
}
