import { app } from './app.js';
import { config } from './config.js';
import { initDatabase } from './db.js';
import { createFirstOwner } from './lib/users.js';
import { restoreDemoPhotos, seedIfEmpty } from './seed.js';

const HELP = {
  '28P01': 'PostgreSQL refused the password. Correct DATABASE_URL.',
  ECONNREFUSED: 'PostgreSQL is not running at the address in DATABASE_URL.',
  ENOTFOUND: 'The database address in DATABASE_URL cannot be found. For Supabase, use the Session pooler address.',
  ENETUNREACH: 'This server cannot reach the database address. For Supabase, use the Session pooler address.',
};

// No top-level await here: some hosts load this file with require(), which does not allow it.
async function start() {
  await initDatabase();
  await createFirstOwner();
  await seedIfEmpty();
  app.listen(config.port, (err) => {
    if (err) throw err;
    console.log(`API running on port ${config.port}. Photos are in ${config.dataDir}`);
    restoreDemoPhotos().catch((e) => console.error('Could not restore demo photos:', e.message));
  });
}

start().catch((err) => {
  console.error(HELP[err.code] || err);
  process.exit(1);
});
