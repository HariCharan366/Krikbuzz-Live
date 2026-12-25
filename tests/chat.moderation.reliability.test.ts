import crypto from 'node:crypto';
import http from 'node:http';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createLlmClient,
  type GeminiLike,
  type GroqLike,
} from '../src/ai/llm.js';
import { clearModerationCache, moderateChatMessage } from '../src/ai/moderation.js';
import { createApp } from '../src/app.js';
import { config } from '../src/config.js';
import { runMigrations } from '../src/db/migrate.js';
import { closePool, getPool } from '../src/db/pool.js';
import { seedDatabase } from '../src/db/seed.js';
import { defaultMetrics } from '../src/lib/metrics.js';
import { loginRateLimiter } from '../src/middleware/rateLimit.js';
import { chatRateLimiter } from '../src/routes/chat.js';
import { attachWebSocketHub } from '../src/ws/hub.js';
import type { DistributedRateStore } from '../src/ws/pubsub.js';

describe('Chat Moderation Production Reliability & Provider Fallback', () => {
  let adminToken: string;
  let fanToken: string;
  let fan2Token: string;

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
  });

  beforeEach(async () => {
    clearModerationCache();
    loginRateLimiter.reset();
    chatRateLimiter.reset();
    defaultMetrics.reset();
    const pool = getPool();
    await pool.query(
      'TRUNCATE TABLE ai_commentary_cache, predictions, leaderboard_scores, chat_messages, balls, matches, users RESTART IDENTITY CASCADE',
    );
    await seedDatabase();

    const bootApp = createApp();
    const fanLogin = await request(bootApp).post('/api/auth/login').send({
      email: config.seed.fanEmail,
      password: config.seed.fanPassword ?? process.env.SEED_FAN_PASSWORD!,
    });
    expect(fanLogin.status).toBe(200);
    fanToken = fanLogin.body.token as string;

    const adminLogin = await request(bootApp).post('/api/auth/login').send({
      email: config.seed.adminEmail,
      password: config.seed.adminPassword ?? process.env.SEED_ADMIN_PASSWORD!,
    });
    expect(adminLogin.status).toBe(200);
    adminToken = adminLogin.body.token as string;

    const fan2Signup = await request(bootApp).post('/api/auth/signup').send({
      email: 'fan2@krikbuzz.live',
      password: 'Password123!',
      name: 'Fan Two',
    });
    expect(fan2Signup.status).toBe(201);
    fan2Token = fan2Signup.body.token as string;
  });

  afterAll(async () => {
    await closePool();
  });

  it('1, 8, 9: fails over immediately from Groq 429 to Gemini for normal (201) and abusive (422) chat without dropping to 503', async () => {
    let groqCalls = 0;
    let geminiCalls = 0;

    const groqClient: GroqLike = {
      chat: {
        completions: {
          create: async () => {
            groqCalls += 1;
            throw Object.assign(new Error('HTTP 429 Rate limit reached. Please try again in 9.5s'), {
              status: 429,
            });
          },
        },
      },
    };
    const geminiClient: GeminiLike = {
      models: {
        generateContent: async ({ contents }) => {
          geminiCalls += 1;
          const isHarassment = /loser idiot scum/i.test(contents);
          return {
            text: JSON.stringify({
              blocked: isHarassment,
              reason: isHarassment ? 'harassment' : 'safe cricket chat',
            }),
          };
        },
      },
    };

    const llm = createLlmClient({
      groqClient,
      geminiClient,
      groqModel: 'openai/gpt-oss-20b',
      geminiModel: 'gemini-3.5-flash-lite',
    });
    const app = createApp({ llm });

    const normalRes = await request(app)
      .post('/api/matches/demo/chat')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ text: 'Brilliant slower ball at the death!' });
    expect(normalRes.status).toBe(201);
    expect(normalRes.body.message.text).toBe('Brilliant slower ball at the death!');

    const aiBlockedRes = await request(app)
      .post('/api/matches/demo/chat')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ text: 'You loser idiot scum go home' });
    expect(aiBlockedRes.status).toBe(422);

    const blocklistRes = await request(app)
      .post('/api/matches/demo/chat')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ text: 'Total bhenchod umpire' });
    expect(blocklistRes.status).toBe(422);

    expect(groqCalls).toBe(1);
    expect(geminiCalls).toBe(2);

    const metricsRes = await request(app)
      .get('/api/metrics')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(metricsRes.status).toBe(200);
    expect(metricsRes.body.llmProviders.groq.inCooldown).toBe(true);
    expect(metricsRes.body.llmProviders.groq.cooldownReason).toBe('rpm');
    expect(metricsRes.body.llmProviders.groq.cooldownRemainingMs).toBeGreaterThan(5_000);
    expect(metricsRes.body.llmProviders.groq.cooldownRemainingMs).toBeLessThanOrEqual(10_500);
    expect(metricsRes.body.moderationStats.fallbackSuccesses).toBeGreaterThanOrEqual(1);
  });

  it('2: recovers cleanly when Gemini hits 429 during soft-deferred moderation, failing back to healthy Groq (never wrongly skipped)', async () => {
    let groqCalls = 0;
    let geminiCalls = 0;

    const groqClient: GroqLike = {
      chat: {
        completions: {
          create: async (args) => {
            groqCalls += 1;
            expect(args.reasoning_effort).toBe('low');
            expect(args.max_tokens).toBeGreaterThanOrEqual(256);
            return { choices: [{ message: { content: '{"blocked": false, "reason": "ok"}' } }] };
          },
        },
      },
    };
    const geminiClient: GeminiLike = {
      models: {
        generateContent: async () => {
          geminiCalls += 1;
          throw Object.assign(new Error('429 RESOURCE_EXHAUSTED requests per day (RPD)'), { status: 429 });
        },
      },
    };

    // groqRpm=2 -> soft cap = 3. Messages 1..3 use Groq directly; message #4 prefers Gemini FIRST,
    // Gemini throws 429 RPD, and moderation MUST immediately fall back to healthy Groq!
    const llm = createLlmClient({ groqClient, geminiClient, groqRpm: 2 });
    const app = createApp({ llm });

    for (let i = 1; i <= 4; i += 1) {
      const res = await request(app)
        .post('/api/matches/demo/chat')
        .set('Authorization', `Bearer ${fanToken}`)
        .send({ text: `Clean delivery check #${i}` });
      expect(res.status).toBe(201);
    }

    expect(geminiCalls).toBe(1);
    expect(groqCalls).toBe(4);
    expect(llm.getProviderStats?.().gemini.rpdRateLimits).toBe(1);
    expect(llm.getProviderStats?.().gemini.cooldownReason).toBe('rpd');
    expect(llm.getProviderStats?.().gemini.cooldownRemainingMs).toBeGreaterThan(800_000);

    // Batch commentary MUST NOT fall back onto Groq when Gemini fails/429s
    const batchRes = await llm.complete({
      role: 'batch',
      jsonMode: true,
      systemPrompt: 'commentary',
      userPrompt: '[]',
    });
    expect(batchRes).toBeNull();
    expect(groqCalls).toBe(4); // Groq quota untouched by batch failure!
  });

  it('3: returns HTTP 503 with Retry-After when both providers are rate-limited/down and NEVER accepts unmoderated chat', async () => {
    const groqClient: GroqLike = {
      chat: {
        completions: {
          create: async () => {
            throw Object.assign(new Error('429 Rate limit reached. Try again in 15s'), { status: 429 });
          },
        },
      },
    };
    const geminiClient: GeminiLike = {
      models: {
        generateContent: async () => {
          throw Object.assign(new Error('429 RESOURCE_EXHAUSTED'), { status: 429 });
        },
      },
    };

    const llm = createLlmClient({ groqClient, geminiClient });
    const app = createApp({ llm });

    const res = await request(app)
      .post('/api/matches/demo/chat')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ text: 'Normal cricket reaction during total outage' });
    expect(res.status).toBe(503);
    expect(Number(res.headers['retry-after'])).toBeGreaterThanOrEqual(5);
    expect(Number(res.headers['retry-after'])).toBeLessThanOrEqual(60);

    // Blocklist still rejects with 422 during full AI outage
    const abusiveRes = await request(app)
      .post('/api/matches/demo/chat')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ text: 'What a chutiya over' });
    expect(abusiveRes.status).toBe(422);

    // Verify ZERO messages persisted in DB
    const pool = getPool();
    const rows = await pool.query('SELECT COUNT(*)::int AS cnt FROM chat_messages');
    expect(rows.rows[0].cnt).toBe(0);
  });

  it('4: allocates fresh timeout to fallback when primary times out AND fails closed when both time out', async () => {
    // Groq hangs beyond 2,400ms default per-provider budget; Gemini responds fast in 20ms.
    // Proves outer ceiling does NOT abort Gemini after primary timeout!
    const hangingGroq: GroqLike = {
      chat: {
        completions: {
          create: () =>
            new Promise((resolve) =>
              setTimeout(() => resolve({ choices: [{ message: { content: '{"blocked":false}' } }] }), 4_000),
            ),
        },
      },
    };
    const fastGemini: GeminiLike = {
      models: {
        generateContent: async () => {
          await new Promise((r) => setTimeout(r, 20));
          return { text: '{"blocked":false,"reason":"ok"}' };
        },
      },
    };

    const llmRecover = createLlmClient({ groqClient: hangingGroq, geminiClient: fastGemini });
    const appRecover = createApp({ llm: llmRecover });

    const res = await request(appRecover)
      .post('/api/matches/demo/chat')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ text: 'Awesome fielding at backward point!' });
    expect(res.status).toBe(201);
    expect(llmRecover.getProviderStats?.().groq.timeouts).toBe(1);
    expect(llmRecover.getProviderStats?.().gemini.successes).toBe(1);

    // When BOTH time out (unit timeoutMs: 60ms), fails closed strictly as unavailable
    const bothSlowLlm = createLlmClient({
      groqClient: hangingGroq,
      geminiClient: {
        models: {
          generateContent: () => new Promise((resolve) => setTimeout(() => resolve({ text: '{"blocked":false}' }), 500)),
        },
      },
    });
    const out = await moderateChatMessage('Another benign comment', bothSlowLlm, { timeoutMs: 60 });
    expect(out.unavailable).toBe(true);
    expect(out.blocked).toBe(false);
    expect(out.source).toBe('unavailable');
  });

  it('5: automatically recovers provider after cooldown expires without manual restart', async () => {
    let clock = 1_000_000;
    let groqShould429 = true;
    let groqCalls = 0;
    let geminiCalls = 0;

    const llm = createLlmClient({
      now: () => clock,
      groqClient: {
        chat: {
          completions: {
            create: async () => {
              groqCalls += 1;
              if (groqShould429) {
                throw Object.assign(new Error('429 rate limit. Try again in 10s'), { status: 429 });
              }
              return { choices: [{ message: { content: '{"blocked":false,"reason":"recovered"}' } }] };
            },
          },
        },
      },
      geminiClient: {
        models: {
          generateContent: async () => {
            geminiCalls += 1;
            return { text: '{"blocked":false,"reason":"gemini"}' };
          },
        },
      },
    });

    const first = await moderateChatMessage('Message 1 hits Groq 429', llm);
    expect(first.provider).toBe('gemini');
    expect(llm.getProviderStats?.().groq.inCooldown).toBe(true);

    // During cooldown: skipped immediately without calling Groq
    clock += 5_000;
    const duringCooldown = await moderateChatMessage('Message 2 during cooldown', llm);
    expect(duringCooldown.provider).toBe('gemini');
    expect(groqCalls).toBe(1);
    expect(geminiCalls).toBe(2);

    // Advance virtual clock past 10s cooldown -> Groq recovers automatically
    clock += 6_000;
    groqShould429 = false;
    const recovered = await moderateChatMessage('Message 3 after cooldown', llm);
    expect(recovered.provider).toBe('groq');
    expect(groqCalls).toBe(2);
    expect(llm.getProviderStats?.().groq.inCooldown).toBe(false);
    expect(llm.getProviderStats?.().groq.cooldownReason).toBeNull();
  });

  it('6 & 7: handles 10 simultaneous chat bursts without artificial concurrency 503 AND tolerates Redis failure', async () => {
    const groqClient: GroqLike = {
      chat: {
        completions: {
          create: async () => {
            await new Promise((r) => setTimeout(r, 40));
            return { choices: [{ message: { content: '{"blocked":false,"reason":"ok"}' } }] };
          },
        },
      },
    };
    const llm = createLlmClient({ groqClient, geminiClient: null });

    const brokenRedisStore: DistributedRateStore = {
      incrementWindow: async () => {
        throw new Error('ECONNREFUSED Redis down');
      },
    };

    const server = http.createServer();
    const hub = attachWebSocketHub(server);
    const app = createApp({ llm, wsHub: hub, rateStore: brokenRedisStore });
    server.on('request', app);

    try {
      // 10 simultaneous normal messages (5 from fanToken + 5 from fan2Token) -> ALL 10 succeed!
      const reqs = [
        ...Array.from({ length: 5 }, (_, idx) =>
          request(app)
            .post('/api/matches/demo/chat')
            .set('Authorization', `Bearer ${fanToken}`)
            .send({ text: `Concurrent cheer A${idx}` }),
        ),
        ...Array.from({ length: 5 }, (_, idx) =>
          request(app)
            .post('/api/matches/demo/chat')
            .set('Authorization', `Bearer ${fan2Token}`)
            .send({ text: `Concurrent cheer B${idx}` }),
        ),
      ];
      const results = await Promise.all(reqs);
      for (const r of results) {
        expect(r.status).toBe(201);
      }

      // Local sliding window fallback still enforces 6th -> 429 cleanly when Redis is dead
      const sixth = await request(app)
        .post('/api/matches/demo/chat')
        .set('Authorization', `Bearer ${fanToken}`)
        .send({ text: '6th while Redis dead' });
      expect(sixth.status).toBe(429);
    } finally {
      await hub.close();
      if (server.listening) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  });

  it('9b & 10: handles empty reasoning replies safely and enforces exact-content cache policy', async () => {
    let groqCalls = 0;
    let geminiCalls = 0;

    // Simulate reasoning model returning empty content string "" once, forcing immediate Gemini fallback
    const emptyGroq: GroqLike = {
      chat: {
        completions: {
          create: async () => {
            groqCalls += 1;
            return { choices: [{ message: { content: '' } }] };
          },
        },
      },
    };
    const goodGemini: GeminiLike = {
      models: {
        generateContent: async () => {
          geminiCalls += 1;
          return { text: '{"blocked":false,"reason":"clean"}' };
        },
      },
    };

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const llm = createLlmClient({
        groqClient: emptyGroq,
        geminiClient: goodGemini,
        groqModel: 'openai/gpt-oss-20b',
      });

      const first = await moderateChatMessage('Hello stadium!', llm);
      expect(first.provider).toBe('gemini');
      expect(first.source).toBe('llm');
      expect(groqCalls).toBe(1);
      expect(geminiCalls).toBe(1);
      expect(llm.getProviderStats?.().groq.errors).toBe(1);
      expect(llm.getProviderStats?.().groq.successes).toBe(0);

      // Identical content reuses cache cleanly without calling LLM again
      const second = await moderateChatMessage('Hello stadium!', llm);
      expect(second.source).toBe('cache');
      expect(geminiCalls).toBe(1);

      // Altered leet/text MUST NOT skip moderation via fuzzy normalization collision
      const variant = await moderateChatMessage('H3llo st4dium!', llm);
      expect(variant.source).toBe('llm');
      expect(geminiCalls).toBe(2);
    } finally {
      warnSpy.mockRestore();
    }
  });
});
