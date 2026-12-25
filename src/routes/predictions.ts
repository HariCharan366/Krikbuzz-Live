import { Router } from 'express';
import { z } from 'zod';
import {
  getFanOfTheOver,
  getMatchLeaderboard,
  getUserMatchPredictions,
  placePrediction,
} from '../engine/predictions.js';
import { requireAuth } from '../middleware/auth.js';
import { parseMatchIdParam } from '../middleware/validate.js';

const createPredictionSchema = z.object({
  innings: z.union([z.literal(1), z.literal(2)]),
  over: z.number().int().min(1).max(20),
  bucket: z.enum(['0-5', '6-10', '11+']),
});

export const predictionsRouter = Router();

predictionsRouter.post('/matches/:id/predictions', requireAuth, async (req, res) => {
  const matchId = parseMatchIdParam(String(req.params.id));
  const body = createPredictionSchema.parse(req.body);
  const prediction = await placePrediction({
    userId: req.user!.id,
    matchId,
    innings: body.innings,
    over: body.over,
    bucket: body.bucket,
  });

  res.status(201).json({ prediction });
});

predictionsRouter.get('/matches/:id/predictions', requireAuth, async (req, res) => {
  const matchId = parseMatchIdParam(String(req.params.id));
  const data = await getUserMatchPredictions(matchId, req.user!.id);
  res.status(200).json(data);
});

predictionsRouter.get('/matches/:id/leaderboard', async (req, res) => {
  const matchId = parseMatchIdParam(String(req.params.id));
  const [leaderboard, fanOfTheOver] = await Promise.all([
    getMatchLeaderboard(matchId),
    getFanOfTheOver(matchId),
  ]);
  res.status(200).json({ leaderboard, fanOfTheOver });
});
