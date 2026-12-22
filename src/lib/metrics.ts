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

export class RuntimeMetrics {
  private readonly samples: number[] = [];
  private lastLatencyMs = 0;
  private shedCount = 0;

  recordBroadcastLatency(ms: number): void {
    const safe = Math.max(0, Math.round(ms));
    this.lastLatencyMs = safe;
    this.samples.push(safe);
    if (this.samples.length > MAX_LATENCY_SAMPLES) {
      this.samples.shift();
    }
  }

  incrementShedCount(): void {
    this.shedCount += 1;
  }

  reset(): void {
    this.samples.length = 0;
    this.lastLatencyMs = 0;
    this.shedCount = 0;
  }

  getBroadcastLatency(): BroadcastLatencySnapshot {
    const sorted = [...this.samples].sort((a, b) => a - b);
    return {
      samples: sorted.length,
      lastMs: this.lastLatencyMs,
      p50Ms: percentile(sorted, 50),
      p95Ms: percentile(sorted, 95),
      maxMs: sorted[sorted.length - 1] ?? 0,
    };
  }

  getShedCount(): number {
    return this.shedCount;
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
