import crypto from 'node:crypto';
import { one, pool } from '../db.js';
import { HttpError } from './errors.js';
import { PUBLIC, checkPassword, findUser, hashPassword, readPassword } from './users.js';

const COOKIE = 'studio_session';
const WEEK = 7 * 24 * 60 * 60 * 1000;
const hash = (token) => crypto.createHash('sha256').update(token).digest('hex');

const readToken = (req) =>
  (req.headers.cookie || '').split(';').map((c) => c.trim()).find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
const cookieOptions = (req) => ({ httpOnly: true, sameSite: 'strict', secure: req.secure, path: '/' });

let decoy; // checked when a login does not exist, so the reply takes as long as for a wrong password

export async function login(req, res) {
  const { username, password } = req.body || {};
  decoy ??= await hashPassword(crypto.randomUUID());
  const user = await findUser(username);
  const correct = await checkPassword(String(password ?? ''), user?.password_hash ?? decoy);
  if (!user || !correct) throw new HttpError(401, 'Wrong login or password.');
  if (!user.active) throw new HttpError(403, 'This login is turned off. Ask the studio owner.');

  const token = crypto.randomBytes(32).toString('base64url');
  await pool.query('DELETE FROM sessions WHERE expires_at < now()');
  await pool.query('INSERT INTO sessions (token_hash, expires_at, user_id) VALUES ($1, $2, $3)', [hash(token), new Date(Date.now() + WEEK), user.id]);
  await pool.query('UPDATE users SET last_login_at = now() WHERE id = $1', [user.id]);
  res.cookie(COOKIE, token, { ...cookieOptions(req), maxAge: WEEK });
  res.json({ ok: true });
}
export async function logout(req, res) {
  const token = readToken(req);
  if (token) await pool.query('DELETE FROM sessions WHERE token_hash = $1', [hash(token)]);
  res.clearCookie(COOKIE, cookieOptions(req));
  res.json({ ok: true });
}

/** Changes your own password. Your other devices are logged out. */
export async function changePassword(req, res) {
  const { current, password } = req.body || {};
  const { password_hash: stored } = await one('SELECT password_hash FROM users WHERE id = $1', [req.user.id]);
  if (!await checkPassword(String(current ?? ''), stored)) throw new HttpError(400, 'Your current password is not correct.');
  if (password === current) throw new HttpError(400, 'Choose a password that is different from the current one.');
  await pool.query('UPDATE users SET password_hash = $1, temporary_password = FALSE WHERE id = $2', [await hashPassword(readPassword(password)), req.user.id]);
  await pool.query('DELETE FROM sessions WHERE user_id = $1 AND token_hash <> $2', [req.user.id, hash(readToken(req))]);
  res.json({ ok: true });
}

export async function requireAdmin(req, _res, next) {
  const token = readToken(req);
  req.user = token && await one(`SELECT ${PUBLIC} FROM users WHERE active
    AND id = (SELECT user_id FROM sessions WHERE token_hash = $1 AND expires_at > now())`, [hash(token)]);
  if (!req.user) throw new HttpError(401, 'Please log in.');
  next();
}
export function requireOwner(req, _res, next) {
  if (req.user.role !== 'owner') throw new HttpError(403, 'Only the studio owner can do this.');
  next();
}
