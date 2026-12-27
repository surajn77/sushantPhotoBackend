// Sets a new password for an admin login, for when nobody can log in to do it on the website.
// It changes the database in DATABASE_URL. Run it in this folder: node scripts/set-password.js
import readline from 'node:readline/promises';
import { Writable } from 'node:stream';
import { many, pool } from '../src/db.js';
import { findUser, hashPassword, readPassword } from '../src/lib/users.js';

let hidden = false;
const output = new Writable({ write(chunk, _encoding, done) { if (!hidden) process.stdout.write(chunk); done(); } });
const rl = readline.createInterface({ input: process.stdin, output, terminal: Boolean(process.stdin.isTTY) });

try {
  const users = await many('SELECT name, username, email, phone, role FROM users ORDER BY role, id');
  for (const u of users) console.log(`${u.name} (${u.role}): ${[u.phone, u.email, u.username].filter(Boolean).join(', ')}`);
  const user = await findUser(await rl.question('\nMobile number, email or username: '));
  if (!user) throw new Error('No login has that mobile number, email or username.');
  process.stdout.write('New password (8 or more characters, not shown while you type): ');
  hidden = true;
  const password = readPassword(await rl.question(''));
  hidden = false;
  await pool.query('UPDATE users SET password_hash = $1, temporary_password = FALSE, active = TRUE WHERE id = $2', [await hashPassword(password), user.id]);
  await pool.query('DELETE FROM sessions WHERE user_id = $1', [user.id]);
  console.log(`\nPassword changed for ${user.name}. Other devices are logged out.`);
} catch (err) {
  console.error(`\n${err.message}`);
  process.exitCode = 1;
} finally {
  rl.close();
  await pool.end();
}
