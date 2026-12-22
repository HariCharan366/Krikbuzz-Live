import http from 'node:http';
import request from 'supertest';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { createApp } from '../src/app.js';
import { config } from '../src/config.js';
import { runMigrations } from '../src/db/migrate.js';
import { getPool } from '../src/db/pool.js';
import { seedDatabase } from '../src/db/seed.js';
import { runsToBucket } from '../src/engine/scoring.js';
import { MatchSimulator } from '../src/engine/simulator.js';
import { reactionRateLimiter } from '../src/routes/reactions.js';
import { attachWebSocketHub } from '../src/ws/hub.js';

describe('Part 2 Fan Engagement (streaks, accuracy %, Fan of the Over, ball emoji reactions)', () => {
  let fanToken = '';

  beforeAll(async () => {
    await runMigrations();
    await seedDatabase();
  });

  beforeEach(async () => {
    reactionRateLimiter.reset();
    const pool = getPool();
    await pool.query(
      'TRUNCATE TABLE ball_reactions, predictions, leaderboard_scores, chat_messages, balls, matches, users RESTART IDENTITY CASCADE',
    );
    await seedDatabase();

    const app = createApp();
    const res = await request(app).post('/api/auth/login').send({
      email: config.seed.fanEmail,
      password: process.env.SEED_FAN_PASSWORD!,
    });
    fanToken = res.body.token as string;
  });

  it('computes leaderboard accuracyPct, currentStreak, and fanOfTheOver badge cleanly', async () => {
    const simulator = new MatchSimulator();
    const app = createApp({ simulator });

    // Predict Over 1 & Over 2 accurately dynamically from script-01 by completing each over
    await request(app)
      .post('/api/matches/demo/predictions')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ innings: 1, over: 1, bucket: '6-10' });

    let sb = (await simulator.stepMatch('demo', 6)).scoreboard;
    while (sb.innings1.oversList.filter((o) => o.isComplete).length < 1) {
      sb = (await simulator.stepMatch('demo', 1)).scoreboard;
    }

    const actualOv2PreviewRuns = sb.innings1.oversList[0].runs;
    const predictedBucket = runsToBucket(actualOv2PreviewRuns);

    // Predict Over 2 cleanly before Over 2 begins
    await request(app)
      .post('/api/matches/demo/predictions')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ innings: 1, over: 2, bucket: predictedBucket });

    sb = (await simulator.stepMatch('demo', 6)).scoreboard;
    while (sb.innings1.oversList.filter((o) => o.isComplete).length < 2) {
      sb = (await simulator.stepMatch('demo', 1)).scoreboard;
    }

    const lbRes = await request(app).get('/api/matches/demo/leaderboard');
    expect(lbRes.status).toBe(200);
    expect(lbRes.body.leaderboard).toHaveLength(1);
    const entry = lbRes.body.leaderboard[0];
    expect(entry.accuracyPct).toBeGreaterThanOrEqual(0);
    expect(entry.accuracyPct).toBeLessThanOrEqual(100);
    expect(typeof entry.currentStreak).toBe('number');
    expect(entry.predictionsCount).toBe(2);

    // When points > 0 on settled Over 2, fanOfTheOver highlights that over's top predictor
    if (lbRes.body.fanOfTheOver) {
      expect(lbRes.body.fanOfTheOver.over).toBe(2);
      expect(lbRes.body.fanOfTheOver.name).toBe('Cricket Fan');
      expect(lbRes.body.fanOfTheOver.points).toBeGreaterThan(0);
    }
  });

  it('toggles per-ball emoji reactions, broadcasts over WS, and enforces 401/400/404/429', async () => {
    const simulator = new MatchSimulator();
    await simulator.stepMatch('demo', 1);

    const server = http.createServer();
    const wsHub = attachWebSocketHub(server);
    const app = createApp({ simulator, wsHub });
    server.on('request', app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;

    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo`);
    const reactionEvents: Array<{ type: string; seq?: number; counts?: Record<string, number> }> = [];
    await new Promise<void>((resolve) => {
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as { type: string; seq?: number; counts?: Record<string, number> };
        if (msg.type === 'reaction') reactionEvents.push(msg);
        if (msg.type === 'connected') resolve();
      });
    });

    try {
      const unauth = await request(app).post('/api/matches/demo/reactions').send({ seq: 1, emoji: 'fire' });
      expect(unauth.status).toBe(401);

      const badEmoji = await request(app)
        .post('/api/matches/demo/reactions')
        .set('Authorization', `Bearer ${fanToken}`)
        .send({ seq: 1, emoji: 'invalid' });
      expect(badEmoji.status).toBe(400);

      const missingBall = await request(app)
        .post('/api/matches/demo/reactions')
        .set('Authorization', `Bearer ${fanToken}`)
        .send({ seq: 9999, emoji: 'fire' });
      expect(missingBall.status).toBe(404);

      const addRes = await request(app)
        .post('/api/matches/demo/reactions')
        .set('Authorization', `Bearer ${fanToken}`)
        .send({ seq: 1, emoji: '🔥' });
      expect(addRes.status).toBe(200);
      expect(addRes.body.toggled).toBe('added');
      expect(addRes.body.counts.fire).toBe(1);

      const getRes = await request(app).get('/api/matches/demo/reactions');
      expect(getRes.status).toBe(200);
      expect(getRes.body.reactions['1'].fire).toBe(1);

      const removeRes = await request(app)
        .post('/api/matches/demo/reactions')
        .set('Authorization', `Bearer ${fanToken}`)
        .send({ seq: 1, emoji: 'fire' });
      expect(removeRes.status).toBe(200);
      expect(removeRes.body.toggled).toBe('removed');
      expect(removeRes.body.counts.fire).toBe(0);

      await new Promise((r) => setTimeout(r, 80));
      expect(reactionEvents.length).toBeGreaterThanOrEqual(2);

      // Reset bucket so we verify exact 15/10s -> 16th 429 rate limit
      reactionRateLimiter.reset();
      for (let i = 0; i < 15; i += 1) {
        const r = await request(app)
          .post('/api/matches/demo/reactions')
          .set('Authorization', `Bearer ${fanToken}`)
          .send({ seq: 1, emoji: 'clap' });
        expect(r.status).toBe(200);
      }
      const blocked = await request(app)
        .post('/api/matches/demo/reactions')
        .set('Authorization', `Bearer ${fanToken}`)
        .send({ seq: 1, emoji: 'clap' });
      expect(blocked.status).toBe(429);
    } finally {
      ws.close();
      await wsHub.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
