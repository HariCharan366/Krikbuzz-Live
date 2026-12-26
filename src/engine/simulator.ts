import type pg from 'pg';
import { config } from '../config.js';
import {
  computeMatchAdvisoryLockKeys,
  releaseMatchLock,
  tryAcquireMatchLock,
  type AdvisoryLockKeys,
} from '../db/advisoryLock.js';
import { createDedicatedClient, getDatabaseTarget, getPool } from '../db/pool.js';
import { AppError } from '../middleware/error.js';
import { settleCompletedOvers } from './predictions.js';
import { deriveMatchScoreboard, toBallRecord } from './scoring.js';
import { getScriptById, pickRandomScriptId, type ScriptDelivery } from './scripts.js';
import { defaultMetrics } from '../lib/metrics.js';
import type { BallRecord, MatchScoreboard } from './types.js';

export const DEMO_MATCH_ID = 'demo';
export const DEFAULT_TICK_INTERVAL_MS = 2_500;
export const DEFAULT_LOCK_RETRY_MS = 3_000;
export const DEFAULT_PRUNE_INTERVAL_MS = 5 * 60_000;
export const DEMO_RETENTION_HOURS = 6;

export type BallPersistedListener = (
  ball: BallRecord,
  scoreboard: MatchScoreboard,
  leaderboardUpdated: boolean,
) => void | Promise<void>;

export interface DbBallRow {
  seq: number;
  match_id: string;
  cycle: number;
  innings: number;
  over_num: number;
  delivery_in_over: number;
  runs_off_bat: number;
  extras_type: BallRecord['extrasType'];
  extras_runs: number;
  is_wicket: boolean;
  wicket_kind: BallRecord['wicketKind'];
  dismissed_batter: string | null;
  striker: string;
  non_striker: string;
  bowler: string;
  script_id: string;
  ball_key: string;
  commentary: string | null;
  created_at: Date;
}

export interface DbMatchRow {
  id: string;
  title: string;
  team_a: string;
  team_b: string;
  status: 'live' | 'completed';
  current_cycle: number;
  current_script_id: string;
  last_seq: number;
}

interface DbCteStepRow extends DbBallRow {
  match_title: string;
  match_team_a: string;
  match_team_b: string;
  match_status: 'live' | 'completed';
  match_current_cycle: number;
  match_current_script_id: string;
  match_last_seq: number;
}

interface PreparedStepPlan {
  nextSeq: number;
  cycle: number;
  scriptId: string;
  delivery: ScriptDelivery;
  isNewCycle: boolean;
}

interface LeaderMatchState {
  match: DbMatchRow;
  expectedDbLastSeq: number;
  expectedDbCycle: number;
  lastSeq: number;
  cycle: number;
  scriptId: string;
  cycleBalls: BallRecord[];
  scoreboard: MatchScoreboard;
  preparedNext: PreparedStepPlan;
}

const SINGLE_ROUND_TRIP_STEP_SQL = `
WITH updated_match AS (
  UPDATE matches
  SET last_seq = $2::int,
      current_cycle = $3::int,
      current_script_id = $4::text,
      status = 'live'
  WHERE id = $1::text
    AND last_seq = $18::int
    AND current_cycle = $19::int
  RETURNING id, title, team_a, team_b, status, current_cycle, current_script_id, last_seq
),
inserted_ball AS (
  INSERT INTO balls (
    match_id, seq, cycle, innings, over_num, delivery_in_over,
    runs_off_bat, extras_type, extras_runs, is_wicket, wicket_kind,
    dismissed_batter, striker, non_striker, bowler, script_id, ball_key,
    created_at
  )
  SELECT
    um.id, $2::int, $3::int, $5::smallint, $6::smallint, $7::smallint,
    $8::smallint, $9::text, $10::smallint, $11::boolean, $12::text,
    $13::text, $14::text, $15::text, $16::text, $4::text, $17::text,
    clock_timestamp()
  FROM updated_match um
  RETURNING seq, match_id, cycle, innings, over_num, delivery_in_over,
            runs_off_bat, extras_type, extras_runs, is_wicket, wicket_kind,
            dismissed_batter, striker, non_striker, bowler, script_id, ball_key,
            commentary, created_at
)
SELECT
  ib.seq, ib.match_id, ib.cycle, ib.innings, ib.over_num, ib.delivery_in_over,
  ib.runs_off_bat, ib.extras_type, ib.extras_runs, ib.is_wicket, ib.wicket_kind,
  ib.dismissed_batter, ib.striker, ib.non_striker, ib.bowler, ib.script_id, ib.ball_key,
  ib.commentary, ib.created_at,
  um.title AS match_title,
  um.team_a AS match_team_a,
  um.team_b AS match_team_b,
  um.status AS match_status,
  um.current_cycle AS match_current_cycle,
  um.current_script_id AS match_current_script_id,
  um.last_seq AS match_last_seq
FROM inserted_ball ib
JOIN updated_match um ON um.id = ib.match_id
`;

