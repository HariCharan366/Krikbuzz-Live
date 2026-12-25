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

export interface GeminiLike {
  models: {
    generateContent(args: {
      model: string;
      contents: string;
      config?: {
        systemInstruction?: string;
        temperature?: number;
        maxOutputTokens?: number;
        responseMimeType?: string;
      };
    }): Promise<{ text?: string | null }>;
  };
}

export interface GroqLike {
  chat: {
    completions: {
      create(args: {
        model: string;
        messages: Array<{ role: 'system' | 'user'; content: string }>;
        temperature?: number;
        max_tokens?: number;
        response_format?: { type: 'json_object' };
      }): Promise<{ choices: Array<{ message?: { content?: string | null } }> }>;
    };
  };
}

export interface CreateLlmClientOptions {
  geminiClient?: GeminiLike | null;
  groqClient?: GroqLike | null;
  geminiModel?: string;
  groqModel?: string;
  geminiRpm?: number;
  groqRpm?: number;
  minSpacingMs?: number;
  retryDelayMs?: number;
}

export interface LlmClient {
  isConfigured(role: LlmRole): boolean;
  complete(req: LlmTextRequest): Promise<LlmTextResponse | null>;
  getQueueDepth?: () => LlmQueueDepthSnapshot;
  getProviderStats?: () => LlmProvidersStatsSnapshot;
}

export function sanitizeProviderError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw
    .replace(/AIza[0-9A-Za-z_-]{10,}/g, '[REDACTED_GEMINI_KEY]')
    .replace(/gsk_[0-9A-Za-z_-]{10,}/g, '[REDACTED_GROQ_KEY]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(/(api[_-]?key|key|token|authorization|secret)\s*[:=]\s*[^\s&"',;]+/gi, '$1=[REDACTED]')
    .slice(0, 180);
}

function isRateLimitError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const status =
    (err as { status?: number; statusCode?: number }).status ??
    (err as { statusCode?: number }).statusCode;
  if (status === 429) return true;
  const msg = err instanceof Error ? err.message : String((err as { message?: string }).message ?? '');
  return /429|rate.?limit|resource_exhausted|quota|too many requests/i.test(msg);
}

function getRateLimitCooldownMs(err: unknown): number {
  const msg = err instanceof Error ? err.message : String(err);
  if (/tokens per day|requests per day|daily limit|\bRPD\b|\bTPD\b|per_day|quota exceeded/i.test(msg)) {
    return 900_000;
  }
  return 60_000;
}

function isTimeoutError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /timed out|timeout|ETIMEDOUT|AbortError/i.test(msg);
}

function isNonRetryableHttpError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const status =
    (err as { status?: number; statusCode?: number }).status ??
    (err as { statusCode?: number }).statusCode;
  return typeof status === 'number' && status >= 400 && status < 500 && status !== 429 && status !== 408;
}

