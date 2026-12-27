import crypto from 'node:crypto';
import { config } from '../config.js';
import { one, pool } from '../db.js';
import { HttpError } from './errors.js';

const COOKIE = 'studio_session';
const WEEK = 7 * 24 * 60 * 60 * 1000;
const hash = (v) => crypto.createHash('sha256').update(String(v)).digest();
const same = (a, b) => crypto.timingSafeEqual(hash(a), hash(b));

const readToken = (req) =>
  (req.headers.cookie || '').split(';').map((c) => c.trim()).find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
const cookieOptions = (req) => ({ httpOnly: true, sameSite: 'strict', secure: req.secure, path: '/' });

export async function login(req, res) {
  const { username = '', password = '' } = req.body || {};
  const userOk = same(username, config.adminUser);
  const passOk = same(password, config.adminPassword);
  if (!userOk || !passOk) throw new HttpError(401, 'Wrong username or password.');
  const token = crypto.randomBytes(32).toString('base64url');
  await pool.query('DELETE FROM sessions WHERE expires_at < now()');
  await pool.query('INSERT INTO sessions VALUES ($1, $2)', [hash(token).toString('hex'), new Date(Date.now() + WEEK)]);
  res.cookie(COOKIE, token, { ...cookieOptions(req), maxAge: WEEK });
  res.json({ ok: true });
}
export async function logout(req, res) {
  const token = readToken(req);
  if (token) await pool.query('DELETE FROM sessions WHERE token_hash = $1', [hash(token).toString('hex')]);
  res.clearCookie(COOKIE, cookieOptions(req));
  res.json({ ok: true });
}
export async function requireAdmin(req, _res, next) {
  const token = readToken(req);
  const row = token && await one('SELECT 1 FROM sessions WHERE token_hash = $1 AND expires_at > now()', [hash(token).toString('hex')]);
  if (!row) throw new HttpError(401, 'Please log in.');
  next();
}
