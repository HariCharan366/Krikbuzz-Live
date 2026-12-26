import path from 'node:path';
import { fileURLToPath } from 'node:url';
import bcrypt from 'bcrypt';
import { config } from '../config.js';
import { closePool, getPool } from './pool.js';

const BCRYPT_ROUNDS = 10;

export async function seedDatabase(): Promise<void> {
  const adminPassword = config.seed.adminPassword ?? process.env.SEED_ADMIN_PASSWORD;
  const fanPassword = config.seed.fanPassword ?? process.env.SEED_FAN_PASSWORD;

  if (!adminPassword || adminPassword.length < 8) {
    throw new Error('SEED_ADMIN_PASSWORD must be set (min 8 chars) before seeding.');
  }
  if (!fanPassword || fanPassword.length < 8) {
    throw new Error('SEED_FAN_PASSWORD must be set (min 8 chars) before seeding.');
  }

  const pool = getPool();

  const [adminHash, fanHash] = await Promise.all([
    bcrypt.hash(adminPassword, BCRYPT_ROUNDS),
    bcrypt.hash(fanPassword, BCRYPT_ROUNDS),
  ]);

  await pool.query(
    `INSERT INTO users (email, password_hash, name, role)
     VALUES ($1, $2, $3, 'admin')
     ON CONFLICT (email) DO UPDATE
       SET password_hash = EXCLUDED.password_hash,
           name = EXCLUDED.name,
           role = 'admin'`,
    [config.seed.adminEmail, adminHash, config.seed.adminName],
  );

  await pool.query(
    `INSERT INTO users (email, password_hash, name, role)
     VALUES ($1, $2, $3, 'fan')
     ON CONFLICT (email) DO UPDATE
       SET password_hash = EXCLUDED.password_hash,
           name = EXCLUDED.name,
           role = 'fan'`,
    [config.seed.fanEmail, fanHash, config.seed.fanName],
  );

  await pool.query(
    `INSERT INTO matches (id, title, team_a, team_b, status, current_cycle, current_script_id, last_seq)
     VALUES ('demo', 'Mumbai Mavericks vs Chennai Chargers', 'Mumbai Mavericks', 'Chennai Chargers', 'live', 1, 'script-01', 0)
     ON CONFLICT (id) DO NOTHING`,
  );
}

/**
 * First-boot seed used on server startup: creates fan@krikbuzz.live and admin@krikbuzz.live
 * from environment variables when the users table is empty, and ensures demo match exists.
 */
export async function ensureFirstBootSeed(): Promise<boolean> {
  const pool = getPool();
  const res = await pool.query<{ count: string }>('SELECT COUNT(*)::text AS count FROM users');
  if (Number(res.rows[0]?.count ?? '0') === 0) {
    await seedDatabase();
    return true;
  }
  await pool.query(
    `INSERT INTO matches (id, title, team_a, team_b, status, current_cycle, current_script_id, last_seq)
     VALUES ('demo', 'Mumbai Mavericks vs Chennai Chargers', 'Mumbai Mavericks', 'Chennai Chargers', 'live', 1, 'script-01', 0)
     ON CONFLICT (id) DO NOTHING`,
  );
  return false;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  seedDatabase()
    .then(async () => {
      console.log(`[db:seed] Seeded admin (${config.seed.adminEmail}), fan (${config.seed.fanEmail}), and demo match`);
      await closePool();
    })
    .catch(async (err) => {
      console.error('[db:seed] Failed:', err);
      await closePool();
      process.exit(1);
    });
}
