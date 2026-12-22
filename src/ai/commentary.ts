import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { getPool } from '../db/pool.js';
import { getScriptById, scriptDeliveryToBallInput } from '../engine/scripts.js';
import type { BallInput, BallRecord } from '../engine/types.js';
import type { WebSocketHub } from '../ws/hub.js';
import { defaultLlmClient, extractJsonSubstring, type LlmClient } from './llm.js';

const batchResponseSchema = z.object({
  lines: z.array(
    z.object({
      ballKey: z.string().min(1),
      line: z.string().trim().min(1).max(260),
    }),
  ),
});

const memoryCache = new Map<string, string>();
const inFlightBatches = new Set<string>();
let bundledSeedLoaded = false;

function cacheMapKey(scriptId: string, ballKey: string): string {
  return `${scriptId}::${ballKey}`;
}

export function clearCommentaryMemoryCache(): void {
  memoryCache.clear();
  inFlightBatches.clear();
  bundledSeedLoaded = false;
}

export async function loadBundledSeedCommentary(): Promise<void> {
  if (bundledSeedLoaded) return;
  bundledSeedLoaded = true;

  const candidatePaths = [
    path.resolve(process.cwd(), 'src/ai/seedCommentary.json'),
    path.resolve(process.cwd(), 'dist/ai/seedCommentary.json'),
  ];

  for (const filePath of candidatePaths) {
    try {
      const raw = await fs.readFile(filePath, 'utf8');
      const items = JSON.parse(raw) as Array<{ scriptId: string; ballKey: string; commentary: string }>;
      if (!Array.isArray(items) || items.length === 0) return;

      for (const item of items) {
        if (item.scriptId && item.ballKey && item.commentary) {
          memoryCache.set(cacheMapKey(item.scriptId, item.ballKey), item.commentary);
        }
      }

      const pool = getPool();
      const scriptIds = items.map((i) => i.scriptId);
      const ballKeys = items.map((i) => i.ballKey);
      const lines = items.map((i) => i.commentary);
      await pool.query(
        `INSERT INTO ai_commentary_cache (script_id, ball_key, commentary)
         SELECT * FROM UNNEST($1::text[], $2::text[], $3::text[])
         ON CONFLICT (script_id, ball_key) DO NOTHING`,
        [scriptIds, ballKeys, lines],
      );
      return;
    } catch {
      // File optional; ignore if absent
    }
  }
}

export function formatTemplateCommentary(
  ball: Pick<
    BallInput,
    'bowler' | 'striker' | 'runsOffBat' | 'extrasType' | 'extrasRuns' | 'isWicket' | 'wicketKind'
  >,
): string {
  if (ball.isWicket) {
    const kind = ball.wicketKind ? ball.wicketKind.replace('_', ' ') : 'out';
    return `${ball.bowler} strikes! ${ball.striker} is ${kind} — big breakthrough!`;
  }
  if (ball.extrasType === 'wide') {
    return `${ball.bowler} strays down the leg side, ${ball.extrasRuns} wide${ball.extrasRuns > 1 ? 's' : ''} signaled.`;
  }
  if (ball.extrasType === 'noball') {
    return `Overstepped! ${ball.bowler} bowls a no-ball and ${ball.striker} picks up ${ball.runsOffBat + ball.extrasRuns} total runs.`;
  }
  if (ball.extrasType === 'bye' || ball.extrasType === 'legbye') {
    return `Past the bat off ${ball.bowler}, ${ball.extrasRuns} ${ball.extrasType} stolen by ${ball.striker}.`;
  }
  if (ball.runsOffBat === 6) {
    return `MAXIMUM! ${ball.striker} launches ${ball.bowler} clean over the ropes for six!`;
  }
  if (ball.runsOffBat === 4) {
    return `Crisp boundary! ${ball.striker} threads the gap off ${ball.bowler} for four.`;
  }
  if (ball.runsOffBat === 0) {
    return `Tight delivery from ${ball.bowler}, ${ball.striker} defends solidly for no run.`;
  }
  return `${ball.striker} works ${ball.bowler} into the gap for ${ball.runsOffBat} run${ball.runsOffBat > 1 ? 's' : ''}.`;
}

export async function getCachedCommentary(
  scriptId: string,
  ballKey: string,
): Promise<string | null> {
  const mem = memoryCache.get(cacheMapKey(scriptId, ballKey));
  if (mem) return mem;

  const pool = getPool();
  const res = await pool.query<{ commentary: string }>(
    `SELECT commentary FROM ai_commentary_cache WHERE script_id = $1 AND ball_key = $2`,
    [scriptId, ballKey],
  );
  const found = res.rows[0]?.commentary ?? null;
  if (found) {
    memoryCache.set(cacheMapKey(scriptId, ballKey), found);
  }
  return found;
}

