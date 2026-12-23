import type {
  BallInput,
  BallRecord,
  BatterStats,
  BowlerStats,
  ExtrasType,
  InningsScoreboard,
  MatchScoreboard,
  OpenPredictionWindow,
  OverSummary,
  PredictionBucket,
  ShotZoneBreakdown,
} from './types.js';

export const MAX_T20_OVERS = 20;
export const MAX_LEGAL_BALLS_PER_INNINGS = MAX_T20_OVERS * 6;
export const MAX_WICKETS = 10;

export function isLegalDelivery(extrasType: ExtrasType): boolean {
  return extrasType !== 'wide' && extrasType !== 'noball';
}

export function formatOvers(legalBalls: number): string {
  const completedOvers = Math.floor(legalBalls / 6);
  const ballsInOver = legalBalls % 6;
  return `${completedOvers}.${ballsInOver}`;
}

export function calculateRunRate(runs: number, legalBalls: number): number {
  if (legalBalls <= 0) return 0;
  return Number(((runs * 6) / legalBalls).toFixed(2));
}

export function runsToBucket(runs: number): PredictionBucket {
  if (runs <= 5) return '0-5';
  if (runs <= 10) return '6-10';
  return '11+';
}

export function formatCount(
  count: number,
  singular: string,
  pluralForm: string = `${singular}s`,
): string {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

/**
 * Formats a single delivery using 1-based over N and 1-based legal ball M (1..6),
 * or 'wd' / 'nb' for non-legal deliveries so feed/card/moments never show balls > 6.
 */
export function formatBallOverLabel(
  ball: Pick<BallInput, 'over' | 'extrasType'>,
  legalBallInOver?: number | null,
): string {
  if (ball.extrasType === 'wide') {
    return `Over ${ball.over} · wd`;
  }
  if (ball.extrasType === 'noball') {
    return `Over ${ball.over} · nb`;
  }
  const safeBall =
    typeof legalBallInOver === 'number' && legalBallInOver >= 1
      ? Math.min(6, Math.floor(legalBallInOver))
      : 1;
  return `Over ${ball.over} · ball ${safeBall}`;
}

/**
 * Derives display labels ("Over N · ball M" | "Over N · wd" | "Over N · nb")
 * keyed by ball `seq`, counting legal balls strictly 1..6 per (cycle, innings, over).
 */
export function computeBallOverLabels(
  balls: ReadonlyArray<Pick<BallInput, 'seq' | 'cycle' | 'innings' | 'over' | 'extrasType'>>,
): Record<number, string> {
  const sorted = [...balls].sort((a, b) => a.seq - b.seq);
  const legalByOver = new Map<string, number>();
  const labels: Record<number, string> = {};

  for (const ball of sorted) {
    const key = `${ball.cycle}:${ball.innings}:${ball.over}`;
    let count = legalByOver.get(key) ?? 0;
    if (isLegalDelivery(ball.extrasType)) {
      count += 1;
      legalByOver.set(key, count);
    }
    labels[ball.seq] = formatBallOverLabel(ball, count);
  }
  return labels;
}

export function formatBallOutcomeToken(ball: Pick<BallInput, 'runsOffBat' | 'extrasType' | 'extrasRuns' | 'isWicket'>): string {
  if (ball.isWicket) {
    const total = ball.runsOffBat + ball.extrasRuns;
    return total > 0 ? `W+${total}` : 'W';
  }
  if (ball.extrasType === 'wide') return `${ball.extrasRuns}Wd`;
  if (ball.extrasType === 'noball') {
    const total = ball.runsOffBat + ball.extrasRuns;
    return `${total}Nb`;
  }
  if (ball.extrasType === 'bye') return `${ball.extrasRuns}B`;
  if (ball.extrasType === 'legbye') return `${ball.extrasRuns}Lb`;
  return String(ball.runsOffBat);
}

/**
 * Pure helper to determine striker/non-striker after a delivery and optional over end.
 * Textbook cricket rotation:
 *  - Normal / noball / bye / legbye: swap on odd runs ran off bat or byes/legbyes
 *  - Wide: swap when batters cross (extrasRuns - 1 is odd, e.g. 2Wd)
 *  - Wicket: incoming batter replaces dismissed batter at their end before end-of-over swap
 *  - End of over (6th legal ball): batters swap ends
 */
export function rotateStrikeAfterBall(params: {
  striker: string;
  nonStriker: string;
  runsOffBat: number;
  extrasType: ExtrasType;
  extrasRuns: number;
  isWicket: boolean;
  dismissedBatter: string | null;
  nextBatter: string | null;
  overEndedOnThisBall: boolean;
}): { striker: string; nonStriker: string } {
  let currentStriker = params.striker;
  let currentNonStriker = params.nonStriker;

  if (params.isWicket && params.nextBatter) {
    if (params.dismissedBatter && params.dismissedBatter === currentNonStriker) {
      currentNonStriker = params.nextBatter;
    } else {
      currentStriker = params.nextBatter;
    }
  }

  let crossed = false;
  if (params.extrasType === 'wide') {
    crossed = Math.max(0, params.extrasRuns - 1) % 2 === 1;
  } else if (params.extrasType === 'bye' || params.extrasType === 'legbye') {
    crossed = params.extrasRuns % 2 === 1;
  } else {
    crossed = params.runsOffBat % 2 === 1;
  }

  if (crossed) {
    [currentStriker, currentNonStriker] = [currentNonStriker, currentStriker];
  }

  if (params.overEndedOnThisBall) {
    [currentStriker, currentNonStriker] = [currentNonStriker, currentStriker];
  }

  return { striker: currentStriker, nonStriker: currentNonStriker };
}

const SECTOR_LABELS = [
  'Fine Leg',
  'Square Leg',
  'Mid-Wicket',
  'Long-On',
  'Cover',
  'Point',
] as const;

function emptyShotZones(): ShotZoneBreakdown {
  return {
    dots: 0,
    singlesAndDoubles: 0,
    boundaries4: 0,
    maximums6: 0,
    extras: 0,
    sectors: SECTOR_LABELS.map((label) => ({ label, runs: 0, balls: 0 })),
  };
}

function emptyInnings(
  innings: 1 | 2,
  battingTeam: string,
  bowlingTeam: string,
  target: number | null,
): InningsScoreboard {
  return {
    innings,
    battingTeam,
    bowlingTeam,
    runs: 0,
    wickets: 0,
    legalBalls: 0,
    overs: '0.0',
    runRate: 0,
    target,
    requiredRunRate: target !== null ? calculateRunRate(target, MAX_LEGAL_BALLS_PER_INNINGS) : null,
    runsNeeded: target,
    ballsRemaining: target !== null ? MAX_LEGAL_BALLS_PER_INNINGS : null,
    striker: '',
    nonStriker: '',
    bowler: '',
    batters: {},
    bowlers: {},
    oversList: [],
    fallOfWickets: [],
    partnerships: [],
    shotZones: emptyShotZones(),
    isComplete: false,
  };
}

function getOrCreateBatter(map: Record<string, BatterStats>, name: string): BatterStats {
  if (!map[name]) {
    map[name] = {
      name,
      runs: 0,
      balls: 0,
      fours: 0,
      sixes: 0,
      strikeRate: 0,
      isOut: false,
      dismissalText: null,
    };
  }
  return map[name];
}

function getOrCreateBowler(map: Record<string, BowlerStats>, name: string): BowlerStats {
  if (!map[name]) {
    map[name] = {
      name,
      legalBalls: 0,
      overs: '0.0',
      runsConceded: 0,
      wickets: 0,
      economy: 0,
    };
  }
  return map[name];
}

function applyBallsToInnings(
  inningsNum: 1 | 2,
  battingTeam: string,
  bowlingTeam: string,
  balls: BallInput[],
  target: number | null,
): InningsScoreboard {
  const inn = emptyInnings(inningsNum, battingTeam, bowlingTeam, target);
  if (balls.length === 0) return inn;

  const overMap = new Map<number, OverSummary>();
  const overLegalCounts = new Map<number, number>();
  let activePair: [string, string] | null = null;
  let partnershipRuns = 0;
  let partnershipBalls = 0;

  for (let i = 0; i < balls.length; i += 1) {
    const ball = balls[i];
    if (inn.isComplete) break;

    const legal = isLegalDelivery(ball.extrasType);
    const totalOnBall = ball.runsOffBat + ball.extrasRuns;
    const legalInOver = (overLegalCounts.get(ball.over) ?? 0) + (legal ? 1 : 0);
    if (legal) overLegalCounts.set(ball.over, legalInOver);

    const sortedPair = [ball.striker, ball.nonStriker].sort() as [string, string];
    if (!activePair) {
      activePair = sortedPair;
    }

    inn.runs += totalOnBall;
    if (legal) inn.legalBalls += 1;
    if (ball.isWicket) inn.wickets += 1;

    partnershipRuns += totalOnBall;
    if (ball.extrasType !== 'wide') partnershipBalls += 1;

    if (ball.extrasType !== 'none') {
      inn.shotZones.extras += 1;
    } else if (ball.runsOffBat === 0) {
      inn.shotZones.dots += 1;
    } else if (ball.runsOffBat === 4) {
      inn.shotZones.boundaries4 += 1;
    } else if (ball.runsOffBat === 6) {
      inn.shotZones.maximums6 += 1;
    } else {
      inn.shotZones.singlesAndDoubles += 1;
    }

    if (ball.runsOffBat > 0) {
      let sectorIdx = 0;
      if (ball.runsOffBat === 6) {
        sectorIdx = ball.deliveryInOver % 2 === 0 ? 3 : 2;
      } else if (ball.runsOffBat === 4) {
        sectorIdx = ball.deliveryInOver % 2 === 0 ? 4 : 1;
      } else {
        sectorIdx = (ball.runsOffBat + ball.deliveryInOver) % SECTOR_LABELS.length;
      }
      inn.shotZones.sectors[sectorIdx].runs += ball.runsOffBat;
      inn.shotZones.sectors[sectorIdx].balls += 1;
    }

    // Ensure both batters on crease exist in batters map
    const strikerStat = getOrCreateBatter(inn.batters, ball.striker);
    getOrCreateBatter(inn.batters, ball.nonStriker);

    if (ball.extrasType !== 'wide') {
      strikerStat.balls += 1;
    }
    strikerStat.runs += ball.runsOffBat;
    if (ball.runsOffBat === 4) strikerStat.fours += 1;
    if (ball.runsOffBat === 6) strikerStat.sixes += 1;
    strikerStat.strikeRate =
      strikerStat.balls > 0 ? Number(((strikerStat.runs * 100) / strikerStat.balls).toFixed(2)) : 0;

    if (ball.isWicket) {
      const outName = ball.dismissedBatter || ball.striker;
      const outStat = getOrCreateBatter(inn.batters, outName);
      outStat.isOut = true;
      outStat.dismissalText =
        ball.wicketKind === 'run_out'
          ? 'run out'
          : `${ball.wicketKind ?? 'out'} b ${ball.bowler}`;

      inn.fallOfWickets.push({
        wicketNumber: inn.wickets,
        runs: inn.runs,
        over: formatOvers(inn.legalBalls),
        overLabel: formatBallOverLabel(ball, legalInOver),
        batter: outName,
        bowler: ball.bowler,
      });

      inn.partnerships.push({
        batters: activePair,
        runs: partnershipRuns,
        balls: partnershipBalls,
        brokenByWicket: inn.wickets,
      });
      activePair = null;
      partnershipRuns = 0;
      partnershipBalls = 0;
    }

    const bowlerStat = getOrCreateBowler(inn.bowlers, ball.bowler);
    if (legal) bowlerStat.legalBalls += 1;
    if (ball.extrasType !== 'bye' && ball.extrasType !== 'legbye') {
      bowlerStat.runsConceded += totalOnBall;
    }
    if (ball.isWicket && ball.wicketKind !== 'run_out') {
      bowlerStat.wickets += 1;
    }
    bowlerStat.overs = formatOvers(bowlerStat.legalBalls);
    bowlerStat.economy = calculateRunRate(bowlerStat.runsConceded, bowlerStat.legalBalls);

    let overSummary = overMap.get(ball.over);
    if (!overSummary) {
      overSummary = {
        innings: inningsNum,
        over: ball.over,
        runs: 0,
        wickets: 0,
        legalBalls: 0,
        isComplete: false,
        outcomes: [],
      };
      overMap.set(ball.over, overSummary);
    }
    overSummary.runs += totalOnBall;
    if (ball.isWicket) overSummary.wickets += 1;
    if (legal) overSummary.legalBalls += 1;
    overSummary.outcomes.push(formatBallOutcomeToken(ball));

    const targetReached = target !== null && inn.runs >= target;
    const inningsEnded =
      inn.wickets >= MAX_WICKETS || inn.legalBalls >= MAX_LEGAL_BALLS_PER_INNINGS || targetReached;

    if ((legal && overSummary.legalBalls >= 6) || inningsEnded) {
      overSummary.isComplete = true;
    }

    inn.bowler = ball.bowler;
    const nextBall = balls[i + 1];
    if (nextBall) {
      inn.striker = nextBall.striker;
      inn.nonStriker = nextBall.nonStriker;
    } else {
      const overEnded = legal && inn.legalBalls % 6 === 0;
      const rotated = rotateStrikeAfterBall({
        striker: ball.striker,
        nonStriker: ball.nonStriker,
        runsOffBat: ball.runsOffBat,
        extrasType: ball.extrasType,
        extrasRuns: ball.extrasRuns,
        isWicket: ball.isWicket,
        dismissedBatter: ball.dismissedBatter,
        nextBatter: null,
        overEndedOnThisBall: overEnded && !inningsEnded,
      });
      inn.striker = rotated.striker;
      inn.nonStriker = rotated.nonStriker;
    }

    if (inningsEnded) {
      inn.isComplete = true;
    }
  }

  if (activePair && (partnershipBalls > 0 || partnershipRuns > 0)) {
    inn.partnerships.push({
      batters: activePair,
      runs: partnershipRuns,
      balls: partnershipBalls,
      brokenByWicket: null,
    });
  }

  inn.overs = formatOvers(inn.legalBalls);
  inn.runRate = calculateRunRate(inn.runs, inn.legalBalls);
  inn.oversList = Array.from(overMap.values()).sort((a, b) => a.over - b.over);

  if (target !== null) {
    inn.runsNeeded = Math.max(0, target - inn.runs);
    inn.ballsRemaining = Math.max(0, MAX_LEGAL_BALLS_PER_INNINGS - inn.legalBalls);
    if (inn.isComplete || inn.runsNeeded === 0) {
      inn.requiredRunRate = 0;
    } else if (inn.ballsRemaining === 0) {
      inn.requiredRunRate = null;
    } else {
      inn.requiredRunRate = calculateRunRate(inn.runsNeeded, inn.ballsRemaining);
    }
  }

  return inn;
}

function computeOpenPredictionWindow(
  innings1: InningsScoreboard,
  innings2: InningsScoreboard | null,
  matchComplete: boolean,
): OpenPredictionWindow {
  if (matchComplete) {
    return {
      innings: 2,
      over: MAX_T20_OVERS,
      isOpen: false,
      lockedOversInCurrentInnings: MAX_T20_OVERS,
    };
  }

  if (!innings1.isComplete) {
    const startedOvers = innings1.oversList.length;
    if (startedOvers === 0) {
      return { innings: 1, over: 1, isOpen: true, lockedOversInCurrentInnings: 0 };
    }
    const maxStartedOver = innings1.oversList[startedOvers - 1].over;
    if (maxStartedOver < MAX_T20_OVERS) {
      return {
        innings: 1,
        over: maxStartedOver + 1,
        isOpen: true,
        lockedOversInCurrentInnings: maxStartedOver,
      };
    }
    // Over 20 of innings 1 has started; next predictably open over is innings 2 over 1
    return {
      innings: 2,
      over: 1,
      isOpen: true,
      lockedOversInCurrentInnings: MAX_T20_OVERS,
    };
  }

  const startedInn2Overs = innings2?.oversList.length ?? 0;
  if (startedInn2Overs === 0) {
    return { innings: 2, over: 1, isOpen: true, lockedOversInCurrentInnings: 0 };
  }

  const maxInn2Over = innings2!.oversList[startedInn2Overs - 1].over;
  if (maxInn2Over < MAX_T20_OVERS) {
    return {
      innings: 2,
      over: maxInn2Over + 1,
      isOpen: true,
      lockedOversInCurrentInnings: maxInn2Over,
    };
  }

  return {
    innings: 2,
    over: MAX_T20_OVERS,
    isOpen: false,
    lockedOversInCurrentInnings: MAX_T20_OVERS,
  };
}

/**
 * Pure deterministic function deriving the complete T20 match scoreboard
 * from the match metadata and an ordered array of delivered balls.
 */
export function deriveMatchScoreboard(
  meta: {
    matchId: string;
    title: string;
    teamA: string;
    teamB: string;
    cycle: number;
    scriptId: string;
  },
  rawBalls: ReadonlyArray<BallInput>,
): MatchScoreboard {
  const sorted = [...rawBalls].sort((a, b) => a.seq - b.seq);
  const inn1Balls = sorted.filter((b) => b.innings === 1);
  const inn2Balls = sorted.filter((b) => b.innings === 2);

  const innings1 = applyBallsToInnings(1, meta.teamA, meta.teamB, inn1Balls, null);
  const target = innings1.isComplete ? innings1.runs + 1 : null;
  const innings2 =
    innings1.isComplete || inn2Balls.length > 0
      ? applyBallsToInnings(2, meta.teamB, meta.teamA, inn2Balls, target)
      : null;

  const currentInnings: 1 | 2 = innings1.isComplete ? 2 : 1;
  const matchComplete = Boolean(innings2?.isComplete);

  let resultText: string | null = null;
  if (matchComplete && innings2 && target !== null) {
    if (innings2.runs >= target) {
      resultText = `${meta.teamB} won by ${MAX_WICKETS - innings2.wickets} wickets`;
    } else if (innings2.runs === target - 1) {
      resultText = 'Match tied';
    } else {
      resultText = `${meta.teamA} won by ${target - 1 - innings2.runs} runs`;
    }
  }

  const lastSeq = sorted.length > 0 ? sorted[sorted.length - 1].seq : 0;
  const openPrediction = computeOpenPredictionWindow(innings1, innings2, matchComplete);

  return {
    matchId: meta.matchId,
    title: meta.title,
    teamA: meta.teamA,
    teamB: meta.teamB,
    cycle: meta.cycle,
    scriptId: meta.scriptId,
    lastSeq,
    currentInnings,
    innings1,
    innings2,
    target,
    matchComplete,
    resultText,
    openPrediction,
  };
}

export function toBallRecord(row: BallInput & { commentary?: string | null; createdAt?: Date | string }): BallRecord {
  return {
    ...row,
    isLegalBall: isLegalDelivery(row.extrasType),
    totalRunsOnBall: row.runsOffBat + row.extrasRuns,
    commentary: row.commentary ?? null,
    createdAt:
      row.createdAt instanceof Date
        ? row.createdAt.toISOString()
        : row.createdAt ?? new Date().toISOString(),
  };
}
