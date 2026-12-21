import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { closePool, getDatabaseTarget, getPool } from './pool.js';
import { assertValidSchemaName } from './testGuard.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

async function readSchemaSql(): Promise<string> {
  const localPath = path.join(__dirname, 'schema.sql');
  try {
    return await fs.readFile(localPath, 'utf8');
  } catch {
    // Fallback when running compiled dist/db/migrate.js while schema.sql lives in src/db/
    const srcPath = path.resolve(process.cwd(), 'src/db/schema.sql');
    return await fs.readFile(srcPath, 'utf8');
  }
}

export async function runMigrations(): Promise<void> {
  const target = getDatabaseTarget();
  const safeSchema = assertValidSchemaName(target.schema);
  const pool = getPool();
  const sql = await readSchemaSql();

  const client = await pool.connect();
  try {
    await client.query(`CREATE SCHEMA IF NOT EXISTS "${safeSchema}"`);
    await client.query(`SET search_path TO "${safeSchema}"`);
    await client.query(sql);
  } finally {
    client.release();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runMigrations()
    .then(async () => {
      console.log(`[db:migrate] Applied schema to "${getDatabaseTarget().schema}"`);
      await closePool();
    })
    .catch(async (err) => {
      console.error('[db:migrate] Failed:', err);
      await closePool();
      process.exit(1);
    });
}
