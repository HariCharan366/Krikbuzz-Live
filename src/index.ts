import http from 'node:http';
import { dispatchCommentaryForBall, loadBundledSeedCommentary } from './ai/commentary.js';
import { defaultLlmClient } from './ai/llm.js';
import { createApp } from './app.js';
import { config } from './config.js';
import { runMigrations } from './db/migrate.js';
import { closePool, getPool } from './db/pool.js';
import { seedDatabase } from './db/seed.js';
import { defaultSimulator } from './engine/simulator.js';
import { attachWebSocketHub } from './ws/hub.js';

async function ensureBootstrapped(): Promise<void> {
  await runMigrations();

  // Render Free Tier has no interactive shell; seed idempotently if empty on first boot
  const pool = getPool();
  const res = await pool.query<{ count: string }>('SELECT COUNT(*)::text AS count FROM users');
  if (Number(res.rows[0]?.count ?? '0') === 0) {
    await seedDatabase();
    console.log('[boot] Seeded initial admin, fan, and demo match');
  } else {
    await pool.query(
      `INSERT INTO matches (id, title, team_a, team_b, status, current_cycle, current_script_id, last_seq)
       VALUES ('demo', 'Mumbai Mavericks vs Chennai Chargers', 'Mumbai Mavericks', 'Chennai Chargers', 'live', 1, 'script-01', 0)
       ON CONFLICT (id) DO NOTHING`,
    );
  }

  await loadBundledSeedCommentary().catch((err) => {
    console.warn('[boot] Optional seed commentary load skipped:', err);
  });
}

async function main(): Promise<void> {
  await ensureBootstrapped();

  const server = http.createServer();
  const wsHub = attachWebSocketHub(server);
  const app = createApp({ simulator: defaultSimulator, wsHub, llm: defaultLlmClient });
  server.on('request', app);

  defaultSimulator.onBallPersisted((ball, _scoreboard, leaderboardUpdated) => {
    // 1. Broadcast ball immediately; never block on AI commentary
    wsHub.broadcastBall(ball);
    if (leaderboardUpdated) {
      wsHub.broadcastToMatch(ball.matchId, { type: 'leaderboard', matchId: ball.matchId });
    }
    // 2. Dispatch commentary asynchronously keyed by seq
    void dispatchCommentaryForBall(ball, wsHub, defaultLlmClient).catch((err) => {
      console.warn('[commentary] Async dispatch error:', err);
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(config.port, () => {
      console.log(`[server] Listening on port ${config.port} (${config.nodeEnv})`);
      resolve();
    });
  });

  await defaultSimulator.start();

  let shuttingDown = false;
  async function shutdown(signal: string): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[server] ${signal} received, shutting down cleanly...`);

    await defaultSimulator.stop();
    await wsHub.close();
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
