import crypto from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { config } from '../src/config.js';
import { runMigrations } from '../src/db/migrate.js';
import { closePool, getPool } from '../src/db/pool.js';
import { seedDatabase } from '../src/db/seed.js';
import { calculateBucketPoints, settleCompletedOvers } from '../src/engine/predictions.js';
import { MatchSimulator } from '../src/engine/simulator.js';
import { loginRateLimiter } from '../src/middleware/rateLimit.js';

describe('Phase 4 predictions, transactional over lock, scoring, and leaderboard', () => {
  const simulator = new MatchSimulator({
    matchId: 'demo',
    tickIntervalMs: 60_000,
    lockRetryMs: 500,
  });
  const app = createApp(simulator);

  let fanToken: string;
  let fan2Token: string;

  beforeAll(async () => {
    if (!process.env.JWT_SECRET) {
      process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');
    }
    if (!process.env.SEED_ADMIN_PASSWORD) {
      process.env.SEED_ADMIN_PASSWORD = `Adm_${crypto.randomBytes(12).toString('hex')}`;
    }
    if (!process.env.SEED_FAN_PASSWORD) {
      process.env.SEED_FAN_PASSWORD = `Fan_${crypto.randomBytes(12).toString('hex')}`;
    }

    await runMigrations();
  });

  beforeEach(async () => {
    await simulator.stop();
    loginRateLimiter.reset();
    const pool = getPool();
    await pool.query(
      'TRUNCATE TABLE predictions, leaderboard_scores, chat_messages, balls, matches, users RESTART IDENTITY CASCADE',
    );
    await seedDatabase();

    const fanPassword = config.seed.fanPassword ?? process.env.SEED_FAN_PASSWORD!;
    const fanRes = await request(app).post('/api/auth/login').send({
      email: config.seed.fanEmail,
      password: fanPassword,
    });
    expect(fanRes.status).toBe(200);
    fanToken = fanRes.body.token;

    const fan2Res = await request(app).post('/api/auth/signup').send({
      email: 'fan2@example.com',
      password: 'Password123!',
      name: 'Fan Two',
    });
    expect(fan2Res.status).toBe(201);
    fan2Token = fan2Res.body.token;
  });

  afterAll(async () => {
    await simulator.stop();
    await closePool();
  });

  it('scores 10 for exact bucket, 3 for adjacent bucket, and 0 for opposite extreme', () => {
    expect(calculateBucketPoints('0-5', 4)).toEqual({ points: 10, actualBucket: '0-5' });
    expect(calculateBucketPoints('6-10', 4)).toEqual({ points: 3, actualBucket: '0-5' });
    expect(calculateBucketPoints('11+', 4)).toEqual({ points: 0, actualBucket: '0-5' });

    expect(calculateBucketPoints('6-10', 8)).toEqual({ points: 10, actualBucket: '6-10' });
    expect(calculateBucketPoints('0-5', 8)).toEqual({ points: 3, actualBucket: '6-10' });
    expect(calculateBucketPoints('11+', 8)).toEqual({ points: 3, actualBucket: '6-10' });

    expect(calculateBucketPoints('11+', 15)).toEqual({ points: 10, actualBucket: '11+' });
    expect(calculateBucketPoints('6-10', 15)).toEqual({ points: 3, actualBucket: '11+' });
    expect(calculateBucketPoints('0-5', 15)).toEqual({ points: 0, actualBucket: '11+' });
  });

  it('enforces 401/400, locks over on 1st delivery (409), blocks duplicates (409), and settles leaderboard idempotently', async () => {
    const unauth = await request(app)
      .post('/api/matches/demo/predictions')
      .send({ innings: 1, over: 1, bucket: '6-10' });
    expect(unauth.status).toBe(401);

    const badBucket = await request(app)
      .post('/api/matches/demo/predictions')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ innings: 1, over: 1, bucket: '12-20' });
    expect(badBucket.status).toBe(400);

    // Before Over 1 starts, Over 1 is open
    const pred1 = await request(app)
      .post('/api/matches/demo/predictions')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ innings: 1, over: 1, bucket: '0-5' });
    expect(pred1.status).toBe(201);

    // Duplicate prediction for same user/match/cycle/innings/over -> 409
    const dup = await request(app)
      .post('/api/matches/demo/predictions')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ innings: 1, over: 1, bucket: '6-10' });
    expect(dup.status).toBe(409);

    // Bowl 1st delivery of Over 1 -> Over 1 immediately locks!
    await simulator.stepMatch('demo', 1, 'step');

    const lockedTry = await request(app)
      .post('/api/matches/demo/predictions')
      .set('Authorization', `Bearer ${fan2Token}`)
      .send({ innings: 1, over: 1, bucket: '6-10' });
    expect(lockedTry.status).toBe(409);

    // Users cannot modify existing predictions before or after locking (PUT denied + duplicate POST 409)
    const modifyLocked = await request(app)
      .post('/api/matches/demo/predictions')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ innings: 1, over: 1, bucket: '11+' });
    expect(modifyLocked.status).toBe(409);

    const putAttempt = await request(app)
      .put('/api/matches/demo/predictions')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ innings: 1, over: 1, bucket: '11+' });
    expect(putAttempt.status).toBe(404);

    // Over 2 is now open; both fans predict Over 2 before Over 2 starts
    const fan1Ov2 = await request(app)
      .post('/api/matches/demo/predictions')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ innings: 1, over: 2, bucket: '6-10' });
    expect(fan1Ov2.status).toBe(201);

    const fan2Ov2 = await request(app)
      .post('/api/matches/demo/predictions')
      .set('Authorization', `Bearer ${fan2Token}`)
      .send({ innings: 1, over: 2, bucket: '11+' });
    expect(fan2Ov2.status).toBe(201);

    // Step 11 balls to finish Over 1 and most/all of Over 2, then finish Over 2 if extras occurred
    const eventOrder: string[] = [];
    const unsubBall = simulator.onBallPersisted(() => {
      eventOrder.push('ball');
    });
    const unsubLb = simulator.onLeaderboardUpdated(() => {
      eventOrder.push('leaderboard');
    });

    let latestScoreboard = (await simulator.stepMatch('demo', 11, 'step')).scoreboard;
    while (latestScoreboard.innings1.oversList.filter((o) => o.isComplete).length < 2) {
      latestScoreboard = (await simulator.stepMatch('demo', 1, 'step')).scoreboard;
    }
    unsubBall();
    unsubLb();

    // Persisted ball notifications must precede leaderboard settlement notifications
    expect(eventOrder[0]).toBe('ball');
    expect(eventOrder).toContain('leaderboard');
    expect(eventOrder.indexOf('ball')).toBeLessThan(eventOrder.indexOf('leaderboard'));

    // Calling settleCompletedOvers repeatedly must be idempotent (zero double-counting)
    const secondSettle = await settleCompletedOvers('demo', latestScoreboard);
    expect(secondSettle).toBe(false);

    const ov1Runs = latestScoreboard.innings1.oversList[0].runs;
    const ov2Runs = latestScoreboard.innings1.oversList[1].runs;
    const expectedFan1 =
      calculateBucketPoints('0-5', ov1Runs).points +
      calculateBucketPoints('6-10', ov2Runs).points;
    const expectedFan2 = calculateBucketPoints('11+', ov2Runs).points;

    const lbRes = await request(app).get('/api/matches/demo/leaderboard');
    expect(lbRes.status).toBe(200);
    const byName = new Map<string, number>(
      lbRes.body.leaderboard.map((e: { name: string; totalPoints: number }) => [
        e.name,
        e.totalPoints,
      ]),
    );
    expect(byName.get('Cricket Fan')).toBe(expectedFan1);
    expect(byName.get('Fan Two')).toBe(expectedFan2);
  });
});