function computePreparedPlan(
  state: { lastSeq: number; cycle: number; scriptId: string; cycleBalls: BallRecord[] },
  action: 'step' | 'next_cycle' = 'step',
): PreparedStepPlan {
  const script = getScriptById(state.scriptId);
  const { nextIndex, corrupted } = resolveNextDeliveryIndex(script.deliveries, state.cycleBalls);

  if (action === 'next_cycle' || corrupted || nextIndex >= script.deliveries.length) {
    const nextCycle = state.cycle + 1;
    const nextScriptId = pickRandomScriptId(state.scriptId);
    const nextScript = getScriptById(nextScriptId);
    const firstDelivery = nextScript.deliveries[0];
    if (!firstDelivery) {
      throw new Error(`Script "${nextScriptId}" has no deliveries`);
    }
    return {
      nextSeq: state.lastSeq + 1,
      cycle: nextCycle,
      scriptId: nextScriptId,
      delivery: firstDelivery,
      isNewCycle: true,
    };
  }

  const delivery = script.deliveries[nextIndex];
  if (!delivery) {
    throw new Error(`Script "${state.scriptId}" has no delivery at index ${nextIndex}`);
  }
  return {
    nextSeq: state.lastSeq + 1,
    cycle: state.cycle,
    scriptId: state.scriptId,
    delivery,
    isNewCycle: false,
  };
}

export function mapBallRow(row: DbBallRow): BallRecord {
  return toBallRecord({
    seq: Number(row.seq),
    matchId: row.match_id,
    cycle: Number(row.cycle),
    innings: Number(row.innings) as 1 | 2,
    over: Number(row.over_num),
    deliveryInOver: Number(row.delivery_in_over),
    runsOffBat: Number(row.runs_off_bat),
    extrasType: row.extras_type,
    extrasRuns: Number(row.extras_runs),
    isWicket: Boolean(row.is_wicket),
    wicketKind: row.wicket_kind,
    dismissedBatter: row.dismissed_batter,
    striker: row.striker,
    nonStriker: row.non_striker,
    bowler: row.bowler,
    scriptId: row.script_id,
    ballKey: row.ball_key,
    commentary: row.commentary,
    createdAt: row.created_at,
  });
}

export function resolveDemoRetentionHours(raw: string | undefined = process.env.DEMO_RETENTION_HOURS): number {
  if (raw === undefined || raw.trim() === '') {
    return DEMO_RETENTION_HOURS;
  }
  const parsed = Number(raw.trim());
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEMO_RETENTION_HOURS;
}

export async function pruneDemoBallsOlderThan(
  retentionHours: number = DEMO_RETENTION_HOURS,
  matchId: string = DEMO_MATCH_ID,
  options: { preserveCurrentCycle?: boolean } = {},
): Promise<number> {
  if (!Number.isFinite(retentionHours) || retentionHours <= 0) {
    return 0;
  }
  const pool = getPool();
  const res = options.preserveCurrentCycle
    ? await pool.query(
        `DELETE FROM balls
         WHERE match_id = $1
           AND created_at < NOW() - ($2::numeric * INTERVAL '1 hour')
           AND cycle < COALESCE((SELECT current_cycle FROM matches WHERE id = $1), 2147483647)`,
        [matchId, retentionHours],
      )
    : await pool.query(
        `DELETE FROM balls
         WHERE match_id = $1
           AND created_at < NOW() - ($2::numeric * INTERVAL '1 hour')`,
        [matchId, retentionHours],
      );
  return res.rowCount ?? 0;
}

