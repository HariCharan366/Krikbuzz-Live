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
import { getScriptById, pickRandomScriptId } from './scripts.js';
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

export async function pruneDemoBallsOlderThan(
  retentionHours: number = DEMO_RETENTION_HOURS,
  matchId: string = DEMO_MATCH_ID,
  options: { preserveCurrentCycle?: boolean } = {},
): Promise<number> {
  const pool = getPool();
  const res = options.preserveCurrentCycle
    ? await pool.query(
        `DELETE FROM balls
         WHERE match_id = $1
           AND (
             (created_at < NOW() - ($2::numeric * INTERVAL '1 hour')
              AND cycle < COALESCE((SELECT current_cycle FROM matches WHERE id = $1), 2147483647))
             OR created_at < NOW() - INTERVAL '24 hours'
           )`,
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
  const matchRes = await pool.query<DbMatchRow>(
    `SELECT id, title, team_a, team_b, status, current_cycle, current_script_id, last_seq
     FROM matches
     WHERE id = $1`,
    [matchId],
  );
  const match = matchRes.rows[0];
  if (!match) return null;

  const ballsRes = await pool.query<DbBallRow>(
    `SELECT seq, match_id, cycle, innings, over_num, delivery_in_over,
            runs_off_bat, extras_type, extras_runs, is_wicket, wicket_kind,
            dismissed_batter, striker, non_striker, bowler, script_id, ball_key,
            commentary, created_at
     FROM balls
     WHERE match_id = $1 AND cycle = $2
     ORDER BY seq ASC`,
    [matchId, match.current_cycle],
  );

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
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private stepChain: Promise<unknown> = Promise.resolve();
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

    // Wait for any in-flight serialized step to finish before releasing lock
    await this.stepChain.catch(() => {});

    const client = this.lockClient;
    const keys = this.lockKeys;
    this.isLeader = false;
    this.lockClient = null;
    this.lockKeys = null;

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

      this.tickTimer = setInterval(() => {
        void this.enqueue(async () => {
          if (!this.isLeader || this.stopping) return;
          await this.advanceBallsOnLeader(this.matchId, 1, 'step');
        }).catch((err) => {
          console.error('[simulator] Tick error:', err);
        });
      }, this.tickIntervalMs);

      this.pruneTimer = setInterval(() => {
        void pruneDemoBallsOlderThan(DEMO_RETENTION_HOURS, this.matchId, {
          preserveCurrentCycle: true,
        }).catch((err) => {
          console.error('[simulator] Prune error:', err);
        });
      }, this.pruneIntervalMs);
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

  private async advanceBallsOnLeader(
    matchId: string,
    count: number,
    action: 'step' | 'next_cycle',
  ): Promise<{ balls: BallRecord[]; scoreboard: MatchScoreboard }> {
    const pool = getPool();
    const persistedBalls: BallRecord[] = [];
    let latestScoreboard: MatchScoreboard | null = null;

    for (let stepIdx = 0; stepIdx < count; stepIdx += 1) {
      const stepAction = stepIdx === 0 ? action : 'step';
      const client = await pool.connect();
      let insertedBall: BallRecord;
      let cycleBallsAfter: BallRecord[];
      let matchMeta: DbMatchRow;
      let commitDonePerf = 0;

      try {
        await client.query('BEGIN');

        const matchRes = await client.query<DbMatchRow>(
          `SELECT id, title, team_a, team_b, status, current_cycle, current_script_id, last_seq
           FROM matches
           WHERE id = $1
           FOR UPDATE`,
          [matchId],
        );
        const match = matchRes.rows[0];
        if (!match) {
          throw new AppError(404, `Match "${matchId}" not found`);
        }

        const maxRes = await client.query<{ max_seq: number }>(
          `SELECT COALESCE(MAX(seq), 0)::int AS max_seq
           FROM balls
           WHERE match_id = $1`,
          [matchId],
        );
        const maxBallSeq = Number(maxRes.rows[0]?.max_seq ?? 0);
        const nextSeq = Math.max(Number(match.last_seq), maxBallSeq) + 1;

        let cycle = Number(match.current_cycle);
        let scriptId = match.current_script_id;
        let script = getScriptById(scriptId);

        const existingCycleRes = await client.query<DbBallRow>(
          `SELECT seq, match_id, cycle, innings, over_num, delivery_in_over,
                  runs_off_bat, extras_type, extras_runs, is_wicket, wicket_kind,
                  dismissed_batter, striker, non_striker, bowler, script_id, ball_key,
                  commentary, created_at
           FROM balls
           WHERE match_id = $1 AND cycle = $2
           ORDER BY seq ASC`,
          [matchId, cycle],
        );
        let cycleBalls = existingCycleRes.rows.map(mapBallRow);
        let { nextIndex, corrupted } = resolveNextDeliveryIndex(script.deliveries, cycleBalls);

        if (
          stepAction === 'next_cycle' ||
          corrupted ||
          nextIndex >= script.deliveries.length
        ) {
          cycle += 1;
          scriptId = pickRandomScriptId(scriptId);
          script = getScriptById(scriptId);
          cycleBalls = [];
          nextIndex = 0;
        }

        const delivery = script.deliveries[nextIndex];
        if (!delivery) {
          throw new Error(`Script "${scriptId}" has no delivery at index ${nextIndex}`);
        }

        const insertRes = await client.query<DbBallRow>(
          `INSERT INTO balls (
             match_id, seq, cycle, innings, over_num, delivery_in_over,
             runs_off_bat, extras_type, extras_runs, is_wicket, wicket_kind,
             dismissed_batter, striker, non_striker, bowler, script_id, ball_key
           ) VALUES (
             $1, $2, $3, $4, $5, $6,
             $7, $8, $9, $10, $11,
             $12, $13, $14, $15, $16, $17
           )
           RETURNING seq, match_id, cycle, innings, over_num, delivery_in_over,
                     runs_off_bat, extras_type, extras_runs, is_wicket, wicket_kind,
                     dismissed_batter, striker, non_striker, bowler, script_id, ball_key,
                     commentary, created_at`,
          [
            matchId,
            nextSeq,
            cycle,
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
            scriptId,
            delivery.ballKey,
          ],
        );

        await client.query(
          `UPDATE matches
           SET last_seq = $2,
               current_cycle = $3,
               current_script_id = $4,
               status = 'live'
           WHERE id = $1`,
          [matchId, nextSeq, cycle, scriptId],
        );

        await client.query('COMMIT');
        commitDonePerf = performance.now();

        insertedBall = mapBallRow(insertRes.rows[0]);
        cycleBallsAfter = [...cycleBalls, insertedBall];
        matchMeta = {
          ...match,
          current_cycle: cycle,
          current_script_id: scriptId,
          last_seq: nextSeq,
        };
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }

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

      persistedBalls.push(insertedBall);

      // Broadcast the persisted ball before settling predictions so realtime latency stays < 1s
      for (const listener of this.listeners) {
        try {
          await listener(insertedBall, latestScoreboard, false);
        } catch (err) {
          console.error('[simulator] Listener error after persist:', err);
        }
      }
      defaultMetrics.recordCommitToBroadcastLatency(performance.now() - commitDonePerf);

      const leaderboardUpdated = await settleCompletedOvers(matchId, latestScoreboard);
      if (leaderboardUpdated) {
        for (const lbListener of this.leaderboardListeners) {
          try {
            await lbListener(matchId);
          } catch (err) {
            console.error('[simulator] Leaderboard listener error:', err);
          }
        }
      }
    }

    if (!latestScoreboard) {
      const loaded = await loadCurrentCycleScoreboard(matchId);
      if (!loaded) throw new AppError(404, `Match "${matchId}" not found`);
      latestScoreboard = loaded.scoreboard;
    }

    return { balls: persistedBalls, scoreboard: latestScoreboard };
  }
}

export const defaultSimulator = new MatchSimulator();
