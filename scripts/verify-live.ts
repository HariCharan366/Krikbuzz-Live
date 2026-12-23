import { pathToFileURL } from 'node:url';
import type { BallRecord } from '../src/engine/types.js';

export interface LiveStreamValidationResult {
  ok: boolean;
  ballsChecked: number;
  seqRange: [number, number] | null;
  cyclesChecked: number[];
  maxLegalBallsInAnyOver: number;
  errors: string[];
}

function isLegalBall(extrasType: string): boolean {
  return extrasType !== 'wide' && extrasType !== 'noball';
}

/**
 * Validates structural and cricket invariants across an ordered ball stream:
 *  - seq strictly increases with zero gaps
 *  - zero duplicate (cycle, ballKey)
 *  - no over exceeds 6 legal deliveries
 *  - cycle, innings, over, and deliveryInOver boundaries remain consistent
 */
export function validateLiveBallStream(balls: ReadonlyArray<BallRecord>): LiveStreamValidationResult {
  const errors: string[] = [];
  if (balls.length === 0) {
    errors.push('No balls returned from endpoint');
    return {
      ok: false,
      ballsChecked: 0,
      seqRange: null,
      cyclesChecked: [],
      maxLegalBallsInAnyOver: 0,
      errors,
    };
  }

  const seenBallKeys = new Set<string>();
  const legalByOver = new Map<string, number>();
  const firstOverPerCycleInnings = new Map<string, number>();
  const cyclesSeen: number[] = [];
  const cyclesSet = new Set<number>();
  let maxLegal = 0;

  for (let i = 0; i < balls.length; i += 1) {
    const ball = balls[i];

    if (!Number.isInteger(ball.seq) || ball.seq <= 0) {
      errors.push(`Invalid seq ${String(ball.seq)} at index ${i}`);
    }
    if (ball.innings !== 1 && ball.innings !== 2) {
      errors.push(`Invalid innings ${String(ball.innings)} at seq ${ball.seq}`);
    }
    if (ball.over < 1 || ball.over > 20) {
      errors.push(`Invalid over ${String(ball.over)} at seq ${ball.seq}`);
    }
    if (ball.deliveryInOver < 1) {
      errors.push(`Invalid deliveryInOver ${String(ball.deliveryInOver)} at seq ${ball.seq}`);
    }

    if (!cyclesSet.has(ball.cycle)) {
      cyclesSet.add(ball.cycle);
      cyclesSeen.push(ball.cycle);
    }

    const cycleInnKey = `${ball.cycle}:${ball.innings}`;
    if (!firstOverPerCycleInnings.has(cycleInnKey)) {
      firstOverPerCycleInnings.set(cycleInnKey, ball.over);
    }

    const dupKey = `${ball.cycle}:${ball.ballKey}`;
    if (seenBallKeys.has(dupKey)) {
      errors.push(`Duplicate ballKey "${ball.ballKey}" in cycle ${ball.cycle} at seq ${ball.seq}`);
    } else {
      seenBallKeys.add(dupKey);
    }

    const overKey = `${ball.cycle}:${ball.innings}:${ball.over}`;
    const nextLegal = (legalByOver.get(overKey) ?? 0) + (isLegalBall(ball.extrasType) ? 1 : 0);
    legalByOver.set(overKey, nextLegal);
    if (nextLegal > maxLegal) {
      maxLegal = nextLegal;
    }
    if (nextLegal > 6) {
      errors.push(`Over ${overKey} exceeded 6 legal balls (count=${nextLegal}) at seq ${ball.seq}`);
    }

    if (i === 0) continue;

    const prev = balls[i - 1];
    if (ball.seq !== prev.seq + 1) {
      errors.push(`seq gap or out-of-order: expected ${prev.seq + 1}, got ${ball.seq}`);
    }

    if (ball.cycle < prev.cycle) {
      errors.push(`cycle moved backward: ${prev.cycle} -> ${ball.cycle} at seq ${ball.seq}`);
      continue;
    }

    if (ball.cycle > prev.cycle) {
      if (ball.cycle !== prev.cycle + 1) {
        errors.push(`cycle jumped without seq gap: ${prev.cycle} -> ${ball.cycle} at seq ${ball.seq}`);
      }
      if (ball.innings !== 1 || ball.over !== 1 || ball.deliveryInOver !== 1) {
        errors.push(
          `Cycle ${ball.cycle} did not start at 1:1:1 (got ${ball.innings}:${ball.over}:${ball.deliveryInOver}) at seq ${ball.seq}`,
        );
      }
      continue;
    }

    // Same cycle: validate script consistency and innings/over/delivery progression
    if (ball.scriptId !== prev.scriptId) {
      errors.push(
        `scriptId changed mid-cycle ${ball.cycle}: ${prev.scriptId} -> ${ball.scriptId} at seq ${ball.seq}`,
      );
    }

    if (ball.innings < prev.innings) {
      errors.push(
        `innings moved backward in cycle ${ball.cycle}: ${prev.innings} -> ${ball.innings} at seq ${ball.seq}`,
      );
      continue;
    }

    if (ball.innings > prev.innings) {
      if (ball.over !== 1 || ball.deliveryInOver !== 1) {
        errors.push(
          `Cycle ${ball.cycle} innings ${ball.innings} did not start at over 1 ball 1 (got ${ball.over}:${ball.deliveryInOver}) at seq ${ball.seq}`,
        );
      }
      continue;
    }

    // Same cycle & innings
    if (ball.over < prev.over) {
      errors.push(
        `over moved backward in ${cycleInnKey}: ${prev.over} -> ${ball.over} at seq ${ball.seq}`,
      );
    } else if (ball.over > prev.over + 1) {
      errors.push(
        `over skipped in ${cycleInnKey}: ${prev.over} -> ${ball.over} at seq ${ball.seq}`,
      );
    } else if (ball.over === prev.over) {
      if (ball.deliveryInOver <= prev.deliveryInOver) {
        errors.push(
          `deliveryInOver did not advance in ${overKey}: ${prev.deliveryInOver} -> ${ball.deliveryInOver} at seq ${ball.seq}`,
        );
      }
    } else {
      // ball.over === prev.over + 1
      if (ball.deliveryInOver !== 1) {
        errors.push(
          `Over ${overKey} did not start at delivery 1 (got ${ball.deliveryInOver}) at seq ${ball.seq}`,
        );
      }
      const firstOver = firstOverPerCycleInnings.get(cycleInnKey) ?? prev.over;
      if (prev.over > firstOver) {
        const prevLegal = legalByOver.get(`${cycleInnKey}:${prev.over}`) ?? 0;
        if (prevLegal !== 6) {
          errors.push(
            `Over ${cycleInnKey}:${prev.over} ended prematurely with ${prevLegal} legal balls before over ${ball.over} at seq ${ball.seq}`,
          );
        }
      }
    }
  }

  return {
    ok: errors.length === 0,
    ballsChecked: balls.length,
    seqRange: [balls[0].seq, balls[balls.length - 1].seq],
    cyclesChecked: cyclesSeen,
    maxLegalBallsInAnyOver: maxLegal,
    errors,
  };
}

