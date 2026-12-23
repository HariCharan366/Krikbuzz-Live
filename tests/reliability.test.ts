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
import { defaultMetrics, RuntimeMetrics } from '../src/lib/metrics.js';
import { createLoadShedder } from '../src/middleware/loadShed.js';
import { attachWebSocketHub } from '../src/ws/hub.js';
import { estimateClockOffset, summarizeLatencySamples } from '../scripts/loadtest.js';
import { validateLiveBallStream } from '../scripts/verify-live.js';
import type { BallRecord } from '../src/engine/types.js';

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

  it('serves GET /api/metrics only to admins with connection count, broadcast latency, commitToBroadcastMs, and LLM queue depth', async () => {
    defaultMetrics.reset();
    defaultMetrics.recordBroadcastLatency(12);
    defaultMetrics.recordBroadcastLatency(48);
    defaultMetrics.recordCommitToBroadcastLatency(0.45);
    defaultMetrics.recordCommitToBroadcastLatency(1.85);
    defaultMetrics.recordCommitToBroadcastLatency(2.4);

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
      expect(ok.body.commitToBroadcastMs).toMatchObject({
        samples: 3,
        p50Ms: 1.85,
        p95Ms: 2.4,
        maxMs: 2.4,
      });
      expect(ok.body.llmQueueDepth).toHaveProperty('total');
      expect(ok.body.llmProviders.gemini).toMatchObject({
        configured: expect.any(Boolean),
        model: expect.any(String),
        calls: expect.any(Number),
        errors: expect.any(Number),
      });
      expect(ok.body.llmProviders.groq).toMatchObject({
        configured: expect.any(Boolean),
        model: expect.any(String),
        calls: expect.any(Number),
        errors: expect.any(Number),
      });
      expect(ok.body.commentaryStats).toMatchObject({
        cacheHits: expect.any(Number),
        aiGenerated: expect.any(Number),
        templateFallback: expect.any(Number),
        batchParseErrors: expect.any(Number),
      });
      expect(ok.body.loadShed).toHaveProperty('active', false);
    } finally {
      defaultMetrics.reset();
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

  it('estimates loadtest clock offset via round-trip halving and counts negative/clamped samples', () => {
    const m = new RuntimeMetrics();
    m.recordCommitToBroadcastLatency(0.5);
    expect(m.getCommitToBroadcastLatency().maxMs).toBe(0.5);

    // Server clock is +2000ms ahead of client clock; pick minimum RTT sample
    const sync = estimateClockOffset([
      { connectStartedMs: 1000, connectedReceivedMs: 1500, serverTimeMs: 3250 }, // RTT 500, midpoint 1250 -> +2000
      { connectStartedMs: 2000, connectedReceivedMs: 2060, serverTimeMs: 4030 }, // RTT 60, midpoint 2030 -> +2000
    ]);
    expect(sync).toEqual({
      connectedSamples: 2,
      minHandshakeRttMs: 60,
      medianHandshakeRttMs: 60,
      estimatedOffsetMs: 2000,
    });

    const dist = summarizeLatencySamples([-15, -2, 8, 22, 40]);
    expect(dist).toEqual({
      samples: 5,
      negativeCount: 2,
      clampedCount: 2,
      minRawMs: -15,
      rawP50Ms: 8,
      rawP95Ms: 40,
      p50: 8,
      p95: 40,
      max: 40,
    });
  });

  it('validateLiveBallStream passes valid multi-cycle streams and catches gaps, duplicates, and >6 legal balls', () => {
    const ball = (overrides: Partial<BallRecord>): BallRecord => ({
      seq: 1,
      matchId: 'demo',
      cycle: 1,
      innings: 1,
      over: 1,
      deliveryInOver: 1,
      runsOffBat: 1,
      extrasType: 'none',
      extrasRuns: 0,
      isWicket: false,
      wicketKind: null,
      dismissedBatter: null,
      striker: 'A',
      nonStriker: 'B',
      bowler: 'C',
      scriptId: 'script-01',
      ballKey: '1:1:1',
      isLegalBall: true,
      totalRunsOnBall: 1,
      commentary: null,
      createdAt: new Date().toISOString(),
      ...overrides,
    });

    const clean = [
      ball({ seq: 10, cycle: 2, innings: 1, over: 1, deliveryInOver: 1, ballKey: '1:1:1' }),
      ball({ seq: 11, cycle: 2, innings: 1, over: 1, deliveryInOver: 2, extrasType: 'wide', extrasRuns: 1, ballKey: '1:1:2' }),
      ball({ seq: 12, cycle: 2, innings: 1, over: 1, deliveryInOver: 3, ballKey: '1:1:3' }),
      ball({ seq: 13, cycle: 3, innings: 1, over: 1, deliveryInOver: 1, scriptId: 'script-02', ballKey: '1:1:1' }),
    ];
    expect(validateLiveBallStream(clean).ok).toBe(true);

    // Gap in seq
    const gapped = [clean[0], { ...clean[1], seq: 12 }];
    expect(validateLiveBallStream(gapped).ok).toBe(false);

    // Duplicate ballKey in same cycle
    const dupKey = [clean[0], { ...clean[1], ballKey: '1:1:1' }];
    expect(validateLiveBallStream(dupKey).ok).toBe(false);

    // > 6 legal balls in one over
    const sevenLegal = Array.from({ length: 7 }, (_, i) =>
      ball({ seq: i + 1, deliveryInOver: i + 1, ballKey: `1:1:${i + 1}` }),
    );
    const overRes = validateLiveBallStream(sevenLegal);
    expect(overRes.ok).toBe(false);
    expect(overRes.errors.some((e) => e.includes('exceeded 6 legal balls'))).toBe(true);

    // Innings moved backward within same cycle
    const badInnings = [
      ball({ seq: 1, innings: 2, over: 1, deliveryInOver: 1, ballKey: '2:1:1' }),
      ball({ seq: 2, innings: 1, over: 2, deliveryInOver: 1, ballKey: '1:2:1' }),
    ];
    expect(validateLiveBallStream(badInnings).ok).toBe(false);
  });
});
