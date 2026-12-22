import { computeBallOverLabels } from './scoring.js';
import type { BallInput, KeyMoment, MatchScoreboard, MatchSituationInsights } from './types.js';

export const WIN_PROB_FORMULA_VERSION = 'logistic-t20-v1';
export const WIN_PROB_FORMULA_DESCRIPTION =
  'Innings 1: sigmoid((CRR - 8.25) * 0.28 - wickets * 0.14). ' +
  'Innings 2 chase: sigmoid((8.50 - RRR) * 0.35 + ((10 - wickets) - ballsRemaining / 12) * 0.18). ' +
  'Completed match resolves strictly to 100% / 0% (or 50% / 50% tie).';

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

function sigmoid(z: number): number {
  return 1 / (1 + Math.exp(-z));
}

/**
 * Extracts grounded key match moments strictly from delivered balls and over summaries.
 */
export function extractKeyMoments(
  scoreboard: MatchScoreboard,
  rawBalls: ReadonlyArray<BallInput>,
): KeyMoment[] {
  const moments: KeyMoment[] = [];
  const sorted = [...rawBalls].sort((a, b) => a.seq - b.seq);
  const ballLabels = computeBallOverLabels(sorted);

  let inn1Running = 0;
  let inn2Running = 0;
  let inn1Crossed50 = false;
  let inn1Crossed100 = false;
  let inn1Crossed150 = false;
  let inn2Crossed50 = false;
  let inn2Crossed100 = false;
  let inn2Crossed150 = false;

  for (const ball of sorted) {
    const label = ballLabels[ball.seq];
    const total = ball.runsOffBat + ball.extrasRuns;
    if (ball.innings === 1) inn1Running += total;
    else inn2Running += total;

    if (ball.isWicket) {
      const victim = ball.dismissedBatter || ball.striker;
      moments.push({
        seq: ball.seq,
        innings: ball.innings,
        over: ball.over,
        deliveryInOver: ball.deliveryInOver,
        ballLabel: label,
        kind: 'wicket',
        title: `WICKET! ${victim} out`,
        detail: `${ball.bowler} strikes (${ball.wicketKind ?? 'out'}) in Inn ${ball.innings}, ${label}.`,
      });
    } else if (ball.runsOffBat === 6) {
      moments.push({
        seq: ball.seq,
        innings: ball.innings,
        over: ball.over,
        deliveryInOver: ball.deliveryInOver,
        ballLabel: label,
        kind: 'six',
        title: `MAXIMUM! ${ball.striker} hits 6`,
        detail: `Smoked off ${ball.bowler} in Inn ${ball.innings}, ${label}.`,
      });
    }

    const runTotal = ball.innings === 1 ? inn1Running : inn2Running;
    const teamName = ball.innings === 1 ? scoreboard.teamA : scoreboard.teamB;

    if (ball.innings === 1) {
      if (!inn1Crossed50 && runTotal >= 50) {
        inn1Crossed50 = true;
        moments.push({
          seq: ball.seq,
          innings: 1,
          over: ball.over,
          deliveryInOver: ball.deliveryInOver,
          ballLabel: label,
          kind: 'milestone',
          title: `${teamName} cross 50`,
          detail: `Reached ${runTotal} runs at ${label}.`,
        });
      }
      if (!inn1Crossed100 && runTotal >= 100) {
        inn1Crossed100 = true;
        moments.push({
          seq: ball.seq,
          innings: 1,
          over: ball.over,
          deliveryInOver: ball.deliveryInOver,
          ballLabel: label,
          kind: 'milestone',
          title: `${teamName} cross 100`,
          detail: `Reached ${runTotal} runs at ${label}.`,
        });
      }
      if (!inn1Crossed150 && runTotal >= 150) {
        inn1Crossed150 = true;
        moments.push({
          seq: ball.seq,
          innings: 1,
          over: ball.over,
          deliveryInOver: ball.deliveryInOver,
          ballLabel: label,
          kind: 'milestone',
          title: `${teamName} cross 150`,
          detail: `Reached ${runTotal} runs at ${label}.`,
        });
      }
    } else {
      if (!inn2Crossed50 && runTotal >= 50) {
        inn2Crossed50 = true;
        moments.push({
          seq: ball.seq,
          innings: 2,
          over: ball.over,
          deliveryInOver: ball.deliveryInOver,
          ballLabel: label,
          kind: 'milestone',
          title: `${teamName} cross 50 in chase`,
          detail: `Reached ${runTotal} runs at ${label}.`,
        });
      }
      if (!inn2Crossed100 && runTotal >= 100) {
        inn2Crossed100 = true;
        moments.push({
          seq: ball.seq,
          innings: 2,
          over: ball.over,
          deliveryInOver: ball.deliveryInOver,
          ballLabel: label,
          kind: 'milestone',
          title: `${teamName} cross 100 in chase`,
          detail: `Reached ${runTotal} runs at ${label}.`,
        });
      }
      if (!inn2Crossed150 && runTotal >= 150) {
        inn2Crossed150 = true;
        moments.push({
          seq: ball.seq,
          innings: 2,
          over: ball.over,
          deliveryInOver: ball.deliveryInOver,
          ballLabel: label,
          kind: 'milestone',
          title: `${teamName} cross 150 in chase`,
          detail: `Reached ${runTotal} runs at ${label}.`,
        });
      }
    }
  }

  for (const inn of [scoreboard.innings1, scoreboard.innings2]) {
    if (!inn) continue;
    for (const ov of inn.oversList) {
      if (ov.isComplete && ov.runs >= 14) {
        const lastBallOfOver = sorted
          .filter((b) => b.innings === inn.innings && b.over === ov.over)
          .pop();
        if (lastBallOfOver) {
          moments.push({
            seq: lastBallOfOver.seq,
            innings: inn.innings,
            over: ov.over,
            deliveryInOver: lastBallOfOver.deliveryInOver,
            ballLabel: `Over ${ov.over}`,
            kind: 'big_over',
            title: `Big Over: ${ov.runs} runs in Inn ${inn.innings}, Over ${ov.over}`,
            detail: `${ov.wickets} wicket(s), outcomes: ${ov.outcomes.join(' ')}.`,
          });
        }
      }
    }
  }

  if (scoreboard.matchComplete && scoreboard.resultText && sorted.length > 0) {
    const last = sorted[sorted.length - 1];
    moments.push({
      seq: last.seq,
      innings: last.innings,
      over: last.over,
      deliveryInOver: last.deliveryInOver,
      ballLabel: ballLabels[last.seq],
      kind: 'result',
      title: scoreboard.resultText,
      detail: `Final score verified across ${scoreboard.lastSeq} total cycle deliveries.`,
    });
  }

  return moments.sort((a, b) => b.seq - a.seq).slice(0, 12);
}

