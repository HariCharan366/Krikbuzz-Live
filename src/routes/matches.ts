import { Router } from 'express';
import { z } from 'zod';
import { getPool } from '../db/pool.js';
import { deriveMatchScoreboard } from '../engine/scoring.js';
import {
  defaultSimulator,
  loadCurrentCycleScoreboard,
  mapBallRow,
  type DbBallRow,
  type DbMatchRow,
  type MatchSimulator,
} from '../engine/simulator.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { AppError } from '../middleware/error.js';
import { parseMatchIdParam } from '../middleware/validate.js';

const sinceQuerySchema = z.object({
  since: z.coerce.number().int().min(0).default(0),
});

const simulateBodySchema = z
  .object({
    action: z.enum(['step', 'next_cycle']).default('step'),
    count: z.coerce.number().int().min(1).max(12).default(1),
  })
  .default({ action: 'step', count: 1 });

export function createMatchesRouter(simulator: MatchSimulator = defaultSimulator) {
  const router = Router();

  router.get('/matches', async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const pool = getPool();
    const matchRes = await pool.query<DbMatchRow>(
      `SELECT id, title, team_a, team_b, status, current_cycle, current_script_id, last_seq
       FROM matches
       ORDER BY created_at ASC`,
    );

    const matches = await Promise.all(
      matchRes.rows.map(async (m) => {
        const ballsRes = await pool.query<DbBallRow>(
          `SELECT seq, match_id, cycle, innings, over_num, delivery_in_over,
                  runs_off_bat, extras_type, extras_runs, is_wicket, wicket_kind,
                  dismissed_batter, striker, non_striker, bowler, script_id, ball_key,
                  commentary, created_at
           FROM balls
           WHERE match_id = $1 AND cycle = $2
           ORDER BY seq ASC`,
          [m.id, m.current_cycle],
        );
        const balls = ballsRes.rows.map(mapBallRow);
        const scoreboard = deriveMatchScoreboard(
          {
            matchId: m.id,
            title: m.title,
            teamA: m.team_a,
            teamB: m.team_b,
            cycle: Number(m.current_cycle),
            scriptId: m.current_script_id,
          },
          balls,
        );
        return {
          id: m.id,
          title: m.title,
          teamA: m.team_a,
          teamB: m.team_b,
          status: m.status,
          currentCycle: Number(m.current_cycle),
          currentScriptId: m.current_script_id,
          lastSeq: Number(m.last_seq),
          scoreboard,
        };
      }),
    );

    res.status(200).json({ matches });
  });

  router.get('/matches/:id', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const matchId = parseMatchIdParam(String(req.params.id));
    const loaded = await loadCurrentCycleScoreboard(matchId);
    if (!loaded) {
      throw new AppError(404, `Match "${matchId}" not found`);
    }

    res.status(200).json({
      match: {
        id: loaded.match.id,
        title: loaded.match.title,
        teamA: loaded.match.team_a,
        teamB: loaded.match.team_b,
        status: loaded.match.status,
        currentCycle: Number(loaded.match.current_cycle),
        currentScriptId: loaded.match.current_script_id,
        lastSeq: Number(loaded.match.last_seq),
      },
      scoreboard: loaded.scoreboard,
      balls: loaded.balls,
    });
  });

  router.get('/matches/:id/balls', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const matchId = parseMatchIdParam(String(req.params.id));
    const { since } = sinceQuerySchema.parse(req.query);
    const pool = getPool();

    const matchRes = await pool.query<{ last_seq: number }>(
      'SELECT last_seq FROM matches WHERE id = $1',
      [matchId],
    );
    if (matchRes.rowCount === 0) {
      throw new AppError(404, `Match "${matchId}" not found`);
    }

    const latestSeq = Number(matchRes.rows[0].last_seq);
    const ballsRes = await pool.query<DbBallRow>(
      `SELECT seq, match_id, cycle, innings, over_num, delivery_in_over,
              runs_off_bat, extras_type, extras_runs, is_wicket, wicket_kind,
              dismissed_batter, striker, non_striker, bowler, script_id, ball_key,
              commentary, created_at
       FROM balls
       WHERE match_id = $1 AND seq > $2
       ORDER BY seq ASC`,
      [matchId, since],
    );

    const balls = ballsRes.rows.map(mapBallRow);
    let replayGap: {
      requestedSince: number;
      expectedNextSeq: number;
      firstAvailableSeq: number | null;
      latestSeq: number;
      missingCount: number;
    } | null = null;

    if (balls.length > 0 && balls[0].seq > since + 1) {
      replayGap = {
        requestedSince: since,
        expectedNextSeq: since + 1,
        firstAvailableSeq: balls[0].seq,
        latestSeq,
        missingCount: balls[0].seq - (since + 1),
      };
    } else if (balls.length === 0 && latestSeq > since) {
      replayGap = {
        requestedSince: since,
        expectedNextSeq: since + 1,
        firstAvailableSeq: null,
        latestSeq,
        missingCount: latestSeq - since,
      };
    }

    if (replayGap) {
      res.status(200).json({
        balls,
        replay_gap: replayGap,
      });
      return;
    }

    res.status(200).json({
      balls,
    });
  });

  router.post(
    '/matches/:id/simulate',
    requireAuth,
    requireRole('admin'),
    async (req, res) => {
      const matchId = parseMatchIdParam(String(req.params.id));
      const body = simulateBodySchema.parse(req.body ?? {});
      const result = await simulator.stepMatch(matchId, body.count, body.action);
      res.status(200).json(result);
    },
  );

  return router;
}
