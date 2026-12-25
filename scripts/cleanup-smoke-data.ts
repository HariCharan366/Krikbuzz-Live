import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type pg from 'pg';
import { closePool, getDatabaseTarget, getPool } from '../src/db/pool.js';

export const DEFAULT_SMOKE_EMAIL = 'smoke-fan@krikbuzz.live';
export const SMOKE_CHAT_PREFIX = 'Smoke check:';

export interface CleanupAccountSummary {
  id: number;
  email: string;
  name: string;
  role: string;
  createdAt: string;
}

export interface CleanupChatRow {
  id: number;
  matchId: string;
  userId: number;
  userName: string;
  text: string;
  createdAt: string;
}

export interface CleanupPredictionRow {
  id: number;
  userId: number;
  matchId: string;
  cycle: number;
  innings: number;
  overNum: number;
  bucket: string;
  points: number | null;
  settledAt: string | null;
  createdAt: string;
}

export interface CleanupLeaderboardRow {
  matchId: string;
  userId: number;
  totalPoints: number;
  predictionsCount: number;
  exactHits: number;
  updatedAt: string;
}

export interface CleanupReactionRow {
  id: number;
  matchId: string;
  seq: number;
  userId: number;
  emoji: string;
  createdAt: string;
}

export interface LeaderboardPreviewRow {
  matchId: string;
  userId: number;
  name: string;
  totalPoints: number;
  predictionsCount: number;
  exactHits: number;
}

export interface SmokeCleanupPlan {
  schema: string;
  smokeEmail: string;
  accounts: CleanupAccountSummary[];
  ignoredDisplayNameMatches: CleanupAccountSummary[];
  chatMessages: CleanupChatRow[];
  otherUsersWithSmokePrefixCount: number;
  predictions: CleanupPredictionRow[];
  leaderboardScores: CleanupLeaderboardRow[];
  ballReactions: CleanupReactionRow[];
  postCleanupLeaderboardPreview: LeaderboardPreviewRow[];
  remainingCountsAfterCleanup: {
    users: number;
    chatMessages: number;
    predictions: number;
    leaderboardScores: number;
  };
}

export interface SmokeCleanupResult {
  mode: 'dry-run' | 'apply';
  applied: boolean;
  backupFile: string | null;
  deletedCounts: {
    ballReactions: number;
    predictions: number;
    leaderboardScores: number;
    chatMessages: number;
    users: number;
  };
  plan: SmokeCleanupPlan;
}

interface BackupUserRow extends CleanupAccountSummary {
  passwordHash: string;
}

interface SmokeCleanupBackupFile {
  version: 1;
  createdAt: string;
  schema: string;
  smokeEmail: string;
  users: BackupUserRow[];
  chatMessages: CleanupChatRow[];
  predictions: CleanupPredictionRow[];
  leaderboardScores: CleanupLeaderboardRow[];
  ballReactions: CleanupReactionRow[];
}

export interface CleanupOptions {
  apply?: boolean;
  confirmProduction?: boolean;
  allowProdEnv?: boolean;
  backupFile?: string;
  smokeEmail?: string;
}

export function assertProductionMutationAllowed(schema: string, options: {
  confirmProduction?: boolean;
  allowProdEnv?: boolean;
}): void {
  if (schema.toLowerCase() !== 'public') return;
  const allowEnv = options.allowProdEnv ?? process.env.ALLOW_PROD_CLEANUP === '1';
  if (!options.confirmProduction || !allowEnv) {
    throw new Error(
      'Refusing destructive operation on schema "public". Re-run with both --confirm-production AND ALLOW_PROD_CLEANUP=1 after reviewing the dry-run report.',
    );
  }
}

