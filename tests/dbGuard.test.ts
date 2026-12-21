import { describe, expect, it } from 'vitest';
import { assertValidSchemaName, resolveDatabaseTarget } from '../src/db/testGuard.js';

const PROD_URL = 'postgresql://postgres.proj1:secret@aws-0-ap-south-1.pooler.supabase.com:5432/postgres';
const TEST_PROJECT_URL =
  'postgresql://postgres.testproj2:secret@aws-0-ap-south-1.pooler.supabase.com:5432/postgres';

describe('testGuard — production database isolation', () => {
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
});
