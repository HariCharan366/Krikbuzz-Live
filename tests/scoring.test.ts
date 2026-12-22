import { describe, expect, it } from 'vitest';
import {
  calculateRunRate,
  deriveMatchScoreboard,
  formatOvers,
  rotateStrikeAfterBall,
  runsToBucket,
} from '../src/engine/scoring.js';
import { getAllScripts, scriptDeliveryToBallInput } from '../src/engine/scripts.js';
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
    striker: 'A',
    nonStriker: 'B',
    bowler: 'Bowler1',
    scriptId: 'script-01',
    ballKey: '1:1:1',
    ...overrides,
  };
}

const META = {
  matchId: 'demo',
  title: 'Mumbai vs Chennai',
  teamA: 'Mumbai',
  teamB: 'Chennai',
  cycle: 1,
  scriptId: 'script-01',
};

describe('scoring engine — pure cricket rules', () => {
  it('formats overs as completed.remaining and calculates legal-ball run rate', () => {
    expect(formatOvers(0)).toBe('0.0');
    expect(formatOvers(6)).toBe('1.0');
    expect(formatOvers(87)).toBe('14.3');
    expect(calculateRunRate(12, 6)).toBe(12);
    expect(calculateRunRate(0, 0)).toBe(0);
    expect(runsToBucket(0)).toBe('0-5');
    expect(runsToBucket(5)).toBe('0-5');
    expect(runsToBucket(6)).toBe('6-10');
    expect(runsToBucket(10)).toBe('6-10');
    expect(runsToBucket(11)).toBe('11+');
  });

  it('handles wides, noballs, byes, and legbyes accurately', () => {
    const balls: BallInput[] = [
      // Wide (1 run, NOT legal, NOT ball faced, counts vs bowler)
      makeBall({ seq: 1, deliveryInOver: 1, extrasType: 'wide', extrasRuns: 1, striker: 'A', nonStriker: 'B' }),
      // Noball + 4 off bat (5 runs, NOT legal, 4 runs to batter & 1 ball faced, 5 runs vs bowler)
      makeBall({ seq: 2, deliveryInOver: 2, runsOffBat: 4, extrasType: 'noball', extrasRuns: 1, striker: 'A', nonStriker: 'B' }),
      // Bye 1 (1 run, IS legal, 0 runs to batter, 0 runs vs bowler, rotates strike A<->B)
      makeBall({ seq: 3, deliveryInOver: 3, extrasType: 'bye', extrasRuns: 1, striker: 'A', nonStriker: 'B' }),
      // Legbye 2 (2 runs, IS legal, 0 runs to batter, 0 runs vs bowler, even -> no swap)
      makeBall({ seq: 4, deliveryInOver: 4, extrasType: 'legbye', extrasRuns: 2, striker: 'B', nonStriker: 'A' }),
      // Normal 3 runs (IS legal)
      makeBall({ seq: 5, deliveryInOver: 5, runsOffBat: 3, striker: 'B', nonStriker: 'A' }),
      // Dot, Dot, Dot to finish Over 1 (legal balls 4, 5, 6)
      makeBall({ seq: 6, deliveryInOver: 6, runsOffBat: 0, striker: 'A', nonStriker: 'B' }),
      makeBall({ seq: 7, deliveryInOver: 7, runsOffBat: 0, striker: 'A', nonStriker: 'B' }),
      makeBall({ seq: 8, deliveryInOver: 8, runsOffBat: 1, striker: 'A', nonStriker: 'B' }),
    ];

    const sb = deriveMatchScoreboard(META, balls);
    expect(sb.innings1.runs).toBe(13); // 1 + 5 + 1 + 2 + 3 + 1
    expect(sb.innings1.legalBalls).toBe(6);
    expect(sb.innings1.overs).toBe('1.0');
    expect(sb.innings1.runRate).toBe(13); // 13 runs in 6 legal balls = 13.00
    expect(sb.innings1.batters.A.runs).toBe(5); // 4 + 1
    expect(sb.innings1.batters.A.balls).toBe(5); // noball + bye + 3 normal balls (wide excluded)
    expect(sb.innings1.batters.B.runs).toBe(3);
    expect(sb.innings1.bowlers.Bowler1.runsConceded).toBe(10); // 13 minus 1 bye minus 2 legbyes
    expect(sb.innings1.bowlers.Bowler1.legalBalls).toBe(6);
    // Ball 8 had 1 run (A->B) AND over ended (B->A), so A remains on strike for Over 2
    expect(sb.innings1.striker).toBe('A');
    expect(sb.innings1.nonStriker).toBe('B');
  });

  it('rotates strike on odd runs, 2 wides, wickets, and end-of-over', () => {
    // 1 wide: batters stay
    expect(
      rotateStrikeAfterBall({
        striker: 'A',
        nonStriker: 'B',
        runsOffBat: 0,
        extrasType: 'wide',
        extrasRuns: 1,
        isWicket: false,
        dismissedBatter: null,
        nextBatter: null,
        overEndedOnThisBall: false,
      }),
    ).toEqual({ striker: 'A', nonStriker: 'B' });

    // 2 wides: batters crossed once
    expect(
      rotateStrikeAfterBall({
        striker: 'A',
        nonStriker: 'B',
        runsOffBat: 0,
        extrasType: 'wide',
        extrasRuns: 2,
        isWicket: false,
        dismissedBatter: null,
        nextBatter: null,
        overEndedOnThisBall: false,
      }),
    ).toEqual({ striker: 'B', nonStriker: 'A' });

    // Non-striker run out while running 1, then over ends
    expect(
      rotateStrikeAfterBall({
        striker: 'A',
        nonStriker: 'B',
        runsOffBat: 1,
        extrasType: 'none',
        extrasRuns: 0,
        isWicket: true,
        dismissedBatter: 'B',
        nextBatter: 'C',
        overEndedOnThisBall: true,
      }),
    ).toEqual({ striker: 'A', nonStriker: 'C' });
  });

  it('ends innings on 10 wickets and closes match when target is reached in innings 2', () => {
    const balls: BallInput[] = [];
    let seq = 1;
    // 10 wickets in innings 1 across 2 overs
    for (let w = 1; w <= 10; w += 1) {
      const over = w <= 6 ? 1 : 2;
      const deliveryInOver = w <= 6 ? w : w - 6;
      balls.push(
        makeBall({
          seq: seq++,
          innings: 1,
          over,
          deliveryInOver,
          runsOffBat: w === 1 ? 6 : 0,
          isWicket: w > 1 || true,
          wicketKind: 'bowled',
          dismissedBatter: `Batter${w}`,
          striker: `Batter${w}`,
          nonStriker: 'Runner',
          ballKey: `1:${over}:${deliveryInOver}`,
        }),
      );
    }

    // Target is 7. Innings 2 hits 4 then 4 -> reaches 8 >= 7 in 2 balls
    balls.push(
      makeBall({
        seq: seq++,
        innings: 2,
        over: 1,
        deliveryInOver: 1,
        runsOffBat: 4,
        striker: 'C1',
        nonStriker: 'C2',
        bowler: 'M1',
        ballKey: '2:1:1',
      }),
      makeBall({
        seq: seq++,
        innings: 2,
        over: 1,
        deliveryInOver: 2,
        runsOffBat: 4,
        striker: 'C1',
        nonStriker: 'C2',
        bowler: 'M1',
        ballKey: '2:1:2',
      }),
    );

    const sb = deriveMatchScoreboard(META, balls);
    expect(sb.innings1.isComplete).toBe(true);
    expect(sb.innings1.wickets).toBe(10);
    expect(sb.target).toBe(7);
    expect(sb.matchComplete).toBe(true);
    expect(sb.innings2?.runs).toBe(8);
    expect(sb.resultText).toBe('Chennai won by 10 wickets');
    expect(sb.openPrediction.isOpen).toBe(false);
  });

  it('ends innings at exactly 20 overs (120 legal balls) even if extra balls exist', () => {
    const balls: BallInput[] = [];
    let seq = 1;
    for (let over = 1; over <= 20; over += 1) {
      for (let b = 1; b <= 6; b += 1) {
        balls.push(
          makeBall({
            seq: seq++,
            innings: 1,
            over,
            deliveryInOver: b,
            runsOffBat: 1,
            ballKey: `1:${over}:${b}`,
          }),
        );
      }
    }

    const sb = deriveMatchScoreboard(META, balls);
    expect(sb.innings1.legalBalls).toBe(120);
    expect(sb.innings1.overs).toBe('20.0');
    expect(sb.innings1.isComplete).toBe(true);
    expect(sb.target).toBe(121);
    expect(sb.openPrediction).toEqual({
      innings: 2,
      over: 1,
      isOpen: true,
      lockedOversInCurrentInnings: 0,
    });
  });

  it('validates all 20 deterministic seeded T20 scripts cleanly', () => {
    const scripts = getAllScripts();
    expect(scripts).toHaveLength(20);

    const seenIds = new Set<string>();
    for (const script of scripts) {
      expect(seenIds.has(script.id)).toBe(false);
      seenIds.add(script.id);
      expect(script.deliveries.length).toBeGreaterThan(80);

      const inputs = script.deliveries.map((d, idx) =>
        scriptDeliveryToBallInput('demo', 1, idx + 1, script.id, d),
      );
      const sb = deriveMatchScoreboard(
        {
          matchId: 'demo',
          title: 'Mumbai Mavericks vs Chennai Chargers',
          teamA: script.teamA,
          teamB: script.teamB,
          cycle: 1,
          scriptId: script.id,
        },
        inputs,
      );
      expect(sb.innings1.isComplete).toBe(true);
      expect(sb.matchComplete).toBe(true);
      expect(sb.resultText).toBeTruthy();
    }
  });
});