export async function inspectSmokeCleanupPlan(
  client: pg.PoolClient,
  schema: string,
  smokeEmail = process.env.SMOKE_FAN_EMAIL || DEFAULT_SMOKE_EMAIL,
): Promise<{ plan: SmokeCleanupPlan; backupUsers: BackupUserRow[] }> {
  const userRes = await client.query<{
    id: number;
    email: string;
    password_hash: string;
    name: string;
    role: string;
    created_at: Date;
  }>(
    `SELECT id, email, password_hash, name, role, created_at
     FROM users
     WHERE LOWER(email) = LOWER($1)
       AND role = 'fan'
     ORDER BY id ASC`,
    [smokeEmail],
  );

  // Never select accounts for deletion solely by display name; track mismatches only for transparency
  const sameNameOtherEmailRes = await client.query<{
    id: number;
    email: string;
    name: string;
    role: string;
    created_at: Date;
  }>(
    `SELECT id, email, name, role, created_at
     FROM users
     WHERE LOWER(name) = 'smoke test fan'
       AND LOWER(email) <> LOWER($1)
     ORDER BY id ASC`,
    [smokeEmail],
  );

  const backupUsers: BackupUserRow[] = userRes.rows.map((r) => ({
    id: Number(r.id),
    email: r.email,
    passwordHash: r.password_hash,
    name: r.name,
    role: r.role,
    createdAt: new Date(r.created_at).toISOString(),
  }));

  const accounts: CleanupAccountSummary[] = backupUsers.map(({ passwordHash: _ph, ...pub }) => pub);
  const smokeUserIds = accounts.map((u) => u.id);

  const ignoredDisplayNameMatches: CleanupAccountSummary[] = sameNameOtherEmailRes.rows.map((r) => ({
    id: Number(r.id),
    email: r.email,
    name: r.name,
    role: r.role,
    createdAt: new Date(r.created_at).toISOString(),
  }));

  const chatRes =
    smokeUserIds.length > 0
      ? await client.query<{
          id: number;
          match_id: string;
          user_id: number;
          user_name: string;
          text: string;
          created_at: Date;
        }>(
          `SELECT id, match_id, user_id, user_name, text, created_at
           FROM chat_messages
           WHERE user_id = ANY($1::int[])
           ORDER BY id ASC`,
          [smokeUserIds],
        )
      : { rows: [] };

  const otherPrefixRes = await client.query<{ cnt: string }>(
    `SELECT COUNT(*)::text AS cnt
     FROM chat_messages
     WHERE text LIKE $1
       AND NOT (user_id = ANY($2::int[]))`,
    [`${SMOKE_CHAT_PREFIX}%`, smokeUserIds.length > 0 ? smokeUserIds : [-1]],
  );

  const predRes =
    smokeUserIds.length > 0
      ? await client.query<{
          id: number;
          user_id: number;
          match_id: string;
          cycle: number;
          innings: number;
          over_num: number;
          bucket: string;
          points: number | null;
          settled_at: Date | null;
          created_at: Date;
        }>(
          `SELECT id, user_id, match_id, cycle, innings, over_num, bucket, points, settled_at, created_at
           FROM predictions
           WHERE user_id = ANY($1::int[])
           ORDER BY id ASC`,
          [smokeUserIds],
        )
      : { rows: [] };

  const lbRes =
    smokeUserIds.length > 0
      ? await client.query<{
          match_id: string;
          user_id: number;
          total_points: number;
          predictions_count: number;
          exact_hits: number;
          updated_at: Date;
        }>(
          `SELECT match_id, user_id, total_points, predictions_count, exact_hits, updated_at
           FROM leaderboard_scores
           WHERE user_id = ANY($1::int[])
           ORDER BY match_id ASC, user_id ASC`,
          [smokeUserIds],
        )
      : { rows: [] };

  const reactRes =
    smokeUserIds.length > 0
      ? await client.query<{
          id: number;
          match_id: string;
          seq: number;
          user_id: number;
          emoji: string;
          created_at: Date;
        }>(
          `SELECT id, match_id, seq, user_id, emoji, created_at
           FROM ball_reactions
           WHERE user_id = ANY($1::int[])
           ORDER BY id ASC`,
          [smokeUserIds],
        )
      : { rows: [] };

  const remainingLbRes = await client.query<{
    match_id: string;
    user_id: number;
    name: string;
    total_points: number;
    predictions_count: number;
    exact_hits: number;
  }>(
    `SELECT l.match_id, l.user_id, u.name, l.total_points, l.predictions_count, l.exact_hits
     FROM leaderboard_scores l
     JOIN users u ON u.id = l.user_id
     WHERE NOT (l.user_id = ANY($1::int[]))
     ORDER BY l.total_points DESC, l.exact_hits DESC, l.user_id ASC`,
    [smokeUserIds.length > 0 ? smokeUserIds : [-1]],
  );

  const countsRes = await client.query<{
    rem_users: string;
    rem_chat: string;
    rem_preds: string;
    rem_lb: string;
  }>(
    `SELECT
       (SELECT COUNT(*) FROM users WHERE NOT (id = ANY($1::int[])))::text AS rem_users,
       (SELECT COUNT(*) FROM chat_messages WHERE NOT (user_id = ANY($1::int[])))::text AS rem_chat,
       (SELECT COUNT(*) FROM predictions WHERE NOT (user_id = ANY($1::int[])))::text AS rem_preds,
       (SELECT COUNT(*) FROM leaderboard_scores WHERE NOT (user_id = ANY($1::int[])))::text AS rem_lb`,
    [smokeUserIds.length > 0 ? smokeUserIds : [-1]],
  );

  const chatMessages: CleanupChatRow[] = chatRes.rows.map((r) => ({
    id: Number(r.id),
    matchId: r.match_id,
    userId: Number(r.user_id),
    userName: r.user_name,
    text: r.text,
    createdAt: new Date(r.created_at).toISOString(),
  }));

  const predictions: CleanupPredictionRow[] = predRes.rows.map((r) => ({
    id: Number(r.id),
    userId: Number(r.user_id),
    matchId: r.match_id,
    cycle: Number(r.cycle),
    innings: Number(r.innings),
    overNum: Number(r.over_num),
    bucket: r.bucket,
    points: r.points === null ? null : Number(r.points),
    settledAt: r.settled_at ? new Date(r.settled_at).toISOString() : null,
    createdAt: new Date(r.created_at).toISOString(),
  }));

  const leaderboardScores: CleanupLeaderboardRow[] = lbRes.rows.map((r) => ({
    matchId: r.match_id,
    userId: Number(r.user_id),
    totalPoints: Number(r.total_points),
    predictionsCount: Number(r.predictions_count),
    exactHits: Number(r.exact_hits),
    updatedAt: new Date(r.updated_at).toISOString(),
  }));

  const ballReactions: CleanupReactionRow[] = reactRes.rows.map((r) => ({
    id: Number(r.id),
    matchId: r.match_id,
    seq: Number(r.seq),
    userId: Number(r.user_id),
    emoji: r.emoji,
    createdAt: new Date(r.created_at).toISOString(),
  }));

  const postCleanupLeaderboardPreview: LeaderboardPreviewRow[] = remainingLbRes.rows.map((r) => ({
    matchId: r.match_id,
    userId: Number(r.user_id),
    name: r.name,
    totalPoints: Number(r.total_points),
    predictionsCount: Number(r.predictions_count),
    exactHits: Number(r.exact_hits),
  }));

  const c = countsRes.rows[0];
  return {
    plan: {
      schema,
      smokeEmail,
      accounts,
      ignoredDisplayNameMatches,
      chatMessages,
      otherUsersWithSmokePrefixCount: Number(otherPrefixRes.rows[0]?.cnt ?? '0'),
      predictions,
      leaderboardScores,
      ballReactions,
      postCleanupLeaderboardPreview,
      remainingCountsAfterCleanup: {
        users: Number(c?.rem_users ?? '0'),
        chatMessages: Number(c?.rem_chat ?? '0'),
        predictions: Number(c?.rem_preds ?? '0'),
        leaderboardScores: Number(c?.rem_lb ?? '0'),
      },
    },
    backupUsers,
  };
}