export async function storeCommentaryEntries(
  entries: Array<{ scriptId: string; ballKey: string; commentary: string }>,
): Promise<void> {
  if (entries.length === 0) return;

  for (const e of entries) {
    memoryCache.set(cacheMapKey(e.scriptId, e.ballKey), e.commentary);
  }

  const pool = getPool();
  await pool.query(
    `INSERT INTO ai_commentary_cache (script_id, ball_key, commentary)
     SELECT * FROM UNNEST($1::text[], $2::text[], $3::text[])
     ON CONFLICT (script_id, ball_key) DO UPDATE SET commentary = EXCLUDED.commentary`,
    [
      entries.map((e) => e.scriptId),
      entries.map((e) => e.ballKey),
      entries.map((e) => e.commentary),
    ],
  );
}

/**
 * Generates up to 25 single-ball commentary lines in ONE LLM request.
 * Each line is instructed to rely ONLY on that specific delivery's data.
 */
export async function generateCommentaryBatch(
  balls: BallInput[],
  llm: LlmClient = defaultLlmClient,
): Promise<Array<{ scriptId: string; ballKey: string; commentary: string }>> {
  if (balls.length === 0) return [];
  if (balls.length > 25) {
    throw new Error('Batch commentary size cannot exceed 25 balls per request.');
  }
  if (!llm.isConfigured('batch')) return [];

  const compactItems = balls.map((b) => ({
    ballKey: b.ballKey,
    bowler: b.bowler,
    striker: b.striker,
    runsOffBat: b.runsOffBat,
    extrasType: b.extrasType,
    extrasRuns: b.extrasRuns,
    isWicket: b.isWicket,
    wicketKind: b.wicketKind,
  }));

  const reply = await llm.complete({
    role: 'batch',
    jsonMode: true,
    temperature: 0.5,
    maxTokens: 2048,
    timeoutMs: 12_000,
    systemPrompt: [
      'You are a T20 cricket TV commentator.',
      'For each delivery in the input array, write ONE vivid commentary sentence (max 22 words).',
      'Use ONLY that single delivery’s bowler, striker, runsOffBat, extras, and wicket fields — never invent match totals, overs, ball numbers > 6, or earlier balls.',
      'Return strictly JSON: {"lines": [{"ballKey": "...", "line": "..."}]}.',
    ].join(' '),
    userPrompt: JSON.stringify(compactItems),
  });

  if (!reply) return [];

  try {
    const parsed = batchResponseSchema.parse(JSON.parse(extractJsonSubstring(reply.text)));
    const byKey = new Map(parsed.lines.map((l) => [l.ballKey, l.line]));
    const stored: Array<{ scriptId: string; ballKey: string; commentary: string }> = [];
    for (const ball of balls) {
      const line = byKey.get(ball.ballKey);
      if (line) {
        stored.push({ scriptId: ball.scriptId, ballKey: ball.ballKey, commentary: line });
      }
    }
    await storeCommentaryEntries(stored);
    return stored;
  } catch {
    return [];
  }
}

async function prefillBatchFromBall(
  ball: BallRecord,
  llm: LlmClient,
): Promise<string | null> {
  const script = getScriptById(ball.scriptId);
  const idx = script.deliveries.findIndex((d) => d.ballKey === ball.ballKey);
  if (idx === -1) return null;

  const batchWindow = script.deliveries.slice(idx, idx + 25);
  const batchKey = `${ball.scriptId}::${Math.floor(idx / 25)}`;
  if (inFlightBatches.has(batchKey)) return null;

  inFlightBatches.add(batchKey);
  try {
    const batchInputs = batchWindow.map((d, offset) =>
      scriptDeliveryToBallInput(ball.matchId, ball.cycle, ball.seq + offset, ball.scriptId, d),
    );
    const saved = await generateCommentaryBatch(batchInputs, llm);
    const hit = saved.find((s) => s.ballKey === ball.ballKey);
    return hit?.commentary ?? null;
  } finally {
    inFlightBatches.delete(batchKey);
  }
}

/**
 * Non-blocking commentary dispatcher called AFTER type:'ball' has already been broadcast.
 * Checks DB/memory cache by (scriptId, ballKey); on miss triggers a 25-ball batch fetch
 * or falls back cleanly to template commentary so the ball feed is never stalled.
 */
export async function dispatchCommentaryForBall(
  ball: BallRecord,
  wsHub: WebSocketHub,
  llm: LlmClient = defaultLlmClient,
): Promise<string> {
  let commentary = await getCachedCommentary(ball.scriptId, ball.ballKey);

  if (!commentary && llm.isConfigured('batch')) {
    try {
      commentary = await Promise.race([
        prefillBatchFromBall(ball, llm),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 2_200)),
      ]);
    } catch {
      commentary = null;
    }
  }

  if (!commentary) {
    commentary = formatTemplateCommentary(ball);
  }

  try {
    const pool = getPool();
    await pool.query(
      `UPDATE balls SET commentary = $3 WHERE match_id = $1 AND seq = $2`,
      [ball.matchId, ball.seq, commentary],
    );
  } catch (err) {
    console.warn('[commentary] Failed persisting ball commentary:', err);
  }

  wsHub.broadcastToMatch(ball.matchId, {
    type: 'commentary',
    seq: ball.seq,
    commentary,
  });

  return commentary;
}
