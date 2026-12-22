import { describe, expect, it } from 'vitest';
import { computeMatchAdvisoryLockKeys } from '../src/db/advisoryLock.js';
import { assertValidSchemaName, resolveDatabaseTarget } from '../src/db/testGuard.js';

const PROD_URL = 'postgresql://postgres.proj1:secret@aws-0-ap-south-1.pooler.supabase.com:5432/postgres';
const TEST_PROJECT_URL =
  'postgresql://postgres.testproj2:secret@aws-0-ap-south-1.pooler.supabase.com:5432/postgres';

describe('testGuard & advisory lock isolation', () => {
  it('refuses tests when TEST_DATABASE_URL is missing', () => {
    expect(() =>
      resolveDatabaseTarget({
        nodeEnv: 'test',
        databaseUrl: PROD_URL,
        dbSchema: 'public',
      }),
    ).toThrow(/TEST_DATABASE_URL/i);
  });

  it('refuses tests pointing at the production database and public schema', () => {
    expect(() =>
      resolveDatabaseTarget({
        nodeEnv: 'test',
        databaseUrl: PROD_URL,
        dbSchema: 'public',
        testDatabaseUrl: PROD_URL,
        testDbSchema: 'public',
      }),
    ).toThrow(/Refusing to run tests/i);
  });

  it('refuses tests on public schema when DATABASE_URL is unset', () => {
    expect(() =>
      resolveDatabaseTarget({
        nodeEnv: 'test',
        testDatabaseUrl: PROD_URL,
        testDbSchema: 'public',
      }),
    ).toThrow(/public schema/i);
  });

  it('allows same Supabase host when TEST_DB_SCHEMA is an isolated non-public schema', () => {
    const resolved = resolveDatabaseTarget({
      nodeEnv: 'test',
      databaseUrl: PROD_URL,
      dbSchema: 'public',
      testDatabaseUrl: PROD_URL,
      testDbSchema: 'krikbuzz_test',
    });
    expect(resolved.schema).toBe('krikbuzz_test');
    expect(resolved.ssl).toEqual({ rejectUnauthorized: false });
  });

  it('allows separate Supabase test project even with public schema', () => {
    const resolved = resolveDatabaseTarget({
      nodeEnv: 'test',
      databaseUrl: PROD_URL,
      dbSchema: 'public',
      testDatabaseUrl: TEST_PROJECT_URL,
      testDbSchema: 'public',
    });
    expect(resolved.connectionString).toBe(TEST_PROJECT_URL);
    expect(resolved.schema).toBe('public');
  });

  it('rejects invalid schema names to prevent SQL injection', () => {
    expect(() => assertValidSchemaName('krikbuzz_test; DROP TABLE users')).toThrow(/Invalid PostgreSQL schema/);
  });

  it('refuses development schema "public" outside production and allows krikbuzz_dev', () => {
    expect(() =>
      resolveDatabaseTarget({
        nodeEnv: 'development',
        databaseUrl: PROD_URL,
        dbSchema: 'public',
      }),
    ).toThrow(/schema "public" outside NODE_ENV=production/i);

    const devResolved = resolveDatabaseTarget({
      nodeEnv: 'development',
      databaseUrl: PROD_URL,
      dbSchema: 'krikbuzz_dev',
    });
    expect(devResolved.schema).toBe('krikbuzz_dev');
  });

  it('produces non-colliding database-wide advisory lock keys between live and test environments', () => {
    const prodLock = computeMatchAdvisoryLockKeys('production', 'public', 'demo');
    const devLock = computeMatchAdvisoryLockKeys('development', 'public', 'demo');
    const testLock = computeMatchAdvisoryLockKeys('test', 'krikbuzz_test', 'demo');
    const sameSchemaTestLock = computeMatchAdvisoryLockKeys('test', 'public', 'demo');
    const otherMatchLock = computeMatchAdvisoryLockKeys('production', 'public', 'ipl-final');

    expect(prodLock).toEqual(devLock);
    expect(testLock.namespaceKey).not.toBe(prodLock.namespaceKey);
    expect(sameSchemaTestLock.namespaceKey).not.toBe(prodLock.namespaceKey);
    expect(otherMatchLock.resourceKey).not.toBe(prodLock.resourceKey);
    expect(Number.isInteger(prodLock.namespaceKey)).toBe(true);
    expect(Number.isInteger(prodLock.resourceKey)).toBe(true);
  });
});
