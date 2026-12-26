import { describe, expect, it, vi } from 'vitest';
import { createLlmClient, sanitizeProviderError, type GeminiLike, type GroqLike } from '../src/ai/llm.js';

describe('LLM provider failover, quota cooldowns, timeouts, and error redaction', () => {
  it('sanitizes Gemini keys, Groq keys, Bearer tokens, and query secret params from errors', () => {
    const raw = new Error(
      'Request failed: key=secret123 AIzaSyDummyTestKey1234567890 gsk_DummyGroqKeySecret99999 Authorization: Bearer eyJhbGci.token.sig',
    );
    const sanitized = sanitizeProviderError(raw);
    expect(sanitized).not.toContain('secret123');
    expect(sanitized).not.toContain('AIzaSyDummyTestKey');
    expect(sanitized).not.toContain('gsk_DummyGroqKeySecret');
    expect(sanitized).not.toContain('eyJhbGci');
    expect(sanitized).toContain('[REDACTED]');
  });

  it('routes interactive Ask immediately to Gemini on Groq HTTP 429 and remembers cooldown', async () => {
    let groqCalls = 0;
    let geminiCalls = 0;

    const groqClient: GroqLike = {
      chat: {
        completions: {
          create: async () => {
            groqCalls += 1;
            const err = Object.assign(new Error('Groq API HTTP 429 - Rate limit reached'), { status: 429 });
            throw err;
          },
        },
      },
    };

    const geminiClient: GeminiLike = {
      models: {
        generateContent: async ({ contents }) => {
          geminiCalls += 1;
          if (contents === 'hello') {
            return { text: '{"blocked":false,"reason":"clean"}' };
          }
          return { text: '{"query":"get_score"}' };
        },
      },
    };

    const llm = createLlmClient({
      groqClient,
      geminiClient,
      groqModel: 'groq-test',
      geminiModel: 'gemini-test',
      minSpacingMs: 0,
      retryDelayMs: 0,
    });

    const first = await llm.complete({
      role: 'interactive',
      jsonMode: true,
      systemPrompt: 'sys',
      userPrompt: 'score?',
    });
    expect(first).toEqual({ provider: 'gemini', text: '{"query":"get_score"}' });
    expect(groqCalls).toBe(1);
    expect(geminiCalls).toBe(1);

    const stats1 = llm.getProviderStats?.();
    expect(stats1?.groq.rateLimits).toBe(1);
    expect(stats1?.groq.inCooldown).toBe(true);
    expect(stats1?.gemini.successes).toBe(1);

    // Second interactive AND moderation calls must immediately skip cooled-down Groq
    const second = await llm.complete({
      role: 'interactive',
      jsonMode: true,
      systemPrompt: 'sys',
      userPrompt: 'top scorer?',
    });
    const mod = await llm.complete({
      role: 'moderation',
      jsonMode: true,
      systemPrompt: 'sys',
      userPrompt: 'hello',
    });

    expect(second?.provider).toBe('gemini');
    expect(mod?.provider).toBe('gemini');
    expect(groqCalls).toBe(1); // zero extra Groq calls during cooldown
    expect(geminiCalls).toBe(3);
  });

  it('handles moderation 429 by placing Groq into shared cooldown for subsequent Ask calls', async () => {
    let groqCalls = 0;
    const groqClient: GroqLike = {
      chat: {
        completions: {
          create: async () => {
            groqCalls += 1;
            const err = Object.assign(new Error('429 requests per day (RPD) quota exceeded'), { status: 429 });
            throw err;
          },
        },
      },
    };
    const geminiClient: GeminiLike = {
      models: {
        generateContent: async () => ({ text: '{"blocked":false}' }),
      },
    };

    const llm = createLlmClient({
      groqClient,
      geminiClient,
      minSpacingMs: 0,
      retryDelayMs: 0,
    });

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const modRes = await llm.complete({
        role: 'moderation',
        jsonMode: true,
        systemPrompt: 'mod',
        userPrompt: 'nice shot',
      });
      expect(modRes?.provider).toBe('gemini');

      const askRes = await llm.complete({
        role: 'interactive',
        jsonMode: true,
        systemPrompt: 'ask',
        userPrompt: 'score',
      });
      expect(askRes?.provider).toBe('gemini');
      expect(groqCalls).toBe(1);
      expect(llm.getProviderStats?.().groq.inCooldown).toBe(true);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('falls back to secondary on timeout and returns null cleanly when all providers fail', async () => {
    let groqCalls = 0;
    const slowGroq: GroqLike = {
      chat: {
        completions: {
          create: () =>
            new Promise((resolve) => {
              groqCalls += 1;
              setTimeout(() => resolve({ choices: [{ message: { content: 'too late' } }] }), 200);
            }),
        },
      },
    };
    const failingGemini: GeminiLike = {
      models: {
        generateContent: async () => {
          throw Object.assign(new Error('Bad API key AIzaSyLeakAttempt123456'), { status: 401 });
        },
      },
    };

    const llm = createLlmClient({
      groqClient: slowGroq,
      geminiClient: failingGemini,
      minSpacingMs: 0,
      retryDelayMs: 0,
    });

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const res = await llm.complete({
        role: 'interactive',
        systemPrompt: 'sys',
        userPrompt: 'q',
        timeoutMs: 30,
      });
      expect(res).toBeNull();
      expect(groqCalls).toBe(1);

      const stats = llm.getProviderStats?.();
      expect(stats?.groq.timeouts).toBe(1);
      // 401 must not retry twice
      expect(stats?.gemini.calls).toBe(1);
      expect(stats?.gemini.lastError).not.toContain('AIzaSyLeakAttempt');
      expect(stats?.gemini.lastError).toContain('[REDACTED_GEMINI_KEY]');
    } finally {
      warnSpy.mockRestore();
    }
  });
});
