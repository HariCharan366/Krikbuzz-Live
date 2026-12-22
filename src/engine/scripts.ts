import { isLegalDelivery, MAX_LEGAL_BALLS_PER_INNINGS, MAX_WICKETS, rotateStrikeAfterBall } from './scoring.js';
import type { BallInput, ExtrasType, WicketKind } from './types.js';

export interface ScriptDelivery {
  innings: 1 | 2;
  over: number; // 1-based
  deliveryInOver: number; // 1-based
  runsOffBat: number;
  extrasType: ExtrasType;
  extrasRuns: number;
  isWicket: boolean;
  wicketKind: WicketKind | null;
  dismissedBatter: string | null;
  striker: string;
  nonStriker: string;
  bowler: string;
  ballKey: string;
}

export interface MatchScript {
  id: string;
  name: string;
  seed: number;
  teamA: string;
  teamB: string;
  deliveries: ScriptDelivery[];
}

const MUMBAI_SQUAD = [
  'R. Sharma',
  'I. Kishan',
  'S. Yadav',
  'T. Varma',
  'H. Pandya',
  'T. David',
  'N. Wadhera',
  'R. Chahar',
  'J. Bumrah',
  'A. Madhwal',
  'K. Kartikeya',
];

const CHENNAI_SQUAD = [
  'R. Gaikwad',
  'D. Conway',
  'A. Rahane',
  'S. Dube',
  'R. Jadeja',
  'M. Dhoni',
  'M. Ali',
  'D. Chahar',
  'M. Pathirana',
  'T. Deshpande',
  'M. Theekshana',
];

// Last 5 players bowl up to 4 overs each (indices 6..10 + 1 all-rounder = 5 bowlers)
const MUMBAI_BOWLING_ORDER = [
  'J. Bumrah',
  'A. Madhwal',
  'H. Pandya',
  'R. Chahar',
  'K. Kartikeya',
  'H. Pandya',
  'R. Chahar',
  'K. Kartikeya',
  'R. Chahar',
  'K. Kartikeya',
  'H. Pandya',
  'R. Chahar',
  'K. Kartikeya',
  'A. Madhwal',
  'J. Bumrah',
  'H. Pandya',
  'A. Madhwal',
  'J. Bumrah',
  'A. Madhwal',
  'J. Bumrah',
];

const CHENNAI_BOWLING_ORDER = [
  'D. Chahar',
  'T. Deshpande',
  'D. Chahar',
  'T. Deshpande',
  'M. Theekshana',
  'M. Ali',
  'R. Jadeja',
  'M. Theekshana',
  'R. Jadeja',
  'M. Ali',
  'R. Jadeja',
  'M. Theekshana',
  'R. Jadeja',
  'M. Pathirana',
  'T. Deshpande',
  'M. Pathirana',
  'D. Chahar',
  'M. Pathirana',
  'T. Deshpande',
  'M. Pathirana',
];

interface ScriptProfile {
  id: string;
  name: string;
  seed: number;
  inn1Aggression: number; // ~0.85 to 1.25
  inn2Aggression: number;
  wicketRate: number; // ~0.04 to 0.085
  extraRate: number; // ~0.04 to 0.09
  swapBattingOrder?: boolean;
}

