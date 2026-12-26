import { Router } from 'express';
import { z } from 'zod';
import { defaultLlmClient, type LlmClient } from '../ai/llm.js';
import { moderateChatMessage } from '../ai/moderation.js';
import { getPool } from '../db/pool.js';
import { logger } from '../lib/logger.js';
import { requireAuth } from '../middleware/auth.js';
import { defaultMetrics } from '../lib/metrics.js';
import { AppError } from '../middleware/error.js';
import { createRateLimiter } from '../middleware/rateLimit.js';
import { parseMatchIdParam } from '../middleware/validate.js';
import type { WebSocketHub } from '../ws/hub.js';
import type { DistributedRateStore } from '../ws/pubsub.js';

const chatBodySchema = z.object({
  text: z.string().trim().min(1, 'Message text cannot be empty').max(400, 'Message too long'),
});

export function createChatRateLimiter(store?: DistributedRateStore) {
  return createRateLimiter({
    windowMs: 10_000,
    max: 5,
    keyFn: (req) => `chat:${req.user?.id ?? req.ip ?? 'anon'}`,
    message: 'Chat rate limit exceeded (max 5 messages per 10 seconds)',
    store,
  });
}

export const chatRateLimiter = createChatRateLimiter();

interface DbChatRow {
  id: number;
  match_id: string;
  user_id: number;
  user_name: string;
  text: string;
  created_at: Date;
}

export interface ChatMessageRecord {
  id: number;
  matchId: string;
  userId: number;
  userName: string;
  text: string;
  createdAt: string;
}

function mapChatRow(row: DbChatRow): ChatMessageRecord {
  return {
    id: Number(row.id),
    matchId: row.match_id,
    userId: Number(row.user_id),
    userName: row.user_name,
    text: row.text,
    createdAt: row.created_at.toISOString(),
  };
}

export function createChatRouter(options?: {
  wsHub?: WebSocketHub;
  llm?: LlmClient;
  rateStore?: DistributedRateStore;
}) {
  const router = Router();
  const llm = options?.llm ?? defaultLlmClient;
  const rateLimiter = options?.rateStore
    ? createChatRateLimiter(options.rateStore)
    : chatRateLimiter;

  router.get('/matches/:id/chat', async (req, res) => {
    const matchId = parseMatchIdParam(String(req.params.id));
    const pool = getPool();

    const exists = await pool.query('SELECT 1 FROM matches WHERE id = $1', [matchId]);
    if (exists.rowCount === 0) {
      throw new AppError(404, `Match "${matchId}" not found`);
    }

    const result = await pool.query<DbChatRow>(
      `SELECT id, match_id, user_id, user_name, text, created_at
       FROM chat_messages
       WHERE match_id = $1
       ORDER BY id DESC
       LIMIT 50`,
      [matchId],
    );

    res.status(200).json({
      messages: result.rows.reverse().map(mapChatRow),
    });
  });

  router.post(
    '/matches/:id/chat',
    requireAuth,
    rateLimiter.middleware,
    async (req, res) => {
      const postStartedAt = Date.now();
      const matchId = parseMatchIdParam(String(req.params.id));
      const body = chatBodySchema.parse(req.body);

      const pool = getPool();
      const exists = await pool.query('SELECT 1 FROM matches WHERE id = $1', [matchId]);
      if (exists.rowCount === 0) {
        throw new AppError(404, `Match "${matchId}" not found`);
      }

      const modBudgetMs = Math.min(2_200, Math.max(500, 2_400 - (Date.now() - postStartedAt)));
      const mod = await moderateChatMessage(body.text, llm, { maxTotalWaitMs: modBudgetMs });
      if (mod.blocked) {
        logger.warn('chat', 'Chat message rejected by moderation', {
          matchId,
          status: 422,
          source: mod.source,
          provider: mod.provider ?? null,
          latencyMs: mod.latencyMs ?? 0,
        });
        throw new AppError(422, 'Message blocked by moderation policy');
      }
      if (mod.unavailable) {
        defaultMetrics.recordModerationFallbackAccepted(mod.reason);
        logger.warn('chat', 'Chat message accepted without AI verification (all providers unavailable or in cooldown)', {
          matchId,
          status: 201,
          unverified: true,
          source: 'unavailable_failopen',
          reason: mod.reason ?? 'ai_moderation_unavailable',
          latencyMs: mod.latencyMs ?? 0,
          attempts: mod.attempts ?? [],
        });
      }

      const inserted = await pool.query<DbChatRow>(
        `INSERT INTO chat_messages (match_id, user_id, user_name, text)
         VALUES ($1, $2, $3, $4)
         RETURNING id, match_id, user_id, user_name, text, created_at`,
        [matchId, req.user!.id, req.user!.name, body.text],
      );

      const message = mapChatRow(inserted.rows[0]);
      options?.wsHub?.broadcastToMatch(matchId, {
        type: 'chat',
        message,
      });

      if (!mod.unavailable) {
        logger.info('chat', 'Chat message accepted', {
          matchId,
          status: 201,
          unverified: false,
          source: mod.source,
          provider: mod.provider ?? null,
          latencyMs: mod.latencyMs ?? 0,
        });
      }

      res.status(201).json({ message });
    },
  );

  return router;
}
