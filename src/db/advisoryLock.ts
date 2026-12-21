import type pg from 'pg';

export interface AdvisoryLockKeys {
  namespaceKey: number;
  resourceKey: number;
}

/**
 * Deterministic signed 32-bit FNV-1a hash for PostgreSQL pg_try_advisory_lock(int4, int4).
 */
function hashToInt32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash | 0;
}

/**
 * PostgreSQL advisory locks are database-wide (not schema-scoped).
 * Deriving the two-part lock key from both environment mode + schema AND matchId
 * guarantees tests running on a separate schema in the same Postgres database
 * can never contend with the live production simulator lock.
 */
export function computeMatchAdvisoryLockKeys(
  nodeEnv: 'development' | 'test' | 'production',
  schema: string,
  matchId: string,
): AdvisoryLockKeys {
  const scopePrefix = nodeEnv === 'test' ? 'test' : 'runtime';
  return {
    namespaceKey: hashToInt32(`krikbuzz:${scopePrefix}:${schema.toLowerCase()}`),
    resourceKey: hashToInt32(`match:${matchId}`),
  };
}

export async function tryAcquireMatchLock(
  client: pg.Client,
  keys: AdvisoryLockKeys,
): Promise<boolean> {
  const res = await client.query<{ acquired: boolean }>(
    'SELECT pg_try_advisory_lock($1::int4, $2::int4) AS acquired',
    [keys.namespaceKey, keys.resourceKey],
  );
  return res.rows[0]?.acquired === true;
}

export async function releaseMatchLock(
  client: pg.Client,
  keys: AdvisoryLockKeys,
): Promise<void> {
  await client.query('SELECT pg_advisory_unlock($1::int4, $2::int4)', [
    keys.namespaceKey,
    keys.resourceKey,
  ]);
}
