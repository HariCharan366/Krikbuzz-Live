import type { LlmProvidersStatsSnapshot, LlmQueueDepthSnapshot } from '../ai/llm.js';

const MAX_LATENCY_SAMPLES = 200;

export interface BroadcastLatencySnapshot {
  samples: number;
  lastMs: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
}

export interface CommentaryStatsSnapshot {
  cacheHits: number;
  aiGenerated: number;
  templateFallback: number;
  batchParseErrors: number;
}

export interface ModerationStatsSnapshot {
  total: number;
  allowed: number;
  blockedBlocklist: number;
  blockedAi: number;
  cacheHits: number;
  unavailable: number;
  unverifiedAccepted: number;
  lastUnverifiedAt: string | null;
  lastUnverifiedReason: string | null;
  fallbackTriggered: number;
  fallbackSuccesses: number;
  lastUnavailableReason: string | null;
  lastUnavailableAt: string | null;
  latencyMs: BroadcastLatencySnapshot;
}

export interface RuntimeMetricsSnapshot {
  status: 'ok';
  uptimeSeconds: number;
  memoryMb: number;
  wsConnections: number;
  broadcastLatencyMs: BroadcastLatencySnapshot;
  commitToBroadcastMs: BroadcastLatencySnapshot;
  llmQueueDepth: LlmQueueDepthSnapshot;
  llmProviders: LlmProvidersStatsSnapshot;
  commentaryStats: CommentaryStatsSnapshot;
  moderationStats: ModerationStatsSnapshot;
  loadShed: {
    active: boolean;
    shedCount: number;
    eventLoopLagMs: number;
  };
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

class LatencySeries {
  private readonly samples: number[] = [];
  private lastMs = 0;

  record(ms: number, decimals = 0): void {
    const factor = 10 ** decimals;
    const safe = Math.max(0, Math.round(ms * factor) / factor);
    this.lastMs = safe;
    this.samples.push(safe);
    if (this.samples.length > MAX_LATENCY_SAMPLES) {
      this.samples.shift();
    }
  }

  reset(): void {
    this.samples.length = 0;
    this.lastMs = 0;
  }

  snapshot(): BroadcastLatencySnapshot {
    const sorted = [...this.samples].sort((a, b) => a - b);
    return {
      samples: sorted.length,
      lastMs: this.lastMs,
      p50Ms: percentile(sorted, 50),
      p95Ms: percentile(sorted, 95),
      maxMs: sorted[sorted.length - 1] ?? 0,
    };
  }
}

export class RuntimeMetrics {
  private readonly broadcastLatency = new LatencySeries();
  private readonly commitToBroadcastLatency = new LatencySeries();
  private readonly moderationLatency = new LatencySeries();
  private shedCount = 0;
  private commentaryCacheHits = 0;
  private commentaryAiGenerated = 0;
  private commentaryTemplateFallback = 0;
  private commentaryBatchParseErrors = 0;
  private modTotal = 0;
  private modAllowed = 0;
  private modBlockedBlocklist = 0;
  private modBlockedAi = 0;
  private modCacheHits = 0;
  private modUnavailable = 0;
  private modUnverifiedAccepted = 0;
  private modLastUnverifiedAt: string | null = null;
  private modLastUnverifiedReason: string | null = null;
  private modFallbackTriggered = 0;
  private modFallbackSuccesses = 0;
  private modLastUnavailableReason: string | null = null;
  private modLastUnavailableAt: string | null = null;

  recordBroadcastLatency(ms: number): void {
    this.broadcastLatency.record(ms, 0);
  }

  recordCommitToBroadcastLatency(ms: number): void {
    this.commitToBroadcastLatency.record(ms, 2);
  }

  recordCommentaryCacheHit(): void {
    this.commentaryCacheHits += 1;
  }

  recordCommentaryAiGenerated(): void {
    this.commentaryAiGenerated += 1;
  }

  recordCommentaryTemplateFallback(): void {
    this.commentaryTemplateFallback += 1;
  }

  recordCommentaryBatchParseError(): void {
    this.commentaryBatchParseErrors += 1;
  }

