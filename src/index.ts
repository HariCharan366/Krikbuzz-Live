import http from 'node:http';
import { dispatchCommentaryForBall, loadBundledSeedCommentary } from './ai/commentary.js';
import { defaultLlmClient } from './ai/llm.js';
import { computeInningsSummaryFacts, generateInningsSummary } from './ai/summary.js';
import { createApp } from './app.js';
import { config } from './config.js';
import { runMigrations } from './db/migrate.js';
import { closePool, getPool, withDbRetry } from './db/pool.js';
import { seedDatabase } from './db/seed.js';
import { defaultSimulator } from './engine/simulator.js';
import { logger } from './lib/logger.js';
import { createLoadShedder } from './middleware/loadShed.js';
import { attachWebSocketHub } from './ws/hub.js';
import {
  createLocalBroadcastBus,
  createRedisBroadcastBus,
  type MatchBroadcastBus,
} from './ws/pubsub.js';

async function ensureBootstrapped(): Promise<void> {
  await withDbRetry(async () => {
    await runMigrations();

    // Render Free Tier has no interactive shell; seed idempotently if empty on first boot
    const pool = getPool();
    const res = await pool.query<{ count: string }>('SELECT COUNT(*)::text AS count FROM users');
    if (Number(res.rows[0]?.count ?? '0') === 0) {
      await seedDatabase();
      logger.info('boot', 'Seeded initial admin, fan, and demo match');
    } else {
      await pool.query(
        `INSERT INTO matches (id, title, team_a, team_b, status, current_cycle, current_script_id, last_seq)
         VALUES ('demo', 'Mumbai Mavericks vs Chennai Chargers', 'Mumbai Mavericks', 'Chennai Chargers', 'live', 1, 'script-01', 0)
         ON CONFLICT (id) DO NOTHING`,
      );
    }
  });

  await loadBundledSeedCommentary().catch((err) => {
    logger.warn('boot', 'Optional seed commentary load skipped', {
      error: err instanceof Error ? err.message : String(err),
    });
  });
}

async function main(): Promise<void> {
  await ensureBootstrapped();

  let broadcastBus: MatchBroadcastBus = createLocalBroadcastBus();
  if (config.redisUrl) {
    try {
      broadcastBus = await createRedisBroadcastBus(config.redisUrl);
      logger.info('redis', 'Pub/sub broadcast bus connected');
    } catch (err) {
      logger.warn('redis', 'Failed to connect to REDIS_URL, falling back to local bus', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const loadShedder = createLoadShedder();
  const server = http.createServer();
  const wsHub = attachWebSocketHub(server, { broadcastBus });
  const app = createApp({
    simulator: defaultSimulator,
    wsHub,
    llm: defaultLlmClient,
    loadShedder,
    rateStore: broadcastBus,
  });
  server.on('request', app);

  defaultSimulator.onBallPersisted((ball, scoreboard) => {
    // 1. Broadcast ball immediately; never block on AI commentary or prediction settlement
    wsHub.broadcastBall(ball);
    // 2. Dispatch commentary asynchronously keyed by seq
    void dispatchCommentaryForBall(ball, wsHub, defaultLlmClient).catch((err) => {
      console.warn('[commentary] Async dispatch error:', err);
    });
    // 3. Dispatch grounded 3-highlight innings summary when an innings completes
    if (
      (ball.innings === 1 && scoreboard.innings1.isComplete) ||
      (ball.innings === 2 && scoreboard.innings2?.isComplete)
    ) {
      const facts = computeInningsSummaryFacts(scoreboard, ball.innings);
      if (facts) {
        void generateInningsSummary(ball.matchId, ball.cycle, facts, defaultLlmClient)
          .then((summary) => {
            wsHub.broadcastToMatch(ball.matchId, { type: 'innings_summary', summary });
          })
          .catch((err) => {
            console.warn('[summary] Async innings summary error:', err);
          });
      }
    }
  });

  defaultSimulator.onLeaderboardUpdated((matchId) => {
    wsHub.broadcastToMatch(matchId, { type: 'leaderboard', matchId });
  });

  await new Promise<void>((resolve) => {
    server.listen(config.port, () => {
      logger.info('server', `Listening on port ${config.port} (${config.nodeEnv})`);
      resolve();
    });
  });

  await defaultSimulator.start();

  let shuttingDown = false;
  async function shutdown(signal: string): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('server', `${signal} received, shutting down cleanly...`);

    loadShedder.close();
    await defaultSimulator.stop();
    await wsHub.close();
    await broadcastBus.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await closePool();
    process.exit(0);
  }

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch(async (err) => {
  console.error('[boot] Fatal startup error:', err);
  await closePool();
  process.exit(1);
});