export async function runSmokeCleanup(options: CleanupOptions = {}): Promise<SmokeCleanupResult> {
  const target = getDatabaseTarget();
  const schema = target.schema;
  const smokeEmail = options.smokeEmail ?? process.env.SMOKE_FAN_EMAIL ?? DEFAULT_SMOKE_EMAIL;
  const apply = Boolean(options.apply);

  if (apply) {
    assertProductionMutationAllowed(schema, {
      confirmProduction: options.confirmProduction,
      allowProdEnv: options.allowProdEnv,
    });
  }

  const pool = getPool();
  const client = await pool.connect();

  try {
    if (!apply) {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const { plan } = await inspectSmokeCleanupPlan(client, schema, smokeEmail);
      await client.query('ROLLBACK');
      return {
        mode: 'dry-run',
        applied: false,
        backupFile: null,
        deletedCounts: {
          ballReactions: 0,
          predictions: 0,
          leaderboardScores: 0,
          chatMessages: 0,
          users: 0,
        },
        plan,
      };
    }

    await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
    const { plan, backupUsers } = await inspectSmokeCleanupPlan(client, schema, smokeEmail);

    const hasRows =
      plan.accounts.length > 0 ||
      plan.chatMessages.length > 0 ||
      plan.predictions.length > 0 ||
      plan.leaderboardScores.length > 0 ||
      plan.ballReactions.length > 0;

    let backupFile: string | null = null;
    if (hasRows) {
      const ts = new Date().toISOString().replace(/[:.]/g, '-');
      backupFile =
        options.backupFile ??
        path.resolve(process.cwd(), 'tmp', `smoke-cleanup-backup-${schema}-${ts}.json`);
      await fs.mkdir(path.dirname(backupFile), { recursive: true });
      const backupPayload: SmokeCleanupBackupFile = {
        version: 1,
        createdAt: new Date().toISOString(),
        schema,
        smokeEmail,
        users: backupUsers,
        chatMessages: plan.chatMessages,
        predictions: plan.predictions,
        leaderboardScores: plan.leaderboardScores,
        ballReactions: plan.ballReactions,
      };
      await fs.writeFile(backupFile, `${JSON.stringify(backupPayload, null, 2)}\n`, 'utf8');
    }

    const reactionIds = plan.ballReactions.map((r) => r.id);
    const predIds = plan.predictions.map((p) => p.id);
    const chatIds = plan.chatMessages.map((m) => m.id);
    const userIds = plan.accounts.map((u) => u.id);

    const delReactions =
      reactionIds.length > 0
        ? (await client.query('DELETE FROM ball_reactions WHERE id = ANY($1::int[])', [reactionIds])).rowCount ?? 0
        : 0;
    const delPredictions =
      predIds.length > 0
        ? (await client.query('DELETE FROM predictions WHERE id = ANY($1::int[])', [predIds])).rowCount ?? 0
        : 0;

    let delLeaderboard = 0;
    for (const lb of plan.leaderboardScores) {
      const r = await client.query(
        'DELETE FROM leaderboard_scores WHERE match_id = $1 AND user_id = $2',
        [lb.matchId, lb.userId],
      );
      delLeaderboard += r.rowCount ?? 0;
    }

    const delChat =
      chatIds.length > 0
        ? (await client.query('DELETE FROM chat_messages WHERE id = ANY($1::int[])', [chatIds])).rowCount ?? 0
        : 0;

    const delUsers =
      userIds.length > 0
        ? (await client.query('DELETE FROM users WHERE id = ANY($1::int[])', [userIds])).rowCount ?? 0
        : 0;

    await client.query('COMMIT');

    return {
      mode: 'apply',
      applied: true,
      backupFile,
      deletedCounts: {
        ballReactions: delReactions,
        predictions: delPredictions,
        leaderboardScores: delLeaderboard,
        chatMessages: delChat,
        users: delUsers,
      },
      plan,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function restoreSmokeCleanupBackup(
  backupFile: string,
  options: { confirmProduction?: boolean; allowProdEnv?: boolean } = {},
): Promise<{
  restored: {
    users: number;
    chatMessages: number;
    predictions: number;
    leaderboardScores: number;
    ballReactions: number;
  };
}> {
  const raw = await fs.readFile(backupFile, 'utf8');
  const backup = JSON.parse(raw) as SmokeCleanupBackupFile;
  if (backup.version !== 1) {
    throw new Error(`Unsupported backup version: ${String(backup.version)}`);
  }

  const target = getDatabaseTarget();
  assertProductionMutationAllowed(target.schema, {
    confirmProduction: options.confirmProduction,
    allowProdEnv: options.allowProdEnv,
  });

  const pool = getPool();
  const client = await pool.connect();

  try {
    await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');

    let users = 0;
    for (const u of backup.users) {
      const r = await client.query(
        `INSERT INTO users (id, email, password_hash, name, role, created_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (id) DO NOTHING`,
        [u.id, u.email, u.passwordHash, u.name, u.role, u.createdAt],
      );
      users += r.rowCount ?? 0;
    }

    let chatMessages = 0;
    for (const m of backup.chatMessages) {
      const r = await client.query(
        `INSERT INTO chat_messages (id, match_id, user_id, user_name, text, created_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (id) DO NOTHING`,
        [m.id, m.matchId, m.userId, m.userName, m.text, m.createdAt],
      );
      chatMessages += r.rowCount ?? 0;
    }

    let predictions = 0;
    for (const p of backup.predictions) {
      const r = await client.query(
        `INSERT INTO predictions (id, user_id, match_id, cycle, innings, over_num, bucket, points, settled_at, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (id) DO NOTHING`,
        [p.id, p.userId, p.matchId, p.cycle, p.innings, p.overNum, p.bucket, p.points, p.settledAt, p.createdAt],
      );
      predictions += r.rowCount ?? 0;
    }

    let leaderboardScores = 0;
    for (const lb of backup.leaderboardScores) {
      const r = await client.query(
        `INSERT INTO leaderboard_scores (match_id, user_id, total_points, predictions_count, exact_hits, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (match_id, user_id) DO NOTHING`,
        [lb.matchId, lb.userId, lb.totalPoints, lb.predictionsCount, lb.exactHits, lb.updatedAt],
      );
      leaderboardScores += r.rowCount ?? 0;
    }

    let ballReactions = 0;
    for (const react of backup.ballReactions) {
      const r = await client.query(
        `INSERT INTO ball_reactions (id, match_id, seq, user_id, emoji, created_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (id) DO NOTHING`,
        [react.id, react.matchId, react.seq, react.userId, react.emoji, react.createdAt],
      );
      ballReactions += r.rowCount ?? 0;
    }

    // Re-sync sequences safely in case explicit IDs were re-inserted
    await client.query(
      `SELECT setval(pg_get_serial_sequence('users', 'id'), GREATEST((SELECT COALESCE(MAX(id), 1) FROM users), 1))`,
    );
    await client.query(
      `SELECT setval(pg_get_serial_sequence('chat_messages', 'id'), GREATEST((SELECT COALESCE(MAX(id), 1) FROM chat_messages), 1))`,
    );
    await client.query(
      `SELECT setval(pg_get_serial_sequence('predictions', 'id'), GREATEST((SELECT COALESCE(MAX(id), 1) FROM predictions), 1))`,
    );
    await client.query(
      `SELECT setval(pg_get_serial_sequence('ball_reactions', 'id'), GREATEST((SELECT COALESCE(MAX(id), 1) FROM ball_reactions), 1))`,
    );

    await client.query('COMMIT');
    return { restored: { users, chatMessages, predictions, leaderboardScores, ballReactions } };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export function parseCleanupArgs(argv: string[]): {
  mode: 'dry-run' | 'apply' | 'restore';
  confirmProduction: boolean;
  backupFile?: string;
  restoreFile?: string;
  smokeEmail?: string;
} {
  let mode: 'dry-run' | 'apply' | 'restore' = 'dry-run';
  let confirmProduction = false;
  let backupFile: string | undefined;
  let restoreFile: string | undefined;
  let smokeEmail: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--apply') mode = 'apply';
    else if (arg === '--dry-run') mode = 'dry-run';
    else if (arg === '--confirm-production') confirmProduction = true;
    else if (arg.startsWith('--backup-file=')) backupFile = arg.slice('--backup-file='.length);
    else if (arg === '--backup-file' && argv[i + 1]) backupFile = argv[++i];
    else if (arg.startsWith('--restore=')) {
      mode = 'restore';
      restoreFile = arg.slice('--restore='.length);
    } else if (arg === '--restore' && argv[i + 1]) {
      mode = 'restore';
      restoreFile = argv[++i];
    } else if (arg.startsWith('--email=')) smokeEmail = arg.slice('--email='.length);
    else if (arg === '--email' && argv[i + 1]) smokeEmail = argv[++i];
  }

  return { mode, confirmProduction, backupFile, restoreFile, smokeEmail };
}

async function main(): Promise<void> {
  const args = parseCleanupArgs(process.argv.slice(2));
  try {
    if (args.mode === 'restore') {
      if (!args.restoreFile) {
        throw new Error('Missing --restore <backupFilePath>');
      }
      const res = await restoreSmokeCleanupBackup(args.restoreFile, {
        confirmProduction: args.confirmProduction,
      });
      console.log(JSON.stringify({ mode: 'restore', ...res }, null, 2));
      return;
    }

    const res = await runSmokeCleanup({
      apply: args.mode === 'apply',
      confirmProduction: args.confirmProduction,
      backupFile: args.backupFile,
      smokeEmail: args.smokeEmail,
    });
    console.log(JSON.stringify(res, null, 2));
  } finally {
    await closePool();
  }
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isEntrypoint) {
  main().catch((err) => {
    console.error('[cleanup-smoke-data]', err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