const SCRIPT_PROFILES: ScriptProfile[] = [
  { id: 'script-01', name: 'Wankhede Thriller Chase', seed: 1001, inn1Aggression: 1.05, inn2Aggression: 1.12, wicketRate: 0.052, extraRate: 0.055 },
  { id: 'script-02', name: 'Bumrah Death Defence', seed: 1002, inn1Aggression: 0.96, inn2Aggression: 0.88, wicketRate: 0.064, extraRate: 0.048 },
  { id: 'script-03', name: 'Powerplay Fireworks', seed: 1003, inn1Aggression: 1.22, inn2Aggression: 1.18, wicketRate: 0.058, extraRate: 0.065 },
  { id: 'script-04', name: 'Spin Choke Collapse', seed: 1004, inn1Aggression: 0.82, inn2Aggression: 0.92, wicketRate: 0.092, extraRate: 0.045 },
  { id: 'script-05', name: 'Last-Over Classic', seed: 1005, inn1Aggression: 1.02, inn2Aggression: 1.03, wicketRate: 0.050, extraRate: 0.052 },
  { id: 'script-06', name: 'Middle-Over Counterattack', seed: 1006, inn1Aggression: 0.95, inn2Aggression: 1.14, wicketRate: 0.055, extraRate: 0.060, swapBattingOrder: true },
  { id: 'script-07', name: 'Pace Barrage Collapse', seed: 1007, inn1Aggression: 0.86, inn2Aggression: 0.84, wicketRate: 0.096, extraRate: 0.070 },
  { id: 'script-08', name: 'Run-Fest Shootout', seed: 1008, inn1Aggression: 1.24, inn2Aggression: 1.25, wicketRate: 0.044, extraRate: 0.055 },
  { id: 'script-09', name: 'Dhoni Finisher Special', seed: 1009, inn1Aggression: 1.00, inn2Aggression: 1.08, wicketRate: 0.057, extraRate: 0.050 },
  { id: 'script-10', name: 'Tight Economy Grind', seed: 1010, inn1Aggression: 0.88, inn2Aggression: 0.85, wicketRate: 0.060, extraRate: 0.038 },
  { id: 'script-11', name: 'Extras & Swing Drama', seed: 1011, inn1Aggression: 0.98, inn2Aggression: 1.02, wicketRate: 0.062, extraRate: 0.090 },
  { id: 'script-12', name: 'Opening Stand Blitz', seed: 1012, inn1Aggression: 1.16, inn2Aggression: 0.94, wicketRate: 0.048, extraRate: 0.045, swapBattingOrder: true },
  { id: 'script-13', name: 'Super-Tight Defense', seed: 1013, inn1Aggression: 0.93, inn2Aggression: 0.91, wicketRate: 0.066, extraRate: 0.042 },
  { id: 'script-14', name: 'Boundary Bonanza', seed: 1014, inn1Aggression: 1.18, inn2Aggression: 1.20, wicketRate: 0.052, extraRate: 0.058 },
  { id: 'script-15', name: 'Death-Overs Mayhem', seed: 1015, inn1Aggression: 1.06, inn2Aggression: 1.10, wicketRate: 0.068, extraRate: 0.062 },
  { id: 'script-16', name: 'Early Wickets Recovery', seed: 1016, inn1Aggression: 0.92, inn2Aggression: 1.05, wicketRate: 0.074, extraRate: 0.050, swapBattingOrder: true },
  { id: 'script-17', name: 'Chepauk Turn & Grip', seed: 1017, inn1Aggression: 0.85, inn2Aggression: 0.89, wicketRate: 0.082, extraRate: 0.040 },
  { id: 'script-18', name: 'Clinical Chase', seed: 1018, inn1Aggression: 0.97, inn2Aggression: 1.15, wicketRate: 0.046, extraRate: 0.050 },
  { id: 'script-19', name: 'No-Ball Twist', seed: 1019, inn1Aggression: 1.08, inn2Aggression: 1.09, wicketRate: 0.054, extraRate: 0.082 },
  { id: 'script-20', name: 'Rivalry Nail-Biter', seed: 1020, inn1Aggression: 1.04, inn2Aggression: 1.04, wicketRate: 0.056, extraRate: 0.055 },
];

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function generateInningsDeliveries(params: {
  innings: 1 | 2;
  battingSquad: string[];
  bowlingOrder: string[];
  aggression: number;
  wicketRate: number;
  extraRate: number;
  target: number | null;
  rng: () => number;
}): { deliveries: ScriptDelivery[]; runs: number } {
  const deliveries: ScriptDelivery[] = [];
  let striker = params.battingSquad[0];
  let nonStriker = params.battingSquad[1];
  let nextBatterIdx = 2;
  let totalRuns = 0;
  let totalWickets = 0;
  let totalLegalBalls = 0;

  for (let over = 1; over <= 20; over += 1) {
    if (totalWickets >= MAX_WICKETS || totalLegalBalls >= MAX_LEGAL_BALLS_PER_INNINGS) break;
    if (params.target !== null && totalRuns >= params.target) break;

    const bowler = params.bowlingOrder[(over - 1) % params.bowlingOrder.length];
    const phaseBoost = over <= 6 ? 1.08 : over >= 16 ? 1.22 : 0.94;
    let legalInOver = 0;
    let deliveryInOver = 0;
    let freeHit = false;

    while (legalInOver < 6) {
      if (totalWickets >= MAX_WICKETS) break;
      if (params.target !== null && totalRuns >= params.target) break;

      deliveryInOver += 1;
      const rollExtra = params.rng();
      let extrasType: ExtrasType = 'none';
      let extrasRuns = 0;
      let runsOffBat = 0;
      let isWicket = false;
      let wicketKind: WicketKind | null = null;
      let dismissedBatter: string | null = null;

      if (rollExtra < params.extraRate) {
        const typePick = params.rng();
        if (typePick < 0.48) {
          extrasType = 'wide';
          extrasRuns = params.rng() < 0.14 ? 2 : 1;
        } else if (typePick < 0.72) {
          extrasType = 'noball';
          extrasRuns = 1;
          const nbHit = params.rng();
          runsOffBat = nbHit < 0.35 ? 0 : nbHit < 0.65 ? 1 : nbHit < 0.85 ? 4 : 6;
        } else if (typePick < 0.86) {
          extrasType = 'legbye';
          extrasRuns = params.rng() < 0.78 ? 1 : 2;
        } else {
          extrasType = 'bye';
          extrasRuns = params.rng() < 0.85 ? 1 : 4;
        }
      } else {
        const wicketRoll = params.rng();
        const effectiveWicketRate = freeHit
          ? params.wicketRate * 0.15
          : params.wicketRate * (over >= 16 ? 1.35 : 0.95);

        if (wicketRoll < effectiveWicketRate) {
          isWicket = true;
          const kindRoll = params.rng();
          if (freeHit || kindRoll > 0.86) {
            wicketKind = 'run_out';
            dismissedBatter = params.rng() < 0.25 ? nonStriker : striker;
            runsOffBat = params.rng() < 0.35 ? 1 : 0;
          } else if (kindRoll < 0.26) {
            wicketKind = 'bowled';
            dismissedBatter = striker;
          } else if (kindRoll < 0.72) {
            wicketKind = 'caught';
            dismissedBatter = striker;
          } else if (kindRoll < 0.82) {
            wicketKind = 'lbw';
            dismissedBatter = striker;
          } else {
            wicketKind = 'stumped';
            dismissedBatter = striker;
          }
        } else {
          const scoreRoll = params.rng() / (params.aggression * phaseBoost);
          if (scoreRoll < 0.34) runsOffBat = 0;
          else if (scoreRoll < 0.68) runsOffBat = 1;
          else if (scoreRoll < 0.79) runsOffBat = 2;
          else if (scoreRoll < 0.81) runsOffBat = 3;
          else if (scoreRoll < 0.93) runsOffBat = 4;
          else runsOffBat = 6;
        }
      }

      const legal = isLegalDelivery(extrasType);
      freeHit = extrasType === 'noball';

      deliveries.push({
        innings: params.innings,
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
        ballKey: `${params.innings}:${over}:${deliveryInOver}`,
      });

      totalRuns += runsOffBat + extrasRuns;
      if (legal) {
        legalInOver += 1;
        totalLegalBalls += 1;
      }

      let nextBatter: string | null = null;
      if (isWicket) {
        totalWickets += 1;
        if (nextBatterIdx < params.battingSquad.length) {
          nextBatter = params.battingSquad[nextBatterIdx];
          nextBatterIdx += 1;
        }
      }

      const overEndedOnThisBall = legal && legalInOver === 6;
      const rotated = rotateStrikeAfterBall({
        striker,
        nonStriker,
        runsOffBat,
        extrasType,
        extrasRuns,
        isWicket,
        dismissedBatter,
        nextBatter,
        overEndedOnThisBall,
      });
      striker = rotated.striker;
      nonStriker = rotated.nonStriker;
    }
  }

  return { deliveries, runs: totalRuns };
}

