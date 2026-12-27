import { Router } from 'express';
import { many, one, pool } from '../db.js';
import { changePassword, requireOwner } from '../lib/auth.js';
import { HttpError, notFound } from '../lib/errors.js';
import { PUBLIC, addUser, hashPassword, readDetails, readPassword, updateUser } from '../lib/users.js';

/** Your own login, and the logins of the team. The caller has already checked that you are logged in. */
export function loginRoutes(limitWrongTries) {
  const routes = Router();

  routes.get('/me', (req, res) => res.json(req.user));
  routes.patch('/me', async (req, res) => res.json(await updateUser(req.user.id, readDetails(req.body))));
  routes.post('/me/password', limitWrongTries, changePassword);

  function readAccess({ role, active } = {}) {
    const out = {};
    if (role !== undefined) {
      if (!['owner', 'staff'].includes(role)) throw new HttpError(400, 'Choose owner or staff.');
      out.role = role;
    }
    if (active !== undefined) out.active = Boolean(active);
    return out;
  }
  // The password an owner gives out is temporary: the person is asked to choose their own.
  const readTemporary = async (value) => ({ password_hash: await hashPassword(readPassword(value)), temporary_password: true });

  // An owner cannot lock themselves out, so there is always an owner who can log in.
  function notYourself(req, _res, next) {
    if (Number(req.params.id) === req.user.id) throw new HttpError(400, 'This is your own login. Change it under My login.');
    next();
  }

  routes.use('/users', requireOwner);
  routes.get('/users', async (_req, res) => res.json(await many(`SELECT ${PUBLIC} FROM users ORDER BY role, name, id`)));
  routes.post('/users', async (req, res) => {
    const details = readDetails({ name: '', ...req.body });
    res.status(201).json(await addUser({ ...details, ...readAccess(req.body), ...await readTemporary(req.body?.password) }));
  });
  routes.patch('/users/:id', notYourself, async (req, res) => {
    const values = { ...readDetails(req.body), ...readAccess(req.body) };
    if (req.body?.password) Object.assign(values, await readTemporary(req.body.password));
    const user = await updateUser(req.params.id, values);
    if (!user) throw notFound('Login');
    // A new password, or turning a login off, logs that person out everywhere.
    if (values.password_hash || !user.active) await pool.query('DELETE FROM sessions WHERE user_id = $1', [user.id]);
    res.json(user);
  });
  routes.delete('/users/:id', notYourself, async (req, res) => {
    if (!await one('DELETE FROM users WHERE id = $1 RETURNING id', [req.params.id])) throw notFound('Login');
    res.json({ ok: true });
  });
  return routes;
}
