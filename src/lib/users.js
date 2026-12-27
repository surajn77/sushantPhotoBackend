import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { config } from '../config.js';
import { one, pool } from '../db.js';
import { HttpError } from './errors.js';

const scrypt = promisify(crypto.scrypt);
const COST = { N: 2 ** 15, r: 8, p: 3 };
const maxmem = 64 * 1024 * 1024;

/** What may leave the server about a login. Never the password hash. */
export const PUBLIC = 'id, name, username, email, phone, role, active, temporary_password, last_login_at';

/** Only a salted scrypt hash is stored. It carries its own settings, so they can be raised later. */
export async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt, 32, { ...COST, maxmem });
  return ['scrypt', COST.N, COST.r, COST.p, salt.toString('base64'), key.toString('base64')].join('$');
}
export async function checkPassword(password, stored) {
  const [scheme, N, r, p, salt, key] = stored.split('$');
  if (scheme !== 'scrypt' || !key) return false; // for example, text typed into the column by hand
  const expected = Buffer.from(key, 'base64');
  const actual = await scrypt(password, Buffer.from(salt, 'base64'), expected.length, { N: Number(N), r: Number(r), p: Number(p), maxmem });
  return crypto.timingSafeEqual(actual, expected);
}
export function readPassword(value) {
  const password = String(value ?? '');
  if (password.length < 8) throw new HttpError(400, 'Use at least 8 characters for the password.');
  if (password.length > 200) throw new HttpError(400, 'Keep the password under 200 characters.');
  return password;
}

/** The last ten digits, so +91 98765 43210, 098765 43210 and 9876543210 are the same login. */
function phoneKey(value) {
  const digits = value.replace(/\D/g, '');
  return /^[\d\s()+.-]+$/.test(value) && digits.length >= 10 && digits.length <= 15 ? digits.slice(-10) : null;
}

/** Finds a login by username, email or mobile number. The three formats never overlap. */
export function findUser(login) {
  const value = String(login ?? '').trim().toLowerCase();
  return one('SELECT * FROM users WHERE username = $1 OR email = $1 OR phone = $2', [value, phoneKey(value)]);
}

/** Checks the details sent for a login. Returns only the ones that were sent. */
export function readDetails(body) {
  const { name, username, email, phone } = body || {};
  const text = (v) => String(v ?? '').trim();
  const out = {};
  if (name !== undefined) {
    out.name = text(name);
    if (!out.name) throw new HttpError(400, 'Please fill in the name.');
    if (out.name.length > 80) throw new HttpError(400, 'Keep the name under 80 characters.');
  }
  if (username !== undefined) {
    out.username = text(username).toLowerCase() || null;
    if (out.username && !/^[a-z][a-z0-9._-]{2,29}$/.test(out.username)) {
      throw new HttpError(400, 'A username needs 3 to 30 letters or numbers, and starts with a letter.');
    }
  }
  if (email !== undefined) {
    out.email = text(email).toLowerCase() || null;
    if (out.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(out.email)) throw new HttpError(400, 'Enter a full email address.');
  }
  if (phone !== undefined) {
    out.phone = text(phone) ? phoneKey(text(phone)) : null;
    if (text(phone) && !out.phone) throw new HttpError(400, 'Enter a 10-digit mobile number.');
  }
  return out;
}

async function save(sql, params) {
  try {
    return await one(`${sql} RETURNING ${PUBLIC}`, params);
  } catch (err) {
    if (err.constraint === 'users_can_log_in') throw new HttpError(400, 'Fill in a mobile number, an email or a username to log in with.');
    const taken = { users_username_key: 'username', users_email_key: 'email', users_phone_key: 'mobile number' }[err.constraint];
    if (taken) throw new HttpError(409, `Another login already uses this ${taken}.`);
    throw err;
  }
}
export function addUser(values) {
  const cols = Object.keys(values);
  return save(`INSERT INTO users (${cols}) VALUES (${cols.map((_, i) => `$${i + 1}`)})`, Object.values(values));
}
export function updateUser(id, values) {
  const cols = Object.keys(values);
  if (!cols.length) return one(`SELECT ${PUBLIC} FROM users WHERE id = $1`, [id]);
  return save(`UPDATE users SET ${cols.map((c, i) => `${c} = $${i + 2}`)} WHERE id = $1`, [id, ...Object.values(values)]);
}

/** Creates the first owner from ADMIN_USER and ADMIN_PASSWORD. From then on, logins live only in the database. */
export async function createFirstOwner() {
  if (await one('SELECT 1 FROM users LIMIT 1')) return;
  if (config.adminPassword.length < 8) throw new Error('Set ADMIN_PASSWORD (8 characters or more). The first admin login is created from it.');
  const login = config.adminUser.trim().toLowerCase();
  const phone = phoneKey(login);
  const kind = login.includes('@') ? 'email' : phone ? 'phone' : 'username';
  await pool.query(`INSERT INTO users (name, role, password_hash, ${kind}) VALUES ('Studio owner', 'owner', $1, $2) ON CONFLICT DO NOTHING`,
    [await hashPassword(config.adminPassword), phone || login]);
  console.log('Created the first admin login from ADMIN_USER and ADMIN_PASSWORD.');
}
