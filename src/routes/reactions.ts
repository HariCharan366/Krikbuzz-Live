import { Router } from 'express';
import { z } from 'zod';
import { getPool } from '../db/pool.js';
import { requireAuth } from '../middleware/auth.js';
import { AppError } from '../middleware/error.js';
import { createRateLimiter } from '../middleware/rateLimit.js';
import { parseMatchIdParam } from '../middleware/validate.js';
import type { WebSocketHub } from '../ws/hub.js';
import type { DistributedRateStore } from '../ws/pubsub.js';

export type ReactionKey = 'fire' | 'clap' | 'shock' | 'six';

const EMOJI_ALIASES: Record<string, ReactionKey> = {
  fire: 'fire',
  '🔥': 'fire',
  clap: 'clap',
  '👏': 'clap',
  shock: 'shock',
  '😱': 'shock',
  six: 'six',
  '🏏': 'six',
};

const reactionBodySchema = z.object({
  seq: z.coerce.number().int().min(1),
  emoji: z.string().trim().min(1).max(16),
});

export function createReactionRateLimiter(store?: DistributedRateStore) {
  return createRateLimiter({
    windowMs: 10_000,
    max: 15,
    keyFn: (req) => `react:${req.user?.id ?? req.ip ?? 'anon'}`,
    message: 'Reaction rate limit exceeded (max 15 reactions per 10 seconds)',
    store,
  });
}

export const reactionRateLimiter = createReactionRateLimiter();

export interface ReactionCounts {
  fire: number;
  clap: number;
  shock: number;
  six: number;
}

function emptyCounts(): ReactionCounts {
  return { fire: 0, clap: 0, shock: 0, six: 0 };
}

async function fetchCountsForSeq(matchId: string, seq: number): Promise<ReactionCounts> {
  const pool = getPool();
  const res = await pool.query<{ emoji: ReactionKey; cnt: number }>(
    `SELECT emoji, COUNT(*)::int AS cnt
     FROM ball_reactions
     WHERE match_id = $1 AND seq = $2
     GROUP BY emoji`,
    [matchId, seq],
  );
  const counts = emptyCounts();
  for (const row of res.rows) {
    if (row.emoji in counts) {
      counts[row.emoji] = Number(row.cnt);
    }
  }
  return counts;
}

export function createReactionsRouter(options?: {
  wsHub?: WebSocketHub;
  rateStore?: DistributedRateStore;
}): Router {
  const router = Router();
  const limiter = options?.rateStore
    ? createReactionRateLimiter(options.rateStore)
    : reactionRateLimiter;

  router.get('/matches/:id/reactions', async (req, res, next) => {
    try {
      const matchId = parseMatchIdParam(String(req.params.id));
      const pool = getPool();
      const exists = await pool.query('SELECT 1 FROM matches WHERE id = $1', [matchId]);
      if (exists.rowCount === 0) {
        throw new AppError(404, `Match "${matchId}" not found`);
      }

      const rows = await pool.query<{ seq: number; emoji: ReactionKey; cnt: number }>(
        `SELECT seq, emoji, COUNT(*)::int AS cnt
         FROM ball_reactions
         WHERE match_id = $1
         GROUP BY seq, emoji
         ORDER BY seq DESC`,
        [matchId],
      );

      const reactions: Record<string, ReactionCounts> = {};
      for (const r of rows.rows) {
        const key = String(r.seq);
        if (!reactions[key]) reactions[key] = emptyCounts();
        reactions[key][r.emoji] = Number(r.cnt);
      }

      res.status(200).json({ reactions });
    } catch (err) {
      next(err);
    }
  });

  router.post(
    '/matches/:id/reactions',
    requireAuth,
    limiter.middleware,
    async (req, res, next) => {
      try {
        const matchId = parseMatchIdParam(String(req.params.id));
        const body = reactionBodySchema.parse(req.body);
        const reactionKey = EMOJI_ALIASES[body.emoji.toLowerCase()] ?? EMOJI_ALIASES[body.emoji];
        if (!reactionKey) {
          throw new AppError(400, 'Unsupported reaction emoji; allowed: fire, clap, shock, six');
        }

        const pool = getPool();
        const ballExists = await pool.query(
          'SELECT 1 FROM balls WHERE match_id = $1 AND seq = $2',
          [matchId, body.seq],
        );
        if (ballExists.rowCount === 0) {
          throw new AppError(404, `Ball seq #${body.seq} not found for match "${matchId}"`);
        }

        const delRes = await pool.query(
          `DELETE FROM ball_reactions
           WHERE match_id = $1 AND seq = $2 AND user_id = $3 AND emoji = $4`,
          [matchId, body.seq, req.user!.id, reactionKey],
        );

        let toggled: 'added' | 'removed' = 'removed';
        if ((delRes.rowCount ?? 0) === 0) {
          await pool.query(
            `INSERT INTO ball_reactions (match_id, seq, user_id, emoji)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (match_id, seq, user_id, emoji) DO NOTHING`,
            [matchId, body.seq, req.user!.id, reactionKey],
          );
          toggled = 'added';
        }

        const counts = await fetchCountsForSeq(matchId, body.seq);
        options?.wsHub?.broadcastToMatch(matchId, {
          type: 'reaction',
          matchId,
          seq: body.seq,
          counts,
        });

        res.status(200).json({ seq: body.seq, counts, toggled });
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
