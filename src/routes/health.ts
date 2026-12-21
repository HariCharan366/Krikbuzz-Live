import { Router } from 'express';
import { getPool } from '../db/pool.js';

export const healthRouter = Router();

healthRouter.get('/health', async (_req, res) => {
  try {
    await getPool().query('SELECT 1');
    res.status(200).json({ status: 'ok' });
  } catch (err) {
    console.error('[health] Database probe failed:', err);
    res.status(503).json({ status: 'error', error: 'Database unavailable' });
  }
});
