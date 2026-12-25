import type { NextFunction, Request, Response } from 'express';
import { config } from '../config.js';
import type { DistributedRateStore } from '../ws/pubsub.js';
import { AppError } from './error.js';

export interface RateLimiterOptions {
  windowMs: number;
  max: number;
  keyFn: (req: Request) => string;
  message?: string;
  store?: DistributedRateStore;
}

export interface RateLimiter {
  middleware: (req: Request, res: Response, next: NextFunction) => void | Promise<void>;
  reset: () => void;
}

/**
 * Sliding-window rate limiter supporting both local memory and optional
 * distributed Redis counters (with graceful fallback to local memory on Redis errors).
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

  const middleware = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const key = options.keyFn(req);

    if (options.store) {
      const bucketSlot = Math.floor(Date.now() / options.windowMs);
      const distributed = await options.store
        .incrementWindow(`${key}:${bucketSlot}`, options.windowMs)
        .catch(() => null);
      if (distributed !== null) {
        if (distributed.count > options.max) {
          const retryAfterSec = Math.max(1, Math.ceil(distributed.ttlMs / 1000));
          res.setHeader('Retry-After', String(retryAfterSec));
          next(new AppError(429, options.message ?? 'Too many requests, please try again later'));
          return;
        }
        next();
        return;
      }
    }

    const now = Date.now();
    pruneStale(now);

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

export function createLoginRateLimiter(store?: DistributedRateStore): RateLimiter {
  return createRateLimiter({
    windowMs: config.loginRateLimitWindowMs,
    max: config.loginRateLimitMax,
    keyFn: (req) => `login:${req.ip || 'unknown'}`,
    message: 'Too many login attempts. Please wait before trying again.',
    store,
  });
}

export const loginRateLimiter = createLoginRateLimiter();
