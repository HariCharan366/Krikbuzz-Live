import { GoogleGenAI } from '@google/genai';
import Groq from 'groq-sdk';
import { config } from '../config.js';
import { logger } from '../lib/logger.js';

export type LlmRole = 'batch' | 'interactive' | 'moderation';
export type LlmProviderName = 'gemini' | 'groq';
export type CooldownReason = 'rpm' | 'rpd' | 'timeout' | 'config';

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

export type LlmAttemptOutcome =
  | 'success'
  | 'rate_limit_rpm'
  | 'rate_limit_rpd'
  | 'timeout'
  | 'config_error'
  | 'empty_reply'
  | 'invalid_json'
  | 'error'
  | 'skipped_cooldown';

export interface LlmAttemptSummary {
  provider: LlmProviderName;
  outcome: LlmAttemptOutcome;
  latencyMs: number;
  statusCode?: number;
  cooldownMs?: number;
  cooldownReason?: CooldownReason;
}

export interface LlmModerationOutcome {
  response: LlmTextResponse | null;
  attempts: LlmAttemptSummary[];
  totalLatencyMs: number;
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
  rpmRateLimits: number;
  rpdRateLimits: number;
  lastError: string | null;
  inCooldown: boolean;
  cooldownReason: CooldownReason | null;
  cooldownRemainingMs: number;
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
        responseJsonSchema?: unknown;
        abortSignal?: AbortSignal;
        httpOptions?: { timeout?: number };
      };
    }): Promise<{ text?: string | null }>;
  };
}

