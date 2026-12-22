import { describe, expect, it } from 'vitest';
import { deriveMatchScoreboard } from '../src/engine/scoring.js';
import type { BallInput, ExtrasType, WicketKind } from '../src/engine/types.js';

function createRng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (1664525 * state + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function refFormatOvers(legalBalls: number): string {
  return `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`;
}

function refRunRate(runs: number, legalBalls: number): number {
  if (legalBalls <= 0) return 0;
  return Number(((runs * 6) / legalBalls).toFixed(2));
}

function generateRandomMatchBalls(seed: number): BallInput[] {
  const rand = createRng(seed);
  const balls: BallInput[] = [];
  let seq = 1;

  for (const innings of [1, 2] as const) {
    const squadBat = Array.from({ length: 11 }, (_, i) => `Bat_${innings}_${i + 1}`);
    const bowlers = Array.from({ length: 5 }, (_, i) => `Bowl_${innings}_${i + 1}`);

    let strikerIdx = 0;
    let nonStrikerIdx = 1;
    let nextBatterIdx = 2;
    let wickets = 0;
    let totalLegal = 0;

    for (let over = 1; over <= 20; over += 1) {
      if (wickets >= 10 || totalLegal >= 120) break;
      const bowler = bowlers[(over - 1) % bowlers.length];
      let legalInOver = 0;
      let deliveryInOver = 0;

      while (legalInOver < 6 && wickets < 10) {
        deliveryInOver += 1;
        const r = rand();
        let extrasType: ExtrasType = 'none';
        let extrasRuns = 0;
        let runsOffBat = 0;
        let isWicket = false;
        let wicketKind: WicketKind | null = null;
        let dismissedBatter: string | null = null;

        if (r < 0.08) {
          extrasType = 'wide';
          extrasRuns = rand() < 0.2 ? 2 : 1;
        } else if (r < 0.13) {
          extrasType = 'noball';
          extrasRuns = 1;
          runsOffBat = Math.floor(rand() * 5);
        } else if (r < 0.18) {
          extrasType = rand() < 0.5 ? 'bye' : 'legbye';
          extrasRuns = 1 + Math.floor(rand() * 2);
        } else if (r < 0.26) {
          isWicket = true;
          const kinds: WicketKind[] = ['bowled', 'caught', 'lbw', 'run_out', 'stumped'];
          wicketKind = kinds[Math.floor(rand() * kinds.length)];
          dismissedBatter =
            wicketKind === 'run_out' && rand() < 0.25 ? squadBat[nonStrikerIdx] : squadBat[strikerIdx];
        } else {
          const choices = [0, 1, 2, 3, 4, 6];
          runsOffBat = choices[Math.floor(rand() * choices.length)];
        }

        const striker = squadBat[strikerIdx];
        const nonStriker = squadBat[nonStrikerIdx];

        balls.push({
          seq: seq++,
          matchId: `prop-${seed}`,
          cycle: 1,
          innings,
          over,
          deliveryInOver,
          runsOffBat,
          extrasType,
          extrasRuns,
          isWicket,
          wicketKind,
          dismissedBatter,
          striker,
          nonStriker,
          bowler,
          scriptId: `prop-${seed}`,
          ballKey: `${innings}:${over}:${deliveryInOver}`,
        });

        const isLegal = extrasType !== 'wide' && extrasType !== 'noball';
        if (isLegal) {
          legalInOver += 1;
          totalLegal += 1;
        }
        if (isWicket) {
          wickets += 1;
          if (wickets < 10 && nextBatterIdx < squadBat.length) {
            if (dismissedBatter === nonStriker) {
              nonStrikerIdx = nextBatterIdx++;
            } else {
              strikerIdx = nextBatterIdx++;
            }
          }
        }
        const crossed =
          extrasType === 'wide'
            ? Math.max(0, extrasRuns - 1) % 2 === 1
            : extrasType === 'bye' || extrasType === 'legbye'
              ? extrasRuns % 2 === 1
              : runsOffBat % 2 === 1;
        if (crossed) {
          [strikerIdx, nonStrikerIdx] = [nonStrikerIdx, strikerIdx];
        }
        if (isLegal && legalInOver === 6) {
          [strikerIdx, nonStrikerIdx] = [nonStrikerIdx, strikerIdx];
        }
      }
    }
  }

  return balls;
}

describe('Audit Item 2: Property tests of deriveMatchScoreboard against independent calculator', () => {
  it('matches independent cricket rules across 50 randomized 2-innings T20 matches', () => {
    for (let seed = 1; seed <= 50; seed += 1) {
      const allBalls = generateRandomMatchBalls(seed);
      const sb = deriveMatchScoreboard(
        {
          matchId: `prop-${seed}`,
          title: 'Team A vs Team B',
          teamA: 'Team A',
          teamB: 'Team B',
          cycle: 1,
          scriptId: `prop-${seed}`,
        },
        allBalls,
      );

      // Independent simple reference calculation
      let inn1Runs = 0;
      let inn1Wickets = 0;
      let inn1Legal = 0;
      for (const b of allBalls.filter((x) => x.innings === 1)) {
        if (inn1Wickets >= 10 || inn1Legal >= 120) break;
        inn1Runs += b.runsOffBat + b.extrasRuns;
        if (b.extrasType !== 'wide' && b.extrasType !== 'noball') inn1Legal += 1;
        if (b.isWicket) inn1Wickets += 1;
      }

      expect(sb.innings1.runs).toBe(inn1Runs);
      expect(sb.innings1.wickets).toBe(inn1Wickets);
      expect(sb.innings1.legalBalls).toBe(inn1Legal);
      expect(sb.innings1.overs).toBe(refFormatOvers(inn1Legal));
      expect(sb.innings1.runRate).toBe(refRunRate(inn1Runs, inn1Legal));

      // Verify invariant: legalBalls within [0..120], balls % 6 represented after dot
      const [ovStr, ballStr] = sb.innings1.overs.split('.');
      expect(Number(ovStr)).toBe(Math.floor(inn1Legal / 6));
      expect(Number(ballStr)).toBe(inn1Legal % 6);
      expect(Number(ballStr)).toBeLessThan(6);

      if (sb.innings1.isComplete) {
        const target = inn1Runs + 1;
        expect(sb.target).toBe(target);
        expect(sb.innings2).not.toBeNull();

        let inn2Runs = 0;
        let inn2Wickets = 0;
        let inn2Legal = 0;
        for (const b of allBalls.filter((x) => x.innings === 2)) {
          if (inn2Wickets >= 10 || inn2Legal >= 120 || inn2Runs >= target) break;
          inn2Runs += b.runsOffBat + b.extrasRuns;
          if (b.extrasType !== 'wide' && b.extrasType !== 'noball') inn2Legal += 1;
          if (b.isWicket) inn2Wickets += 1;
        }

        expect(sb.innings2!.runs).toBe(inn2Runs);
        expect(sb.innings2!.wickets).toBe(inn2Wickets);
        expect(sb.innings2!.legalBalls).toBe(inn2Legal);
        expect(sb.innings2!.overs).toBe(refFormatOvers(inn2Legal));
        expect(sb.innings2!.runRate).toBe(refRunRate(inn2Runs, inn2Legal));

        // Verify bowler legalBalls sum equals innings legalBalls
        const bowlerLegalSum = Object.values(sb.innings2!.bowlers).reduce(
          (acc, bw) => acc + bw.legalBalls,
          0,
        );
        expect(bowlerLegalSum).toBe(inn2Legal);
      }
    }
  });
});
