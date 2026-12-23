import { getPool } from '../db/pool.js';
import { AppError } from '../middleware/error.js';
import { deriveMatchScoreboard, runsToBucket } from './scoring.js';
import { mapBallRow, type DbBallRow, type DbMatchRow } from './simulator.js';
import type { MatchScoreboard, PredictionBucket } from './types.js';

const BUCKET_ORDER: PredictionBucket[] = ['0-5', '6-10', '11+'];

export interface PredictionRecord {
  id: number;
  userId: number;
  matchId: string;
  cycle: number;
  innings: 1 | 2;
  over: number;
  bucket: PredictionBucket;
  points: number | null;
  settledAt: string | null;
  createdAt: string;
}

export interface LeaderboardEntry {
  rank: number;
  userId: number;
  name: string;
  totalPoints: number;
  predictionsCount: number;
  exactHits: number;
  accuracyPct: number;
  currentStreak: number;
}

export interface FanOfTheOver {
  userId: number;
  name: string;
  cycle: number;
  innings: 1 | 2;
  over: number;
  bucket: PredictionBucket;
  points: number;
}

export function calculateBucketPoints(
  predicted: PredictionBucket,
  actualRuns: number,
): { points: 10 | 3 | 0; actualBucket: PredictionBucket } {
  const actualBucket = runsToBucket(actualRuns);
  const diff = Math.abs(BUCKET_ORDER.indexOf(predicted) - BUCKET_ORDER.indexOf(actualBucket));
  const points = diff === 0 ? 10 : diff === 1 ? 3 : 0;
  return { points, actualBucket };
}

interface DbPredictionRow {
  id: number;
  user_id: number;
  match_id: string;
  cycle: number;
  innings: number;
  over_num: number;
  bucket: PredictionBucket;
  points: number | null;
  settled_at: Date | null;
  created_at: Date;
}

function mapPredictionRow(row: DbPredictionRow): PredictionRecord {
  return {
    id: Number(row.id),
    userId: Number(row.user_id),
    matchId: row.match_id,
    cycle: Number(row.cycle),
    innings: Number(row.innings) as 1 | 2,
    over: Number(row.over_num),
    bucket: row.bucket,
    points: row.points !== null ? Number(row.points) : null,
    settledAt: row.settled_at ? row.settled_at.toISOString() : null,
    createdAt: row.created_at.toISOString(),
  };
}

/**
 * Places a prediction inside a transaction locked against the match row.
 * Rejects with 409 if the target over's first delivery has already been bowled,
 * if it is not the currently open next over, or if the user already predicted it.
 */
