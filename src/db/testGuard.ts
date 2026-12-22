const VALID_SCHEMA_RE = /^[a-z_][a-z0-9_]*$/i;

export interface DatabaseTargetInput {
  nodeEnv: 'development' | 'test' | 'production';
  databaseUrl?: string;
  dbSchema?: string;
  testDatabaseUrl?: string;
  testDbSchema?: string;
  dbSsl?: string;
}

export interface ResolvedDatabaseTarget {
  connectionString: string;
  schema: string;
  ssl: boolean | { rejectUnauthorized: false };
}

export function assertValidSchemaName(schema: string): string {
  if (!VALID_SCHEMA_RE.test(schema)) {
    throw new Error(`Invalid PostgreSQL schema name: "${schema}"`);
  }
  return schema;
}

export function normalizeConnectionTarget(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('Invalid PostgreSQL connection URL.');
  }
  const port = parsed.port || '5432';
  const dbName = parsed.pathname.replace(/^\/+/, '') || 'postgres';
  const username = decodeURIComponent(parsed.username || '');
  return `${parsed.protocol}//${username}@${parsed.hostname.toLowerCase()}:${port}/${dbName}`;
}

function resolveSsl(connectionString: string, dbSsl?: string): boolean | { rejectUnauthorized: false } {
  if (dbSsl === 'false' || dbSsl === '0') return false;
  if (dbSsl === 'true' || dbSsl === '1') return { rejectUnauthorized: false };
  try {
    const host = new URL(connectionString).hostname.toLowerCase();
    if (host.includes('supabase.com') || host.includes('render.com')) {
      return { rejectUnauthorized: false };
    }
  } catch {
    // URL validation happens in normalizeConnectionTarget
  }
  return false;
}

/**
 * Enforces strict separation between test and production databases.
 * In test mode, refuses to run if TEST_DATABASE_URL is missing, if it targets
 * the same database & schema as DATABASE_URL, or if it uses `public` without
 * a distinct database target.
 */
export function resolveDatabaseTarget(input: DatabaseTargetInput): ResolvedDatabaseTarget {
  const prodSchema = assertValidSchemaName(input.dbSchema || 'public');

  if (input.nodeEnv === 'test') {
    if (!input.testDatabaseUrl || !input.testDatabaseUrl.trim()) {
      throw new Error(
        'Refusing to run tests: TEST_DATABASE_URL must be set to a separate test project or schema.',
      );
    }

    const testSchema = assertValidSchemaName(input.testDbSchema || 'krikbuzz_test');
    const normalizedTest = normalizeConnectionTarget(input.testDatabaseUrl);

    if (input.databaseUrl && input.databaseUrl.trim()) {
      const normalizedProd = normalizeConnectionTarget(input.databaseUrl);
      if (normalizedProd === normalizedTest && testSchema.toLowerCase() === prodSchema.toLowerCase()) {
        throw new Error(
          'Refusing to run tests against the production database and schema. Use a separate TEST_DATABASE_URL or a distinct non-public TEST_DB_SCHEMA.',
        );
      }
      if (normalizedProd === normalizedTest && testSchema.toLowerCase() === 'public') {
        throw new Error(
          'Refusing to run tests against the public schema of the production database.',
        );
      }
    } else if (testSchema.toLowerCase() === 'public') {
      throw new Error(
        'Refusing to run tests on the public schema when DATABASE_URL is unset to prevent accidental production writes. Set TEST_DB_SCHEMA to a dedicated test schema (e.g. krikbuzz_test) or set DATABASE_URL to verify separation.',
      );
    }

    return {
      connectionString: input.testDatabaseUrl.trim(),
      schema: testSchema,
      ssl: resolveSsl(input.testDatabaseUrl.trim(), input.dbSsl),
    };
  }

  if (!input.databaseUrl || !input.databaseUrl.trim()) {
    throw new Error('DATABASE_URL is required in development and production modes.');
  }

  normalizeConnectionTarget(input.databaseUrl);
  if (input.nodeEnv !== 'production' && prodSchema.toLowerCase() === 'public') {
    throw new Error(
      'Refusing to run against schema "public" outside NODE_ENV=production. Set DB_SCHEMA=krikbuzz_dev in .env.',
    );
  }
  return {
    connectionString: input.databaseUrl.trim(),
    schema: prodSchema,
    ssl: resolveSsl(input.databaseUrl.trim(), input.dbSsl),
  };
}
