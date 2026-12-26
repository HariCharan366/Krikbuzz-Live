import crypto from 'node:crypto';
import http from 'node:http';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import {
  clearCommentaryMemoryCache,
  dispatchCommentaryForBall,
  formatTemplateCommentary,
  generateCommentaryBatch,
} from '../src/ai/commentary.js';
import type { LlmClient } from '../src/ai/llm.js';
import { clearModerationCache } from '../src/ai/moderation.js';
import { createApp } from '../src/app.js';
import { config } from '../src/config.js';
import { runMigrations } from '../src/db/migrate.js';
import { closePool, getPool } from '../src/db/pool.js';
import { seedDatabase } from '../src/db/seed.js';
import { toBallRecord } from '../src/engine/scoring.js';
import { getScriptById, scriptDeliveryToBallInput } from '../src/engine/scripts.js';
import { MatchSimulator } from '../src/engine/simulator.js';
import { defaultMetrics } from '../src/lib/metrics.js';
import { loginRateLimiter } from '../src/middleware/rateLimit.js';
import { chatRateLimiter } from '../src/routes/chat.js';
import { attachWebSocketHub } from '../src/ws/hub.js';

describe('Phase 5 Postgres contract tests (chat 422/429, ask, 25-ball commentary batch & cache)', () => {
  const simulator = new MatchSimulator({
    matchId: 'demo',
    tickIntervalMs: 60_000,
    lockRetryMs: 500,
  });

  const mockLlm: LlmClient = {
    isConfigured: (role) => role === 'moderation',
    complete: async (req) => {
      if (req.role === 'moderation') {
        return { provider: 'groq', text: '{"blocked": false}' };
      }
      return null;
    },
  };

  let server: http.Server;
  let hub: ReturnType<typeof attachWebSocketHub>;
  let app: ReturnType<typeof createApp>;
  let port: number;
  let fanToken: string;

  beforeAll(async () => {
    if (!process.env.JWT_SECRET) {
      process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');
    }
    if (!process.env.SEED_ADMIN_PASSWORD) {
      process.env.SEED_ADMIN_PASSWORD = `Adm_${crypto.randomBytes(12).toString('hex')}`;
    }
    if (!process.env.SEED_FAN_PASSWORD) {
      process.env.SEED_FAN_PASSWORD = `Fan_${crypto.randomBytes(12).toString('hex')}`;
    }

    await runMigrations();

    server = http.createServer();
    hub = attachWebSocketHub(server, { heartbeatIntervalMs: 60_000 });
    app = createApp({ simulator, wsHub: hub, llm: mockLlm });
    server.on('request', app);

    await new Promise<void>((resolve) => server.listen(0, resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP port');
    port = addr.port;
  });

  beforeEach(async () => {
    await simulator.stop();
    loginRateLimiter.reset();
    chatRateLimiter.reset();
    clearModerationCache();
    clearCommentaryMemoryCache();

    const pool = getPool();
    await pool.query(
      'TRUNCATE TABLE ai_commentary_cache, predictions, leaderboard_scores, chat_messages, balls, matches, users RESTART IDENTITY CASCADE',
    );
    await seedDatabase();

    const fanPassword = config.seed.fanPassword ?? process.env.SEED_FAN_PASSWORD!;
    const fanRes = await request(app).post('/api/auth/login').send({
      email: config.seed.fanEmail,
      password: fanPassword,
    });
    expect(fanRes.status).toBe(200);
    fanToken = fanRes.body.token;
  });

  afterAll(async () => {
    await simulator.stop();
    await hub.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await closePool();
  });

  it('enforces chat auth (401), validation (400), moderation (422), WS broadcast, and 5/10s rate limit (429)', async () => {
    const unauth = await request(app).post('/api/matches/demo/chat').send({ text: 'Hello' });
    expect(unauth.status).toBe(401);

    const empty = await request(app)
      .post('/api/matches/demo/chat')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ text: '   ' });
    expect(empty.status).toBe(400);

    const abused = await request(app)
      .post('/api/matches/demo/chat')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ text: 'lanjakodaka chutiya' });
    expect(abused.status).toBe(422);

    // Reset limiter after validation/moderation checks to verify exact 5-per-10s quota
    chatRateLimiter.reset();

    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo`);
    const chatEvents: Array<{ type: string; message?: { text: string } }> = [];
    await new Promise<void>((resolve) => {
      ws.on('message', (raw) => {
        const msg = JSON.parse(String(raw));
        if (msg.type === 'connected') resolve();
        if (msg.type === 'chat') chatEvents.push(msg);
      });
    });

    for (let i = 1; i <= 5; i += 1) {
      const ok = await request(app)
        .post('/api/matches/demo/chat')
        .set('Authorization', `Bearer ${fanToken}`)
        .send({ text: `Great shot #${i}` });
      expect(ok.status).toBe(201);
    }

    const throttled = await request(app)
      .post('/api/matches/demo/chat')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ text: 'Message 6 within 10s' });
    expect(throttled.status).toBe(429);

    await new Promise((r) => setTimeout(r, 100));
    ws.close();
    expect(chatEvents.length).toBeGreaterThanOrEqual(1);

    const hist = await request(app).get('/api/matches/demo/chat');
    expect(hist.status).toBe(200);
    expect(hist.body.messages).toHaveLength(5);
  });

  it('enforces 6th sequential message -> 429 even with slow 4s simulated moderation, and blocks 422 quickly', async () => {
    chatRateLimiter.reset();
    clearModerationCache();

    const slowModLlm: LlmClient = {
      isConfigured: () => true,
      complete: async () => {
        await new Promise((r) => setTimeout(r, 4000));
        return { provider: 'groq', text: '{"blocked": false}' };
      },
    };
    const slowApp = createApp({ simulator, wsHub: hub, llm: slowModLlm });

    // 1. Abusive message must be blocked by instant blocklist in < 500ms without waiting on slow LLM
    const tAbuse = Date.now();
    const abuseRes = await request(slowApp)
      .post('/api/matches/demo/chat')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ text: 'Total chutiya decision' });
    expect(abuseRes.status).toBe(422);
    expect(Date.now() - tAbuse).toBeLessThan(1000);

    // 2. Arrival limiter already counted that blocked attempt (1/5); 4 more sequential requests
    // finish inside < 3s each despite 5s hanging LLM, accepting unverified with 201 and flagging metrics,
    // then 6th sequential attempt returns 429!
    defaultMetrics.reset();
    for (let i = 2; i <= 5; i += 1) {
      const tPost = Date.now();
      const outageRes = await request(slowApp)
        .post('/api/matches/demo/chat')
        .set('Authorization', `Bearer ${fanToken}`)
        .send({ text: `Sequential slow-mod shot #${i}` });
      expect(outageRes.status).toBe(201);
      expect(Date.now() - tPost).toBeLessThan(3_000);
    }

    const metricsSnapshot = defaultMetrics.getModerationStats();
    expect(metricsSnapshot.unverifiedAccepted).toBe(4);
    expect(metricsSnapshot.unavailable).toBe(4);

    const sixth = await request(slowApp)
      .post('/api/matches/demo/chat')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ text: '6th sequential message within 10s' });
    expect(sixth.status).toBe(429);

    // 3. When moderation LLM is completely unconfigured, blocklist still returns 422 while clean text returns 201 flagged in metrics
    const noLlmApp = createApp({
      simulator,
      wsHub: hub,
      llm: { isConfigured: () => false, complete: async () => null },
    });
    chatRateLimiter.reset();
    clearModerationCache();
    defaultMetrics.reset();
    const tBlock = Date.now();
    const uncfgAbuse = await request(noLlmApp)
      .post('/api/matches/demo/chat')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ text: 'madarchod bowler' });
    expect(uncfgAbuse.status).toBe(422);
    expect(Date.now() - tBlock).toBeLessThan(500);

    const uncfgClean = await request(noLlmApp)
      .post('/api/matches/demo/chat')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ text: 'Great cover drive during AI downtime' });
    expect(uncfgClean.status).toBe(201);
    expect(defaultMetrics.getModerationStats().unverifiedAccepted).toBe(1);
  }, 25_000);

  it('answers /ask grounded from DB scoreboard and caches 25-ball commentary batches across loops', async () => {
    const stepped = await simulator.stepMatch('demo', 3, 'step');

    const askNoAuth = await request(app)
      .post('/api/matches/demo/ask')
      .send({ question: 'What is the score?' });
    expect(askNoAuth.status).toBe(401);

    const askRes = await request(app)
      .post('/api/matches/demo/ask')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ question: 'What is the current score?' });
    expect(askRes.status).toBe(200);
    expect(askRes.body.answer).toContain(`${stepped.scoreboard.innings1.runs}/`);

    // Test 25-ball batch pre-generation and DB cache reuse across cycles
    const script = getScriptById('script-01');
    const batch25 = script.deliveries
      .slice(0, 25)
      .map((d, idx) => scriptDeliveryToBallInput('demo', 1, idx + 1, 'script-01', d));

    const batchSpy = vi.fn(async () => ({
      provider: 'gemini' as const,
      text: JSON.stringify({
        lines: batch25.map((b) => ({
          ballKey: b.ballKey,
          line: `AI commentary for ${b.striker} off ${b.bowler} (${b.ballKey}).`,
        })),
      }),
    }));

    const spyLlm: LlmClient = {
      isConfigured: () => true,
      complete: batchSpy,
    };

    const stored = await generateCommentaryBatch(batch25, spyLlm);
    expect(stored).toHaveLength(25);
    expect(batchSpy).toHaveBeenCalledTimes(1);

    // Clear memory cache to force Postgres lookup; subsequent ball dispatch must use DB cache (0 LLM calls)
    clearCommentaryMemoryCache();
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo`);
    const commentaryFrames: Array<{ type: string; seq: number; commentary: string }> = [];
    await new Promise<void>((resolve) => {
      ws.on('message', (raw) => {
        const msg = JSON.parse(String(raw));
        if (msg.type === 'connected') resolve();
        if (msg.type === 'commentary') commentaryFrames.push(msg);
      });
    });

    const ball1 = stepped.balls[0];
    const resolvedLine = await dispatchCommentaryForBall(ball1, hub, spyLlm);
    expect(resolvedLine).toContain(ball1.ballKey);
    expect(batchSpy).toHaveBeenCalledTimes(1); // Zero extra LLM calls!

    await new Promise((r) => setTimeout(r, 80));
    ws.close();
    expect(commentaryFrames.some((f) => f.seq === ball1.seq && f.commentary === resolvedLine)).toBe(
      true,
    );

    // Consecutive dot balls must vary fallback wording while remaining grounded in single-ball fields
    const dotVariants = new Set<string>();
    for (let s = 1; s <= 12; s += 1) {
      const text = formatTemplateCommentary({
        bowler: 'J. Bumrah',
        striker: 'R. Gaikwad',
        runsOffBat: 0,
        extrasType: 'none',
        extrasRuns: 0,
        isWicket: false,
        wicketKind: null,
        ballKey: `1:1:${s}`,
        seq: s,
      });
      expect(text).toContain('J. Bumrah');
      expect(text).toContain('R. Gaikwad');
      dotVariants.add(text);
    }
    expect(dotVariants.size).toBeGreaterThanOrEqual(4);

    // Lookahead at idx >= 15 should prefetch block [25..49] cleanly so ball 25 hits cache
    clearCommentaryMemoryCache();
    const pool = getPool();
    await pool.query('TRUNCATE TABLE ai_commentary_cache');
    const lookaheadMock: LlmClient = {
      isConfigured: () => true,
      complete: vi.fn(async (req) => {
        const parsedInput = JSON.parse(req.userPrompt) as Array<{ ballKey: string; striker: string; bowler: string }>;
        return {
          provider: 'gemini' as const,
          text: JSON.stringify({
            lines: parsedInput.map((b) => ({
              ballKey: b.ballKey,
              line: `Prefetched AI line for ${b.striker} vs ${b.bowler} (${b.ballKey}).`,
            })),
          }),
        };
      }),
    };

    const ballAtIdx15 = toBallRecord({
      ...scriptDeliveryToBallInput('demo', 1, 16, 'script-01', script.deliveries[15]),
    });
    await dispatchCommentaryForBall(ballAtIdx15, hub, lookaheadMock);
    await new Promise((r) => setTimeout(r, 80));

    const ballAtIdx25 = toBallRecord({
      ...scriptDeliveryToBallInput('demo', 1, 26, 'script-01', script.deliveries[25]),
    });
    const cachedBlock1Line = await dispatchCommentaryForBall(ballAtIdx25, hub, {
      isConfigured: () => false,
      complete: async () => null,
    });
    expect(cachedBlock1Line).toContain('Prefetched AI line');
    expect(cachedBlock1Line).toContain(ballAtIdx25.ballKey);
  });
});
