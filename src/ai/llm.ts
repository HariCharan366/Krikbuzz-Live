import { GoogleGenAI } from '@google/genai';
import Groq from 'groq-sdk';
import { config } from '../config.js';

export type LlmRole = 'batch' | 'interactive' | 'moderation';
export type LlmProviderName = 'gemini' | 'groq';

export interface LlmTextRequest {
  role: LlmRole;
  systemPrompt: string;
  userPrompt: string;
  jsonMode?: boolean;
  maxTokens?: number;
  temperature?: number;
  timeoutMs?: number;
}

export interface LlmTextResponse {
  provider: LlmProviderName;
  text: string;
}

export interface LlmQueueDepthSnapshot {
  geminiPending: number;
  groqPending: number;
  total: number;
  geminiInCooldown: boolean;
  groqInCooldown: boolean;
}

export interface LlmProviderStatsSnapshot {
  configured: boolean;
  model: string;
  calls: number;
  successes: number;
  errors: number;
  timeouts: number;
  rateLimits: number;
  lastError: string | null;
  inCooldown: boolean;
}

export interface LlmProvidersStatsSnapshot {
  gemini: LlmProviderStatsSnapshot;
  groq: LlmProviderStatsSnapshot;
}

export interface LlmClient {
  isConfigured(role: LlmRole): boolean;
  complete(req: LlmTextRequest): Promise<LlmTextResponse | null>;
  getQueueDepth?: () => LlmQueueDepthSnapshot;
  getProviderStats?: () => LlmProvidersStatsSnapshot;
}

function sanitizeProviderError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.replace(/(key|token|authorization)=[^\s&]+/gi, '$1=[REDACTED]').slice(0, 180);
}

class ProviderRunner {
  readonly name: LlmProviderName;
  private readonly model: string;
  private readonly configured: boolean;
  private readonly minSpacingMs: number;
  private queue: Promise<unknown> = Promise.resolve();
  private pendingCount = 0;
  private lastCallAt = 0;
  private cooldownUntil = 0;
  private calls = 0;
  private successes = 0;
  private errors = 0;
  private timeouts = 0;
  private rateLimits = 0;
  private lastError: string | null = null;

  constructor(name: LlmProviderName, configured: boolean, model: string, rpm: number) {
    this.name = name;
    this.configured = configured;
    this.model = model;
    this.minSpacingMs = Math.max(250, Math.ceil(60_000 / Math.max(1, rpm)));
  }

  getPendingCount(): number {
    return this.pendingCount;
  }

  isInCooldown(): boolean {
    return Date.now() < this.cooldownUntil;
  }

  getStats(): LlmProviderStatsSnapshot {
    return {
      configured: this.configured,
      model: this.model,
      calls: this.calls,
      successes: this.successes,
      errors: this.errors,
      timeouts: this.timeouts,
      rateLimits: this.rateLimits,
      lastError: this.lastError,
      inCooldown: this.isInCooldown(),
    };
  }

  private isRateLimitError(err: unknown): boolean {
    if (!err || typeof err !== 'object') return false;
    const status = (err as { status?: number; statusCode?: number }).status ??
      (err as { statusCode?: number }).statusCode;
    if (status === 429) return true;
    const msg = (err as { message?: string }).message ?? '';
    return /429|rate.?limit|resource_exhausted|quota/i.test(msg);
  }

  private isTimeoutError(err: unknown): boolean {
    const msg = err instanceof Error ? err.message : String(err);
    return /timed out/i.test(msg);
  }

  async run(task: () => Promise<string>, timeoutMs: number): Promise<string> {
    this.pendingCount += 1;
    const execution = this.queue.then(async () => {
      if (this.isInCooldown()) {
        throw new Error(`${this.name} in 429 cooldown`);
      }

      const waitMs = Math.max(0, this.lastCallAt + this.minSpacingMs - Date.now());
      if (waitMs > 0) {
        await new Promise((r) => setTimeout(r, waitMs));
      }

      let lastErr: unknown;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        this.lastCallAt = Date.now();
        this.calls += 1;
        try {
          const text = await Promise.race([
            task(),
            new Promise<never>((_, reject) =>
              setTimeout(() => reject(new Error(`${this.name} timed out after ${timeoutMs}ms`)), timeoutMs),
            ),
          ]);
          this.successes += 1;
          return text;
        } catch (err) {
          lastErr = err;
          this.errors += 1;
          this.lastError = sanitizeProviderError(err);
          if (this.isRateLimitError(err)) {
            this.rateLimits += 1;
            this.cooldownUntil = Date.now() + 60_000;
            throw err;
          }
          if (this.isTimeoutError(err)) {
            this.timeouts += 1;
            throw err;
          }
          if (attempt === 0) {
            await new Promise((r) => setTimeout(r, 300));
          }
        }
      }
      throw lastErr;
    });

    const settled = execution.finally(() => {
      this.pendingCount = Math.max(0, this.pendingCount - 1);
    });
    this.queue = settled.catch(() => {});
    return settled;
  }
}

