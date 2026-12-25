import crypto from 'node:crypto';
import { createClient } from 'redis';
import type { BallRecord } from '../engine/types.js';

export const DEFAULT_BROADCAST_CHANNEL = 'krikbuzz:broadcast';

export type BroadcastEnvelope =
  | { originId: string; kind: 'ball'; matchId: string; ball: BallRecord }
  | {
      originId: string;
      kind: 'event';
      matchId: string;
      payload: { type: string; seq?: number; [key: string]: unknown };
    };

export interface DistributedRateStore {
  incrementWindow: (key: string, windowMs: number) => Promise<{ count: number; ttlMs: number } | null>;
}

export interface MatchBroadcastBus extends DistributedRateStore {
  readonly mode: 'local' | 'redis';
  readonly instanceId: string;
  isHealthy: () => boolean;
  publish: (envelope: BroadcastEnvelope) => Promise<void>;
  subscribe: (handler: (envelope: BroadcastEnvelope) => void) => () => void;
  close: () => Promise<void>;
}

/**
 * Default in-process broadcast bus used when REDIS_URL is unset.
 */
export function createLocalBroadcastBus(): MatchBroadcastBus {
  const instanceId = crypto.randomUUID();
  const handlers = new Set<(envelope: BroadcastEnvelope) => void>();

  return {
    mode: 'local',
    instanceId,
    isHealthy() {
      return true;
    },
    async publish() {
      // Same-instance delivery happens synchronously inside WebSocketHub
    },
    subscribe(handler) {
      handlers.add(handler);
      return () => {
        handlers.delete(handler);
      };
    },
    async incrementWindow() {
      // Local rate limiter manages its own in-memory window when Redis is unset
      return null;
    },
    async close() {
      handlers.clear();
    },
  };
}

export interface RedisBroadcastBusOptions {
  channel?: string;
  ratePrefix?: string;
}

/**
 * Multi-instance Redis Pub/Sub broadcast bus and distributed rate-limit coordinator
 * powered by REDIS_URL. Ignores echoed originId and degrades gracefully if Redis disconnects.
 */
export async function createRedisBroadcastBus(
  redisUrl: string,
  options: RedisBroadcastBusOptions = {},
): Promise<MatchBroadcastBus> {
  const channel = options.channel ?? DEFAULT_BROADCAST_CHANNEL;
  const ratePrefix = options.ratePrefix ?? 'krikbuzz:rl:';
  const instanceId = crypto.randomUUID();
  const handlers = new Set<(envelope: BroadcastEnvelope) => void>();

  let pubReady = false;
  let subReady = false;
  let closed = false;

  const pubClient = createClient({
    url: redisUrl,
    RESP: 2,
    socket: {
      reconnectStrategy: (retries) => (closed ? false : Math.min(3_000, 100 * 2 ** Math.min(retries, 5))),
    },
  });
  const subClient = pubClient.duplicate();

  pubClient.on('ready', () => {
    pubReady = true;
  });
  pubClient.on('end', () => {
    pubReady = false;
  });
  pubClient.on('error', (err) => {
    pubReady = false;
    console.warn('[redis:pub] Client error:', err instanceof Error ? err.message : String(err));
  });

  subClient.on('ready', () => {
    subReady = true;
  });
  subClient.on('end', () => {
    subReady = false;
  });
  subClient.on('error', (err) => {
    subReady = false;
    console.warn('[redis:sub] Client error:', err instanceof Error ? err.message : String(err));
  });

  await Promise.all([pubClient.connect(), subClient.connect()]);
  pubReady = pubClient.isReady;
  subReady = subClient.isReady;

  await subClient.subscribe(channel, (rawMessage) => {
    try {
      const envelope = JSON.parse(rawMessage) as BroadcastEnvelope;
      if (!envelope || envelope.originId === instanceId) return;
      for (const handler of handlers) {
        handler(envelope);
      }
    } catch (err) {
      console.warn('[redis:sub] Invalid pub/sub payload:', err);
    }
  });

  return {
    mode: 'redis',
    instanceId,
    isHealthy() {
      return !closed && pubReady && subReady && pubClient.isReady && subClient.isReady;
    },
    async publish(envelope) {
      if (closed || !pubClient.isReady) return;
      try {
        await pubClient.publish(channel, JSON.stringify(envelope));
      } catch (err) {
        pubReady = false;
        console.warn('[redis:pub] Publish failed gracefully:', err instanceof Error ? err.message : String(err));
      }
    },
    subscribe(handler) {
      handlers.add(handler);
      return () => {
        handlers.delete(handler);
      };
    },
    async incrementWindow(key, windowMs) {
      if (closed || !pubClient.isReady) return null;
      try {
        const redisKey = `${ratePrefix}${key}`;
        const count = await pubClient.incr(redisKey);
        if (count === 1) {
          await pubClient.pExpire(redisKey, windowMs);
        }
        let ttlMs = await pubClient.pTTL(redisKey);
        if (ttlMs < 0) {
          await pubClient.pExpire(redisKey, windowMs);
          ttlMs = windowMs;
        }
        return { count: Number(count), ttlMs: Math.max(100, Number(ttlMs)) };
      } catch {
        pubReady = false;
        return null;
      }
    },
    async close() {
      if (closed) return;
      closed = true;
      pubReady = false;
      subReady = false;
      handlers.clear();

      async function closeClientSafe(client: typeof pubClient, unsubChannel?: string): Promise<void> {
        if (!client.isReady) {
          try {
            await client.disconnect();
          } catch {
            // Ignore already-closed sockets
          }
          return;
        }
        try {
          if (unsubChannel) {
            await Promise.race([
              client.unsubscribe(unsubChannel),
              new Promise((r) => setTimeout(r, 400)),
            ]);
          }
          await Promise.race([
            client.quit(),
            new Promise((r) => setTimeout(r, 400)),
          ]);
        } catch {
          try {
            await client.disconnect();
          } catch {
            // Ignore
          }
        }
      }

      await Promise.all([closeClientSafe(subClient, channel), closeClientSafe(pubClient)]);
    },
  };
}