async function withTimeout<T>(task: () => Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      task(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

class ProviderRunner {
  readonly name: LlmProviderName;
  private readonly model: string;
  private readonly configured: boolean;
  private readonly minSpacingMs: number;
  private readonly retryDelayMs: number;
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

  constructor(
    name: LlmProviderName,
    configured: boolean,
    model: string,
    rpm: number,
    minSpacingOverrideMs?: number,
    retryDelayMs = 300,
  ) {
    this.name = name;
    this.configured = configured;
    this.model = model;
    this.minSpacingMs = minSpacingOverrideMs ?? Math.max(250, Math.ceil(60_000 / Math.max(1, rpm)));
    this.retryDelayMs = retryDelayMs;
  }

  getPendingCount(): number {
    return this.pendingCount;
  }

  isInCooldown(): boolean {
    return Date.now() < this.cooldownUntil;
  }

  markCooldown(durationMs: number): void {
    this.cooldownUntil = Math.max(this.cooldownUntil, Date.now() + durationMs);
  }

  recordBypassSuccess(): void {
    this.calls += 1;
    this.successes += 1;
  }

  recordBypassFailure(err: unknown): void {
    this.calls += 1;
    this.errors += 1;
    this.lastError = sanitizeProviderError(err);
    if (isRateLimitError(err)) {
      this.rateLimits += 1;
      this.markCooldown(getRateLimitCooldownMs(err));
    } else if (isTimeoutError(err)) {
      this.timeouts += 1;
    }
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

  async run(task: () => Promise<string>, timeoutMs: number): Promise<string> {
    this.pendingCount += 1;
    const execution = this.queue.then(async () => {
      if (this.isInCooldown()) {
        throw new Error(`${this.name} in 429 cooldown`);
      }

      if (this.minSpacingMs > 0 && this.lastCallAt > 0) {
        const waitMs = Math.max(0, this.lastCallAt + this.minSpacingMs - Date.now());
        if (waitMs > 0) {
          await new Promise((r) => setTimeout(r, waitMs));
        }
      }

      let lastErr: unknown;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (this.isInCooldown()) {
          throw new Error(`${this.name} in 429 cooldown`);
        }
        this.lastCallAt = Date.now();
        this.calls += 1;
        try {
          const text = await withTimeout(task, timeoutMs, this.name);
          this.successes += 1;
          return text;
        } catch (err) {
          lastErr = err;
          this.errors += 1;
          this.lastError = sanitizeProviderError(err);
          if (isRateLimitError(err)) {
            this.rateLimits += 1;
            this.markCooldown(getRateLimitCooldownMs(err));
            throw err;
          }
          if (isTimeoutError(err)) {
            this.timeouts += 1;
            throw err;
          }
          if (isNonRetryableHttpError(err)) {
            throw err;
          }
          if (attempt === 0) {
            const delay = this.retryDelayMs > 0
              ? this.retryDelayMs + Math.floor(Math.random() * 120)
              : 0;
            if (delay > 0) {
              await new Promise((r) => setTimeout(r, delay));
            }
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

export function createLlmClient(options: CreateLlmClientOptions = {}): LlmClient {
  const geminiClient: GeminiLike | null =
    options.geminiClient !== undefined
      ? options.geminiClient
      : config.ai.geminiApiKey
        ? (new GoogleGenAI({ apiKey: config.ai.geminiApiKey }) as unknown as GeminiLike)
        : null;
  const groqClient: GroqLike | null =
    options.groqClient !== undefined
      ? options.groqClient
      : config.ai.groqApiKey
        ? (new Groq({ apiKey: config.ai.groqApiKey }) as unknown as GroqLike)
        : null;

  const geminiModel = options.geminiModel ?? config.ai.geminiModel;
  const groqModel = options.groqModel ?? config.ai.groqModel;
  const geminiRpm = options.geminiRpm ?? config.ai.geminiRpm;
  const groqRpm = options.groqRpm ?? config.ai.groqRpm;

  const geminiRunner = new ProviderRunner(
    'gemini',
    Boolean(geminiClient),
    geminiModel,
    geminiRpm,
    options.minSpacingMs,
    options.retryDelayMs,
  );
  const groqRunner = new ProviderRunner(
    'groq',
    Boolean(groqClient),
    groqModel,
    groqRpm,
    options.minSpacingMs,
    options.retryDelayMs,
  );

  // Isolated fast lane for realtime chat moderation: no RPM queue spacing, bounded concurrency,
  // shared provider cooldown awareness, and a Groq sub-budget so chat cannot starve Ask.
  const MAX_MODERATION_CONCURRENCY = 4;
  const MODERATION_WINDOW_MS = 60_000;
  let moderationInFlight = 0;
  const modGroqTimestamps: number[] = [];

  function canUseGroqForModeration(): boolean {
    if (!groqClient || groqRunner.isInCooldown()) return false;
    // Defer to Ask whenever interactive requests are queued on Groq
    if (groqRunner.getPendingCount() > 0) return false;
    const cutoff = Date.now() - MODERATION_WINDOW_MS;
    while (modGroqTimestamps.length > 0 && modGroqTimestamps[0] <= cutoff) {
      modGroqTimestamps.shift();
    }
    // Reserve >= 60% of Groq's RPM/RPD budget strictly for Ask and Summary
    const moderationGroqCap = Math.max(2, Math.floor(groqRpm * 0.4));
    return modGroqTimestamps.length < moderationGroqCap;
  }

  async function completeModeration(req: LlmTextRequest, timeoutMs: number): Promise<LlmTextResponse | null> {
    if (moderationInFlight >= MAX_MODERATION_CONCURRENCY) {
      return null;
    }
    moderationInFlight += 1;
    try {
      const preferGroq = canUseGroqForModeration();
      const order: LlmProviderName[] = preferGroq ? ['groq', 'gemini'] : ['gemini', 'groq'];

      for (const provider of order) {
        if (provider === 'groq') {
          if (!groqClient || groqRunner.isInCooldown()) continue;
          if (!preferGroq && !canUseGroqForModeration()) continue;
          modGroqTimestamps.push(Date.now());
          try {
            const text = await withTimeout(async () => {
              const completion = await groqClient.chat.completions.create({
                model: groqModel,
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
            groqRunner.recordBypassSuccess();
            if (text) return { provider: 'groq', text };
          } catch (err) {
            groqRunner.recordBypassFailure(err);
            console.warn('[llm:groq:mod] Falling back:', sanitizeProviderError(err));
          }
        } else {
          if (!geminiClient || geminiRunner.isInCooldown()) continue;
          try {
            const text = await withTimeout(async () => {
              const response = await geminiClient.models.generateContent({
                model: geminiModel,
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
            geminiRunner.recordBypassSuccess();
            if (text) return { provider: 'gemini', text };
          } catch (err) {
            geminiRunner.recordBypassFailure(err);
            console.warn('[llm:gemini:mod] Falling back:', sanitizeProviderError(err));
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
        model: geminiModel,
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
        model: groqModel,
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
      return {
        gemini: geminiRunner.getStats(),
        groq: groqRunner.getStats(),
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