export function extractJsonSubstring(raw: string): string {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fenced) return fenced[1].trim();

  const firstObj = trimmed.indexOf('{');
  const firstArr = trimmed.indexOf('[');
  const start =
    firstObj === -1 ? firstArr : firstArr === -1 ? firstObj : Math.min(firstObj, firstArr);
  if (start === -1) return trimmed;

  const endChar = trimmed[start] === '[' ? ']' : '}';
  const end = trimmed.lastIndexOf(endChar);
  return end > start ? trimmed.slice(start, end + 1) : trimmed;
}

export function createLlmClient(): LlmClient {
  const geminiClient = config.ai.geminiApiKey
    ? new GoogleGenAI({ apiKey: config.ai.geminiApiKey })
    : null;
  const groqClient = config.ai.groqApiKey
    ? new Groq({ apiKey: config.ai.groqApiKey })
    : null;

  const geminiRunner = new ProviderRunner(
    'gemini',
    Boolean(geminiClient),
    config.ai.geminiModel,
    config.ai.geminiRpm,
  );
  const groqRunner = new ProviderRunner(
    'groq',
    Boolean(groqClient),
    config.ai.groqModel,
    config.ai.groqRpm,
  );

  // Isolated fast lane for realtime chat moderation: no RPM queue spacing, bounded concurrency,
  // isolated 429 cooldowns, and a strict Groq sub-budget so chat cannot starve Ask.
  const MAX_MODERATION_CONCURRENCY = 4;
  const MODERATION_WINDOW_MS = 60_000;
  let moderationInFlight = 0;
  let modGeminiCooldownUntil = 0;
  let modGroqCooldownUntil = 0;
  let modGeminiCalls = 0;
  let modGeminiErrors = 0;
  let modGroqCalls = 0;
  let modGroqErrors = 0;
  const modGroqTimestamps: number[] = [];

  function canUseGroqForModeration(): boolean {
    if (!groqClient || Date.now() < modGroqCooldownUntil) return false;
    // Defer to Ask whenever interactive requests are queued on Groq
    if (groqRunner.getPendingCount() > 0) return false;
    const cutoff = Date.now() - MODERATION_WINDOW_MS;
    while (modGroqTimestamps.length > 0 && modGroqTimestamps[0] <= cutoff) {
      modGroqTimestamps.shift();
    }
    // Reserve >= 60% of Groq's RPM/RPD budget strictly for Ask and Summary
    const moderationGroqCap = Math.max(2, Math.floor(config.ai.groqRpm * 0.4));
    return modGroqTimestamps.length < moderationGroqCap;
  }

  async function runDirectWithTimeout(
    promiseFactory: () => Promise<string>,
    timeoutMs: number,
    label: string,
  ): Promise<string> {
    return Promise.race([
      promiseFactory(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs),
      ),
    ]);
  }

  async function completeModeration(req: LlmTextRequest, timeoutMs: number): Promise<LlmTextResponse | null> {
    if (moderationInFlight >= MAX_MODERATION_CONCURRENCY) {
      return null;
    }
    moderationInFlight += 1;
    try {
      const tryGroq = canUseGroqForModeration();
      const order: LlmProviderName[] = tryGroq ? ['groq', 'gemini'] : ['gemini', 'groq'];

      for (const provider of order) {
        if (provider === 'groq') {
          if (!groqClient || Date.now() < modGroqCooldownUntil) continue;
          if (!tryGroq && geminiClient && Date.now() >= modGeminiCooldownUntil) continue;
          modGroqCalls += 1;
          modGroqTimestamps.push(Date.now());
          try {
            const text = await runDirectWithTimeout(async () => {
              const completion = await groqClient.chat.completions.create({
                model: config.ai.groqModel,
                messages: [
                  { role: 'system', content: req.systemPrompt },
                  { role: 'user', content: req.userPrompt },
                ],
                temperature: req.temperature ?? 0,
                max_tokens: req.maxTokens ?? 160,
                ...(req.jsonMode ? { response_format: { type: 'json_object' } } : {}),
              });
              return (completion.choices[0]?.message?.content ?? '').trim();
            }, timeoutMs, 'groq-moderation');
            if (text) return { provider: 'groq', text };
          } catch (err) {
            modGroqErrors += 1;
            const msg = sanitizeProviderError(err);
            if (/429|rate.?limit|quota/i.test(msg)) {
              modGroqCooldownUntil = Date.now() + 60_000;
            }
            console.warn('[llm:groq:mod] Falling back:', msg);
          }
        } else {
          if (!geminiClient || Date.now() < modGeminiCooldownUntil) continue;
          modGeminiCalls += 1;
          try {
            const text = await runDirectWithTimeout(async () => {
              const response = await geminiClient.models.generateContent({
                model: config.ai.geminiModel,
                contents: req.userPrompt,
                config: {
                  systemInstruction: req.systemPrompt,
                  temperature: req.temperature ?? 0,
                  maxOutputTokens: Math.max(req.maxTokens ?? 256, 256),
                  ...(req.jsonMode ? { responseMimeType: 'application/json' } : {}),
                },
              });
              return (response.text ?? '').trim();
            }, timeoutMs, 'gemini-moderation');
            if (text) return { provider: 'gemini', text };
          } catch (err) {
            modGeminiErrors += 1;
            const msg = sanitizeProviderError(err);
            if (/429|rate.?limit|resource_exhausted|quota/i.test(msg)) {
              modGeminiCooldownUntil = Date.now() + 60_000;
            }
            console.warn('[llm:gemini:mod] Falling back:', msg);
          }
        }
      }
      return null;
    } finally {
      moderationInFlight = Math.max(0, moderationInFlight - 1);
    }
  }

  async function callGemini(req: LlmTextRequest, timeoutMs: number): Promise<string> {
    if (!geminiClient) throw new Error('Gemini key not configured');
    return geminiRunner.run(async () => {
      const response = await geminiClient.models.generateContent({
        model: config.ai.geminiModel,
        contents: req.userPrompt,
        config: {
          systemInstruction: req.systemPrompt,
          temperature: req.temperature ?? 0.3,
          maxOutputTokens: Math.max(req.maxTokens ?? 1024, req.jsonMode ? 512 : 256),
          ...(req.jsonMode ? { responseMimeType: 'application/json' } : {}),
        },
      });
      return (response.text ?? '').trim();
    }, timeoutMs);
  }

  async function callGroq(req: LlmTextRequest, timeoutMs: number): Promise<string> {
    if (!groqClient) throw new Error('Groq key not configured');
    return groqRunner.run(async () => {
      const completion = await groqClient.chat.completions.create({
        model: config.ai.groqModel,
        messages: [
          { role: 'system', content: req.systemPrompt },
          { role: 'user', content: req.userPrompt },
        ],
        temperature: req.temperature ?? 0.2,
        // Reasoning models like gpt-oss-20b need headroom for thinking + final JSON
        max_tokens: Math.max(req.maxTokens ?? 1024, req.role === 'batch' ? 4096 : 1024),
        ...(req.jsonMode ? { response_format: { type: 'json_object' } } : {}),
      });
      return (completion.choices[0]?.message?.content ?? '').trim();
    }, timeoutMs);
  }

  function orderedProviders(role: LlmRole): LlmProviderName[] {
    // Batch commentary prefers Gemini; interactive Moderation & Ask prefer Groq
    return role === 'batch' ? ['gemini', 'groq'] : ['groq', 'gemini'];
  }

  return {
    isConfigured(role: LlmRole): boolean {
      const order = orderedProviders(role);
      return order.some((p) => (p === 'gemini' ? Boolean(geminiClient) : Boolean(groqClient)));
    },
    getQueueDepth(): LlmQueueDepthSnapshot {
      const geminiPending = geminiRunner.getPendingCount();
      const groqPending = groqRunner.getPendingCount();
      return {
        geminiPending,
        groqPending,
        total: geminiPending + groqPending,
        geminiInCooldown: geminiRunner.isInCooldown(),
        groqInCooldown: groqRunner.isInCooldown(),
      };
    },
    getProviderStats(): LlmProvidersStatsSnapshot {
      const g = geminiRunner.getStats();
      const q = groqRunner.getStats();
      return {
        gemini: {
          ...g,
          calls: g.calls + modGeminiCalls,
          successes: g.successes + Math.max(0, modGeminiCalls - modGeminiErrors),
          errors: g.errors + modGeminiErrors,
        },
        groq: {
          ...q,
          calls: q.calls + modGroqCalls,
          successes: q.successes + Math.max(0, modGroqCalls - modGroqErrors),
          errors: q.errors + modGroqErrors,
        },
      };
    },
    async complete(req: LlmTextRequest): Promise<LlmTextResponse | null> {
      const timeoutMs = req.timeoutMs ?? config.ai.timeoutMs;
      if (req.role === 'moderation') {
        return completeModeration(req, Math.min(timeoutMs, 1_800));
      }
      for (const provider of orderedProviders(req.role)) {
        if (provider === 'gemini' && geminiClient && !geminiRunner.isInCooldown()) {
          try {
            const text = await callGemini(req, timeoutMs);
            if (text) return { provider: 'gemini', text };
          } catch (err) {
            console.warn('[llm:gemini] Falling back:', sanitizeProviderError(err));
          }
        }
        if (provider === 'groq' && groqClient && !groqRunner.isInCooldown()) {
          try {
            const text = await callGroq(req, timeoutMs);
            if (text) return { provider: 'groq', text };
          } catch (err) {
            console.warn('[llm:groq] Falling back:', sanitizeProviderError(err));
          }
        }
      }
      return null;
    },
  };
}

export const defaultLlmClient = createLlmClient();
