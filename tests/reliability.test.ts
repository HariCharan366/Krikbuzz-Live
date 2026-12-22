import http from 'node:http';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { defaultLlmClient } from '../src/ai/llm.js';
import { createApp } from '../src/app.js';
import { config } from '../src/config.js';
import { runMigrations } from '../src/db/migrate.js';
import { withDbRetry } from '../src/db/pool.js';
import { seedDatabase } from '../src/db/seed.js';
import { formatStructuredLog } from '../src/lib/logger.js';
import { RuntimeMetrics } from '../src/lib/metrics.js';
import { createLoadShedder } from '../src/middleware/loadShed.js';
import { attachWebSocketHub } from '../src/ws/hub.js';

describe('Part 2 Reliability (metrics, load shed, DB retry, idempotent migrations, structured logger)', () => {
  beforeAll(async () => {
    await runMigrations();
    await seedDatabase();
  });

  it('scrubs sensitive keys in structured JSON logs', () => {
    const line = formatStructuredLog(
      'info',
      'auth',
      'Login checked',
      {
        userId: 7,
        token: 'super-secret-jwt',
        password: 'my-password',
        databaseUrl: 'postgres://user:pass@host/db',
      },
      true,
    );
    const parsed = JSON.parse(line) as {
      level: string;
      component: string;
      msg: string;
      meta: Record<string, unknown>;
    };
    expect(parsed.level).toBe('info');
    expect(parsed.component).toBe('auth');
    expect(parsed.meta.userId).toBe(7);
    expect(parsed.meta.token).toBe('[REDACTED]');
    expect(parsed.meta.password).toBe('[REDACTED]');
    expect(parsed.meta.databaseUrl).toBe('[REDACTED]');
    expect(line).not.toContain('super-secret-jwt');
    expect(line).not.toContain('my-password');
  });

  it('retries transient DB failures with exponential backoff cleanly', async () => {
    let attempts = 0;
    const result = await withDbRetry(
      async () => {
        attempts += 1;
        if (attempts < 3) {
          throw new Error('ECONNRESET transient');
        }
        return 'connected';
      },
      { maxAttempts: 4, baseDelayMs: 10 },
    );
    expect(result).toBe('connected');
    expect(attempts).toBe(3);

    await expect(
      withDbRetry(async () => {
        throw new Error('Persistent failure');
      }, { maxAttempts: 2, baseDelayMs: 5 }),
    ).rejects.toThrow('Persistent failure');
  });

  it('runs migrations multiple times idempotently without schema errors', async () => {
    await expect(runMigrations()).resolves.toBeUndefined();
    await expect(runMigrations()).resolves.toBeUndefined();
  });

  it('serves GET /api/metrics only to admins with connection count, broadcast latency, and LLM queue depth', async () => {
    const metrics = new RuntimeMetrics();
    metrics.recordBroadcastLatency(12);
    metrics.recordBroadcastLatency(48);

    const server = http.createServer();
    const wsHub = attachWebSocketHub(server);
    const loadShedder = createLoadShedder({ isOverloadedOverride: () => false });
    const app = createApp({ wsHub, llm: defaultLlmClient, loadShedder });
    server.on('request', app);

    try {
      const noAuth = await request(app).get('/api/metrics');
      expect(noAuth.status).toBe(401);

      const fanLogin = await request(app).post('/api/auth/login').send({
        email: config.seed.fanEmail,
        password: process.env.SEED_FAN_PASSWORD!,
      });
      const fanToken = fanLogin.body.token as string;
      const fanForbidden = await request(app)
        .get('/api/metrics')
        .set('Authorization', `Bearer ${fanToken}`);
      expect(fanForbidden.status).toBe(403);

      const adminLogin = await request(app).post('/api/auth/login').send({
        email: config.seed.adminEmail,
        password: process.env.SEED_ADMIN_PASSWORD!,
      });
      const adminToken = adminLogin.body.token as string;
      const ok = await request(app)
        .get('/api/metrics')
        .set('Authorization', `Bearer ${adminToken}`);

      expect(ok.status).toBe(200);
      expect(ok.body.status).toBe('ok');
      expect(typeof ok.body.wsConnections).toBe('number');
      expect(ok.body.broadcastLatencyMs).toHaveProperty('p95Ms');
      expect(ok.body.llmQueueDepth).toHaveProperty('total');
      expect(ok.body.loadShed).toHaveProperty('active', false);
    } finally {
      loadShedder.close();
      await wsHub.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('protects live feed under load shedding while returning 503 Retry-After on secondary heavy endpoints', async () => {
    const loadShedder = createLoadShedder({ isOverloadedOverride: () => true });
    const app = createApp({ loadShedder, llm: defaultLlmClient });

    try {
      const fanLogin = await request(app).post('/api/auth/login').send({
        email: config.seed.fanEmail,
        password: process.env.SEED_FAN_PASSWORD!,
      });
      const fanToken = fanLogin.body.token as string;

      // Live feed & health remain unaffected (200)
      expect((await request(app).get('/api/health')).status).toBe(200);
      expect((await request(app).get('/api/matches')).status).toBe(200);
      expect((await request(app).get('/api/matches/demo/balls?since=0')).status).toBe(200);

      // Non-critical secondary endpoints shed cleanly with 503 Retry-After
      const askShed = await request(app)
        .post('/api/matches/demo/ask')
        .set('Authorization', `Bearer ${fanToken}`)
        .send({ question: 'What is the score?' });
      expect(askShed.status).toBe(503);
      expect(askShed.headers['retry-after']).toBe('2');

      const summaryShed = await request(app).get('/api/matches/demo/summary');
      expect(summaryShed.status).toBe(503);
    } finally {
      loadShedder.close();
    }
  });
});