export interface GroqLike {
  chat: {
    completions: {
      create(
        args: {
          model: string;
          messages: Array<{ role: 'system' | 'user'; content: string }>;
          temperature?: number;
          max_tokens?: number;
          reasoning_effort?: 'none' | 'default' | 'low' | 'medium' | 'high' | null;
          response_format?: { type: 'json_object' };
        },
        options?: { signal?: AbortSignal; timeout?: number },
      ): Promise<{ choices: Array<{ message?: { content?: string | null } }> }>;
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
  moderationTimeoutMs?: number;
  minSpacingMs?: number;
  retryDelayMs?: number;
  now?: () => number;
}

export interface LlmClient {
  isConfigured(role: LlmRole): boolean;
  complete(req: LlmTextRequest): Promise<LlmTextResponse | null>;
  completeModerationDetailed?: (
    req: LlmTextRequest,
    perProviderTimeoutMs: number,
    totalBudgetMs?: number,
  ) => Promise<LlmModerationOutcome>;
  getModerationTimeoutMs?: () => number;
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

function getHttpStatus(err: unknown): number | undefined {
  if (!err || typeof err !== 'object') return undefined;
  return (
    (err as { status?: number; statusCode?: number }).status ??
    (err as { statusCode?: number }).statusCode
  );
}

function isRateLimitError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  if (getHttpStatus(err) === 429) return true;
  const msg = err instanceof Error ? err.message : String((err as { message?: string }).message ?? '');
  return /429|rate.?limit|resource_exhausted|quota|too many requests/i.test(msg);
}

function parseRetryAfterMs(err: unknown): number | null {
  if (!err || typeof err !== 'object') return null;

  const headers = (err as { headers?: Record<string, unknown> }).headers;
  const headerVal =
    headers?.['retry-after'] ??
    headers?.['Retry-After'] ??
    (typeof (err as { response?: { headers?: { get?: (k: string) => string | null } } }).response?.headers?.get === 'function'
      ? (err as { response: { headers: { get: (k: string) => string | null } } }).response.headers.get('retry-after')
      : undefined);

  if (typeof headerVal === 'string' || typeof headerVal === 'number') {
    const secs = Number(headerVal);
    if (Number.isFinite(secs) && secs > 0) {
      return Math.min(900_000, Math.max(3_000, Math.ceil(secs * 1000)));
    }
  }

  const msg = err instanceof Error ? err.message : String((err as { message?: string }).message ?? '');
  const minSecMatch = msg.match(/try again in\s+(\d+)m(\d+(?:\.\d+)?)s/i);
  if (minSecMatch) {
    const ms = (Number(minSecMatch[1]) * 60 + Number(minSecMatch[2])) * 1000;
    if (Number.isFinite(ms) && ms > 0) {
      return Math.min(900_000, Math.max(3_000, Math.ceil(ms)));
    }
  }
  const secMatch = msg.match(/(?:try again in|retryDelay["':\s]+)\s*(\d+(?:\.\d+)?)\s*s\b/i);
  if (secMatch) {
    const ms = Number(secMatch[1]) * 1000;
    if (Number.isFinite(ms) && ms > 0) {
      return Math.min(120_000, Math.max(3_000, Math.ceil(ms)));
    }
  }
  return null;
}

function classifyFailure(err: unknown): {
  outcome: Exclude<LlmAttemptOutcome, 'success' | 'skipped_cooldown'>;
  cooldownReason: CooldownReason | null;
  cooldownMs: number;
  statusCode: number;
} {
  const status = getHttpStatus(err);
  if (isRateLimitError(err)) {
    const msg = err instanceof Error ? err.message : String(err);
    const parsedRetry = parseRetryAfterMs(err);
    if (/tokens per day|requests per day|daily limit|\bRPD\b|\bTPD\b|per_day|exceeded your current quota/i.test(msg)) {
      return {
        outcome: 'rate_limit_rpd',
        cooldownReason: 'rpd',
        cooldownMs: Math.max(parsedRetry ?? 0, 900_000),
        statusCode: status ?? 429,
      };
    }
    return {
      outcome: 'rate_limit_rpm',
      cooldownReason: 'rpm',
      cooldownMs: parsedRetry ?? 60_000,
      statusCode: status ?? 429,
    };
  }
  if (isTimeoutError(err)) {
    return { outcome: 'timeout', cooldownReason: null, cooldownMs: 0, statusCode: status ?? 504 };
  }
  if (isNonRetryableHttpError(err)) {
    return {
      outcome: 'config_error',
      cooldownReason: 'config',
      cooldownMs: 300_000,
      statusCode: status ?? 401,
    };
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (/empty response/i.test(msg)) {
    return { outcome: 'empty_reply', cooldownReason: null, cooldownMs: 0, statusCode: status ?? 502 };
  }
  if (/invalid json/i.test(msg)) {
    return { outcome: 'invalid_json', cooldownReason: null, cooldownMs: 0, statusCode: status ?? 502 };
  }
  return { outcome: 'error', cooldownReason: null, cooldownMs: 0, statusCode: status ?? 500 };
}

function isTimeoutError(err: unknown): boolean {
  if (err && typeof err === 'object' && 'name' in err && (err as { name?: string }).name === 'AbortError') {
    return true;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /timed out|timeout|ETIMEDOUT|AbortError/i.test(msg);
}

function isNonRetryableHttpError(err: unknown): boolean {
  const status = getHttpStatus(err);
  if (typeof status === 'number' && status >= 400 && status < 500 && status !== 429 && status !== 408) {
    return true;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /API_KEY_INVALID|invalid api key|incorrect api key|invalid_api_key|api key not valid/i.test(msg);
}

async function withTimeout<T>(
  task: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      task(controller.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const timeoutErr = new Error(`${label} timed out after ${timeoutMs}ms`);
          controller.abort(timeoutErr);
          reject(timeoutErr);
        }, timeoutMs);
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
  private readonly now: () => number;
  private queue: Promise<unknown> = Promise.resolve();
  private pendingCount = 0;
  private lastCallAt = 0;
  private cooldownUntil = 0;
  private cooldownReason: CooldownReason | null = null;
  private consecutiveTimeouts = 0;
  private calls = 0;
  private successes = 0;
  private errors = 0;
  private timeouts = 0;
  private rateLimits = 0;
  private rpmRateLimits = 0;
  private rpdRateLimits = 0;
  private lastError: string | null = null;

  constructor(
    name: LlmProviderName,
    configured: boolean,
    model: string,
    rpm: number,
    minSpacingOverrideMs?: number,
    retryDelayMs = 300,
    now: () => number = () => Date.now(),
  ) {
    this.name = name;
    this.configured = configured;
    this.model = model;
    this.minSpacingMs = minSpacingOverrideMs ?? Math.max(250, Math.ceil(60_000 / Math.max(1, rpm)));
    this.retryDelayMs = retryDelayMs;
    this.now = now;
  }

  getPendingCount(): number {
    return this.pendingCount;
  }

  getCooldownRemainingMs(): number {
    const rem = this.cooldownUntil - this.now();
    if (rem <= 0) {
      if (this.cooldownUntil !== 0) {
        this.cooldownUntil = 0;
        this.cooldownReason = null;
        this.consecutiveTimeouts = 0;
      }
      return 0;
    }
    return rem;
  }

  isInCooldown(): boolean {
    return this.getCooldownRemainingMs() > 0;
  }

  markCooldown(durationMs: number, reason: CooldownReason): void {
    const target = this.now() + durationMs;
    if (target >= this.cooldownUntil) {
      this.cooldownUntil = target;
      this.cooldownReason = reason;
    }
  }

  recordBypassSuccess(): void {
    this.calls += 1;
    this.successes += 1;
    this.cooldownUntil = 0;
    this.cooldownReason = null;
    this.consecutiveTimeouts = 0;
    this.lastError = null;
  }

  recordBypassFailure(err: unknown): ReturnType<typeof classifyFailure> {
    this.calls += 1;
    this.errors += 1;
    this.lastError = sanitizeProviderError(err);
    const classified = classifyFailure(err);
    if (classified.outcome === 'rate_limit_rpm') {
      this.consecutiveTimeouts = 0;
      this.rateLimits += 1;
      this.rpmRateLimits += 1;
      this.markCooldown(classified.cooldownMs, 'rpm');
    } else if (classified.outcome === 'rate_limit_rpd') {
      this.consecutiveTimeouts = 0;
      this.rateLimits += 1;
      this.rpdRateLimits += 1;
      this.markCooldown(classified.cooldownMs, 'rpd');
    } else if (classified.outcome === 'timeout') {
      this.timeouts += 1;
      this.consecutiveTimeouts += 1;
      if (this.consecutiveTimeouts >= 2) {
        classified.cooldownReason = 'timeout';
        classified.cooldownMs = 15_000;
        this.markCooldown(classified.cooldownMs, 'timeout');
      }
    } else if (classified.outcome === 'config_error') {
      this.consecutiveTimeouts = 0;
      this.markCooldown(classified.cooldownMs, 'config');
    } else {
      this.consecutiveTimeouts = 0;
    }
    return classified;
  }

  getStats(): LlmProviderStatsSnapshot {
    const cooldownRemainingMs = this.getCooldownRemainingMs();
    return {
      configured: this.configured,
      model: this.model,
      calls: this.calls,
      successes: this.successes,
      errors: this.errors,
      timeouts: this.timeouts,
      rateLimits: this.rateLimits,
      rpmRateLimits: this.rpmRateLimits,
      rpdRateLimits: this.rpdRateLimits,
      lastError: this.lastError,
      inCooldown: cooldownRemainingMs > 0,
      cooldownReason: cooldownRemainingMs > 0 ? this.cooldownReason : null,
      cooldownRemainingMs,
    };
  }

  async run(task: (signal: AbortSignal) => Promise<string>, timeoutMs: number): Promise<string> {
    this.pendingCount += 1;
    const execution = this.queue.then(async () => {
      if (this.isInCooldown()) {
        throw new Error(`${this.name} in ${this.cooldownReason ?? '429'} cooldown`);
      }

      if (this.minSpacingMs > 0 && this.lastCallAt > 0) {
        const waitMs = Math.max(0, this.lastCallAt + this.minSpacingMs - this.now());
        if (waitMs > 0) {
          await new Promise((r) => setTimeout(r, waitMs));
        }
      }

      let lastErr: unknown;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (this.isInCooldown()) {
          throw new Error(`${this.name} in ${this.cooldownReason ?? '429'} cooldown`);
        }
        this.lastCallAt = this.now();
        this.calls += 1;
        try {
          const text = await withTimeout(task, timeoutMs, this.name);
          this.successes += 1;
          this.cooldownUntil = 0;
          this.cooldownReason = null;
          this.consecutiveTimeouts = 0;
          return text;
        } catch (err) {
          lastErr = err;
          this.errors += 1;
          this.lastError = sanitizeProviderError(err);
          const classified = classifyFailure(err);
          if (classified.outcome === 'rate_limit_rpm') {
            this.consecutiveTimeouts = 0;
            this.rateLimits += 1;
            this.rpmRateLimits += 1;
            this.markCooldown(classified.cooldownMs, 'rpm');
            throw err;
          }
          if (classified.outcome === 'rate_limit_rpd') {
            this.consecutiveTimeouts = 0;
            this.rateLimits += 1;
            this.rpdRateLimits += 1;
            this.markCooldown(classified.cooldownMs, 'rpd');
            throw err;
          }
          if (classified.outcome === 'timeout') {
            this.timeouts += 1;
            this.consecutiveTimeouts += 1;
            if (this.consecutiveTimeouts >= 2) {
              this.markCooldown(15_000, 'timeout');
            }
            throw err;
          }
          if (classified.outcome === 'config_error') {
            this.consecutiveTimeouts = 0;
            this.markCooldown(classified.cooldownMs, 'config');
            throw err;
          }
          this.consecutiveTimeouts = 0;
          if (attempt === 0) {
            const delay =
              this.retryDelayMs > 0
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

const MODERATION_RESPONSE_JSON_SCHEMA = {
  type: 'object',
  properties: {
    blocked: { type: 'boolean' },
    reason: { type: 'string' },
  },
  required: ['blocked'],
  additionalProperties: false,
} as const;

function hasValidModerationShape(rawText: string): boolean {
  const raw = JSON.parse(extractJsonSubstring(rawText)) as unknown;
  const candidate = Array.isArray(raw) && raw.length === 1 ? raw[0] : raw;
  return Boolean(
    candidate &&
      typeof candidate === 'object' &&
      !Array.isArray(candidate) &&
      typeof (candidate as { blocked?: unknown }).blocked === 'boolean',
  );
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
  const now = options.now ?? (() => Date.now());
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

  function resolveConfiguredModerationTimeoutMs(): number {
    if (options.moderationTimeoutMs !== undefined) {
      return Math.min(15_000, Math.max(500, options.moderationTimeoutMs));
    }
    const envRaw = process.env.MODERATION_TIMEOUT_MS;
    if (envRaw && /^\d+$/.test(envRaw.trim())) {
      return Math.min(15_000, Math.max(500, Number(envRaw.trim())));
    }
    return config.ai.moderationTimeoutMs;
  }

  const geminiRunner = new ProviderRunner(
    'gemini',
    Boolean(geminiClient),
    geminiModel,
    geminiRpm,
    options.minSpacingMs,
    options.retryDelayMs,
    now,
  );
  const groqRunner = new ProviderRunner(
    'groq',
    Boolean(groqClient),
    groqModel,
    groqRpm,
    options.minSpacingMs,
    options.retryDelayMs,
    now,
  );

  // Isolated fast lane for realtime chat moderation: up to 16 parallel requests, bounded
  // semaphore queue for bursts, independent provider cooldown tracking, and non-blocking failover.
  const MAX_MODERATION_CONCURRENCY = 16;
  const MODERATION_WINDOW_MS = 60_000;
  let moderationInFlight = 0;
  const moderationWaiters: Array<() => void> = [];
  const modGroqTimestamps: number[] = [];

  async function acquireModerationSlot(waitTimeoutMs: number): Promise<boolean> {
    if (moderationInFlight < MAX_MODERATION_CONCURRENCY) {
      moderationInFlight += 1;
      return true;
    }
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const idx = moderationWaiters.indexOf(onRelease);
        if (idx >= 0) moderationWaiters.splice(idx, 1);
        resolve(false);
      }, Math.max(100, waitTimeoutMs));

      const onRelease = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        moderationInFlight += 1;
        resolve(true);
      };
      moderationWaiters.push(onRelease);
    });
  }

  function releaseModerationSlot(): void {
    moderationInFlight = Math.max(0, moderationInFlight - 1);
    const next = moderationWaiters.shift();
    if (next) next();
  }

  function shouldPreferGroqForModeration(): boolean {
    if (!groqClient || groqRunner.isInCooldown()) return false;
    // Defer preference to Gemini when interactive Ask calls are queued on Groq
    if (groqRunner.getPendingCount() > 0 && geminiClient && !geminiRunner.isInCooldown()) {
      return false;
    }
    const cutoff = now() - MODERATION_WINDOW_MS;
    while (modGroqTimestamps.length > 0 && modGroqTimestamps[0] <= cutoff) {
      modGroqTimestamps.shift();
    }
    const moderationGroqSoftCap = Math.max(3, Math.floor(groqRpm * 0.5));
    if (modGroqTimestamps.length >= moderationGroqSoftCap && geminiClient && !geminiRunner.isInCooldown()) {
      return false;
    }
    return true;
  }

  async function completeModerationWithDetails(
    req: LlmTextRequest,
    perProviderTimeoutMs: number,
    totalBudgetMs?: number,
  ): Promise<LlmModerationOutcome> {
    const startMs = now();
    const overallBudget =
      typeof totalBudgetMs === 'number' && Number.isFinite(totalBudgetMs) && totalBudgetMs > 0
        ? totalBudgetMs
        : perProviderTimeoutMs * 2 + 400;
    const deadlineMs = startMs + overallBudget;
    const acquired = await acquireModerationSlot(Math.min(perProviderTimeoutMs, overallBudget));
    if (!acquired) {
      return {
        response: null,
        attempts: [],
        totalLatencyMs: Math.max(0, now() - startMs),
      };
    }

    const attempts: LlmAttemptSummary[] = [];
    try {
      const preferGroq = shouldPreferGroqForModeration();
      const order: LlmProviderName[] = preferGroq ? ['groq', 'gemini'] : ['gemini', 'groq'];

      const computeAttemptTimeout = (idx: number): number => {
        const remaining = deadlineMs - now();
        if (remaining <= 80) return 0;
        const hasHealthyRemainingFallback = order.slice(idx + 1).some((nextProvider) =>
          nextProvider === 'groq'
            ? Boolean(groqClient) && !groqRunner.isInCooldown()
            : Boolean(geminiClient) && !geminiRunner.isInCooldown(),
        );
        if (hasHealthyRemainingFallback) {
          return Math.min(perProviderTimeoutMs, Math.max(250, Math.floor(remaining / 2)));
        }
        return Math.min(perProviderTimeoutMs, remaining);
      };

      for (let i = 0; i < order.length; i += 1) {
        const provider = order[i];
        if (provider === 'groq') {
          if (!groqClient) continue;
          if (groqRunner.isInCooldown()) {
            attempts.push({
              provider: 'groq',
              outcome: 'skipped_cooldown',
              latencyMs: 0,
              cooldownMs: groqRunner.getCooldownRemainingMs(),
              cooldownReason: groqRunner.getStats().cooldownReason ?? undefined,
            });
            continue;
          }

          const attemptTimeoutMs = computeAttemptTimeout(i);
          if (attemptTimeoutMs <= 0) break;

          modGroqTimestamps.push(now());
          const pStart = now();
          try {
            const text = await withTimeout(async (signal) => {
              const isReasoningModel = /gpt-oss/i.test(groqModel);
              const completion = await groqClient.chat.completions.create(
                {
                  model: groqModel,
                  messages: [
                    { role: 'system', content: req.systemPrompt },
                    { role: 'user', content: req.userPrompt },
                  ],
                  temperature: req.temperature ?? 0,
                  max_tokens: Math.max(req.maxTokens ?? 256, 384),
                  ...(isReasoningModel ? { reasoning_effort: 'low' as const } : {}),
                  ...(req.jsonMode ? { response_format: { type: 'json_object' } } : {}),
                },
                { signal, timeout: attemptTimeoutMs },
              );
              return (completion.choices[0]?.message?.content ?? '').trim();
            }, attemptTimeoutMs, 'groq-moderation');

            const elapsed = Math.max(0, now() - pStart);
            if (!text) {
              const classified = groqRunner.recordBypassFailure(
                new Error('groq-moderation returned empty response'),
              );
              attempts.push({
                provider: 'groq',
                outcome: classified.outcome,
                statusCode: classified.statusCode,
                latencyMs: elapsed,
              });
              continue;
            }
            if (req.jsonMode) {
              try {
                if (req.role === 'moderation' && !hasValidModerationShape(text)) {
                  throw new Error('Missing boolean blocked field');
                }
                if (req.role !== 'moderation') {
                  JSON.parse(extractJsonSubstring(text));
                }
              } catch {
                const classified = groqRunner.recordBypassFailure(
                  new Error('groq-moderation returned invalid JSON'),
                );
                attempts.push({
                  provider: 'groq',
                  outcome: classified.outcome,
                  statusCode: classified.statusCode,
                  latencyMs: elapsed,
                });
                continue;
              }
            }
            groqRunner.recordBypassSuccess();
            attempts.push({ provider: 'groq', outcome: 'success', statusCode: 200, latencyMs: elapsed });
            return {
              response: { provider: 'groq', text },
              attempts,
              totalLatencyMs: Math.max(0, now() - startMs),
            };
          } catch (err) {
            const elapsed = Math.max(0, now() - pStart);
            const classified = groqRunner.recordBypassFailure(err);
            attempts.push({
              provider: 'groq',
              outcome: classified.outcome,
              statusCode: classified.statusCode,
              latencyMs: elapsed,
              ...(classified.cooldownMs > 0 ? { cooldownMs: classified.cooldownMs } : {}),
              ...(classified.cooldownReason ? { cooldownReason: classified.cooldownReason } : {}),
            });
            logger.warn('llm', 'Groq moderation failed; checking fallback', {
              provider: 'groq',
              statusCode: classified.statusCode,
              failureClass: classified.cooldownReason ?? classified.outcome,
              responseTimeMs: elapsed,
              cooldownActive: groqRunner.isInCooldown(),
              cooldownMs: classified.cooldownMs,
              error: sanitizeProviderError(err),
            });
          }
        } else {
          if (!geminiClient) continue;
          if (geminiRunner.isInCooldown()) {
            attempts.push({
              provider: 'gemini',
              outcome: 'skipped_cooldown',
              latencyMs: 0,
              cooldownMs: geminiRunner.getCooldownRemainingMs(),
              cooldownReason: geminiRunner.getStats().cooldownReason ?? undefined,
            });
            continue;
          }

          const attemptTimeoutMs = computeAttemptTimeout(i);
          if (attemptTimeoutMs <= 0) break;

          const pStart = now();
          try {
            const text = await withTimeout(async (signal) => {
              const response = await geminiClient.models.generateContent({
                model: geminiModel,
                contents: req.userPrompt,
                config: {
                  systemInstruction: req.systemPrompt,
                  temperature: req.temperature ?? 0,
                  maxOutputTokens: Math.max(req.maxTokens ?? 256, 256),
                  ...(req.jsonMode
                    ? {
                        responseMimeType: 'application/json',
                        ...(req.role === 'moderation'
                          ? { responseJsonSchema: MODERATION_RESPONSE_JSON_SCHEMA }
                          : {}),
                      }
                    : {}),
                  abortSignal: signal,
                },
              });
              return (response.text ?? '').trim();
            }, attemptTimeoutMs, 'gemini-moderation');

            const elapsed = Math.max(0, now() - pStart);
            if (!text) {
              const classified = geminiRunner.recordBypassFailure(
                new Error('gemini-moderation returned empty response'),
              );
              attempts.push({
                provider: 'gemini',
                outcome: classified.outcome,
                statusCode: classified.statusCode,
                latencyMs: elapsed,
              });
              continue;
            }
            if (req.jsonMode) {
              try {
                if (req.role === 'moderation' && !hasValidModerationShape(text)) {
                  throw new Error('Missing boolean blocked field');
                }
                if (req.role !== 'moderation') {
                  JSON.parse(extractJsonSubstring(text));
                }
              } catch {
                const classified = geminiRunner.recordBypassFailure(
                  new Error('gemini-moderation returned invalid JSON'),
                );
                attempts.push({
                  provider: 'gemini',
                  outcome: classified.outcome,
                  statusCode: classified.statusCode,
                  latencyMs: elapsed,
                });
                continue;
              }
            }
            geminiRunner.recordBypassSuccess();
            attempts.push({ provider: 'gemini', outcome: 'success', statusCode: 200, latencyMs: elapsed });
            return {
              response: { provider: 'gemini', text },
              attempts,
              totalLatencyMs: Math.max(0, now() - startMs),
            };
          } catch (err) {
            const elapsed = Math.max(0, now() - pStart);
            const classified = geminiRunner.recordBypassFailure(err);
            attempts.push({
              provider: 'gemini',
              outcome: classified.outcome,
              statusCode: classified.statusCode,
              latencyMs: elapsed,
              ...(classified.cooldownMs > 0 ? { cooldownMs: classified.cooldownMs } : {}),
              ...(classified.cooldownReason ? { cooldownReason: classified.cooldownReason } : {}),
            });
            logger.warn('llm', 'Gemini moderation failed; checking fallback', {
              provider: 'gemini',
              statusCode: classified.statusCode,
              failureClass: classified.cooldownReason ?? classified.outcome,
              responseTimeMs: elapsed,
              cooldownActive: geminiRunner.isInCooldown(),
              cooldownMs: classified.cooldownMs,
              error: sanitizeProviderError(err),
            });
          }
        }
      }

      return {
        response: null,
        attempts,
        totalLatencyMs: Math.max(0, now() - startMs),
      };
    } finally {
      releaseModerationSlot();
    }
  }

  async function callGemini(req: LlmTextRequest, timeoutMs: number): Promise<string> {
    if (!geminiClient) throw new Error('Gemini key not configured');
    return geminiRunner.run(async (signal) => {
      const response = await geminiClient.models.generateContent({
        model: geminiModel,
        contents: req.userPrompt,
        config: {
          systemInstruction: req.systemPrompt,
          temperature: req.temperature ?? 0.3,
          maxOutputTokens: Math.max(req.maxTokens ?? 1024, req.jsonMode ? 512 : 256),
          ...(req.jsonMode ? { responseMimeType: 'application/json' } : {}),
          abortSignal: signal,
        },
      });
      return (response.text ?? '').trim();
    }, timeoutMs);
  }

  async function callGroq(req: LlmTextRequest, timeoutMs: number): Promise<string> {
    if (!groqClient) throw new Error('Groq key not configured');
    return groqRunner.run(async (signal) => {
      const isReasoningModel = /gpt-oss/i.test(groqModel);
      const completion = await groqClient.chat.completions.create(
        {
          model: groqModel,
          messages: [
            { role: 'system', content: req.systemPrompt },
            { role: 'user', content: req.userPrompt },
          ],
          temperature: req.temperature ?? 0.2,
          // Reasoning models like gpt-oss-20b need headroom for thinking + final JSON
          max_tokens: Math.max(req.maxTokens ?? 1024, req.role === 'batch' ? 4096 : 1024),
          ...(isReasoningModel && req.role !== 'batch' ? { reasoning_effort: 'low' as const } : {}),
          ...(req.jsonMode ? { response_format: { type: 'json_object' } } : {}),
        },
        { signal, timeout: timeoutMs },
      );
      return (completion.choices[0]?.message?.content ?? '').trim();
    }, timeoutMs);
  }

  function orderedProviders(role: LlmRole): LlmProviderName[] {
    if (role === 'batch') {
      // Reserve Groq free-tier TPM/RPM budget strictly for interactive Ask & Chat Moderation
      // whenever Gemini is configured (batch commentary already has fast deterministic fallback).
      return geminiClient ? ['gemini'] : groqClient ? ['groq'] : ['gemini'];
    }
    return ['groq', 'gemini'];
  }

  return {
    isConfigured(role: LlmRole): boolean {
      const order = orderedProviders(role);
      return order.some((p) => (p === 'gemini' ? Boolean(geminiClient) : Boolean(groqClient)));
    },
    getModerationTimeoutMs(): number {
      return resolveConfiguredModerationTimeoutMs();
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
    async completeModerationDetailed(
      req: LlmTextRequest,
      perProviderTimeoutMs: number,
      totalBudgetMs?: number,
    ): Promise<LlmModerationOutcome> {
      return completeModerationWithDetails(req, perProviderTimeoutMs, totalBudgetMs);
    },
    async complete(req: LlmTextRequest): Promise<LlmTextResponse | null> {
      const timeoutMs = req.timeoutMs ?? config.ai.timeoutMs;
      if (req.role === 'moderation') {
        const perProviderTimeoutMs = Math.min(req.timeoutMs ?? resolveConfiguredModerationTimeoutMs(), 15_000);
        const outcome = await completeModerationWithDetails(req, perProviderTimeoutMs);
        return outcome.response;
      }
      for (const provider of orderedProviders(req.role)) {
        if (provider === 'gemini' && geminiClient && !geminiRunner.isInCooldown()) {
          try {
            const text = await callGemini(req, timeoutMs);
            if (text) return { provider: 'gemini', text };
          } catch (err) {
            logger.warn('llm', 'Gemini request failed; checking fallback', {
              provider: 'gemini',
              role: req.role,
              error: sanitizeProviderError(err),
            });
          }
        }
        if (provider === 'groq' && groqClient && !groqRunner.isInCooldown()) {
          try {
            const text = await callGroq(req, timeoutMs);
            if (text) return { provider: 'groq', text };
          } catch (err) {
            logger.warn('llm', 'Groq request failed; checking fallback', {
              provider: 'groq',
              role: req.role,
              error: sanitizeProviderError(err),
            });
          }
        }
      }
      return null;
    },
  };
}

export const defaultLlmClient = createLlmClient();
