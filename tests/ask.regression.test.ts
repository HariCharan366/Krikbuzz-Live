import crypto from 'node:crypto';
import http from 'node:http';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { LlmClient } from '../src/ai/llm.js';
import { createApp } from '../src/app.js';
import { config } from '../src/config.js';
import { runMigrations } from '../src/db/migrate.js';
import { closePool, getPool } from '../src/db/pool.js';
import { seedDatabase } from '../src/db/seed.js';
import { MatchSimulator } from '../src/engine/simulator.js';
import { loginRateLimiter } from '../src/middleware/rateLimit.js';
import { attachWebSocketHub } from '../src/ws/hub.js';

describe('Ask AI score consistency regression (53/2 vs 184/6 across cycles & restart)', () => {
  let simulator: MatchSimulator;
  let server: http.Server;
  let hub: ReturnType<typeof attachWebSocketHub>;
  let app: ReturnType<typeof createApp>;
  let fanToken: string;
  let adminToken: string;

  const mockLlm: LlmClient = {
    isConfigured: () => true,
    complete: async (req) => {
      if (req.jsonMode) {
        return { provider: 'groq', text: '{"query":"get_score","innings":1}' };
      }
      return { provider: 'groq', text: 'Incorrect score.' };
    },
  };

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
    if (simulator) await simulator.stop();
    if (hub) await hub.close();
    if (server && server.listening) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    loginRateLimiter.reset();
    const pool = getPool();
    await pool.query(
      'TRUNCATE TABLE ai_commentary_cache, predictions, leaderboard_scores, chat_messages, balls, matches, users RESTART IDENTITY CASCADE',
    );
    await seedDatabase();

    simulator = new MatchSimulator({
      matchId: 'demo',
      tickIntervalMs: 60_000,
      lockRetryMs: 500,
    });
    server = http.createServer();
    hub = attachWebSocketHub(server, { heartbeatIntervalMs: 60_000 });
    app = createApp({ simulator, wsHub: hub, llm: mockLlm });
    server.on('request', app);

    const fanRes = await request(app).post('/api/auth/login').send({
      email: config.seed.fanEmail,
      password: config.seed.fanPassword ?? process.env.SEED_FAN_PASSWORD!,
    });
    fanToken = fanRes.body.token as string;

    const adminRes = await request(app).post('/api/auth/login').send({
      email: config.seed.adminEmail,
      password: config.seed.adminPassword ?? process.env.SEED_ADMIN_PASSWORD!,
    });
    adminToken = adminRes.body.token as string;
  });

  afterAll(async () => {
    if (simulator) await simulator.stop();
    if (hub) await hub.close();
    if (server && server.listening) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await closePool();
  });

  it('always answers current cycle 53/2 (5.3 overs), never stale cycle 184/6 (17.2 overs), across cycle change & restart', async () => {
    const pool = getPool();
    let seq = 1;

    // Seed Cycle 1: Mumbai Mavericks 184/6 in 17.2 overs (104 legal balls)
    for (let o = 1; o <= 18; o += 1) {
      const deliveries = o < 18 ? 6 : 2;
      for (let d = 1; d <= deliveries; d += 1) {
        const isWicket = seq <= 6;
        const runsOffBat = seq > 6 && seq <= 50 ? 4 : seq > 50 && seq <= 58 ? 1 : 0;
        await pool.query(
          `INSERT INTO balls (
             match_id, seq, cycle, innings, over_num, delivery_in_over,
             runs_off_bat, extras_type, extras_runs, is_wicket, wicket_kind, dismissed_batter,
             striker, non_striker, bowler, script_id, ball_key
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,'none',0,$8,$9,$10,$11,$12,$13,'script-01',$14)`,
          [
            'demo',
            seq,
            1,
            1,
            o,
            d,
            runsOffBat,
            isWicket,
            isWicket ? 'caught' : null,
            isWicket ? `MM_Bat_${seq}` : null,
            isWicket ? `MM_Bat_${seq}` : 'R. Sharma',
            'I. Kishan',
            'D. Chahar',
            `1:${o}:${d}`,
          ],
        );
        seq += 1;
      }
    }

    // Roll into Cycle 2: Mumbai Mavericks 53/2 in 5.3 overs (33 legal balls)
    for (let i = 0; i < 33; i += 1) {
      const o = Math.floor(i / 6) + 1;
      const d = (i % 6) + 1;
      const isWicket = i < 2;
      const runsOffBat = !isWicket && i < 12 ? 4 : !isWicket && i < 25 ? 1 : 0;
      await pool.query(
        `INSERT INTO balls (
           match_id, seq, cycle, innings, over_num, delivery_in_over,
           runs_off_bat, extras_type, extras_runs, is_wicket, wicket_kind, dismissed_batter,
           striker, non_striker, bowler, script_id, ball_key
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,'none',0,$8,$9,$10,$11,$12,$13,'script-02',$14)`,
        [
          'demo',
          seq,
          2,
          1,
          o,
          d,
          runsOffBat,
          isWicket,
          isWicket ? 'bowled' : null,
          isWicket ? `MM_Opener_${i + 1}` : null,
          isWicket ? `MM_Opener_${i + 1}` : 'S. Yadav',
          'T. Varma',
          'M. Pathirana',
          `1:${o}:${d}`,
        ],
      );
      seq += 1;
    }

    await pool.query(
      `UPDATE matches SET current_cycle = 2, current_script_id = 'script-02', last_seq = $1 WHERE id = 'demo'`,
      [seq - 1],
    );

    const matchRes = await request(app).get('/api/matches/demo');
    expect(matchRes.status).toBe(200);
    expect(matchRes.headers['cache-control']).toContain('no-store');
    expect(matchRes.body.scoreboard.innings1.runs).toBe(53);
    expect(matchRes.body.scoreboard.innings1.wickets).toBe(2);
    expect(matchRes.body.scoreboard.innings1.overs).toBe('5.3');

    const askRes = await request(app)
      .post('/api/matches/demo/ask')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ question: 'What is the current score?' });

    expect(askRes.status).toBe(200);
    expect(askRes.headers['cache-control']).toContain('no-store');
    expect(askRes.body.answer).toContain('Mumbai Mavericks are 53/2 in 5.3 overs');
    expect(askRes.body.answer).not.toContain('184');
    expect(askRes.body.answer).not.toContain('17.2');

    // Simulate admin advancing into Cycle 3 and stepping 4 balls, then server restart
    await simulator.start();
    expect(simulator.leaderActive).toBe(true);
    const nextCycleRes = await request(app)
      .post('/api/matches/demo/simulate')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ action: 'next_cycle', count: 1 });
    expect(nextCycleRes.status).toBe(200);

    const simStepRes = await request(app)
      .post('/api/matches/demo/simulate')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ action: 'step', count: 4 });
    expect(simStepRes.status).toBe(200);

    // Restart simulator instance cleanly
    await simulator.stop();
    const restartedSimulator = new MatchSimulator({
      matchId: 'demo',
      tickIntervalMs: 60_000,
      lockRetryMs: 500,
    });
    const restartedApp = createApp({ simulator: restartedSimulator, wsHub: hub, llm: mockLlm });
    await restartedSimulator.start();
    expect(restartedSimulator.leaderActive).toBe(true);
    try {
      const matchAfter = await request(restartedApp).get('/api/matches/demo');
      expect(matchAfter.body.match.currentCycle).toBe(3);
      const sbInn1 = matchAfter.body.scoreboard.innings1;

      const askAfter = await request(restartedApp)
        .post('/api/matches/demo/ask')
        .set('Authorization', `Bearer ${fanToken}`)
        .send({ question: 'What is the current score?' });

      expect(askAfter.status).toBe(200);
      expect(askAfter.body.answer).toContain(`${sbInn1.runs}/${sbInn1.wickets}`);
      expect(askAfter.body.answer).toContain(sbInn1.overs);
      expect(askAfter.body.answer).not.toContain('53/2');
      expect(askAfter.body.answer).not.toContain('184/6');
    } finally {
      await restartedSimulator.stop();
    }
  });
});
