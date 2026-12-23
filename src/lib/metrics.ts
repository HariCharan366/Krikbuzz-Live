import type { LlmQueueDepthSnapshot } from '../ai/llm.js';

const MAX_LATENCY_SAMPLES = 200;

export interface BroadcastLatencySnapshot {
  samples: number;
  lastMs: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
}

export interface RuntimeMetricsSnapshot {
  status: 'ok';
  uptimeSeconds: number;
  memoryMb: number;
  wsConnections: number;
  broadcastLatencyMs: BroadcastLatencySnapshot;
  commitToBroadcastMs: BroadcastLatencySnapshot;
  llmQueueDepth: LlmQueueDepthSnapshot;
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
  private shedCount = 0;

  recordBroadcastLatency(ms: number): void {
    this.broadcastLatency.record(ms, 0);
  }

  recordCommitToBroadcastLatency(ms: number): void {
    this.commitToBroadcastLatency.record(ms, 2);
  }

  incrementShedCount(): void {
    this.shedCount += 1;
  }

  reset(): void {
    this.broadcastLatency.reset();
    this.commitToBroadcastLatency.reset();
    this.shedCount = 0;
  }

  getBroadcastLatency(): BroadcastLatencySnapshot {
    return this.broadcastLatency.snapshot();
  }

  getCommitToBroadcastLatency(): BroadcastLatencySnapshot {
    return this.commitToBroadcastLatency.snapshot();
  }

  getSnapshot(input: {
    wsConnections: number;
    llmQueueDepth: LlmQueueDepthSnapshot;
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
      loadShed: {
        active: input.loadShedActive,
        shedCount: this.shedCount,
        eventLoopLagMs: Math.round(input.eventLoopLagMs),
      },
    };
  }
}

export const defaultMetrics = new RuntimeMetrics();
