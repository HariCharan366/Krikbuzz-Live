import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { getPool } from '../db/pool.js';
import { formatCount } from '../engine/scoring.js';
import { getScriptById, scriptDeliveryToBallInput } from '../engine/scripts.js';
import type { BallInput, BallRecord } from '../engine/types.js';
import { defaultMetrics } from '../lib/metrics.js';
import type { WebSocketHub } from '../ws/hub.js';
import { defaultLlmClient, extractJsonSubstring, type LlmClient } from './llm.js';

const BATCH_SIZE = 25;

const batchResponseSchema = z.object({
  lines: z.array(
    z.object({
      ballKey: z.string().min(1),
      line: z.string().trim().min(1).max(260),
    }),
  ),
});

const memoryCache = new Map<string, string>();
const inFlightBatches = new Map<string, Promise<Map<string, string>>>();
let bundledSeedLoaded = false;

function cacheMapKey(scriptId: string, ballKey: string): string {
  return `${scriptId}::${ballKey}`;
}

function stableHash(seedText: string): number {
  let hash = 2166136261;
  for (let i = 0; i < seedText.length; i += 1) {
    hash ^= seedText.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  hash ^= hash >>> 16;
  return hash >>> 0;
}

function pickVariant(
  stableScope: string,
  seq: number | undefined,
  fallbackKey: string,
  variants: ReadonlyArray<string>,
): string {
  // Adding seq monotonically guarantees consecutive deliveries with the same batter/bowler
  // (such as consecutive dot balls) rotate smoothly across every variant instead of colliding.
  const idx =
    typeof seq === 'number' && seq > 0
      ? (stableHash(stableScope) + seq) % variants.length
      : stableHash(`${stableScope}:${fallbackKey}`) % variants.length;
  return variants[idx];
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

/**
 * Deterministic single-ball fallback commentary when LLM output is unavailable.
 * Selects varied phrasing per delivery key/sequence while remaining 100% grounded
 * in that individual ball's data (no invented totals, overs, or earlier balls).
 */
export function formatTemplateCommentary(
  ball: Pick<
    BallInput,
    | 'bowler'
    | 'striker'
    | 'runsOffBat'
    | 'extrasType'
    | 'extrasRuns'
    | 'isWicket'
    | 'wicketKind'
  > & { ballKey?: string; seq?: number; over?: number; deliveryInOver?: number },
): string {
  const scope = `${ball.bowler}:${ball.striker}`;
  const fallbackKey = `${ball.ballKey ?? ''}:${ball.over ?? 0}:${ball.deliveryInOver ?? 0}`;
  const { bowler, striker, runsOffBat, extrasType, extrasRuns } = ball;

  if (ball.isWicket) {
    const kind = ball.wicketKind ? ball.wicketKind.replace(/_/g, ' ') : 'out';
    return pickVariant(scope, ball.seq, fallbackKey, [
      `${bowler} strikes! ${striker} is ${kind} — big breakthrough!`,
      `WICKET! ${striker} falls (${kind}) to a sharp piece of bowling from ${bowler}.`,
      `Got him! ${bowler} celebrates as ${striker} walks back (${kind}).`,
      `Huge moment! ${bowler} breaks through ${striker}'s defense — ${kind}!`,
      `Out! ${striker} departs (${kind}) and ${bowler} is pumped up.`,
    ]);
  }
  if (extrasType === 'wide') {
    const widesText = formatCount(extrasRuns, 'wide');
    return pickVariant(scope, ball.seq, fallbackKey, [
      `${bowler} strays down the leg side, ${widesText} signaled.`,
      `Too wide outside off from ${bowler}; umpire stretches the arms for ${widesText}.`,
      `Bonus runs! ${bowler} loses the radar slightly — ${widesText} given.`,
      `${bowler} fires it too wide for ${striker}, adding ${widesText} to the total.`,
    ]);
  }
  if (extrasType === 'noball') {
    const total = runsOffBat + extrasRuns;
    const totalText = formatCount(total, 'run');
    return pickVariant(scope, ball.seq, fallbackKey, [
      `Overstepped! ${bowler} bowls a no-ball and ${striker} picks up ${totalText}.`,
      `No-ball called against ${bowler}; ${striker} cashes in for ${totalText}.`,
      `Front-foot fault by ${bowler} — ${totalText} added as ${striker} capitalizes.`,
      `Loose delivery over the popping crease from ${bowler}, costing ${totalText}.`,
    ]);
  }
  if (extrasType === 'bye' || extrasType === 'legbye') {
    const extraName = extrasType === 'legbye' ? 'leg bye' : 'bye';
    const extraPlural = extrasType === 'legbye' ? 'leg byes' : 'byes';
    const extText = formatCount(extrasRuns, extraName, extraPlural);
    return pickVariant(scope, ball.seq, fallbackKey, [
      `Past the bat off ${bowler}, ${extText} stolen by ${striker}.`,
      `Beats the inside edge from ${bowler} and they pinch ${extText}.`,
      `${striker} darts across off ${bowler} for ${extText} — alert running.`,
      `Sharp delivery from ${bowler}; ${extText} sneaked quietly.`,
    ]);
  }
  if (runsOffBat === 6) {
    return pickVariant(scope, ball.seq, fallbackKey, [
      `MAXIMUM! ${striker} launches ${bowler} clean over the ropes for six!`,
      `BOOM! ${striker} smokes ${bowler} deep into the stands — six runs!`,
      `Pure timing from ${striker}! ${bowler} watches that sail clean over the boundary for six.`,
      `Out of the screws! ${striker} deposits ${bowler} all the way for a massive six.`,
      `Into the crowd! ${striker} clears the front leg and sends ${bowler} for six.`,
    ]);
  }
  if (runsOffBat === 4) {
    return pickVariant(scope, ball.seq, fallbackKey, [
      `Crisp boundary! ${striker} threads the gap off ${bowler} for four.`,
      `FOUR! ${striker} creams ${bowler} past the infield to the fence.`,
      `Classic stroke by ${striker}, punching ${bowler} cleanly for four runs.`,
      `Timed to perfection! ${striker} collects four off ${bowler} without trying to overhit.`,
      `Crack of the bat! ${striker} dispatches ${bowler} racing to the rope for four.`,
    ]);
  }
  if (runsOffBat === 0) {
    return pickVariant(scope, ball.seq, fallbackKey, [
      `Tight delivery from ${bowler}, ${striker} defends solidly for no run.`,
      `On a disciplined length from ${bowler}; ${striker} taps it straight back — dot ball.`,
      `${bowler} hits the top-of-off channel; ${striker} presents a dead bat for no run.`,
      `${bowler} cramps ${striker} for room, defended back down the pitch — zero runs.`,
      `Watchful leave from ${striker} as ${bowler} nibbles one past the outside edge.`,
      `${striker} presses forward against ${bowler} and blocks cleanly into the covers.`,
      `Good carry to the keeper off ${bowler}; ${striker} shoulders arms safely.`,
      `Full and straight by ${bowler}, jammed out solidly by ${striker} — no run.`,
    ]);
  }

  const runsText = formatCount(runsOffBat, 'run');
  return pickVariant(scope, ball.seq, fallbackKey, [
    `${striker} works ${bowler} into the gap for ${runsText}.`,
    `Soft hands from ${striker}, nudging ${bowler} cleanly into space for ${runsText}.`,
    `${striker} tucks ${bowler} off the hips and hurries through for ${runsText}.`,
    `Controlled push off ${bowler}; ${striker} rotates cleanly with ${runsText}.`,
    `${striker} opens the face against ${bowler}, guiding it into the deep for ${runsText}.`,
    `Smart placement by ${striker} off ${bowler} yields ${runsText}.`,
  ]);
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
  if (balls.length > BATCH_SIZE) {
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
    temperature: 0.6,
    maxTokens: 4096,
    timeoutMs: 20_000,
    systemPrompt: [
      'You are a lively T20 cricket TV commentator.',
      'For each delivery in the array, write ONE crisp, varied commentary sentence (max 15 words). Vary style across dot balls, singles, boundaries, extras, and wickets.',
      'Use ONLY that delivery’s bowler, striker, runsOffBat, extras, and wicket fields — never invent match totals, overs, ball numbers > 6, or earlier balls.',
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
    if (stored.length === 0) {
      defaultMetrics.recordCommentaryBatchParseError();
      console.warn('[commentary] Batch LLM reply contained zero matching ballKeys');
      return [];
    }
    await storeCommentaryEntries(stored);
    return stored;
  } catch (err) {
    defaultMetrics.recordCommentaryBatchParseError();
    console.warn(
      '[commentary] Failed parsing batch LLM response:',
      err instanceof Error ? err.message : String(err),
    );
    return [];
  }
}

function getAlignedBlockPromise(
  matchId: string,
  cycle: number,
  seqAtStart: number,
  scriptId: string,
  blockStart: number,
  llm: LlmClient,
): Promise<Map<string, string>> {
  const batchKey = `${scriptId}::${Math.floor(blockStart / BATCH_SIZE)}`;
  const existing = inFlightBatches.get(batchKey);
  if (existing) return existing;

  const script = getScriptById(scriptId);
  const batchWindow = script.deliveries.slice(blockStart, blockStart + BATCH_SIZE);
  if (batchWindow.length === 0) {
    return Promise.resolve(new Map());
  }

  const runPromise = (async () => {
    try {
      const batchInputs = batchWindow.map((d, offset) =>
        scriptDeliveryToBallInput(matchId, cycle, seqAtStart + offset, scriptId, d),
      );
      const saved = await generateCommentaryBatch(batchInputs, llm);
      return new Map(saved.map((item) => [item.ballKey, item.commentary]));
    } catch {
      return new Map<string, string>();
    } finally {
      inFlightBatches.delete(batchKey);
    }
  })();

  inFlightBatches.set(batchKey, runPromise);
  return runPromise;
}

async function scheduleNextBlockLookahead(
  ball: BallRecord,
  currentIdx: number,
  llm: LlmClient,
): Promise<void> {
  if (currentIdx < 0 || currentIdx % BATCH_SIZE < 15) return;
  if (!llm.isConfigured('batch')) return;

  const script = getScriptById(ball.scriptId);
  const nextBlockStart = (Math.floor(currentIdx / BATCH_SIZE) + 1) * BATCH_SIZE;
  const firstNext = script.deliveries[nextBlockStart];
  if (!firstNext) return;

  const batchKey = `${ball.scriptId}::${Math.floor(nextBlockStart / BATCH_SIZE)}`;
  if (inFlightBatches.has(batchKey)) return;

  const alreadyCached = await getCachedCommentary(ball.scriptId, firstNext.ballKey);
  if (alreadyCached) return;

  void getAlignedBlockPromise(
    ball.matchId,
    ball.cycle,
    ball.seq + (nextBlockStart - currentIdx),
    ball.scriptId,
    nextBlockStart,
    llm,
  );
}

/**
 * Non-blocking commentary dispatcher called AFTER type:'ball' has already been broadcast.
 * Checks cache by (scriptId, ballKey), aligns 25-ball batches cleanly with lookahead,
 * waits briefly on in-flight batches, and falls back to varied grounded templates if slow/down.
 */
export async function dispatchCommentaryForBall(
  ball: BallRecord,
  wsHub: WebSocketHub,
  llm: LlmClient = defaultLlmClient,
): Promise<string> {
  const script = getScriptById(ball.scriptId);
  const idx = script.deliveries.findIndex((d) => d.ballKey === ball.ballKey);

  let commentary = await getCachedCommentary(ball.scriptId, ball.ballKey);
  let fromCache = Boolean(commentary);
  let fromFreshAi = false;

  if (!commentary && idx >= 0 && llm.isConfigured('batch')) {
    const blockStart = Math.floor(idx / BATCH_SIZE) * BATCH_SIZE;
    const seqAtBlockStart = Math.max(1, ball.seq - (idx - blockStart));
    try {
      const blockPromise = getAlignedBlockPromise(
        ball.matchId,
        ball.cycle,
        seqAtBlockStart,
        ball.scriptId,
        blockStart,
        llm,
      );
      const map = await Promise.race([
        blockPromise,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 2_200)),
      ]);
      const generatedLine = map?.get(ball.ballKey) ?? null;
      if (generatedLine) {
        commentary = generatedLine;
        fromFreshAi = true;
      }
    } catch {
      commentary = null;
    }
  }

  // Trigger background prefetch for upcoming 25-ball block well ahead of block boundary
  if (idx >= 0) {
    void scheduleNextBlockLookahead(ball, idx, llm).catch(() => {});
  }

  if (fromCache) {
    defaultMetrics.recordCommentaryCacheHit();
  } else if (fromFreshAi) {
    defaultMetrics.recordCommentaryAiGenerated();
  } else {
    commentary = formatTemplateCommentary(ball);
    defaultMetrics.recordCommentaryTemplateFallback();
  }

  const finalLine = commentary!;

  try {
    const pool = getPool();
    await pool.query(
      `UPDATE balls SET commentary = $3 WHERE match_id = $1 AND seq = $2`,
      [ball.matchId, ball.seq, finalLine],
    );
  } catch (err) {
    console.warn('[commentary] Failed persisting ball commentary:', err);
  }

  wsHub.broadcastToMatch(ball.matchId, {
    type: 'commentary',
    seq: ball.seq,
    commentary: finalLine,
  });

  return finalLine;
}