export async function placePrediction(params: {
  userId: number;
  matchId: string;
  innings: 1 | 2;
  over: number;
  bucket: PredictionBucket;
}): Promise<PredictionRecord> {
  const pool = getPool();
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    // Lock match row to serialize against concurrent simulator delivery inserts
    const matchRes = await client.query<DbMatchRow>(
      `SELECT id, title, team_a, team_b, status, current_cycle, current_script_id, last_seq
       FROM matches
       WHERE id = $1
       FOR UPDATE`,
      [params.matchId],
    );
    const match = matchRes.rows[0];
    if (!match) {
      throw new AppError(404, `Match "${params.matchId}" not found`);
    }

    const cycle = Number(match.current_cycle);

    const startedRes = await client.query(
      `SELECT 1 FROM balls
       WHERE match_id = $1 AND cycle = $2 AND innings = $3 AND over_num = $4
       LIMIT 1`,
      [params.matchId, cycle, params.innings, params.over],
    );
    if ((startedRes.rowCount ?? 0) > 0) {
      throw new AppError(
        409,
        `Over ${params.over} of innings ${params.innings} is already locked`,
      );
    }

    const ballsRes = await client.query<DbBallRow>(
      `SELECT seq, match_id, cycle, innings, over_num, delivery_in_over,
              runs_off_bat, extras_type, extras_runs, is_wicket, wicket_kind,
              dismissed_batter, striker, non_striker, bowler, script_id, ball_key,
              commentary, created_at
       FROM balls
       WHERE match_id = $1 AND cycle = $2
       ORDER BY seq ASC`,
      [params.matchId, cycle],
    );
    const scoreboard = deriveMatchScoreboard(
      {
        matchId: match.id,
        title: match.title,
        teamA: match.team_a,
        teamB: match.team_b,
        cycle,
        scriptId: match.current_script_id,
      },
      ballsRes.rows.map(mapBallRow),
    );

    if (!scoreboard.openPrediction.isOpen) {
      throw new AppError(409, 'Current match cycle has finished; wait for the next cycle');
    }

    if (
      params.innings !== scoreboard.openPrediction.innings ||
      params.over !== scoreboard.openPrediction.over
    ) {
      if (
        params.innings < scoreboard.openPrediction.innings ||
        (params.innings === scoreboard.openPrediction.innings &&
          params.over < scoreboard.openPrediction.over)
      ) {
        throw new AppError(
          409,
          `Over ${params.over} of innings ${params.innings} is already locked`,
        );
      }
      throw new AppError(
        409,
        `Only the next open over (Innings ${scoreboard.openPrediction.innings}, Over ${scoreboard.openPrediction.over}) accepts predictions`,
      );
    }

    const inserted = await client.query<DbPredictionRow>(
      `INSERT INTO predictions (user_id, match_id, cycle, innings, over_num, bucket)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, user_id, match_id, cycle, innings, over_num, bucket, points, settled_at, created_at`,
      [params.userId, params.matchId, cycle, params.innings, params.over, params.bucket],
    );

    await client.query('COMMIT');
    return mapPredictionRow(inserted.rows[0]);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (typeof err === 'object' && err !== null && 'code' in err && err.code === '23505') {
      throw new AppError(409, 'You already predicted this over');
    }
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Idempotently scores any completed overs in the scoreboard.
 * Uses `AND settled_at IS NULL` so repeated invocations never double-award points.
 * Returns true if at least one prediction was newly settled.
 */
export async function settleCompletedOvers(
  matchId: string,
  scoreboard: MatchScoreboard,
): Promise<boolean> {
  const completedOvers = [
    ...scoreboard.innings1.oversList,
    ...(scoreboard.innings2?.oversList ?? []),
  ].filter((o) => o.isComplete);

  if (completedOvers.length === 0) return false;

  const completedMap = new Map(
    completedOvers.map((over) => [`${over.innings}:${over.over}`, over]),
  );

  const pool = getPool();
  // Fast single-query pre-check avoids opening a transaction or scanning overs when nothing is unsettled
  const candidateRes = await pool.query<{ innings: number; over_num: number }>(
    `SELECT innings, over_num
     FROM predictions
     WHERE match_id = $1
       AND cycle = $2
       AND settled_at IS NULL`,
    [matchId, scoreboard.cycle],
  );
  const hasSettleable = candidateRes.rows.some((row) =>
    completedMap.has(`${row.innings}:${row.over_num}`),
  );
  if (!hasSettleable) return false;

  const client = await pool.connect();
  let settledAny = false;

  try {
    await client.query('BEGIN');

    const pendingRes = await client.query<{
      id: number;
      user_id: number;
      innings: number;
      over_num: number;
      bucket: PredictionBucket;
    }>(
      `SELECT id, user_id, innings, over_num, bucket
       FROM predictions
       WHERE match_id = $1
         AND cycle = $2
         AND settled_at IS NULL
       FOR UPDATE`,
      [matchId, scoreboard.cycle],
    );

    const userTotals = new Map<number, { points: number; count: number; exact: number }>();

    for (const pred of pendingRes.rows) {
      const overSummary = completedMap.get(`${pred.innings}:${pred.over_num}`);
      if (!overSummary) continue;

      const { points } = calculateBucketPoints(pred.bucket, overSummary.runs);
      const updRes = await client.query<{ user_id: number; points: number }>(
        `UPDATE predictions
         SET points = $2, settled_at = NOW()
         WHERE id = $1 AND settled_at IS NULL
         RETURNING user_id, points`,
        [pred.id, points],
      );
      const row = updRes.rows[0];
      if (!row) continue;

      settledAny = true;
      const userId = Number(row.user_id);
      const prev = userTotals.get(userId) ?? { points: 0, count: 0, exact: 0 };
      prev.points += points;
      prev.count += 1;
      if (points === 10) prev.exact += 1;
      userTotals.set(userId, prev);
    }

    for (const [userId, delta] of userTotals) {
      await client.query(
        `INSERT INTO leaderboard_scores (match_id, user_id, total_points, predictions_count, exact_hits, updated_at)
         VALUES ($1, $2, $3, $4, $5, NOW())
         ON CONFLICT (match_id, user_id) DO UPDATE
           SET total_points = leaderboard_scores.total_points + EXCLUDED.total_points,
               predictions_count = leaderboard_scores.predictions_count + EXCLUDED.predictions_count,
               exact_hits = leaderboard_scores.exact_hits + EXCLUDED.exact_hits,
               updated_at = NOW()`,
        [matchId, userId, delta.points, delta.count, delta.exact],
      );
    }

    await client.query('COMMIT');
    return settledAny;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function getMatchLeaderboard(matchId: string): Promise<LeaderboardEntry[]> {
  const pool = getPool();
  const exists = await pool.query('SELECT 1 FROM matches WHERE id = $1', [matchId]);
  if (exists.rowCount === 0) {
    throw new AppError(404, `Match "${matchId}" not found`);
  }

  const res = await pool.query<{
    user_id: number;
    name: string;
    total_points: number;
    predictions_count: number;
    exact_hits: number;
  }>(
    `SELECT ls.user_id, u.name, ls.total_points, ls.predictions_count, ls.exact_hits
     FROM leaderboard_scores ls
     JOIN users u ON u.id = ls.user_id
     WHERE ls.match_id = $1
     ORDER BY ls.total_points DESC, ls.exact_hits DESC, ls.predictions_count ASC, ls.user_id ASC
     LIMIT 50`,
    [matchId],
  );

  const userIds = res.rows.map((r) => Number(r.user_id));
  const streakByUser = new Map<number, number>();
  if (userIds.length > 0) {
    const settledRows = await pool.query<{ user_id: number; points: number }>(
      `SELECT user_id, COALESCE(points, 0)::int AS points
       FROM predictions
       WHERE match_id = $1 AND settled_at IS NOT NULL AND user_id = ANY($2::int[])
       ORDER BY user_id ASC, cycle DESC, innings DESC, over_num DESC, id DESC`,
      [matchId, userIds],
    );
    const broken = new Set<number>();
    for (const row of settledRows.rows) {
      const uid = Number(row.user_id);
      if (broken.has(uid)) continue;
      if (Number(row.points) > 0) {
        streakByUser.set(uid, (streakByUser.get(uid) ?? 0) + 1);
      } else {
        broken.add(uid);
      }
    }
  }

  return res.rows.map((r, idx) => {
    const uid = Number(r.user_id);
    const count = Number(r.predictions_count);
    const exact = Number(r.exact_hits);
    return {
      rank: idx + 1,
      userId: uid,
      name: r.name,
      totalPoints: Number(r.total_points),
      predictionsCount: count,
      exactHits: exact,
      accuracyPct: count > 0 ? Math.round((exact / count) * 100) : 0,
      currentStreak: streakByUser.get(uid) ?? 0,
    };
  });
}

export async function getFanOfTheOver(matchId: string): Promise<FanOfTheOver | null> {
  const pool = getPool();
  const latestOverRes = await pool.query<{
    cycle: number;
    innings: number;
    over_num: number;
  }>(
    `SELECT cycle, innings, over_num
     FROM predictions
     WHERE match_id = $1 AND settled_at IS NOT NULL
     ORDER BY cycle DESC, innings DESC, over_num DESC
     LIMIT 1`,
    [matchId],
  );
  const latest = latestOverRes.rows[0];
  if (!latest) return null;

  const winnerRes = await pool.query<{
    user_id: number;
    name: string;
    cycle: number;
    innings: number;
    over_num: number;
    bucket: PredictionBucket;
    points: number;
  }>(
    `SELECT p.user_id, u.name, p.cycle, p.innings, p.over_num, p.bucket, COALESCE(p.points, 0)::int AS points
     FROM predictions p
     JOIN users u ON u.id = p.user_id
     WHERE p.match_id = $1
       AND p.cycle = $2
       AND p.innings = $3
       AND p.over_num = $4
       AND p.settled_at IS NOT NULL
       AND p.points > 0
     ORDER BY p.points DESC, p.created_at ASC, p.id ASC
     LIMIT 1`,
    [matchId, latest.cycle, latest.innings, latest.over_num],
  );
  const winner = winnerRes.rows[0];
  if (!winner) return null;

  return {
    userId: Number(winner.user_id),
    name: winner.name,
    cycle: Number(winner.cycle),
    innings: Number(winner.innings) as 1 | 2,
    over: Number(winner.over_num),
    bucket: winner.bucket,
    points: Number(winner.points),
  };
}

export async function getUserMatchPredictions(
  matchId: string,
  userId: number,
): Promise<{ cycle: number; predictions: PredictionRecord[] }> {
  const pool = getPool();
  const matchRes = await pool.query<{ current_cycle: number }>(
    'SELECT current_cycle FROM matches WHERE id = $1',
    [matchId],
  );
  if (matchRes.rowCount === 0) {
    throw new AppError(404, `Match "${matchId}" not found`);
  }
  const cycle = Number(matchRes.rows[0].current_cycle);

  const res = await pool.query<DbPredictionRow>(
    `SELECT id, user_id, match_id, cycle, innings, over_num, bucket, points, settled_at, created_at
     FROM predictions
     WHERE match_id = $1 AND user_id = $2 AND cycle = $3
     ORDER BY innings DESC, over_num DESC`,
    [matchId, userId, cycle],
  );

  return {
    cycle,
    predictions: res.rows.map(mapPredictionRow),
  };
}
