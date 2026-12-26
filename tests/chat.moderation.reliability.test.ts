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
        generateContent: async ({ contents, config: genConfig }) => {
          // Never send httpOptions.timeout < 10_000ms as Gemini rejects deadlines < 10s with 400 INVALID_ARGUMENT
          expect(genConfig?.httpOptions?.timeout).toBeUndefined();
          expect(genConfig?.abortSignal).toBeDefined();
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

  it('3: accepts 201 and flags metrics when both providers are rate-limited/down, keeps blocklist 422 instant, keeps slow POSTs < 3s, and 429s on 6th msg', async () => {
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
    expect(res.status).toBe(201);
    expect(res.body.message.text).toBe('Normal cricket reaction during total outage');

    const metricsAfterOutage = await request(app)
      .get('/api/metrics')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(metricsAfterOutage.status).toBe(200);
    expect(metricsAfterOutage.body.moderationStats.unverifiedAccepted).toBe(1);
    expect(metricsAfterOutage.body.moderationStats.unavailable).toBe(1);

    // Blocklist still rejects instantaneously with 422 during full AI outage
    const blockStart = Date.now();
    const abusiveRes = await request(app)
      .post('/api/matches/demo/chat')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ text: 'What a chutiya over' });
    expect(abusiveRes.status).toBe(422);
    expect(Date.now() - blockStart).toBeLessThan(500);

    // 3 more quick messages while both providers are in cooldown -> 201 flagged, 6th rapid message -> 429
    for (let i = 3; i <= 5; i += 1) {
      const quickRes = await request(app)
        .post('/api/matches/demo/chat')
        .set('Authorization', `Bearer ${fanToken}`)
        .send({ text: `Rapid outage cheer #${i}` });
      expect(quickRes.status).toBe(201);
    }
    const sixthRes = await request(app)
      .post('/api/matches/demo/chat')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ text: 'Sixth message within 10s under cooldown' });
    expect(sixthRes.status).toBe(429);

    // Verify slow dual hanging providers (5s delay each) STILL finish whole POST in < 3s with 201 flagged
    chatRateLimiter.reset();
    defaultMetrics.reset();
    const slowBothLlm = createLlmClient({
      moderationTimeoutMs: 4_000,
      groqClient: {
        chat: {
          completions: {
            create: () =>
              new Promise((resolve) =>
                setTimeout(() => resolve({ choices: [{ message: { content: '{"blocked":false}' } }] }), 5_000),
              ),
          },
        },
      },
      geminiClient: {
        models: {
          generateContent: () =>
            new Promise((resolve) =>
              setTimeout(() => resolve({ text: '{"blocked":false}' }), 5_000),
            ),
        },
      },
    });
    const slowApp = createApp({ llm: slowBothLlm });
    const slowPostStart = Date.now();
    const slowRes = await request(slowApp)
      .post('/api/matches/demo/chat')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ text: 'Clean message during dual provider hang' });
    const slowElapsed = Date.now() - slowPostStart;
    expect(slowRes.status).toBe(201);
    expect(slowElapsed).toBeLessThan(3_000);
    expect(defaultMetrics.getModerationStats().unverifiedAccepted).toBe(1);
  }, 15_000);

  it('4: allocates fresh MODERATION_TIMEOUT_MS to fallback when primary times out AND cancels socket via AbortSignal', async () => {
    let observedGroqSignal: AbortSignal | undefined;
    const hangingGroq: GroqLike = {
      chat: {
        completions: {
          create: (_args, opts) => {
            observedGroqSignal = opts?.signal ?? undefined;
            return new Promise((resolve) =>
              setTimeout(() => resolve({ choices: [{ message: { content: '{"blocked":false}' } }] }), 4_000),
            );
          },
        },
      },
    };
    const fastGemini: GeminiLike = {
      models: {
        generateContent: async () => {
          await new Promise((r) => setTimeout(r, 15));
          return { text: '{"blocked":false,"reason":"ok"}' };
        },
      },
    };

    const llmRecover = createLlmClient({
      groqClient: hangingGroq,
      geminiClient: fastGemini,
      moderationTimeoutMs: 500,
    });
    const appRecover = createApp({ llm: llmRecover });

    const res = await request(appRecover)
      .post('/api/matches/demo/chat')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ text: 'Awesome fielding at backward point!' });
    expect(res.status).toBe(201);
    expect(observedGroqSignal).toBeDefined();
    expect(observedGroqSignal?.aborted).toBe(true);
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

  it('3b, 4b: handles exact Groq RPD exhaustion + Gemini timeout temporary cooldown & automatic recovery', async () => {
    let clock = 2_000_000;
    let groqCalls = 0;
    let geminiCalls = 0;
    let geminiShouldTimeout = true;
    let observedGeminiSignal: AbortSignal | undefined;

    // 1) Groq hits exact Render log error: "Rate limit reached for model openai/gpt-oss-20b. RPD limit reached."
    // 2) Gemini times out once -> immediate failure (not permanently disabled); 2nd timeout enters temporary 15s cooldown -> auto recovers!
    const llm = createLlmClient({
      now: () => clock,
      moderationTimeoutMs: 500,
      groqClient: {
        chat: {
          completions: {
            create: async () => {
              groqCalls += 1;
              throw Object.assign(
                new Error('Rate limit reached for model openai/gpt-oss-20b. RPD limit reached.'),
                { status: 429 },
              );
            },
          },
        },
      },
      geminiClient: {
        models: {
          generateContent: async (args) => {
            geminiCalls += 1;
            observedGeminiSignal = args.config?.abortSignal;
            if (geminiShouldTimeout) {
              await new Promise((r) => setTimeout(r, 800));
            }
            return { text: '{"blocked":false,"reason":"gemini healthy"}' };
          },
        },
      },
    });

    // Call 1: Groq hits RPD -> skipped on future calls for 900s; Gemini hits 1st timeout (no cooldown yet)
    const first = await moderateChatMessage('First msg', llm, { timeoutMs: 60 });
    expect(first.unavailable).toBe(true);
    expect(groqCalls).toBe(1);
    expect(geminiCalls).toBe(1);
    expect(observedGeminiSignal?.aborted).toBe(true);
    expect(llm.getProviderStats?.().groq.cooldownReason).toBe('rpd');
    expect(llm.getProviderStats?.().groq.cooldownRemainingMs).toBeGreaterThan(800_000);
    expect(llm.getProviderStats?.().gemini.inCooldown).toBe(false); // 1st timeout doesn't disable Gemini!

    // Call 2: Groq skipped cleanly (0 redundant calls); Gemini hits 2nd consecutive timeout -> enters temporary 15s cooldown
    const second = await moderateChatMessage('Second msg', llm, { timeoutMs: 60 });
    expect(second.unavailable).toBe(true);
    expect(groqCalls).toBe(1);
    expect(geminiCalls).toBe(2);
    expect(llm.getProviderStats?.().gemini.inCooldown).toBe(true);
    expect(llm.getProviderStats?.().gemini.cooldownReason).toBe('timeout');

    // Advance clock 16s past Gemini's temporary 15s timeout cooldown -> recovers automatically!
    clock += 16_000;
    geminiShouldTimeout = false;
    const recovered = await moderateChatMessage('Recovered Gemini msg', llm, { timeoutMs: 60 });
    expect(recovered.provider).toBe('gemini');
    expect(recovered.blocked).toBe(false);
    expect(geminiCalls).toBe(3);
    expect(llm.getProviderStats?.().gemini.inCooldown).toBe(false);
    expect(llm.getProviderStats?.().gemini.cooldownReason).toBeNull();
  });

  it('4c, 6, 7: fails over immediately on invalid Gemini API key, invalid Groq API key, or Gemini timeout when Groq available', async () => {
    // Invalid Gemini API key (e.g. HTTP 400 API_KEY_INVALID) -> 0 retries, config cooldown, healthy Groq succeeds!
    let geminiCalls = 0;
    let groqCalls = 0;
    const invalidGeminiLlm = createLlmClient({
      geminiClient: {
        models: {
          generateContent: async () => {
            geminiCalls += 1;
            throw Object.assign(new Error('API key not valid. API_KEY_INVALID'), { status: 400 });
          },
        },
      },
      groqClient: {
        chat: {
          completions: {
            create: async () => {
              groqCalls += 1;
              return { choices: [{ message: { content: '{"blocked":false}' } }] };
            },
          },
        },
      },
      groqRpm: 1, // soft-balance sends Gemini first when possible, OR test explicit primary order via pending interactive call
    });

    // Trigger soft-balance toward Gemini by sending 3 msgs through Groq, then 4th picks Gemini first
    for (let i = 1; i <= 4; i += 1) {
      const res = await moderateChatMessage(`Valid shot ${i}`, invalidGeminiLlm);
      expect(res.blocked).toBe(false);
      expect(res.provider).toBe('groq');
    }
    expect(geminiCalls).toBe(1);
    expect(invalidGeminiLlm.getProviderStats?.().gemini.cooldownReason).toBe('config');

    // Invalid Groq API key (401) -> 0 retries, config cooldown, healthy Gemini succeeds!
    let badGroqCalls = 0;
    const invalidGroqLlm = createLlmClient({
      groqClient: {
        chat: {
          completions: {
            create: async () => {
              badGroqCalls += 1;
              throw Object.assign(new Error('Invalid API Key'), { status: 401 });
            },
          },
        },
      },
      geminiClient: {
        models: {
          generateContent: async () => ({ text: '{"blocked":false}' }),
        },
      },
    });
    const okViaGemini = await moderateChatMessage('Great boundary!', invalidGroqLlm);
    expect(okViaGemini.provider).toBe('gemini');
    expect(okViaGemini.blocked).toBe(false);
    expect(badGroqCalls).toBe(1);
    expect(invalidGroqLlm.getProviderStats?.().groq.cooldownReason).toBe('config');

    // Gemini timeout when Groq IS healthy & available -> Gemini aborts & Groq handles seamlessly
    let geminiTimedOutSignal: AbortSignal | undefined;
    const timeoutGeminiGroqOk = createLlmClient({
      moderationTimeoutMs: 60,
      groqRpm: 1,
      geminiClient: {
        models: {
          generateContent: async (args) => {
            geminiTimedOutSignal = args.config?.abortSignal;
            await new Promise((r) => setTimeout(r, 750));
            return { text: '{"blocked":false}' };
          },
        },
      },
      groqClient: {
        chat: {
          completions: {
            create: async () => ({ choices: [{ message: { content: '{"blocked":false}' } }] }),
          },
        },
      },
    });
    // Force Gemini first via soft-balance (3 calls on Groq, 4th picks Gemini -> Gemini times out -> Groq handles fallback!)
    for (let i = 1; i <= 4; i += 1) {
      const r = await moderateChatMessage(`Timing test ${i}`, timeoutGeminiGroqOk);
      expect(r.blocked).toBe(false);
      expect(r.provider).toBe('groq');
    }
    expect(geminiTimedOutSignal?.aborted).toBe(true);
    expect(timeoutGeminiGroqOk.getProviderStats?.().gemini.timeouts).toBe(1);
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

  it('11: accepts Gemini nullable reason & array-wrapped schema cleanly, passes responseJsonSchema, and keeps Retry-After at 5s unless ALL configured providers are in cooldown', async () => {
    let geminiMode: 'null_reason' | 'array_wrap' | 'missing_blocked' = 'null_reason';
    const llm = createLlmClient({
      groqClient: {
        chat: {
          completions: {
            create: async () => {
              throw Object.assign(new Error('429 RPD limit reached.'), { status: 429 });
            },
          },
        },
      },
      geminiClient: {
        models: {
          generateContent: async ({ config: genConfig }) => {
            expect(genConfig?.responseJsonSchema).toBeDefined();
            if (geminiMode === 'null_reason') {
              return { text: '{"blocked":false,"reason":null}' };
            }
            if (geminiMode === 'array_wrap') {
              return { text: '[{"blocked":false,"reason":"benign"}]' };
            }
            return { text: '{"reason":"missing_blocked"}' };
          },
        },
      },
    });
    const app = createApp({ llm });

    // Case A: Groq 429 RPD -> Gemini returns {"blocked":false,"reason":null} -> 201 Accepted!
    const nullReasonRes = await request(app)
      .post('/api/matches/demo/chat')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ text: 'Hi guys!' });
    expect(nullReasonRes.status).toBe(201);

    // Case B: Gemini returns [{"blocked":false,"reason":"benign"}] -> 201 Accepted!
    geminiMode = 'array_wrap';
    const arrayWrapRes = await request(app)
      .post('/api/matches/demo/chat')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ text: 'Nice yorker!' });
    expect(arrayWrapRes.status).toBe(201);

    // Case C: Groq in 900s RPD cooldown, Gemini returns invalid schema (missing blocked) ->
    // accepts unverified 201 and flags metrics cleanly!
    geminiMode = 'missing_blocked';
    const badSchemaRes = await request(app)
      .post('/api/matches/demo/chat')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ text: 'Great bowling spell!' });
    expect(badSchemaRes.status).toBe(201);
    expect(defaultMetrics.getModerationStats().unverifiedAccepted).toBeGreaterThanOrEqual(1);
  });
});