/**
 * Resolves the next 0-based delivery index in `deliveries` using the last
 * persisted `ballKey` in the cycle rather than `cycleBalls.length`, preventing
 * index rewind if earlier balls were pruned. Flags duplicate `ballKey` history.
 */
export function resolveNextDeliveryIndex(
  deliveries: ReadonlyArray<{ ballKey: string }>,
  cycleBalls: ReadonlyArray<{ ballKey: string }>,
): { nextIndex: number; corrupted: boolean } {
  if (cycleBalls.length === 0) {
    return { nextIndex: 0, corrupted: false };
  }

  const seenKeys = new Set<string>();
  for (const ball of cycleBalls) {
    seenKeys.add(ball.ballKey);
  }
  const corrupted = seenKeys.size < cycleBalls.length;

  const lastKey = cycleBalls[cycleBalls.length - 1].ballKey;
  let lastIdx = -1;
  for (let i = deliveries.length - 1; i >= 0; i -= 1) {
    if (deliveries[i].ballKey === lastKey) {
      lastIdx = i;
      break;
    }
  }

  const nextIndex = lastIdx >= 0 ? lastIdx + 1 : cycleBalls.length;
  return { nextIndex, corrupted };
}

export async function loadCurrentCycleScoreboard(matchId: string): Promise<{
  match: DbMatchRow;
  balls: BallRecord[];
  scoreboard: MatchScoreboard;
} | null> {
  const pool = getPool();
  const client = await pool.connect();
  try {
    // Use REPEATABLE READ snapshot so matches.current_cycle and balls belong to the exact same commit point
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');

    const matchRes = await client.query<DbMatchRow>(
      `SELECT id, title, team_a, team_b, status, current_cycle, current_script_id, last_seq
       FROM matches
       WHERE id = $1`,
      [matchId],
    );
    const match = matchRes.rows[0];
    if (!match) {
      await client.query('COMMIT');
      return null;
    }

    const ballsRes = await client.query<DbBallRow>(
      `SELECT seq, match_id, cycle, innings, over_num, delivery_in_over,
              runs_off_bat, extras_type, extras_runs, is_wicket, wicket_kind,
              dismissed_batter, striker, non_striker, bowler, script_id, ball_key,
              commentary, created_at
       FROM balls
       WHERE match_id = $1 AND cycle = $2
       ORDER BY seq ASC`,
      [matchId, match.current_cycle],
    );

    await client.query('COMMIT');

    const balls = ballsRes.rows.map(mapBallRow);
    const scoreboard = deriveMatchScoreboard(
      {
        matchId: match.id,
        title: match.title,
        teamA: match.team_a,
        teamB: match.team_b,
        cycle: Number(match.current_cycle),
        scriptId: match.current_script_id,
      },
      balls,
    );

    return { match, balls, scoreboard };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export interface SimulatorOptions {
  matchId?: string;
  tickIntervalMs?: number;
  lockRetryMs?: number;
  pruneIntervalMs?: number;
}

/**
 * Single-leader cricket match simulator.
 * Holds a PostgreSQL session advisory lock on one dedicated pg.Client outside
 * the query pool. If that connection drops, stops ticking and retries lock
 * acquisition. Serializes both scheduled ticks and admin simulate steps so
 * `seq` never collides.
 */
export class MatchSimulator {
  readonly matchId: string;
  private readonly tickIntervalMs: number;
  private readonly lockRetryMs: number;
  private readonly pruneIntervalMs: number;

  private lockClient: pg.Client | null = null;
  private lockKeys: AdvisoryLockKeys | null = null;
  private isLeader = false;
  private started = false;
  private stopping = false;

  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private pruneTimer: ReturnType<typeof setInterval> | null = null;
  private lockHealthTimer: ReturnType<typeof setInterval> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private consecutiveTickFailures = 0;
  private stepChain: Promise<unknown> = Promise.resolve();
  private settlementChain: Promise<unknown> = Promise.resolve();
  private leaderStates = new Map<string, LeaderMatchState>();
  private listeners: BallPersistedListener[] = [];
  private leaderboardListeners: Array<(matchId: string) => void | Promise<void>> = [];

  constructor(options: SimulatorOptions = {}) {
    this.matchId = options.matchId ?? DEMO_MATCH_ID;
    this.tickIntervalMs = options.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS;
    this.lockRetryMs = options.lockRetryMs ?? DEFAULT_LOCK_RETRY_MS;
    this.pruneIntervalMs = options.pruneIntervalMs ?? DEFAULT_PRUNE_INTERVAL_MS;
  }

  onBallPersisted(listener: BallPersistedListener): () => void {
    this.listeners.push(listener);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== listener);
    };
  }

  onLeaderboardUpdated(listener: (matchId: string) => void | Promise<void>): () => void {
    this.leaderboardListeners.push(listener);
    return () => {
      this.leaderboardListeners = this.leaderboardListeners.filter((l) => l !== listener);
    };
  }

  get leaderActive(): boolean {
    return this.isLeader;
  }

  assertSafeSchema(): void {
    const target = getDatabaseTarget();
    if (config.nodeEnv !== 'production' && target.schema.toLowerCase() === 'public') {
      throw new Error(
        'Refusing to start simulator on schema "public" outside NODE_ENV=production. Set DB_SCHEMA=krikbuzz_dev.',
      );
    }
  }

  async start(): Promise<void> {
    this.assertSafeSchema();
    if (this.started) return;
    this.started = true;
    this.stopping = false;
    await this.attemptLeadership();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.started = false;
    this.clearTimers();

    // Wait for any in-flight serialized step and off-path settlement before releasing lock
    await this.stepChain.catch(() => {});
    await this.settlementChain.catch(() => {});

    const client = this.lockClient;
    const keys = this.lockKeys;
    this.isLeader = false;
    this.lockClient = null;
    this.lockKeys = null;
    this.leaderStates.clear();

    if (client) {
      client.removeAllListeners('error');
      client.removeAllListeners('end');
      if (keys) {
        await releaseMatchLock(client, keys).catch(() => {});
      }
      await client.end().catch(() => {});
    }
  }

  private clearTimers(): void {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    if (this.pruneTimer) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = null;
    }
    if (this.lockHealthTimer) {
      clearInterval(this.lockHealthTimer);
      this.lockHealthTimer = null;
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private scheduleRetry(): void {
    if (this.stopping || !this.started || this.retryTimer) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.attemptLeadership();
    }, this.lockRetryMs);
  }

  private handleLockConnectionLost(reason: string): void {
    if (!this.isLeader && !this.lockClient) return;
    console.warn(`[simulator] Advisory lock connection lost (${reason}); stopping simulator and retrying`);
    this.clearTimers();
    this.isLeader = false;
    this.leaderStates.clear();
    const oldClient = this.lockClient;
    this.lockClient = null;
    this.lockKeys = null;
    if (oldClient) {
      oldClient.removeAllListeners('error');
      oldClient.removeAllListeners('end');
      void oldClient.end().catch(() => {});
    }
    this.scheduleRetry();
  }

  private async attemptLeadership(): Promise<void> {
    if (this.stopping || !this.started || this.isLeader) return;
    this.assertSafeSchema();

    let client: pg.Client | null = null;
    try {
      const target = getDatabaseTarget();
      const keys = computeMatchAdvisoryLockKeys(config.nodeEnv, target.schema, this.matchId);
      client = await createDedicatedClient();

      const acquired = await tryAcquireMatchLock(client, keys);
      if (!acquired) {
        await client.end().catch(() => {});
        console.log('[simulator] Advisory lock held by another instance; retrying...');
        this.scheduleRetry();
        return;
      }

      if (this.stopping || !this.started) {
        await releaseMatchLock(client, keys).catch(() => {});
        await client.end().catch(() => {});
        return;
      }

      this.lockClient = client;
      this.lockKeys = keys;
      this.isLeader = true;

      client.on('error', (err) => this.handleLockConnectionLost(err.message));
      client.on('end', () => this.handleLockConnectionLost('connection ended'));

      console.log(
        `[simulator] Acquired dedicated advisory lock (${keys.namespaceKey}, ${keys.resourceKey}) for match "${this.matchId}"`,
      );

      // Warm leader state before the first tick so hot-path ticks run in 1 DB round trip
      void this.enqueue(async () => {
        if (!this.isLeader || this.stopping) return;
        await this.warmLeaderState(this.matchId);
      }).catch((err) => {
        console.warn('[simulator] Initial state warmup deferred:', err);
      });

      this.tickTimer = setInterval(() => {
        void this.enqueue(async () => {
          if (!this.isLeader || this.stopping) return;
          await this.advanceBallsOnLeader(this.matchId, 1, 'step', { awaitSettlement: false });
          this.consecutiveTickFailures = 0;
        }).catch((err) => {
          this.consecutiveTickFailures += 1;
          console.error('[simulator] Tick error:', err);
          if (this.consecutiveTickFailures >= 2) {
            this.consecutiveTickFailures = 0;
            this.handleLockConnectionLost('repeated DB step failures');
          }
        });
      }, this.tickIntervalMs);

      this.lockHealthTimer = setInterval(() => {
        const clientRef = this.lockClient;
        if (!clientRef || !this.isLeader || this.stopping) return;
        void clientRef.query('SELECT 1').catch((err) => {
          this.handleLockConnectionLost(
            err instanceof Error ? err.message : 'advisory lock keepalive failed',
          );
        });
      }, Math.max(10_000, this.lockRetryMs * 5));

      const configuredRetentionHours = resolveDemoRetentionHours();
      if (configuredRetentionHours > 0) {
        void pruneDemoBallsOlderThan(configuredRetentionHours, this.matchId, {
          preserveCurrentCycle: true,
        }).catch((err) => {
          console.error('[simulator] Initial prune error:', err);
        });
        this.pruneTimer = setInterval(() => {
          void pruneDemoBallsOlderThan(configuredRetentionHours, this.matchId, {
            preserveCurrentCycle: true,
          }).catch((err) => {
            console.error('[simulator] Prune error:', err);
          });
        }, this.pruneIntervalMs);
      }
    } catch (err) {
      if (client) {
        await client.end().catch(() => {});
      }
      console.warn(
        '[simulator] Lock acquisition attempt failed; retrying:',
        err instanceof Error ? err.message : String(err),
      );
      this.scheduleRetry();
    }
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.stepChain.then(fn, fn);
    this.stepChain = next.catch(() => {});
    return next;
  }

  /**
   * Executes manual admin simulation steps strictly through the lock holder's
   * serialized queue. When the background loop is inactive (e.g. unit/contract tests),
   * acquires a temporary dedicated advisory lock for the operation.
   */
  async stepMatch(
    matchId: string,
    count: number = 1,
    action: 'step' | 'next_cycle' = 'step',
  ): Promise<{ balls: BallRecord[]; scoreboard: MatchScoreboard }> {
    this.assertSafeSchema();
    return this.enqueue(async () => {
      if (this.isLeader && matchId === this.matchId) {
        return this.advanceBallsOnLeader(matchId, count, action);
      }

      const target = getDatabaseTarget();
      const keys = computeMatchAdvisoryLockKeys(config.nodeEnv, target.schema, matchId);
      const tempClient = await createDedicatedClient();
      try {
        const acquired = await tryAcquireMatchLock(tempClient, keys);
        if (!acquired) {
          throw new AppError(
            503,
            'Simulator leadership is held by another active instance; retry via leader',
          );
        }
        try {
          return await this.advanceBallsOnLeader(matchId, count, action);
        } finally {
          await releaseMatchLock(tempClient, keys).catch(() => {});
        }
      } finally {
        await tempClient.end().catch(() => {});
      }
    });
  }

  /**
   * Loads match row, max seq, and current cycle deliveries once (cold start / failover /
   * stale-cache recovery), computes initial scoreboard, and precomputes the next ball.
   */
  private async warmLeaderState(matchId: string): Promise<LeaderMatchState> {
    const pool = getPool();
    const matchRes = await pool.query<DbMatchRow>(
      `SELECT id, title, team_a, team_b, status, current_cycle, current_script_id, last_seq
       FROM matches
       WHERE id = $1`,
      [matchId],
    );
    const match = matchRes.rows[0];
    if (!match) {
      throw new AppError(404, `Match "${matchId}" not found`);
    }

    const cycle = Number(match.current_cycle);
    const dbLastSeq = Number(match.last_seq);

    const [maxRes, existingCycleRes] = await Promise.all([
      pool.query<{ max_seq: number }>(
        `SELECT COALESCE(MAX(seq), 0)::int AS max_seq
         FROM balls
         WHERE match_id = $1`,
        [matchId],
      ),
      pool.query<DbBallRow>(
        `SELECT seq, match_id, cycle, innings, over_num, delivery_in_over,
                runs_off_bat, extras_type, extras_runs, is_wicket, wicket_kind,
                dismissed_batter, striker, non_striker, bowler, script_id, ball_key,
                commentary, created_at
         FROM balls
         WHERE match_id = $1 AND cycle = $2
         ORDER BY seq ASC`,
        [matchId, cycle],
      ),
    ]);

    const maxBallSeq = Number(maxRes.rows[0]?.max_seq ?? 0);
    const lastSeq = Math.max(dbLastSeq, maxBallSeq);
    const cycleBalls = existingCycleRes.rows.map(mapBallRow);
    const scoreboard = deriveMatchScoreboard(
      {
        matchId: match.id,
        title: match.title,
        teamA: match.team_a,
        teamB: match.team_b,
        cycle,
        scriptId: match.current_script_id,
      },
      cycleBalls,
    );

    const state: LeaderMatchState = {
      match,
      expectedDbLastSeq: dbLastSeq,
      expectedDbCycle: cycle,
      lastSeq,
      cycle,
      scriptId: match.current_script_id,
      cycleBalls,
      scoreboard,
      preparedNext: computePreparedPlan({
        lastSeq,
        cycle,
        scriptId: match.current_script_id,
        cycleBalls,
      }),
    };

    this.leaderStates.set(matchId, state);
    return state;
  }

  private async executeSingleRoundTripStep(
    matchId: string,
    expectedDbLastSeq: number,
    expectedDbCycle: number,
    plan: PreparedStepPlan,
  ): Promise<DbCteStepRow | null> {
    const pool = getPool();
    const { delivery } = plan;
    const res = await pool.query<DbCteStepRow>(SINGLE_ROUND_TRIP_STEP_SQL, [
      matchId,
      plan.nextSeq,
      plan.cycle,
      plan.scriptId,
      delivery.innings,
      delivery.over,
      delivery.deliveryInOver,
      delivery.runsOffBat,
      delivery.extrasType,
      delivery.extrasRuns,
      delivery.isWicket,
      delivery.wicketKind,
      delivery.dismissedBatter,
      delivery.striker,
      delivery.nonStriker,
      delivery.bowler,
      delivery.ballKey,
      expectedDbLastSeq,
      expectedDbCycle,
    ]);
    return res.rows[0] ?? null;
  }

  private enqueueSettlement(matchId: string, scoreboard: MatchScoreboard): Promise<void> {
    const run = async () => {
      try {
        const leaderboardUpdated = await settleCompletedOvers(matchId, scoreboard);
        if (leaderboardUpdated) {
          for (const lbListener of this.leaderboardListeners) {
            try {
              await lbListener(matchId);
            } catch (err) {
              console.error('[simulator] Leaderboard listener error:', err);
            }
          }
        }
      } catch (err) {
        console.error('[simulator] Settlement error:', err);
      }
    };
    const next = this.settlementChain.then(run, run);
    this.settlementChain = next.catch(() => {});
    return next;
  }

  private async advanceBallsOnLeader(
    matchId: string,
    count: number,
    action: 'step' | 'next_cycle',
    options: { awaitSettlement?: boolean } = {},
  ): Promise<{ balls: BallRecord[]; scoreboard: MatchScoreboard }> {
    const awaitSettlement = options.awaitSettlement ?? true;
    const persistedBalls: BallRecord[] = [];
    let latestScoreboard: MatchScoreboard | null = null;
    let lastSettlePromise: Promise<void> | null = null;

    for (let stepIdx = 0; stepIdx < count; stepIdx += 1) {
      const stepAction = stepIdx === 0 ? action : 'step';
      let state = this.leaderStates.get(matchId);
      if (!state) {
        state = await this.warmLeaderState(matchId);
      }

      let plan =
        stepAction === 'next_cycle'
          ? computePreparedPlan(state, 'next_cycle')
          : state.preparedNext;

      let cteRow = await this.executeSingleRoundTripStep(
        matchId,
        state.expectedDbLastSeq,
        state.expectedDbCycle,
        plan,
      );
      let commitDonePerf = performance.now();

      // Recover cleanly once if DB row changed externally (e.g. test TRUNCATE / manual edit)
      if (!cteRow) {
        this.leaderStates.delete(matchId);
        state = await this.warmLeaderState(matchId);
        plan =
          stepAction === 'next_cycle'
            ? computePreparedPlan(state, 'next_cycle')
            : state.preparedNext;
        cteRow = await this.executeSingleRoundTripStep(
          matchId,
          state.expectedDbLastSeq,
          state.expectedDbCycle,
          plan,
        );
        commitDonePerf = performance.now();
        if (!cteRow) {
          throw new Error(`Failed to advance match "${matchId}" atomically`);
        }
      }

      const insertedBall = mapBallRow(cteRow);
      const cycleBallsAfter = plan.isNewCycle ? [insertedBall] : [...state.cycleBalls, insertedBall];
      const matchMeta: DbMatchRow = {
        id: matchId,
        title: cteRow.match_title,
        team_a: cteRow.match_team_a,
        team_b: cteRow.match_team_b,
        status: cteRow.match_status,
        current_cycle: Number(cteRow.match_current_cycle),
        current_script_id: cteRow.match_current_script_id,
        last_seq: Number(cteRow.match_last_seq),
      };

      latestScoreboard = deriveMatchScoreboard(
        {
          matchId: matchMeta.id,
          title: matchMeta.title,
          teamA: matchMeta.team_a,
          teamB: matchMeta.team_b,
          cycle: matchMeta.current_cycle,
          scriptId: matchMeta.current_script_id,
        },
        cycleBallsAfter,
      );

      // Update in-memory leader state and precompute the next ball off-wire
      state.match = matchMeta;
      state.expectedDbLastSeq = matchMeta.last_seq;
      state.expectedDbCycle = matchMeta.current_cycle;
      state.lastSeq = insertedBall.seq;
      state.cycle = matchMeta.current_cycle;
      state.scriptId = matchMeta.current_script_id;
      state.cycleBalls = cycleBallsAfter;
      state.scoreboard = latestScoreboard;
      state.preparedNext = computePreparedPlan(state, 'step');

      persistedBalls.push(insertedBall);

      // Persist-before-broadcast: Postgres CTE committed above; broadcast immediately now
      for (const listener of this.listeners) {
        try {
          await listener(insertedBall, latestScoreboard, false);
        } catch (err) {
          console.error('[simulator] Listener error after persist:', err);
        }
      }
      defaultMetrics.recordCommitToBroadcastLatency(performance.now() - commitDonePerf);

      // Keep prediction settlement completely off the tick/broadcast critical path
      lastSettlePromise = this.enqueueSettlement(matchId, latestScoreboard);
    }

    if (awaitSettlement && lastSettlePromise) {
      await lastSettlePromise;
    }

    if (!latestScoreboard) {
      const cached = this.leaderStates.get(matchId);
      if (cached) {
        latestScoreboard = cached.scoreboard;
      } else {
        const loaded = await loadCurrentCycleScoreboard(matchId);
        if (!loaded) throw new AppError(404, `Match "${matchId}" not found`);
        latestScoreboard = loaded.scoreboard;
      }
    }

    return { balls: persistedBalls, scoreboard: latestScoreboard };
  }
}

export const defaultSimulator = new MatchSimulator();
