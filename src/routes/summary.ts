import { Router } from 'express';
import type { LlmClient } from '../ai/llm.js';
import { buildMatchSummaries } from '../ai/summary.js';
import { computeMatchInsights } from '../engine/insights.js';
import { loadCurrentCycleScoreboard } from '../engine/simulator.js';
import { AppError } from '../middleware/error.js';
import { parseMatchIdParam } from '../middleware/validate.js';

export interface SummaryRouterOptions {
  llm?: LlmClient;
}

export function createSummaryRouter(options: SummaryRouterOptions = {}): Router {
  const router = Router();

  router.get('/matches/:id/summary', async (req, res, next) => {
    try {
      const matchId = parseMatchIdParam(String(req.params.id));
      const loaded = await loadCurrentCycleScoreboard(matchId);
      if (!loaded) {
        throw new AppError(404, `Match "${matchId}" not found`);
      }

      const summaries = await buildMatchSummaries(loaded.scoreboard, options.llm);
      res.json({
        matchId: loaded.match.id,
        cycle: Number(loaded.match.current_cycle),
        summaries,
      });
    } catch (err) {
      next(err);
    }
  });

  router.get('/matches/:id/insights', async (req, res, next) => {
    try {
      const matchId = parseMatchIdParam(String(req.params.id));
      const loaded = await loadCurrentCycleScoreboard(matchId);
      if (!loaded) {
        throw new AppError(404, `Match "${matchId}" not found`);
      }

      const insights = computeMatchInsights(loaded.scoreboard, loaded.balls);
      const summaries = await buildMatchSummaries(loaded.scoreboard, options.llm);
      res.json({
        matchId: loaded.match.id,
        cycle: Number(loaded.match.current_cycle),
        insights,
        summaries,
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
