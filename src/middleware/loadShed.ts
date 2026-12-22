import { monitorEventLoopDelay } from 'node:perf_hooks';
import type { NextFunction, Request, Response } from 'express';
import { defaultMetrics, type RuntimeMetrics } from '../lib/metrics.js';

export interface LoadShedderOptions {
  lagThresholdMs?: number;
  metrics?: RuntimeMetrics;
  isOverloadedOverride?: () => boolean;
}

export interface LoadShedder {
  /**
   * Non-critical route protection middleware.
   * Never attached to /api/health, /api/health/db, /api/matches, /api/matches/:id/balls, or /ws
   * so live match delivery always takes top priority under heavy CPU/event-loop pressure.
   */
  protectLiveFeedMiddleware: (req: Request, res: Response, next: NextFunction) => void;
  getStatus: () => { active: boolean; eventLoopLagMs: number };
  close: () => void;
}

export function createLoadShedder(options: LoadShedderOptions = {}): LoadShedder {
  const lagThresholdMs =
    options.lagThresholdMs ?? Number(process.env.LOAD_SHED_LAG_MS || 250);
  const metrics = options.metrics ?? defaultMetrics;

  const histogram = monitorEventLoopDelay({ resolution: 20 });
  histogram.enable();

  function getEventLoopLagMs(): number {
    // percentile(95) in nanoseconds -> milliseconds
    const p95Ns = histogram.percentile(95);
    if (!Number.isFinite(p95Ns) || p95Ns <= 0) return 0;
    return Math.max(0, p95Ns / 1e6 - 20);
  }

  function isOverloaded(): boolean {
    if (options.isOverloadedOverride) {
      return options.isOverloadedOverride();
    }
    return getEventLoopLagMs() > lagThresholdMs;
  }

  return {
    protectLiveFeedMiddleware(_req, res, next) {
      if (isOverloaded()) {
        metrics.incrementShedCount();
        res.setHeader('Retry-After', '2');
        res.status(503).json({
          error: 'Server busy; live scorecard and ball feed prioritized. Please retry shortly.',
        });
        return;
      }
      next();
    },
    getStatus() {
      const lagMs = getEventLoopLagMs();
      return {
        active: isOverloaded(),
        eventLoopLagMs: lagMs,
      };
    },
    close() {
      histogram.disable();
    },
  };
}
