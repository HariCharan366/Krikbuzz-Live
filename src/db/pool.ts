import pg from 'pg';
import { config } from '../config.js';
import { assertValidSchemaName, resolveDatabaseTarget, type ResolvedDatabaseTarget } from './testGuard.js';

const { Pool, Client } = pg;

let poolInstance: pg.Pool | null = null;
let cachedTarget: ResolvedDatabaseTarget | null = null;

export function getDatabaseTarget(): ResolvedDatabaseTarget {
  if (!cachedTarget) {
    cachedTarget = resolveDatabaseTarget({
      nodeEnv: config.nodeEnv,
      databaseUrl: config.databaseUrl,
      dbSchema: config.dbSchema,
      testDatabaseUrl: config.testDatabaseUrl,
      testDbSchema: config.testDbSchema,
      dbSsl: config.dbSsl,
    });
  }
  return cachedTarget;
}

export function getPool(): pg.Pool {
  if (poolInstance) return poolInstance;

  const target = getDatabaseTarget();
  const safeSchema = assertValidSchemaName(target.schema);

  const pool = new Pool({
    connectionString: target.connectionString,
    ssl: target.ssl,
    options: `-c search_path=${safeSchema}`,
    max: 8,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  });

  pool.on('error', (err) => {
    console.error('[db] Unexpected pool error:', err.message);
  });

  poolInstance = pool;
  return poolInstance;
}

/**
 * Creates a dedicated PostgreSQL connection outside the pool.
 * Used by the simulator leader to hold a session-level advisory lock reliably.
 */
export async function createDedicatedClient(): Promise<pg.Client> {
  const target = getDatabaseTarget();
  const safeSchema = assertValidSchemaName(target.schema);

  const client = new Client({
    connectionString: target.connectionString,
    ssl: target.ssl,
    options: `-c search_path=${safeSchema}`,
    connectionTimeoutMillis: 10_000,
  });

  await client.connect();
  return client;
}

export async function closePool(): Promise<void> {
  if (poolInstance) {
    const p = poolInstance;
    poolInstance = null;
    cachedTarget = null;
    await p.end();
  }
}
