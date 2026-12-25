import { Router } from 'express';
import { z } from 'zod';
import { answerMatchQuestion } from '../ai/ask.js';
import { defaultLlmClient, type LlmClient } from '../ai/llm.js';
import { loadCurrentCycleScoreboard } from '../engine/simulator.js';
import { requireAuth } from '../middleware/auth.js';
import { AppError } from '../middleware/error.js';
import { parseMatchIdParam } from '../middleware/validate.js';

const askBodySchema = z.object({
  question: z.string().trim().min(1, 'Question cannot be empty').max(300, 'Question too long'),
});

export function createAskRouter(options?: { llm?: LlmClient }) {
  const router = Router();
  const llm = options?.llm ?? defaultLlmClient;

  router.post('/matches/:id/ask', requireAuth, async (req, res) => {
    const matchId = parseMatchIdParam(String(req.params.id));
    const { question } = askBodySchema.parse(req.body);

    const loaded = await loadCurrentCycleScoreboard(matchId);
    if (!loaded) {
      throw new AppError(404, `Match "${matchId}" not found`);
    }

    res.setHeader('Cache-Control', 'no-store');
    const result = await answerMatchQuestion(question, loaded.scoreboard, llm, {
      deterministicStats: true,
    });
    res.status(200).json({ answer: result.answer });
  });

  return router;
}
