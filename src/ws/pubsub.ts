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

export interface MatchBroadcastBus {
  readonly mode: 'local' | 'redis';
  readonly instanceId: string;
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
    async publish() {
      // Same-instance delivery happens synchronously inside WebSocketHub
    },
    subscribe(handler) {
      handlers.add(handler);
      return () => {
        handlers.delete(handler);
      };
    },
    async close() {
      handlers.clear();
    },
  };
}

export interface RedisBroadcastBusOptions {
  channel?: string;
}

/**
 * Multi-instance Redis Pub/Sub broadcast bus powered by REDIS_URL.
 * Each instance ignores its own echoed originId so local sockets keep
 * sub-millisecond direct dispatch without duplicate events.
 */
export async function createRedisBroadcastBus(
  redisUrl: string,
  options: RedisBroadcastBusOptions = {},
): Promise<MatchBroadcastBus> {
  const channel = options.channel ?? DEFAULT_BROADCAST_CHANNEL;
  const instanceId = crypto.randomUUID();
  const handlers = new Set<(envelope: BroadcastEnvelope) => void>();

  const pubClient = createClient({ url: redisUrl, RESP: 2 });
  const subClient = pubClient.duplicate();

  pubClient.on('error', (err) => {
    console.warn('[redis:pub] Client error:', err instanceof Error ? err.message : String(err));
  });
  subClient.on('error', (err) => {
    console.warn('[redis:sub] Client error:', err instanceof Error ? err.message : String(err));
  });

  await Promise.all([pubClient.connect(), subClient.connect()]);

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

  let closed = false;

  return {
    mode: 'redis',
    instanceId,
    async publish(envelope) {
      if (closed || !pubClient.isReady) return;
      await pubClient.publish(channel, JSON.stringify(envelope));
    },
    subscribe(handler) {
      handlers.add(handler);
      return () => {
        handlers.delete(handler);
      };
    },
    async close() {
      if (closed) return;
      closed = true;
      handlers.clear();
      await subClient.unsubscribe(channel).catch(() => {});
      await Promise.all([
        subClient.quit().catch(() => subClient.disconnect()),
        pubClient.quit().catch(() => pubClient.disconnect()),
      ]);
    },
  };
}
