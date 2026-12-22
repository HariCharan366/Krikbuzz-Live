import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import type { LlmClient } from './ai/llm.js';
import { config } from './config.js';
import { defaultSimulator, type MatchSimulator } from './engine/simulator.js';
import { errorHandler } from './middleware/error.js';
import { createAskRouter } from './routes/ask.js';
import { authRouter } from './routes/auth.js';
import { createChatRouter } from './routes/chat.js';
import { healthRouter } from './routes/health.js';
import { createMatchesRouter } from './routes/matches.js';
import { predictionsRouter } from './routes/predictions.js';
import { createSummaryRouter } from './routes/summary.js';
import type { WebSocketHub } from './ws/hub.js';

export interface CreateAppOptions {
  simulator?: MatchSimulator;
  wsHub?: WebSocketHub;
  llm?: LlmClient;
}

export function createApp(optionsOrSimulator: MatchSimulator | CreateAppOptions = defaultSimulator) {
  const options: CreateAppOptions =
    'stepMatch' in optionsOrSimulator ? { simulator: optionsOrSimulator } : optionsOrSimulator;

  const simulator = options.simulator ?? defaultSimulator;
  const app = express();

  app.set('trust proxy', config.trustProxy);
  app.use(express.json({ limit: '100kb' }));

  app.use('/api', healthRouter);
  app.use('/api', authRouter);
  app.use('/api', createMatchesRouter(simulator));
  app.use('/api', predictionsRouter);
  app.use('/api', createChatRouter({ wsHub: options.wsHub, llm: options.llm }));
  app.use('/api', createAskRouter({ llm: options.llm }));
  app.use('/api', createSummaryRouter({ llm: options.llm }));

  // Ensure unknown API routes always return JSON 404 instead of SPA HTML
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API route not found' });
  });

  // Serve built Vite React frontend in production / single-service mode
  const webDistDir = path.resolve(process.cwd(), 'web', 'dist');
  const indexHtmlPath = path.join(webDistDir, 'index.html');
  if (fs.existsSync(indexHtmlPath)) {
    app.use(express.static(webDistDir));
    app.get('/{*splat}', (_req, res) => {
      res.sendFile(indexHtmlPath);
    });
  }

  app.use(errorHandler);
  return app;
}