function parseCliArgs(argv: string[]): { baseUrl: string; since?: number } {
  let baseUrl = 'http://localhost:3000';
  let since: number | undefined;

  for (const arg of argv) {
    if (arg.startsWith('--since=')) {
      const parsed = Number(arg.slice('--since='.length));
      if (!Number.isInteger(parsed) || parsed < 0) {
        throw new Error(`Invalid --since value: ${arg}`);
      }
      since = parsed;
    } else if (arg.startsWith('--url=')) {
      baseUrl = arg.slice('--url='.length);
    } else if (arg.startsWith('http://') || arg.startsWith('https://')) {
      baseUrl = arg;
    }
  }

  return { baseUrl: baseUrl.replace(/\/+$/, ''), since };
}

async function main() {
  const { baseUrl, since: explicitSince } = parseCliArgs(process.argv.slice(2));
  let since = explicitSince;

  if (since === undefined) {
    const detailRes = await fetch(`${baseUrl}/api/matches/demo`);
    if (!detailRes.ok) {
      console.error(`[verify-live] GET /api/matches/demo failed: HTTP ${detailRes.status}`);
      process.exit(1);
    }
    const detail = (await detailRes.json()) as {
      match: { lastSeq: number; currentCycle: number };
      balls: BallRecord[];
    };
    since =
      detail.balls.length > 0
        ? Math.max(0, detail.balls[0].seq - 1)
        : Math.max(0, detail.match.lastSeq);
  }

  const ballsUrl = `${baseUrl}/api/matches/demo/balls?since=${since}`;
  const res = await fetch(ballsUrl);
  if (!res.ok) {
    console.error(`[verify-live] GET ${ballsUrl} failed: HTTP ${res.status}`);
    process.exit(1);
  }

  const body = (await res.json()) as { balls?: BallRecord[] };
  const result = validateLiveBallStream(body.balls ?? []);
  console.log(
    '[verify-live]',
    JSON.stringify({ url: ballsUrl, since, ...result }, null, 2),
  );

  if (!result.ok) {
    process.exit(1);
  }
}

const isDirectExecution =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectExecution) {
  main().catch((err) => {
    console.error('[verify-live] Fatal:', err);
    process.exit(1);
  });
}
