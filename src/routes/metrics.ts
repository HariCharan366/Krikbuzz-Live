import { Router } from 'express';
import type { LlmClient } from '../ai/llm.js';
import { logger } from '../lib/logger.js';
import { defaultMetrics, type RuntimeMetrics } from '../lib/metrics.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import type { LoadShedder } from '../middleware/loadShed.js';
import type { WebSocketHub } from '../ws/hub.js';

export interface MetricsRouterOptions {
  wsHub?: WebSocketHub;
  llm?: LlmClient;
  metrics?: RuntimeMetrics;
  loadShedder?: LoadShedder;
}

export function createMetricsRouter(options: MetricsRouterOptions = {}): Router {
  const router = Router();
  const metrics = options.metrics ?? defaultMetrics;

  router.get('/metrics', requireAuth, requireRole('admin'), (_req, res) => {
    const queueDepth = options.llm?.getQueueDepth?.() ?? {
      geminiPending: 0,
      groqPending: 0,
      total: 0,
      geminiInCooldown: false,
      groqInCooldown: false,
    };
    const shedStatus = options.loadShedder?.getStatus() ?? {
      active: false,
      eventLoopLagMs: 0,
    };

    const snapshot = metrics.getSnapshot({
      wsConnections: options.wsHub?.getClientCount() ?? 0,
      llmQueueDepth: queueDepth,
      loadShedActive: shedStatus.active,
      eventLoopLagMs: shedStatus.eventLoopLagMs,
    });

    logger.info('metrics', 'Runtime metrics snapshot', {
      wsConnections: snapshot.wsConnections,
      commitToBroadcastMs: {
        samples: snapshot.commitToBroadcastMs.samples,
        p50Ms: snapshot.commitToBroadcastMs.p50Ms,
        p95Ms: snapshot.commitToBroadcastMs.p95Ms,
        maxMs: snapshot.commitToBroadcastMs.maxMs,
      },
      broadcastLatencyMs: {
        samples: snapshot.broadcastLatencyMs.samples,
        p50Ms: snapshot.broadcastLatencyMs.p50Ms,
        p95Ms: snapshot.broadcastLatencyMs.p95Ms,
        maxMs: snapshot.broadcastLatencyMs.maxMs,
      },
    });

    res.status(200).json(snapshot);
  });

  return router;
}