/**
 * Pure deterministic match situation analytics & documented logistic win-probability estimate.
 */
export function computeMatchInsights(
  scoreboard: MatchScoreboard,
  rawBalls: ReadonlyArray<BallInput>,
): MatchSituationInsights {
  const activeInn =
    scoreboard.currentInnings === 2 && scoreboard.innings2
      ? scoreboard.innings2
      : scoreboard.innings1;

  const last3 = activeInn.oversList.slice(-3);
  const last3OversRuns = last3.reduce((acc, o) => acc + o.runs, 0);
  const last3OversWickets = last3.reduce((acc, o) => acc + o.wickets, 0);

  const projectedScore =
    scoreboard.currentInnings === 1
      ? activeInn.legalBalls > 0
        ? Math.round(activeInn.runRate * 20)
        : 165
      : null;

  let teamAWinPct = 50;
  let teamBWinPct = 50;

  if (scoreboard.matchComplete && scoreboard.innings2 && scoreboard.target !== null) {
    if (scoreboard.innings2.runs >= scoreboard.target) {
      teamAWinPct = 0;
      teamBWinPct = 100;
    } else if (scoreboard.innings2.runs === scoreboard.target - 1) {
      teamAWinPct = 50;
      teamBWinPct = 50;
    } else {
      teamAWinPct = 100;
      teamBWinPct = 0;
    }
  } else if (scoreboard.currentInnings === 1) {
    if (activeInn.legalBalls > 0) {
      const z = (activeInn.runRate - 8.25) * 0.28 - activeInn.wickets * 0.14;
      const probA = clamp(sigmoid(z), 0.08, 0.92);
      teamAWinPct = Math.round(probA * 100);
      teamBWinPct = 100 - teamAWinPct;
    }
  } else if (scoreboard.innings2) {
    const inn2 = scoreboard.innings2;
    const rrr = inn2.requiredRunRate ?? 8.5;
    const ballsRem = inn2.ballsRemaining ?? 120;
    const wicketsLeft = 10 - inn2.wickets;
    const z = (8.5 - rrr) * 0.35 + (wicketsLeft - ballsRem / 12) * 0.18;
    const probB = clamp(sigmoid(z), 0.05, 0.95);
    teamBWinPct = Math.round(probB * 100);
    teamAWinPct = 100 - teamBWinPct;
  }

  return {
    currentInnings: scoreboard.currentInnings,
    runRate: activeInn.runRate,
    requiredRunRate: activeInn.requiredRunRate,
    projectedScore,
    last3OversRuns,
    last3OversWickets,
    teamAWinPct,
    teamBWinPct,
    formulaVersion: WIN_PROB_FORMULA_VERSION,
    formulaDescription: WIN_PROB_FORMULA_DESCRIPTION,
    keyMoments: extractKeyMoments(scoreboard, rawBalls),
  };
}
