import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/**
 * One-command local demo launcher (`npm run demo`).
 * Enforces isolated `krikbuzz_dev` schema (never touches `public`), runs additive
 * migrations + seeding, ensures `web/dist` is built, and starts the unified server.
 */
async function main(): Promise<void> {
  if (!process.env.DB_SCHEMA || process.env.DB_SCHEMA.toLowerCase() === 'public') {
    process.env.DB_SCHEMA = 'krikbuzz_dev';
  }
  if (!process.env.NODE_ENV) {
    process.env.NODE_ENV = 'development';
  }

  const [{ config }, { runMigrations }, { seedDatabase }, { closePool, withDbRetry }] =
    await Promise.all([
      import('../src/config.js'),
      import('../src/db/migrate.js'),
      import('../src/db/seed.js'),
      import('../src/db/pool.js'),
    ]);

  if (config.dbSchema.toLowerCase() === 'public') {
    throw new Error('Local demo must not run on schema "public". Set DB_SCHEMA=krikbuzz_dev.');
  }

  console.log(`[demo] Migrating and seeding schema "${config.dbSchema}"...`);
  await withDbRetry(async () => {
    await runMigrations();
    await seedDatabase();
  });
  await closePool();

  const distWeb = path.resolve(process.cwd(), 'web', 'dist', 'index.html');
  const distSrv = path.resolve(process.cwd(), 'dist', 'index.js');
  if (!fs.existsSync(distWeb) || !fs.existsSync(distSrv)) {
    console.log('[demo] Building server & web bundle...');
    const build = spawnSync('npm', ['run', 'build'], {
      stdio: 'inherit',
      shell: process.platform === 'win32',
    });
    if (build.status !== 0) {
      process.exit(build.status ?? 1);
    }
  }

  if (process.env.DEMO_DRY_RUN === '1') {
    console.log('[demo] Dry run completed cleanly.');
    return;
  }

  console.log(`[demo] Launching Krikbuzz Live at http://localhost:${config.port}`);
  console.log(
    `[demo] Seeded emails: admin=${config.seed.adminEmail}, fan=${config.seed.fanEmail} (passwords read from .env)`,
  );

  await import('../src/index.js');
}

main().catch((err) => {
  console.error('[demo] Failed:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
