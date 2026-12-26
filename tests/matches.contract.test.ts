import crypto from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { config } from '../src/config.js';
import { runMigrations } from '../src/db/migrate.js';
import { closePool, getPool } from '../src/db/pool.js';
import { seedDatabase } from '../src/db/seed.js';
import {
  DEMO_RETENTION_HOURS,
  MatchSimulator,
  pruneDemoBallsOlderThan,
  resolveDemoRetentionHours,
  resolveNextDeliveryIndex,
} from '../src/engine/simulator.js';
import { loginRateLimiter } from '../src/middleware/rateLimit.js';

describe('Phase 2 Postgres contract tests (matches, balls, simulate, advisory lock, 6h pruning)', () => {
  const simulator = new MatchSimulator({
    matchId: 'demo',
    tickIntervalMs: 60_000,
    lockRetryMs: 500,
  });
  const app = createApp(simulator);

  let adminToken: string;
  let fanToken: string;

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

    const adminPassword = config.seed.adminPassword ?? process.env.SEED_ADMIN_PASSWORD!;
    const fanPassword = config.seed.fanPassword ?? process.env.SEED_FAN_PASSWORD!;

    const adminRes = await request(app).post('/api/auth/login').send({
      email: config.seed.adminEmail,
      password: adminPassword,
    });
    expect(adminRes.status).toBe(200);
    adminToken = adminRes.body.token;

    const fanRes = await request(app).post('/api/auth/login').send({
      email: config.seed.fanEmail,
      password: fanPassword,
    });
    expect(fanRes.status).toBe(200);
    fanToken = fanRes.body.token;
  });

  afterAll(async () => {
    await simulator.stop();
    await closePool();
  });

  it('lists matches, enforces admin RBAC & 400 validation on /simulate, and serves /balls?since=', async () => {
    const listRes = await request(app).get('/api/matches');
    expect(listRes.status).toBe(200);
    expect(listRes.body.matches).toHaveLength(1);
    expect(listRes.body.matches[0].id).toBe('demo');

    const unauthSim = await request(app).post('/api/matches/demo/simulate').send({});
    expect(unauthSim.status).toBe(401);

    const fanSim = await request(app)
      .post('/api/matches/demo/simulate')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({});
    expect(fanSim.status).toBe(403);

    // "pause" is removed and rejected with 400
    const badAction = await request(app)
      .post('/api/matches/demo/simulate')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ action: 'pause' });
    expect(badAction.status).toBe(400);

    const sim1 = await request(app)
      .post('/api/matches/demo/simulate')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ count: 3 });
    expect(sim1.status).toBe(200);
    expect(sim1.body.balls).toHaveLength(3);
    expect(sim1.body.balls.map((b: { seq: number }) => b.seq)).toEqual([1, 2, 3]);

    // Roll to next cycle; seq continues strictly increasing (4)
    const simNext = await request(app)
      .post('/api/matches/demo/simulate')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ action: 'next_cycle', count: 1 });
    expect(simNext.status).toBe(200);
    expect(simNext.body.balls[0].seq).toBe(4);
    expect(simNext.body.balls[0].cycle).toBe(2);

    const badSince = await request(app).get('/api/matches/demo/balls?since=-1');
    expect(badSince.status).toBe(400);

    const ballsRes = await request(app).get('/api/matches/demo/balls?since=2');
    expect(ballsRes.status).toBe(200);
    expect(Object.keys(ballsRes.body)).toEqual(['balls']);
    expect(ballsRes.body.balls.map((b: { seq: number }) => b.seq)).toEqual([3, 4]);

    const missingMatch = await request(app).get('/api/matches/nonexistent/balls');
    expect(missingMatch.status).toBe(404);
  });

  it('defaults DEMO_RETENTION_HOURS to 6, preserves current cycle even >24h old, and signals replay_gap extra field when since is older than retained', async () => {
    expect(DEMO_RETENTION_HOURS).toBe(6);
    expect(resolveDemoRetentionHours(undefined)).toBe(6);
    expect(resolveDemoRetentionHours('')).toBe(6);
    expect(resolveDemoRetentionHours('0')).toBe(0);
    expect(resolveDemoRetentionHours('12')).toBe(12);

    const stepped = await simulator.stepMatch('demo', 3, 'step'); // cycle 1, seq 1..3
    expect(stepped.balls.map((b) => b.seq)).toEqual([1, 2, 3]);

    const cyc2 = await simulator.stepMatch('demo', 2, 'next_cycle'); // cycle 2, seq 4..5
    expect(cyc2.balls.every((b) => b.cycle === 2)).toBe(true);

    const pool = getPool();
    // Even if current cycle rows appear > 30h old, preserveCurrentCycle keeps them unconditionally
    await pool.query(
      `UPDATE balls SET created_at = NOW() - INTERVAL '30 hours' WHERE match_id = 'demo'`,
    );
    const pruned = await pruneDemoBallsOlderThan(6, 'demo', { preserveCurrentCycle: true });
    expect(pruned).toBe(3);

    // Since=0 and since=1 are now older than retained (first retained seq=4)
    const sinceZeroRes = await request(app).get('/api/matches/demo/balls?since=0');
    expect(sinceZeroRes.status).toBe(200);
    expect(sinceZeroRes.body.balls.map((b: { seq: number }) => b.seq)).toEqual([4, 5]);
    expect(sinceZeroRes.body.replay_gap).toMatchObject({
      requestedSince: 0,
      expectedNextSeq: 1,
      firstAvailableSeq: 4,
      latestSeq: 5,
      missingCount: 3,
    });

    // Since=3 is exact continuation -> keeps strict {"balls":[...]} shape with no replay_gap key
    const continuousRes = await request(app).get('/api/matches/demo/balls?since=3');
    expect(continuousRes.status).toBe(200);
    expect(Object.keys(continuousRes.body)).toEqual(['balls']);
    expect(continuousRes.body.balls.map((b: { seq: number }) => b.seq)).toEqual([4, 5]);
  });

  it('allows only one simulator leader via dedicated advisory lock and keeps seq monotonic after 6h pruning', async () => {
    const simA = new MatchSimulator({ matchId: 'demo', tickIntervalMs: 60_000, lockRetryMs: 100 });
    const simB = new MatchSimulator({ matchId: 'demo', tickIntervalMs: 60_000, lockRetryMs: 100 });

    try {
      await simA.start();
      await simB.start();

      expect(simA.leaderActive).toBe(true);
      expect(simB.leaderActive).toBe(false);

      const stepped = await simA.stepMatch('demo', 2, 'step');
      expect(stepped.balls.map((b) => b.seq)).toEqual([1, 2]);

      // Backdate ball seq 1 to 7 hours ago and prune (> 6 hours)
      const pool = getPool();
      await pool.query(
        `UPDATE balls SET created_at = NOW() - INTERVAL '7 hours' WHERE match_id = 'demo' AND seq = 1`,
      );
      const deleted = await pruneDemoBallsOlderThan(6, 'demo');
      expect(deleted).toBe(1);

      // Step again; seq continues at 3 WITHOUT rewinding back to ballKey 1:1:2
      await simA.stop();
      const deadline = Date.now() + 5000;
      while (!simB.leaderActive && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(simB.leaderActive).toBe(true);

      const resumed = await simB.stepMatch('demo', 1, 'step');
      expect(resumed.balls[0].seq).toBe(3);
      expect(resumed.balls[0].ballKey).toBe('1:1:3');

      // Backdate completed cycle 1 balls (> 6h) and start cycle 2; preserveCurrentCycle prunes cycle 1 only
      const cyc2 = await simB.stepMatch('demo', 2, 'next_cycle');
      expect(cyc2.balls.every((b) => b.cycle === 2)).toBe(true);
      await pool.query(
        `UPDATE balls SET created_at = NOW() - INTERVAL '7 hours' WHERE match_id = 'demo'`,
      );
      const preservedDeleted = await pruneDemoBallsOlderThan(6, 'demo', {
        preserveCurrentCycle: true,
      });
      // Only cycle 1 balls (seq 2 and 3) should be deleted; cycle 2 remains intact
      expect(preservedDeleted).toBe(2);
      const remainingRes = await pool.query<{ seq: number; cycle: number }>(
        `SELECT seq, cycle FROM balls WHERE match_id = 'demo' ORDER BY seq ASC`,
      );
      expect(remainingRes.rows.every((r) => Number(r.cycle) === 2)).toBe(true);
      expect(remainingRes.rows.length).toBe(2);
    } finally {
      await simA.stop();
      await simB.stop();
    }
  });

  it('resolveNextDeliveryIndex never rewinds after head pruning and flags duplicate ballKey history', () => {
    const deliveries = [
      { ballKey: '1:1:1' },
      { ballKey: '1:1:2' },
      { ballKey: '1:1:3' },
      { ballKey: '1:1:4' },
    ];
    expect(resolveNextDeliveryIndex(deliveries, [])).toEqual({ nextIndex: 0, corrupted: false });
    // Even if 1:1:1 was pruned leaving only [1:1:2, 1:1:3], resume at index 3 (1:1:4)
    expect(
      resolveNextDeliveryIndex(deliveries, [{ ballKey: '1:1:2' }, { ballKey: '1:1:3' }]),
    ).toEqual({ nextIndex: 3, corrupted: false });
    // Duplicate ballKeys flag corrupted cycle so simulator cleanly advances cycle
    expect(
      resolveNextDeliveryIndex(deliveries, [{ ballKey: '1:1:2' }, { ballKey: '1:1:2' }]),
    ).toEqual({ nextIndex: 2, corrupted: true });
  });

  it('uses a single Postgres CTE round trip per steady-state ball and recovers cleanly if DB resets', async () => {
    const sim = new MatchSimulator({
      matchId: 'demo',
      tickIntervalMs: 60_000,
      lockRetryMs: 100,
      pruneIntervalMs: 600_000,
    });
    const pool = getPool();

    try {
      await sim.start();
      // Step 1 ensures leader cache is warmed
      const first = await sim.stepMatch('demo', 1, 'step');
      expect(first.balls[0].seq).toBe(1);

      // Spy on steady-state hot path (assert strictly 1 CTE query executes before broadcast)
      const querySpy = vi.spyOn(pool, 'query');
      let queriesAtBroadcast = -1;
      const unsub = sim.onBallPersisted(() => {
        queriesAtBroadcast = querySpy.mock.calls.length;
      });

      const second = await sim.stepMatch('demo', 1, 'step');
      unsub();
      expect(second.balls[0].seq).toBe(2);
      expect(queriesAtBroadcast).toBe(1);
      expect(String(querySpy.mock.calls[0]?.[0])).toContain('WITH updated_match AS');

      querySpy.mockRestore();

      // Simulate external DB TRUNCATE + reseed without restarting simulator -> auto-recovers
      await pool.query(
        'TRUNCATE TABLE predictions, leaderboard_scores, chat_messages, balls, matches, users RESTART IDENTITY CASCADE',
      );
      await seedDatabase();
      const recovered = await sim.stepMatch('demo', 1, 'step');
      expect(recovered.balls[0].seq).toBe(1);
    } finally {
      vi.restoreAllMocks();
      await sim.stop();
    }
  });
});
