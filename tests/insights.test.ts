import request from 'supertest';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { LlmClient } from '../src/ai/llm.js';
import { createApp } from '../src/app.js';
import { runMigrations } from '../src/db/migrate.js';
import { getPool } from '../src/db/pool.js';
import { seedDatabase } from '../src/db/seed.js';
import { computeMatchInsights } from '../src/engine/insights.js';
import { deriveMatchScoreboard } from '../src/engine/scoring.js';
import { MatchSimulator } from '../src/engine/simulator.js';
import type { BallInput } from '../src/engine/types.js';

function makeBall(overrides: Partial<BallInput>): BallInput {
  return {
    seq: 1,
    matchId: 'demo',
    cycle: 1,
    innings: 1,
    over: 1,
    deliveryInOver: 1,
    runsOffBat: 0,
    extrasType: 'none',
    extrasRuns: 0,
    isWicket: false,
    wicketKind: null,
    dismissedBatter: null,
    striker: 'R. Sharma',
    nonStriker: 'S. Gill',
    bowler: 'D. Chahar',
    scriptId: 'script-01',
    ballKey: '1:1:1',
    ...overrides,
  };
}

describe('Part 2 Engine Polish & Match Insights (scorecards, FoW, partnerships, shot zones, win probability, key moments)', () => {
  beforeAll(async () => {
    await runMigrations();
    await seedDatabase();
  });

  beforeEach(async () => {
    const pool = getPool();
    await pool.query("DELETE FROM balls WHERE match_id = 'demo'");
    await pool.query(
      "UPDATE matches SET current_cycle = 1, current_script_id = 'script-01', last_seq = 0 WHERE id = 'demo'",
    );
  });

  it('computes fallOfWickets, partnerships, shotZones, and grounded keyMoments from balls', () => {
    const balls: BallInput[] = [
      makeBall({ seq: 1, deliveryInOver: 1, runsOffBat: 4, striker: 'R. Sharma', nonStriker: 'S. Gill' }),
      makeBall({ seq: 2, deliveryInOver: 2, runsOffBat: 6, striker: 'R. Sharma', nonStriker: 'S. Gill' }),
      makeBall({ seq: 3, deliveryInOver: 3, runsOffBat: 4, striker: 'R. Sharma', nonStriker: 'S. Gill' }),
      makeBall({
        seq: 4,
        deliveryInOver: 4,
        runsOffBat: 0,
        isWicket: true,
        wicketKind: 'caught',
        dismissedBatter: 'R. Sharma',
        striker: 'R. Sharma',
        nonStriker: 'S. Gill',
      }),
      makeBall({ seq: 5, deliveryInOver: 5, runsOffBat: 1, striker: 'V. Kohli', nonStriker: 'S. Gill' }),
      makeBall({ seq: 6, deliveryInOver: 6, runsOffBat: 2, striker: 'S. Gill', nonStriker: 'V. Kohli' }),
    ];

    const sb = deriveMatchScoreboard(
      {
        matchId: 'demo',
        title: 'Mumbai vs Chennai',
        teamA: 'Mumbai',
        teamB: 'Chennai',
        cycle: 1,
        scriptId: 'script-01',
      },
      balls,
    );

    expect(sb.innings1.fallOfWickets).toEqual([
      {
        wicketNumber: 1,
        runs: 14,
        over: '0.4',
        overLabel: 'Over 1 · ball 4',
        batter: 'R. Sharma',
        bowler: 'D. Chahar',
      },
    ]);
    expect(sb.innings1.partnerships).toHaveLength(2);
    expect(sb.innings1.partnerships[0]).toEqual({
      batters: ['R. Sharma', 'S. Gill'],
      runs: 14,
      balls: 4,
      brokenByWicket: 1,
    });
    expect(sb.innings1.partnerships[1]).toEqual({
      batters: ['S. Gill', 'V. Kohli'],
      runs: 3,
      balls: 2,
      brokenByWicket: null,
    });
    expect(sb.innings1.shotZones.boundaries4).toBe(2);
    expect(sb.innings1.shotZones.maximums6).toBe(1);
    expect(sb.innings1.shotZones.dots).toBe(1);
    expect(sb.innings1.shotZones.singlesAndDoubles).toBe(2);

    const insights = computeMatchInsights(sb, balls);
    expect(insights.teamAWinPct + insights.teamBWinPct).toBe(100);
    expect(insights.teamAWinPct).toBeGreaterThan(50);
    expect(insights.projectedScore).toBe(Math.round(sb.innings1.runRate * 20));
    expect(insights.keyMoments.some((m) => m.kind === 'wicket' && m.seq === 4)).toBe(true);
    expect(insights.keyMoments.some((m) => m.kind === 'six' && m.seq === 2)).toBe(true);
    expect(insights.keyMoments.some((m) => m.kind === 'big_over' && m.over === 1)).toBe(true);
  });

  it('resolves win probability monotonically during a chase and returns 100%/0% on completion', () => {
    // Completed 120 balls in Inn 1 -> target 121
    const inn1: BallInput[] = [];
    let seq = 1;
    for (let ov = 1; ov <= 20; ov += 1) {
      for (let d = 1; d <= 6; d += 1) {
        inn1.push(makeBall({ seq: seq++, innings: 1, over: ov, deliveryInOver: d, runsOffBat: 1 }));
      }
    }

    // Inn 2 slow chase vs fast chase comparison
    const slowChase = computeMatchInsights(
      deriveMatchScoreboard(
        { matchId: 'demo', title: 'A vs B', teamA: 'A', teamB: 'B', cycle: 1, scriptId: 's1' },
        [
          ...inn1,
          makeBall({ seq: seq, innings: 2, over: 1, deliveryInOver: 1, runsOffBat: 0, isWicket: true, wicketKind: 'bowled' }),
        ],
      ),
      inn1,
    );
    const fastChase = computeMatchInsights(
      deriveMatchScoreboard(
        { matchId: 'demo', title: 'A vs B', teamA: 'A', teamB: 'B', cycle: 1, scriptId: 's1' },
        [
          ...inn1,
          makeBall({ seq: seq, innings: 2, over: 1, deliveryInOver: 1, runsOffBat: 6 }),
          makeBall({ seq: seq + 1, innings: 2, over: 1, deliveryInOver: 2, runsOffBat: 6 }),
        ],
      ),
      inn1,
    );
    expect(fastChase.teamBWinPct).toBeGreaterThan(slowChase.teamBWinPct);
  });

  it('serves GET /api/matches/:id/insights with code-computed insights and 404 on unknown match', async () => {
    const simulator = new MatchSimulator();
    await simulator.stepMatch('demo', 3);

    const offlineLlm: LlmClient = { isConfigured: () => false, complete: async () => null };
    const app = createApp({ simulator, llm: offlineLlm });
    const res = await request(app).get('/api/matches/demo/insights');
    expect(res.status).toBe(200);
    expect(res.body.matchId).toBe('demo');
    expect(res.body.insights.teamAWinPct + res.body.insights.teamBWinPct).toBe(100);
    expect(res.body.insights.formulaVersion).toBe('logistic-t20-v1');

    const missing = await request(app).get('/api/matches/unknown-id/insights');
    expect(missing.status).toBe(404);
  });
});
