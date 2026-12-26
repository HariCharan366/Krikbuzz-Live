import 'dotenv/config';
import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  TRUST_PROXY: z.coerce.number().int().min(0).default(1),
  DATABASE_URL: z.string().optional(),
  DB_SCHEMA: z.string().default('public'),
  DB_SSL: z.string().optional(),
  TEST_DATABASE_URL: z.string().optional(),
  TEST_DB_SCHEMA: z.string().default('krikbuzz_test'),
  JWT_SECRET: z.string().optional(),
  JWT_EXPIRES_IN: z.string().default('7d'),
  SEED_ADMIN_EMAIL: z.string().email().default('admin@krikbuzz.live'),
  SEED_ADMIN_PASSWORD: z.string().optional(),
  SEED_ADMIN_NAME: z.string().min(1).default('Match Admin'),
  SEED_FAN_EMAIL: z.string().email().default('fan@krikbuzz.live'),
  SEED_FAN_PASSWORD: z.string().optional(),
  SEED_FAN_NAME: z.string().min(1).default('Cricket Fan'),
  LOGIN_RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(10),
  LOGIN_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().min(1000).default(60_000),
  GEMINI_API_KEY: z.string().optional(),
  GEMINI_MODEL: z.string().default('gemini-3.5-flash-lite'),
  GEMINI_RPM: z.coerce.number().int().min(1).default(10),
  GROQ_API_KEY: z.string().optional(),
  GROQ_MODEL: z.string().default('openai/gpt-oss-20b'),
  GROQ_RPM: z.coerce.number().int().min(1).default(10),
  LLM_TIMEOUT_MS: z.coerce.number().int().min(500).default(6_000),
  MODERATION_TIMEOUT_MS: z.coerce.number().int().min(500).max(15_000).default(4_000),
  REDIS_URL: z.string().optional(),
  CORS_ORIGIN: z.string().optional(),
  DEMO_RETENTION_HOURS: z.preprocess(
    (v) => (v === '' || v === undefined ? undefined : v),
    z.coerce.number().min(0).default(6),
  ),
});

export type AppConfig = ReturnType<typeof loadConfig>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  const parsed = envSchema.parse(env);

  const jwtSecret = parsed.JWT_SECRET?.trim() || undefined;
  const adminPassword = parsed.SEED_ADMIN_PASSWORD || undefined;
  const fanPassword = parsed.SEED_FAN_PASSWORD || undefined;

  if (parsed.NODE_ENV === 'production') {
    if (!parsed.DATABASE_URL?.trim()) {
      throw new Error('Refusing to start in production: DATABASE_URL must be set.');
    }
    if (!jwtSecret || jwtSecret.length < 32) {
      throw new Error(
        'Refusing to start in production: JWT_SECRET must be set and at least 32 characters.',
      );
    }
    if (!adminPassword || adminPassword.length < 8) {
      throw new Error(
        'Refusing to start in production: SEED_ADMIN_PASSWORD must be set and at least 8 characters.',
      );
    }
    if (!fanPassword || fanPassword.length < 8) {
      throw new Error(
        'Refusing to start in production: SEED_FAN_PASSWORD must be set and at least 8 characters.',
      );
    }
  }

  return {
    nodeEnv: parsed.NODE_ENV,
    port: parsed.PORT,
    trustProxy: parsed.TRUST_PROXY,
    databaseUrl: parsed.DATABASE_URL,
    dbSchema: parsed.DB_SCHEMA,
    dbSsl: parsed.DB_SSL,
    testDatabaseUrl: parsed.TEST_DATABASE_URL,
    testDbSchema: parsed.TEST_DB_SCHEMA,
    jwtSecret,
    jwtExpiresIn: parsed.JWT_EXPIRES_IN,
    seed: {
      adminEmail: parsed.SEED_ADMIN_EMAIL.toLowerCase(),
      adminPassword,
      adminName: parsed.SEED_ADMIN_NAME,
      fanEmail: parsed.SEED_FAN_EMAIL.toLowerCase(),
      fanPassword,
      fanName: parsed.SEED_FAN_NAME,
    },
    loginRateLimitMax: parsed.LOGIN_RATE_LIMIT_MAX,
    loginRateLimitWindowMs: parsed.LOGIN_RATE_LIMIT_WINDOW_MS,
    ai: {
      geminiApiKey: parsed.GEMINI_API_KEY?.trim() || undefined,
      geminiModel: parsed.GEMINI_MODEL.trim() || 'gemini-3.5-flash-lite',
      geminiRpm: parsed.GEMINI_RPM,
      groqApiKey: parsed.GROQ_API_KEY?.trim() || undefined,
      groqModel: parsed.GROQ_MODEL.trim() || 'openai/gpt-oss-20b',
      groqRpm: parsed.GROQ_RPM,
      timeoutMs: parsed.LLM_TIMEOUT_MS,
      moderationTimeoutMs: parsed.MODERATION_TIMEOUT_MS,
    },
    redisUrl: parsed.REDIS_URL?.trim() || undefined,
    demoRetentionHours: parsed.DEMO_RETENTION_HOURS,
    corsOrigins: (parsed.CORS_ORIGIN ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  };
}

export const config = loadConfig();
