import { describe, expect, it } from 'vitest';
import {
  answerMatchQuestion,
  pickQueryDeterministically,
  verifyNumericGrounding,
} from '../src/ai/ask.js';
import type { LlmClient } from '../src/ai/llm.js';
import { deriveMatchScoreboard } from '../src/engine/scoring.js';
import type { BallInput } from '../src/engine/types.js';

const NO_LLM: LlmClient = {
  isConfigured: () => false,
  complete: async () => null,
};

function sampleScoreboard(includeInnings2 = false) {
  const balls: BallInput[] = [
    {
      seq: 1,
      matchId: 'demo',
      cycle: 1,
      innings: 1,
      over: 1,
      deliveryInOver: 1,
      runsOffBat: 4,
      extrasType: 'none',
      extrasRuns: 0,
      isWicket: false,
      wicketKind: null,
      dismissedBatter: null,
      striker: 'R. Sharma',
      nonStriker: 'I. Kishan',
      bowler: 'D. Chahar',
      scriptId: 'script-01',
      ballKey: '1:1:1',
    },
    {
      seq: 2,
      matchId: 'demo',
      cycle: 1,
      innings: 1,
      over: 1,
      deliveryInOver: 2,
      runsOffBat: 6,
      extrasType: 'none',
      extrasRuns: 0,
      isWicket: false,
      wicketKind: null,
      dismissedBatter: null,
      striker: 'R. Sharma',
      nonStriker: 'I. Kishan',
      bowler: 'D. Chahar',
      scriptId: 'script-01',
      ballKey: '1:1:2',
    },
    {
      seq: 3,
      matchId: 'demo',
      cycle: 1,
      innings: 1,
      over: 1,
      deliveryInOver: 3,
      runsOffBat: 0,
      extrasType: 'none',
      extrasRuns: 0,
      isWicket: true,
      wicketKind: 'caught',
      dismissedBatter: 'R. Sharma',
      striker: 'R. Sharma',
      nonStriker: 'I. Kishan',
      bowler: 'D. Chahar',
      scriptId: 'script-01',
      ballKey: '1:1:3',
    },
  ];

  if (includeInnings2) {
    // Complete innings 1 with 9 more wickets
    for (let i = 4; i <= 12; i += 1) {
      balls.push({
        seq: i,
        matchId: 'demo',
        cycle: 1,
        innings: 1,
        over: i <= 6 ? 1 : 2,
        deliveryInOver: i <= 6 ? i : i - 6,
        runsOffBat: 0,
        extrasType: 'none',
        extrasRuns: 0,
        isWicket: true,
        wicketKind: 'bowled',
        dismissedBatter: `Tail${i}`,
        striker: `Tail${i}`,
        nonStriker: 'I. Kishan',
        bowler: 'D. Chahar',
        scriptId: 'script-01',
        ballKey: `1:${i <= 6 ? 1 : 2}:${i <= 6 ? i : i - 6}`,
      });
    }
    balls.push({
      seq: 13,
      matchId: 'demo',
      cycle: 1,
      innings: 2,
      over: 1,
      deliveryInOver: 1,
      runsOffBat: 2,
      extrasType: 'none',
      extrasRuns: 0,
      isWicket: false,
      wicketKind: null,
      dismissedBatter: null,
      striker: 'R. Gaikwad',
      nonStriker: 'D. Conway',
      bowler: 'J. Bumrah',
      scriptId: 'script-01',
      ballKey: '2:1:1',
    });
  }

  return deriveMatchScoreboard(
    {
      matchId: 'demo',
      title: 'Mumbai vs Chennai',
      teamA: 'Mumbai Mavericks',
      teamB: 'Chennai Chargers',
      cycle: 1,
      scriptId: 'script-01',
    },
    balls,
  );
}

describe('Ask the Match — typed queries, numeric grounding, and fallback', () => {
  it('answers live score, top scorer, best bowler, batter stats, and over summary without an LLM', async () => {
    const sb = sampleScoreboard(false);

    const scoreAns = await answerMatchQuestion('What is the current score?', sb, NO_LLM);
    expect(scoreAns.answer).toContain('10/1');
    expect(scoreAns.answer).toContain('0.3');

    const topAns = await answerMatchQuestion('Who is the top scorer?', sb, NO_LLM);
    expect(topAns.answer).toContain('R. Sharma');
    expect(topAns.answer).toContain('10 runs');
    expect(topAns.answer).toContain('1 four, 1 six');
    expect(topAns.answer).not.toContain('1 fours');
    expect(topAns.answer).not.toContain('1 sixes');

    const bowlerAns = await answerMatchQuestion('Who is the best bowler?', sb, NO_LLM);
    expect(bowlerAns.answer).toContain('D. Chahar');
    expect(bowlerAns.answer).toContain('1/10');

    const overAns = await answerMatchQuestion('How did over 1 go?', sb, NO_LLM);
    expect(overAns.answer).toContain('10 runs');
    expect(overAns.answer).toContain('1 wicket');

    const prevOverAns = await answerMatchQuestion('What happened in the previous over?', sb, NO_LLM);
    expect(prevOverAns.query).toBe('get_over_summary');
    expect(prevOverAns.answer).toContain('Over 1');

    const wicketsAns = await answerMatchQuestion('How many wickets have fallen?', sb, NO_LLM);
    expect(wicketsAns.query).toBe('get_score');
    expect(wicketsAns.answer).toContain('10/1');
  });

  it('refuses questions the data cannot answer (e.g. RRR in 1st innings, future over, weather)', async () => {
    const sb = sampleScoreboard(false);

    const rrr1 = await answerMatchQuestion('What is the required run rate?', sb, NO_LLM);
    expect(rrr1.answer.toLowerCase()).toContain('2nd innings');

    const futureOver = await answerMatchQuestion('How many runs in over 19?', sb, NO_LLM);
    expect(futureOver.answer.toLowerCase()).toContain('has not been bowled');

    const offTopic = await answerMatchQuestion('What is the stadium ticket price?', sb, NO_LLM);
    expect(pickQueryDeterministically('What is the stadium ticket price?', sb).query).toBe(
      'unsupported',
    );
    expect(offTopic.answer.toLowerCase()).toContain('only answer live stats');

    // In 2nd innings, required rate works
    const sb2 = sampleScoreboard(true);
    const rrr2 = await answerMatchQuestion('What is the required rate?', sb2, NO_LLM);
    expect(rrr2.answer.toLowerCase()).toContain('target 11');
    expect(rrr2.answer.toLowerCase()).toContain('need 9 runs');
  });

  it('rejects LLM replies containing hallucinated numbers and falls back to server template', async () => {
    const sb = sampleScoreboard(false);

    expect(verifyNumericGrounding('R. Sharma scored 10 runs off 3 balls.', { runs: 10, balls: 3 })).toBe(
      true,
    );
    expect(verifyNumericGrounding('R. Sharma scored 99 runs off 3 balls.', { runs: 10, balls: 3 })).toBe(
      false,
    );

    const hallucinatingLlm: LlmClient = {
      isConfigured: () => true,
      complete: async (req) => {
        if (req.jsonMode) {
          return { provider: 'groq', text: '{"query":"get_top_scorer"}' };
        }
        // Hallucinates 87 runs instead of 10!
        return { provider: 'groq', text: 'R. Sharma leads with 87 runs off 3 balls!' };
      },
    };

    const res = await answerMatchQuestion('Who is the top scorer?', sb, hallucinatingLlm);
    expect(res.grounded).toBe(false);
    expect(res.answer).toContain('10 runs');
    expect(res.answer).not.toContain('87');
  });
});
