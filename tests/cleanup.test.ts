import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import bcrypt from 'bcrypt';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  assertProductionMutationAllowed,
  restoreSmokeCleanupBackup,
  runSmokeCleanup,
} from '../scripts/cleanup-smoke-data.js';
import { runMigrations } from '../src/db/migrate.js';
import { closePool, getPool } from '../src/db/pool.js';
import { seedDatabase } from '../src/db/seed.js';

describe('Safe reversible smoke-test cleanup script (krikbuzz_test)', () => {
  let tempDir: string;

  beforeAll(async () => {
    if (!process.env.JWT_SECRET) {
      process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');
    }
    if (!process.env.SEED_ADMIN_PASSWORD) {
      process.env.SEED_ADMIN_PASSWORD = `Adm_${crypto.randomBytes(12).toString('hex')}`;
    }
    if (!process.env.SEED_FAN_PASSWORD) {
      process.env.SEED_FAN_PASSWORD = `Fan_${crypto.randomBytes(12).toString('hex')}`;
    }
    await runMigrations();
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'krikbuzz-cleanup-'));
  });

  beforeEach(async () => {
    const pool = getPool();
    await pool.query(
      'TRUNCATE TABLE ball_reactions, ai_commentary_cache, predictions, leaderboard_scores, chat_messages, balls, matches, users RESTART IDENTITY CASCADE',
    );
    await seedDatabase();
  });

  afterAll(async () => {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    await closePool();
  });

  it('dry-run proposes zero genuine records, deletes only verified synthetic smoke data, and cleanly restores from backup', async () => {
    const pool = getPool();
    const dummyHash = await bcrypt.hash('NotARealSecret1!', 4);

    // Genuine fan who ALSO happened to name themselves "Smoke Test Fan" (must NOT be deleted!)
    const lookalikeRes = await pool.query<{ id: number }>(
      `INSERT INTO users (email, password_hash, name, role)
       VALUES ('genuine-fan@example.com', $1, 'Smoke Test Fan', 'fan')
       RETURNING id`,
      [dummyHash],
    );
    const genuineLookalikeId = Number(lookalikeRes.rows[0].id);

    // Genuine message & genuine prediction + leaderboard entry
    await pool.query(
      `INSERT INTO chat_messages (match_id, user_id, user_name, text)
       VALUES ('demo', $1, 'Smoke Test Fan', 'Genuine fan cheering from Chennai!')`,
      [genuineLookalikeId],
    );
    await pool.query(
      `INSERT INTO predictions (user_id, match_id, cycle, innings, over_num, bucket, points, settled_at)
       VALUES ($1, 'demo', 1, 1, 2, '6-10', 10, NOW())`,
      [genuineLookalikeId],
    );
    await pool.query(
      `INSERT INTO leaderboard_scores (match_id, user_id, total_points, predictions_count, exact_hits)
       VALUES ('demo', $1, 10, 1, 1)`,
      [genuineLookalikeId],
    );

    // Synthetic smoke user & records
    const smokeRes = await pool.query<{ id: number }>(
      `INSERT INTO users (email, password_hash, name, role)
       VALUES ('smoke-fan@krikbuzz.live', $1, 'Smoke Test Fan', 'fan')
       RETURNING id`,
      [dummyHash],
    );
    const smokeUserId = Number(smokeRes.rows[0].id);

    await pool.query(
      `INSERT INTO chat_messages (match_id, user_id, user_name, text)
       VALUES
         ('demo', $1, 'Smoke Test Fan', 'Smoke check: crisp lofted drive!'),
         ('demo', $1, 'Smoke Test Fan', 'Smoke check: sharp fielding at point')`,
      [smokeUserId],
    );
    await pool.query(
      `INSERT INTO predictions (user_id, match_id, cycle, innings, over_num, bucket, points, settled_at)
       VALUES ($1, 'demo', 65, 2, 2, '6-10', 3, NOW())`,
      [smokeUserId],
    );
    await pool.query(
      `INSERT INTO leaderboard_scores (match_id, user_id, total_points, predictions_count, exact_hits)
       VALUES ('demo', $1, 3, 1, 0)`,
      [smokeUserId],
    );

    // 1. Dry-run makes zero modifications
    const dryRun = await runSmokeCleanup({ apply: false });
    expect(dryRun.mode).toBe('dry-run');
    expect(dryRun.applied).toBe(false);
    expect(dryRun.plan.accounts.map((a) => a.email)).toEqual(['smoke-fan@krikbuzz.live']);
    expect(dryRun.plan.ignoredDisplayNameMatches.map((a) => a.email)).toEqual([
      'genuine-fan@example.com',
    ]);
    expect(dryRun.plan.chatMessages).toHaveLength(2);
    expect(dryRun.plan.predictions).toHaveLength(1);
    expect(dryRun.plan.leaderboardScores).toHaveLength(1);
    expect(dryRun.plan.postCleanupLeaderboardPreview).toEqual([
      expect.objectContaining({
        userId: genuineLookalikeId,
        totalPoints: 10,
      }),
    ]);

    // Ensure dry-run touched nothing
    const beforeUsers = await pool.query<{ cnt: string }>('SELECT COUNT(*)::text AS cnt FROM users');
    expect(Number(beforeUsers.rows[0].cnt)).toBe(4); // admin, fan, genuine-fan, smoke-fan

    // 2. Apply cleanup with reversible backup file
    const backupFile = path.join(tempDir, 'smoke-backup.json');
    const applied = await runSmokeCleanup({ apply: true, backupFile });
    expect(applied.mode).toBe('apply');
    expect(applied.applied).toBe(true);
    expect(applied.backupFile).toBe(backupFile);
    expect(applied.deletedCounts).toEqual({
      ballReactions: 0,
      predictions: 1,
      leaderboardScores: 1,
      chatMessages: 2,
      users: 1,
    });

    // Verify genuine user, message, prediction, leaderboard remain intact
    const usersAfter = await pool.query<{ email: string }>('SELECT email FROM users ORDER BY id ASC');
    expect(usersAfter.rows.map((r) => r.email)).not.toContain('smoke-fan@krikbuzz.live');
    expect(usersAfter.rows.map((r) => r.email)).toContain('genuine-fan@example.com');

    const chatAfter = await pool.query<{ text: string }>('SELECT text FROM chat_messages');
    expect(chatAfter.rows.map((r) => r.text)).toEqual(['Genuine fan cheering from Chennai!']);

    const lbAfter = await pool.query<{ user_id: number; total_points: number }>(
      'SELECT user_id, total_points FROM leaderboard_scores',
    );
    expect(lbAfter.rows).toEqual([{ user_id: genuineLookalikeId, total_points: 10 }]);

    // 3. Verify reversible restore from backup
    const restored = await restoreSmokeCleanupBackup(backupFile);
    expect(restored.restored).toEqual({
      users: 1,
      chatMessages: 2,
      predictions: 1,
      leaderboardScores: 1,
      ballReactions: 0,
    });

    const usersRestored = await pool.query<{ email: string }>('SELECT email FROM users ORDER BY id ASC');
    expect(usersRestored.rows.map((r) => r.email)).toContain('smoke-fan@krikbuzz.live');
  });

  it('refuses mutating schema "public" unless both confirmProduction and ALLOW_PROD_CLEANUP are explicitly true', () => {
    expect(() =>
      assertProductionMutationAllowed('public', { confirmProduction: false, allowProdEnv: false }),
    ).toThrow(/Refusing destructive operation/);
    expect(() =>
      assertProductionMutationAllowed('public', { confirmProduction: true, allowProdEnv: false }),
    ).toThrow(/Refusing destructive operation/);
    expect(() =>
      assertProductionMutationAllowed('public', { confirmProduction: false, allowProdEnv: true }),
    ).toThrow(/Refusing destructive operation/);
    expect(() =>
      assertProductionMutationAllowed('public', { confirmProduction: true, allowProdEnv: true }),
    ).not.toThrow();
  });
});
