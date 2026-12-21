import type { NextFunction, Request, Response } from 'express';
import { config } from '../config.js';
import { AppError } from './error.js';

export interface RateLimiterOptions {
  windowMs: number;
  max: number;
  keyFn: (req: Request) => string;
  message?: string;
}

export interface RateLimiter {
  middleware: (req: Request, res: Response, next: NextFunction) => void;
  reset: () => void;
}

/**
 * In-memory sliding-window rate limiter with bounded memory cleanup.
 */
export function createRateLimiter(options: RateLimiterOptions): RateLimiter {
  const buckets = new Map<string, number[]>();

  function pruneStale(now: number): void {
    if (buckets.size < 1000) return;
    const cutoff = now - options.windowMs;
    for (const [k, timestamps] of buckets) {
      const fresh = timestamps.filter((t) => t > cutoff);
      if (fresh.length === 0) {
        buckets.delete(k);
      } else {
        buckets.set(k, fresh);
      }
    }
  }

  const middleware = (req: Request, res: Response, next: NextFunction): void => {
    const now = Date.now();
    pruneStale(now);

    const key = options.keyFn(req);
    const cutoff = now - options.windowMs;
    const recent = (buckets.get(key) ?? []).filter((t) => t > cutoff);

    if (recent.length >= options.max) {
      const retryAfterSec = Math.max(1, Math.ceil((recent[0] + options.windowMs - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      next(new AppError(429, options.message ?? 'Too many requests, please try again later'));
      return;
    }

    recent.push(now);
    buckets.set(key, recent);
    next();
  };

  return {
    middleware,
    reset: () => buckets.clear(),
  };
}

export const loginRateLimiter = createRateLimiter({
  windowMs: config.loginRateLimitWindowMs,
  max: config.loginRateLimitMax,
  keyFn: (req) => `login:${req.ip || 'unknown'}`,
  message: 'Too many login attempts. Please wait before trying again.',
});
