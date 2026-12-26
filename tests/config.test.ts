import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

const validProdEnv: NodeJS.ProcessEnv = {
  NODE_ENV: 'production',
  DATABASE_URL: 'postgresql://user:pass@aws-0-ap-south-1.pooler.supabase.com:5432/postgres',
  JWT_SECRET: 'a-very-long-random-production-secret-32chars',
  SEED_ADMIN_PASSWORD: 'StrongAdminPassword1!',
  SEED_FAN_PASSWORD: 'StrongFanPassword1!',
};

describe('config — strict secret and password validation', () => {
  it('refuses to start in production if DATABASE_URL is missing', () => {
    const env = { ...validProdEnv, DATABASE_URL: '' };
    expect(() => loadConfig(env)).toThrow(/DATABASE_URL/i);
  });

  it('refuses to start in production if JWT_SECRET is missing or shorter than 32 chars', () => {
    expect(() => loadConfig({ ...validProdEnv, JWT_SECRET: undefined })).toThrow(/JWT_SECRET/i);
    expect(() => loadConfig({ ...validProdEnv, JWT_SECRET: 'too-short' })).toThrow(/JWT_SECRET/i);
  });

  it('refuses to start in production if SEED_ADMIN_PASSWORD is missing or short', () => {
    expect(() => loadConfig({ ...validProdEnv, SEED_ADMIN_PASSWORD: undefined })).toThrow(
      /SEED_ADMIN_PASSWORD/i,
    );
    expect(() => loadConfig({ ...validProdEnv, SEED_ADMIN_PASSWORD: 'short' })).toThrow(
      /SEED_ADMIN_PASSWORD/i,
    );
  });

  it('refuses to start in production if SEED_FAN_PASSWORD is missing or short', () => {
    expect(() => loadConfig({ ...validProdEnv, SEED_FAN_PASSWORD: undefined })).toThrow(
      /SEED_FAN_PASSWORD/i,
    );
    expect(() => loadConfig({ ...validProdEnv, SEED_FAN_PASSWORD: 'short' })).toThrow(
      /SEED_FAN_PASSWORD/i,
    );
  });

  it('has no hardcoded default fallbacks for JWT_SECRET or seed passwords in non-production', () => {
    const cfg = loadConfig({ NODE_ENV: 'development' });
    expect(cfg.jwtSecret).toBeUndefined();
    expect(cfg.seed.adminPassword).toBeUndefined();
    expect(cfg.seed.fanPassword).toBeUndefined();
  });

  it('accepts complete production configuration', () => {
    const cfg = loadConfig(validProdEnv);
    expect(cfg.nodeEnv).toBe('production');
    expect(cfg.jwtSecret).toBe(validProdEnv.JWT_SECRET);
    expect(cfg.ai.moderationTimeoutMs).toBe(4000);
    expect(cfg.demoRetentionHours).toBe(6);
  });

  it('supports configurable MODERATION_TIMEOUT_MS and DEMO_RETENTION_HOURS within bounded limits', () => {
    const custom = loadConfig({
      NODE_ENV: 'development',
      MODERATION_TIMEOUT_MS: '5200',
      DEMO_RETENTION_HOURS: '12',
    });
    expect(custom.ai.moderationTimeoutMs).toBe(5200);
    expect(custom.demoRetentionHours).toBe(12);
  });
});
