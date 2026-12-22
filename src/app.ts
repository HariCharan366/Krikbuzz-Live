import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import type { LlmClient } from './ai/llm.js';
import { config } from './config.js';
import { defaultSimulator, type MatchSimulator } from './engine/simulator.js';
import { errorHandler } from './middleware/error.js';
import { createLoadShedder, type LoadShedder } from './middleware/loadShed.js';
import { createAskRouter } from './routes/ask.js';
import { authRouter } from './routes/auth.js';
import { createChatRouter } from './routes/chat.js';
import { healthRouter } from './routes/health.js';
import { createMatchesRouter } from './routes/matches.js';
import { createMetricsRouter } from './routes/metrics.js';
import { predictionsRouter } from './routes/predictions.js';
import { createReactionsRouter } from './routes/reactions.js';
import { createSummaryRouter } from './routes/summary.js';
import type { WebSocketHub } from './ws/hub.js';

export interface CreateAppOptions {
  simulator?: MatchSimulator;
  wsHub?: WebSocketHub;
  llm?: LlmClient;
  loadShedder?: LoadShedder;
}

export function createApp(optionsOrSimulator: MatchSimulator | CreateAppOptions = defaultSimulator) {
  const options: CreateAppOptions =
    'stepMatch' in optionsOrSimulator ? { simulator: optionsOrSimulator } : optionsOrSimulator;

  const simulator = options.simulator ?? defaultSimulator;
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'camera=(), geolocation=()');

    const origin = req.headers.origin;
    if (origin) {
      res.setHeader('Vary', 'Origin');
      let allowed = false;
      if (config.corsOrigins.includes('*') || config.corsOrigins.includes(origin)) {
        allowed = true;
      } else {
        try {
          const parsed = new URL(origin);
          const reqHost = req.get('host');
          if (
            (reqHost && parsed.host === reqHost) ||
            origin === 'https://krikbuzz-live-yaj1.onrender.com' ||
            (config.nodeEnv !== 'production' &&
              (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1'))
          ) {
            allowed = true;
          }
        } catch {
          allowed = false;
        }
      }

      if (allowed) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      }
    }

    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  app.use(express.json({ limit: '100kb' }));

  app.use('/api', healthRouter);
  app.use('/api', authRouter);
  app.use('/api', createMatchesRouter(simulator));
  app.use('/api', predictionsRouter);
  app.use(
    '/api',
    createMetricsRouter({
      wsHub: options.wsHub,
      llm: options.llm,
      loadShedder: options.loadShedder,
    }),
  );

  // Protect live feed first: only optional AI/secondary endpoints shed under heavy load
  if (options.loadShedder) {
    app.post('/api/matches/:id/ask', options.loadShedder.protectLiveFeedMiddleware);
    app.get('/api/matches/:id/summary', options.loadShedder.protectLiveFeedMiddleware);
    app.post('/api/matches/:id/chat', options.loadShedder.protectLiveFeedMiddleware);
    app.post('/api/matches/:id/reactions', options.loadShedder.protectLiveFeedMiddleware);
  } else {
    void createLoadShedder;
  }

  app.use('/api', createChatRouter({ wsHub: options.wsHub, llm: options.llm }));
  app.use('/api', createAskRouter({ llm: options.llm }));
  app.use('/api', createSummaryRouter({ llm: options.llm }));
  app.use('/api', createReactionsRouter({ wsHub: options.wsHub }));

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
