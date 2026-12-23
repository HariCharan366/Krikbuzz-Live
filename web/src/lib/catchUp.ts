import type { BallRecord } from './scoring';

export interface CatchUpSummary {
  count: number;
  runs: number;
  wickets: number;
  boundaries: number;
}

/**
 * Computes compact totals for a replayed missed-ball burst.
 */
export function summarizeReplayBurst(
  balls: ReadonlyArray<Pick<BallRecord, 'totalRunsOnBall' | 'isWicket' | 'runsOffBat'>>,
): CatchUpSummary | null {
  if (balls.length === 0) return null;
  let runs = 0;
  let wickets = 0;
  let boundaries = 0;
  for (const ball of balls) {
    runs += ball.totalRunsOnBall;
    if (ball.isWicket) wickets += 1;
    if (ball.runsOffBat === 4 || ball.runsOffBat === 6) boundaries += 1;
  }
  return { count: balls.length, runs, wickets, boundaries };
}

/**
 * Pure transition for merging an incoming WS ball into single-cycle UI state.
 * Ignores out-of-order frames from prior cycles, resets when a new cycle begins,
 * and deduplicates + sorts ascending by seq within the active cycle.
 */
export function applyIncomingBallToCycleState(
  currentCycle: number,
  currentBalls: ReadonlyArray<BallRecord>,
  incoming: BallRecord,
): { nextCycle: number; balls: BallRecord[]; cycleReset: boolean; ignored: boolean } {
  if (incoming.cycle < currentCycle) {
    return {
      nextCycle: currentCycle,
      balls: [...currentBalls],
      cycleReset: false,
      ignored: true,
    };
  }

  if (incoming.cycle > currentCycle) {
    return {
      nextCycle: incoming.cycle,
      balls: [incoming],
      cycleReset: true,
      ignored: false,
    };
  }

  if (currentBalls.some((b) => b.seq === incoming.seq)) {
    return {
      nextCycle: currentCycle,
      balls: [...currentBalls],
      cycleReset: false,
      ignored: false,
    };
  }

  const nextBalls = [...currentBalls, incoming].sort((a, b) => a.seq - b.seq);
  return {
    nextCycle: currentCycle,
    balls: nextBalls,
    cycleReset: false,
    ignored: false,
  };
}

export interface ReconnectCatchUpTrackerOptions {
  initialWindowMs?: number;
  burstDebounceMs?: number;
}

/**
 * Captures replayed `ball` frames sent immediately AFTER the server's `connected`
 * frame on WS reconnect, then emits one summarized catch-up banner once the burst settles.
 */
export function createReconnectCatchUpTracker(
  onCommit: (summary: CatchUpSummary) => void,
  options: ReconnectCatchUpTrackerOptions = {},
) {
  const initialWindowMs = options.initialWindowMs ?? 450;
  const burstDebounceMs = options.burstDebounceMs ?? 200;

  let baselineSeq: number | null = null;
  let capturing = false;
  let captured: BallRecord[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;

  function clearTimer() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function flush() {
    clearTimer();
    const summary = summarizeReplayBurst(captured);
    baselineSeq = null;
    capturing = false;
    captured = [];
    if (summary) {
      onCommit(summary);
    }
  }

  return {
    markDisconnected(lastSeenSeq: number) {
      if (lastSeenSeq <= 0) return;
      if (baselineSeq === null) {
        baselineSeq = lastSeenSeq;
        captured = [];
      }
      capturing = true;
      clearTimer();
    },

    markConnected() {
      if (baselineSeq === null) return;
      capturing = true;
      clearTimer();
      timer = setTimeout(flush, initialWindowMs);
    },

    recordBall(ball: BallRecord) {
      if (!capturing || baselineSeq === null || ball.seq <= baselineSeq) return;
      if (!captured.some((b) => b.seq === ball.seq)) {
        captured.push(ball);
      }
      clearTimer();
      timer = setTimeout(flush, burstDebounceMs);
    },

    dispose() {
      clearTimer();
      baselineSeq = null;
      capturing = false;
      captured = [];
    },
  };
}
