export type ExtrasType = 'none' | 'wide' | 'noball' | 'bye' | 'legbye';

export type WicketKind =
  | 'bowled'
  | 'caught'
  | 'lbw'
  | 'run_out'
  | 'stumped'
  | 'hit_wicket';

export type PredictionBucket = '0-5' | '6-10' | '11+';

export interface BallInput {
  seq: number;
  matchId: string;
  cycle: number;
  innings: 1 | 2;
  over: number; // 1-based (1..20)
  deliveryInOver: number; // 1-based within over (including extras)
  runsOffBat: number;
  extrasType: ExtrasType;
  extrasRuns: number;
  isWicket: boolean;
  wicketKind: WicketKind | null;
  dismissedBatter: string | null;
  striker: string;
  nonStriker: string;
  bowler: string;
  scriptId: string;
  ballKey: string;
}

export interface BallRecord extends BallInput {
  isLegalBall: boolean;
  totalRunsOnBall: number;
  commentary: string | null;
  createdAt: string;
}

export interface BatterStats {
  name: string;
  runs: number;
  balls: number;
  fours: number;
  sixes: number;
  strikeRate: number;
  isOut: boolean;
  dismissalText: string | null;
}

export interface BowlerStats {
  name: string;
  legalBalls: number;
  overs: string;
  runsConceded: number;
  wickets: number;
  economy: number;
}

export interface OverSummary {
  innings: 1 | 2;
  over: number;
  runs: number;
  wickets: number;
  legalBalls: number;
  isComplete: boolean;
  outcomes: string[];
}

export interface InningsScoreboard {
  innings: 1 | 2;
  battingTeam: string;
  bowlingTeam: string;
  runs: number;
  wickets: number;
  legalBalls: number;
  overs: string;
  runRate: number;
  target: number | null;
  requiredRunRate: number | null;
  runsNeeded: number | null;
  ballsRemaining: number | null;
  striker: string;
  nonStriker: string;
  bowler: string;
  batters: Record<string, BatterStats>;
  bowlers: Record<string, BowlerStats>;
  oversList: OverSummary[];
  isComplete: boolean;
}

export interface OpenPredictionWindow {
  innings: 1 | 2;
  over: number;
  isOpen: boolean;
  lockedOversInCurrentInnings: number;
}

export interface MatchScoreboard {
  matchId: string;
  title: string;
  teamA: string;
  teamB: string;
  cycle: number;
  scriptId: string;
  lastSeq: number;
  currentInnings: 1 | 2;
  innings1: InningsScoreboard;
  innings2: InningsScoreboard | null;
  target: number | null;
  matchComplete: boolean;
  resultText: string | null;
  openPrediction: OpenPredictionWindow;
}

export interface MatchSummary {
  id: string;
  title: string;
  teamA: string;
  teamB: string;
  status: 'live' | 'completed';
  currentCycle: number;
  currentScriptId: string;
  lastSeq: number;
  scoreboard: MatchScoreboard;
}
