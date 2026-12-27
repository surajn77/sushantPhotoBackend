import { app } from './app.js';
import { config } from './config.js';
import { initDatabase } from './db.js';
import { seedIfEmpty } from './seed.js';

const HELP = {
  '28P01': 'PostgreSQL refused the password. Correct DATABASE_URL in PHBackend/.env.',
  ECONNREFUSED: 'PostgreSQL is not running at the address in DATABASE_URL (PHBackend/.env).',
};
try {
  await initDatabase();
  await seedIfEmpty();
} catch (err) {
  console.error(HELP[err.code] || err);
  process.exit(1);
}
app.listen(config.port, (err) => {
  if (err) throw err;
  console.log(`API running at http://localhost:${config.port}`);
});