function buildScript(profile: ScriptProfile): MatchScript {
  const rng = mulberry32(profile.seed);
  const teamA = 'Mumbai Mavericks';
  const teamB = 'Chennai Chargers';

  const inn1Batting = [...MUMBAI_SQUAD];
  const inn2Batting = [...CHENNAI_SQUAD];
  if (profile.swapBattingOrder) {
    [inn1Batting[0], inn1Batting[2]] = [inn1Batting[2], inn1Batting[0]];
    [inn2Batting[1], inn2Batting[3]] = [inn2Batting[3], inn2Batting[1]];
  }

  const inn1 = generateInningsDeliveries({
    innings: 1,
    battingSquad: inn1Batting,
    bowlingOrder: CHENNAI_BOWLING_ORDER,
    aggression: profile.inn1Aggression,
    wicketRate: profile.wicketRate,
    extraRate: profile.extraRate,
    target: null,
    rng,
  });

  const target = inn1.runs + 1;

  const inn2 = generateInningsDeliveries({
    innings: 2,
    battingSquad: inn2Batting,
    bowlingOrder: MUMBAI_BOWLING_ORDER,
    aggression: profile.inn2Aggression,
    wicketRate: profile.wicketRate,
    extraRate: profile.extraRate,
    target,
    rng,
  });

  return {
    id: profile.id,
    name: profile.name,
    seed: profile.seed,
    teamA,
    teamB,
    deliveries: [...inn1.deliveries, ...inn2.deliveries],
  };
}

