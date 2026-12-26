import request from 'supertest';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { LlmClient } from '../src/ai/llm.js';
import {
  buildTemplateInningsSummary,
  clearSummaryCache,
  computeInningsSummaryFacts,
  generateInningsSummary,
} from '../src/ai/summary.js';
import { createApp } from '../src/app.js';
import { runMigrations } from '../src/db/migrate.js';
import { getPool } from '../src/db/pool.js';
import { seedDatabase } from '../src/db/seed.js';
import { deriveMatchScoreboard, toBallRecord } from '../src/engine/scoring.js';
import { MatchSimulator } from '../src/engine/simulator.js';
import type { BallRecord } from '../src/engine/types.js';

function makeCompletedInnings1Balls(): BallRecord[] {
  const balls: BallRecord[] = [];
  let seq = 1;
  // Create 20 overs * 6 legal balls = 120 balls, all-out or 20 overs complete
  for (let over = 1; over <= 20; over += 1) {
    for (let d = 1; d <= 6; d += 1) {
      const isHighlightOver = over === 5;
      const runsOffBat = isHighlightOver ? 2 : over === 1 && d === 1 ? 6 : 1;
      const isWicket = over === 2 && d === 6;
      balls.push(
        toBallRecord({
          seq: seq++,
          matchId: 'demo',
          cycle: 1,
          innings: 1,
          over,
          deliveryInOver: d,
          runsOffBat: isWicket ? 0 : runsOffBat,
          extrasType: 'none',
          extrasRuns: 0,
          isWicket,
          wicketKind: isWicket ? 'bowled' : null,
          dismissedBatter: isWicket ? 'R. Sharma' : null,
          striker: isWicket || over > 2 ? 'V. Kohli' : 'R. Sharma',
          nonStriker: 'S. Gill',
          bowler: over % 2 === 1 ? 'J. Bumrah' : 'R. Jadeja',
          scriptId: 'script-01',
          ballKey: `1:${over}:${d}`,
        }),
      );
    }
  }
  return balls;
}