  recordModeration(entry: {
    outcome: 'allowed' | 'blocked_blocklist' | 'blocked_ai' | 'cache_hit' | 'unavailable';
    latencyMs: number;
    fallbackTriggered?: boolean;
    fallbackSucceeded?: boolean;
    unavailableReason?: string;
  }): void {
    this.modTotal += 1;
    this.moderationLatency.record(entry.latencyMs, 0);
    if (entry.outcome === 'allowed') this.modAllowed += 1;
    else if (entry.outcome === 'blocked_blocklist') this.modBlockedBlocklist += 1;
    else if (entry.outcome === 'blocked_ai') this.modBlockedAi += 1;
    else if (entry.outcome === 'cache_hit') this.modCacheHits += 1;
    else if (entry.outcome === 'unavailable') {
      this.modUnavailable += 1;
      this.modLastUnavailableReason = entry.unavailableReason ?? 'unavailable';
      this.modLastUnavailableAt = new Date().toISOString();
    }
    if (entry.fallbackTriggered) this.modFallbackTriggered += 1;
    if (entry.fallbackSucceeded) this.modFallbackSuccesses += 1;
  }

  recordModerationFallbackAccepted(reason?: string): void {
    this.modUnverifiedAccepted += 1;
    this.modLastUnverifiedAt = new Date().toISOString();
    this.modLastUnverifiedReason = reason ?? 'ai_moderation_unavailable';
  }

  incrementShedCount(): void {
    this.shedCount += 1;
  }

  reset(): void {
    this.broadcastLatency.reset();
    this.commitToBroadcastLatency.reset();
    this.moderationLatency.reset();
    this.shedCount = 0;
    this.commentaryCacheHits = 0;
    this.commentaryAiGenerated = 0;
    this.commentaryTemplateFallback = 0;
    this.commentaryBatchParseErrors = 0;
    this.modTotal = 0;
    this.modAllowed = 0;
    this.modBlockedBlocklist = 0;
    this.modBlockedAi = 0;
    this.modCacheHits = 0;
    this.modUnavailable = 0;
    this.modUnverifiedAccepted = 0;
    this.modLastUnverifiedAt = null;
    this.modLastUnverifiedReason = null;
    this.modFallbackTriggered = 0;
    this.modFallbackSuccesses = 0;
    this.modLastUnavailableReason = null;
    this.modLastUnavailableAt = null;
  }

  getBroadcastLatency(): BroadcastLatencySnapshot {
    return this.broadcastLatency.snapshot();
  }

  getCommitToBroadcastLatency(): BroadcastLatencySnapshot {
    return this.commitToBroadcastLatency.snapshot();
  }

  getCommentaryStats(): CommentaryStatsSnapshot {
    return {
      cacheHits: this.commentaryCacheHits,
      aiGenerated: this.commentaryAiGenerated,
      templateFallback: this.commentaryTemplateFallback,
      batchParseErrors: this.commentaryBatchParseErrors,
    };
  }

  getModerationStats(): ModerationStatsSnapshot {
    return {
      total: this.modTotal,
      allowed: this.modAllowed,
      blockedBlocklist: this.modBlockedBlocklist,
      blockedAi: this.modBlockedAi,
      cacheHits: this.modCacheHits,
      unavailable: this.modUnavailable,
      unverifiedAccepted: this.modUnverifiedAccepted,
      lastUnverifiedAt: this.modLastUnverifiedAt,
      lastUnverifiedReason: this.modLastUnverifiedReason,
      fallbackTriggered: this.modFallbackTriggered,
      fallbackSuccesses: this.modFallbackSuccesses,
      lastUnavailableReason: this.modLastUnavailableReason,
      lastUnavailableAt: this.modLastUnavailableAt,
      latencyMs: this.moderationLatency.snapshot(),
    };
  }

  getSnapshot(input: {
    wsConnections: number;
    llmQueueDepth: LlmQueueDepthSnapshot;
    llmProviders: LlmProvidersStatsSnapshot;
    loadShedActive: boolean;
    eventLoopLagMs: number;
  }): RuntimeMetricsSnapshot {
    const mem = process.memoryUsage();
    return {
      status: 'ok',
      uptimeSeconds: Math.round(process.uptime()),
      memoryMb: Math.round(mem.rss / (1024 * 1024)),
      wsConnections: input.wsConnections,
      broadcastLatencyMs: this.getBroadcastLatency(),
      commitToBroadcastMs: this.getCommitToBroadcastLatency(),
      llmQueueDepth: input.llmQueueDepth,
      llmProviders: input.llmProviders,
      commentaryStats: this.getCommentaryStats(),
      moderationStats: this.getModerationStats(),
      loadShed: {
        active: input.loadShedActive,
        shedCount: this.shedCount,
        eventLoopLagMs: Math.round(input.eventLoopLagMs),
      },
    };
  }
}

export const defaultMetrics = new RuntimeMetrics();