let cachedScripts: Map<string, MatchScript> | null = null;

function ensureScripts(): Map<string, MatchScript> {
  if (!cachedScripts) {
    cachedScripts = new Map();
    for (const profile of SCRIPT_PROFILES) {
      cachedScripts.set(profile.id, buildScript(profile));
    }
  }
  return cachedScripts;
}

export function getAllScripts(): MatchScript[] {
  return Array.from(ensureScripts().values());
}

export function getScriptById(scriptId: string): MatchScript {
  const scripts = ensureScripts();
  return scripts.get(scriptId) ?? scripts.get('script-01')!;
}

export function pickRandomScriptId(excludeScriptId?: string): string {
  const all = getAllScripts();
  const candidates = excludeScriptId ? all.filter((s) => s.id !== excludeScriptId) : all;
  const idx = Math.floor(Math.random() * candidates.length);
  return candidates[idx]?.id ?? 'script-01';
}

export function scriptDeliveryToBallInput(
  matchId: string,
  cycle: number,
  seq: number,
  scriptId: string,
  d: ScriptDelivery,
): BallInput {
  return {
    seq,
    matchId,
    cycle,
    innings: d.innings,
    over: d.over,
    deliveryInOver: d.deliveryInOver,
    runsOffBat: d.runsOffBat,
    extrasType: d.extrasType,
    extrasRuns: d.extrasRuns,
    isWicket: d.isWicket,
    wicketKind: d.wicketKind,
    dismissedBatter: d.dismissedBatter,
    striker: d.striker,
    nonStriker: d.nonStriker,
    bowler: d.bowler,
    scriptId,
    ballKey: d.ballKey,
  };
}