describe('G2 Innings Summary (unit + grounding + contract)', () => {
  beforeAll(async () => {
    await runMigrations();
    await seedDatabase();
  });

  beforeEach(async () => {
    clearSummaryCache();
    const pool = getPool();
    await pool.query("DELETE FROM balls WHERE match_id = 'demo'");
    await pool.query(
      "UPDATE matches SET current_cycle = 1, current_script_id = 'script-01', last_seq = 0 WHERE id = 'demo'",
    );
  });

  it('computes team total, top scorer, best bowler, and peak over strictly from scoring engine', () => {
    const balls = makeCompletedInnings1Balls();
    const scoreboard = deriveMatchScoreboard(
      {
        matchId: 'demo',
        title: 'Mumbai Mavericks vs Chennai Chargers',
        teamA: 'Mumbai Mavericks',
        teamB: 'Chennai Chargers',
        cycle: 1,
        scriptId: 'script-01',
      },
      balls,
    );

    expect(scoreboard.innings1.isComplete).toBe(true);
    const facts = computeInningsSummaryFacts(scoreboard, 1);
    expect(facts).not.toBeNull();
    expect(facts!.runs).toBe(scoreboard.innings1.runs);
    expect(facts!.wickets).toBe(1);
    expect(facts!.overs).toBe('20.0');
    expect(facts!.topScorer?.name).toBe('V. Kohli');
    expect(facts!.bestBowler?.name).toBe('R. Jadeja');
    expect(facts!.bestBowler?.wickets).toBe(1);
    expect(facts!.bestOver?.over).toBe(5);
    expect(facts!.bestOver?.runs).toBe(12);
  });

  it('accepts grounded LLM 3-highlight phrasing when every number exists in computed facts', async () => {
    const balls = makeCompletedInnings1Balls();
    const scoreboard = deriveMatchScoreboard(
      {
        matchId: 'demo',
        title: 'Mumbai Mavericks vs Chennai Chargers',
        teamA: 'Mumbai Mavericks',
        teamB: 'Chennai Chargers',
        cycle: 1,
        scriptId: 'script-01',
      },
      balls,
    );
    const facts = computeInningsSummaryFacts(scoreboard, 1)!;

    const groundedLlm: LlmClient = {
      isConfigured: () => true,
      async complete(req) {
        expect(req.role).toBe('batch');
        return {
          provider: 'gemini',
          text: JSON.stringify({
            highlights: [
              `${facts.battingTeam} posted ${facts.runs}/${facts.wickets} in ${facts.overs} overs.`,
              `${facts.topScorer!.name} top-scored with ${facts.topScorer!.runs} off ${facts.topScorer!.balls} balls.`,
              `${facts.bestBowler!.name} took ${facts.bestBowler!.wickets}/${facts.bestBowler!.runsConceded} while over ${facts.bestOver!.over} brought ${facts.bestOver!.runs} runs.`,
            ],
          }),
        };
      },
    };

    let calls = 0;
    const countingLlm: LlmClient = {
      isConfigured: groundedLlm.isConfigured,
      async complete(req) {
        calls += 1;
        return groundedLlm.complete(req);
      },
    };

    const summaryCycle1 = await generateInningsSummary('demo', 1, facts, countingLlm);
    expect(summaryCycle1.source).toBe('llm');
    expect(summaryCycle1.highlights).toHaveLength(3);
    expect(summaryCycle1.cycle).toBe(1);

    // Repeating deterministic innings on cycle 2 must reuse cached summary without burning extra LLM quota
    const summaryCycle2 = await generateInningsSummary('demo', 2, facts, countingLlm);
    expect(summaryCycle2.source).toBe('llm');
    expect(summaryCycle2.cycle).toBe(2);
    expect(calls).toBe(1);
  });

  it('rejects hallucinated numbers in LLM summary and falls back to template highlights', async () => {
    const balls = makeCompletedInnings1Balls();
    const scoreboard = deriveMatchScoreboard(
      {
        matchId: 'demo',
        title: 'Mumbai Mavericks vs Chennai Chargers',
        teamA: 'Mumbai Mavericks',
        teamB: 'Chennai Chargers',
        cycle: 1,
        scriptId: 'script-01',
      },
      balls,
    );
    const facts = computeInningsSummaryFacts(scoreboard, 1)!;

    const hallucinatingLlm: LlmClient = {
      isConfigured: () => true,
      async complete() {
        return {
          provider: 'groq',
          text: JSON.stringify({
            highlights: [
              `${facts.battingTeam} smashed 299/${facts.wickets} in 20 overs.`,
              `${facts.topScorer!.name} blasted 142 off 44 balls.`,
              `${facts.bestBowler!.name} took 5 wickets.`,
            ],
          }),
        };
      },
    };

    const summary = await generateInningsSummary('demo', 1, facts, hallucinatingLlm);
    expect(summary.source).toBe('template');
    expect(summary.highlights).toHaveLength(3);
    expect(summary.highlights.join(' ')).not.toContain('299');

    // Verify singular formatting ("1 four, 1 six", never "1 fours, 1 sixes")
    const singularSummary = buildTemplateInningsSummary('demo', 1, {
      ...facts,
      topScorer: { name: 'R. Sharma', runs: 11, balls: 1, fours: 1, sixes: 1 },
    });
    expect(singularSummary.highlights[1]).toContain('1 ball');
    expect(singularSummary.highlights[1]).toContain('1 four, 1 six');
    expect(singularSummary.highlights[1]).not.toContain('1 sixes');
    expect(singularSummary.highlights[1]).not.toContain('1 fours');
  });

  it('serves GET /api/matches/:id/summary after innings 1 completes and returns 404 for unknown match', async () => {
    const simulator = new MatchSimulator();
    const offlineLlm: LlmClient = { isConfigured: () => false, complete: async () => null };
    const app = createApp({ simulator, llm: offlineLlm });

    const beforeRes = await request(app).get('/api/matches/demo/summary');
    expect(beforeRes.status).toBe(200);
    expect(beforeRes.body.summaries).toEqual([]);

    // Seed completed innings 1 in a single batch insert to test GET /summary fast
    const balls = makeCompletedInnings1Balls();
    const pool = getPool();
    const placeholders: string[] = [];
    const params: unknown[] = [];
    let p = 1;
    for (const b of balls) {
      placeholders.push(
        `($${p++}, $${p++}, $${p++}, $${p++}, $${p++}, $${p++}, $${p++}, $${p++}, $${p++}, $${p++}, $${p++}, $${p++}, $${p++}, $${p++}, $${p++}, $${p++}, $${p++})`,
      );
      params.push(
        b.matchId,
        b.seq,
        b.cycle,
        b.innings,
        b.over,
        b.deliveryInOver,
        b.runsOffBat,
        b.extrasType,
        b.extrasRuns,
        b.isWicket,
        b.wicketKind,
        b.dismissedBatter,
        b.striker,
        b.nonStriker,
        b.bowler,
        b.scriptId,
        b.ballKey,
      );
    }
    await pool.query(
      `INSERT INTO balls (
        match_id, seq, cycle, innings, over_num, delivery_in_over,
        runs_off_bat, extras_type, extras_runs, is_wicket, wicket_kind,
        dismissed_batter, striker, non_striker, bowler, script_id, ball_key
      ) VALUES ${placeholders.join(', ')}`,
      params,
    );
    await pool.query('UPDATE matches SET last_seq = $1 WHERE id = $2', [balls.length, 'demo']);

    const afterRes = await request(app).get('/api/matches/demo/summary');
    expect(afterRes.status).toBe(200);
    expect(afterRes.body.matchId).toBe('demo');
    expect(afterRes.body.summaries).toHaveLength(1);
    expect(afterRes.body.summaries[0].innings).toBe(1);
    expect(afterRes.body.summaries[0].highlights).toHaveLength(3);

    const missingRes = await request(app).get('/api/matches/nonexistent/summary');
    expect(missingRes.status).toBe(404);
  });
});
