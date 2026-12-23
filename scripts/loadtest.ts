import { pathToFileURL } from 'node:url';
import { WebSocket } from 'ws';

interface CliArgs {
  url: string;
  clients: number;
  durationSec: number;
  matchId: string;
}

export interface HandshakeSyncSample {
  connectStartedMs: number;
  connectedReceivedMs: number;
  serverTimeMs: number;
}

export interface ClockSyncEstimate {
  connectedSamples: number;
  minHandshakeRttMs: number;
  medianHandshakeRttMs: number;
  estimatedOffsetMs: number;
}

export interface LatencyDistributionSummary {
  samples: number;
  negativeCount: number;
  clampedCount: number;
  minRawMs: number;
  rawP50Ms: number;
  rawP95Ms: number;
  p50: number;
  p95: number;
  max: number;
}

function parseArgs(argv: string[]): CliArgs {
  let url = 'http://localhost:3000';
  let clients = 50;
  let durationSec = 15;
  let matchId = 'demo';

  for (const arg of argv) {
    if (arg.startsWith('--url=')) url = arg.slice('--url='.length);
    else if (arg.startsWith('--clients=')) clients = Number(arg.slice('--clients='.length));
    else if (arg.startsWith('--duration=')) durationSec = Number(arg.slice('--duration='.length));
    else if (arg.startsWith('--match=')) matchId = arg.slice('--match='.length);
    else if (
      !arg.startsWith('--') &&
      (arg.startsWith('http://') ||
        arg.startsWith('https://') ||
        arg.startsWith('ws://') ||
        arg.startsWith('wss://'))
    ) {
      url = arg;
    }
  }

  return { url, clients, durationSec, matchId };
}

function toWsUrl(baseUrl: string, matchId: string): string {
  const u = new URL(baseUrl);
  u.protocol = u.protocol === 'https:' || u.protocol === 'wss:' ? 'wss:' : 'ws:';
  u.pathname = '/ws';
  u.search = '';
  u.searchParams.set('matchId', matchId);
  return u.toString();
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

/**
 * Estimates serverMinusClientMs via Cristian's round-trip halving on the
 * `"connected"` frame's `serverTime`. Selects the lowest-RTT sample across
 * clients to minimize TLS/TCP handshake queueing distortion.
 */
export function estimateClockOffset(samples: ReadonlyArray<HandshakeSyncSample>): ClockSyncEstimate {
  const computed = samples
    .filter(
      (s) =>
        Number.isFinite(s.connectStartedMs) &&
        Number.isFinite(s.connectedReceivedMs) &&
        Number.isFinite(s.serverTimeMs),
    )
    .map((s) => {
      const rttMs = Math.max(0, s.connectedReceivedMs - s.connectStartedMs);
      const clientMidpointMs = s.connectStartedMs + rttMs / 2;
      return {
        rttMs,
        offsetMs: s.serverTimeMs - clientMidpointMs,
      };
    })
    .sort((a, b) => a.rttMs - b.rttMs);

  if (computed.length === 0) {
    return {
      connectedSamples: 0,
      minHandshakeRttMs: 0,
      medianHandshakeRttMs: 0,
      estimatedOffsetMs: 0,
    };
  }

  const rtts = computed.map((c) => c.rttMs);
  return {
    connectedSamples: computed.length,
    minHandshakeRttMs: Math.round(computed[0].rttMs),
    medianHandshakeRttMs: Math.round(percentile(rtts, 50)),
    estimatedOffsetMs: Math.round(computed[0].offsetMs),
  };
}

/**
 * Summarizes offset-corrected latency values while reporting exact counts of
 * raw negative samples before non-negative clamping.
 */
export function summarizeLatencySamples(rawValues: ReadonlyArray<number>): LatencyDistributionSummary {
  if (rawValues.length === 0) {
    return {
      samples: 0,
      negativeCount: 0,
      clampedCount: 0,
      minRawMs: 0,
      rawP50Ms: 0,
      rawP95Ms: 0,
      p50: 0,
      p95: 0,
      max: 0,
    };
  }

  let negativeCount = 0;
  let clampedCount = 0;
  const roundedRaw: number[] = [];
  const clamped: number[] = [];

  for (const val of rawValues) {
    const rounded = Math.round(val);
    roundedRaw.push(rounded);
    if (val < 0) {
      negativeCount += 1;
      clampedCount += 1;
      clamped.push(0);
    } else {
      clamped.push(rounded);
    }
  }

  roundedRaw.sort((a, b) => a - b);
  clamped.sort((a, b) => a - b);

  return {
    samples: rawValues.length,
    negativeCount,
    clampedCount,
    minRawMs: roundedRaw[0],
    rawP50Ms: percentile(roundedRaw, 50),
    rawP95Ms: percentile(roundedRaw, 95),
    p50: percentile(clamped, 50),
    p95: percentile(clamped, 95),
    max: clamped[clamped.length - 1] ?? 0,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const wsUrl = toWsUrl(args.url, args.matchId);
  console.log(
    `[loadtest] Connecting ${args.clients} WebSocket clients to ${wsUrl} for ${args.durationSec}s...`,
  );

  interface ArrivalSample {
    now: number;
    createdAtMs: number | null;
    sentAtMs: number | null;
  }

  interface ClientStats {
    connected: boolean;
    seenSeqs: number[];
    arrivalBySeq: Map<number, ArrivalSample>;
    duplicates: number;
    errors: number;
  }

  const clientStats: ClientStats[] = [];
  const syncSamples: HandshakeSyncSample[] = [];
  const sockets: WebSocket[] = [];

  await Promise.all(
    Array.from({ length: args.clients }, (_, idx) => {
      const stat: ClientStats = {
        connected: false,
        seenSeqs: [],
        arrivalBySeq: new Map(),
        duplicates: 0,
        errors: 0,
      };
      clientStats[idx] = stat;

      return new Promise<void>((resolve) => {
        const connectStartedMs = Date.now();
        const ws = new WebSocket(wsUrl);
        sockets.push(ws);

        const timeout = setTimeout(() => resolve(), 10_000);
        ws.on('open', () => {
          stat.connected = true;
          clearTimeout(timeout);
          resolve();
        });

        ws.on('message', (raw) => {
          const now = Date.now();
          let msg: {
            type?: string;
            seq?: number;
            createdAt?: string;
            sentAt?: string;
            serverTime?: string;
          };
          try {
            msg = JSON.parse(String(raw)) as typeof msg;
          } catch {
            return;
          }

          if (msg.type === 'connected' && typeof msg.serverTime === 'string') {
            const serverTimeMs = Date.parse(msg.serverTime);
            if (Number.isFinite(serverTimeMs)) {
              syncSamples.push({
                connectStartedMs,
                connectedReceivedMs: now,
                serverTimeMs,
              });
            }
            return;
          }

          if (msg.type !== 'ball' || typeof msg.seq !== 'number') return;

          if (stat.arrivalBySeq.has(msg.seq)) {
            stat.duplicates += 1;
            return;
          }
          stat.seenSeqs.push(msg.seq);
          const createdMs = msg.createdAt ? Date.parse(msg.createdAt) : Number.NaN;
          const sentMs = msg.sentAt ? Date.parse(msg.sentAt) : Number.NaN;
          stat.arrivalBySeq.set(msg.seq, {
            now,
            createdAtMs: Number.isNaN(createdMs) ? null : createdMs,
            sentAtMs: Number.isNaN(sentMs) ? null : sentMs,
          });
        });

        ws.on('error', () => {
          stat.errors += 1;
          clearTimeout(timeout);
          resolve();
        });
      });
    }),
  );

  const connectedCount = clientStats.filter((c) => c.connected).length;
  // Allow initial DB replay & connected frame to settle on all clients before taking baseline seq
  await new Promise((r) => setTimeout(r, 2_000));

  let baselineSeq = 0;
  for (const stat of clientStats) {
    for (const seq of stat.seenSeqs) {
      if (seq > baselineSeq) baselineSeq = seq;
    }
  }

  console.log(
    `[loadtest] Connected ${connectedCount}/${args.clients} clients (baseline seq=${baselineSeq}). Observing for ${args.durationSec}s...`,
  );
  await new Promise((r) => setTimeout(r, args.durationSec * 1000));

  for (const ws of sockets) {
    ws.close();
  }

  const clockSync = estimateClockOffset(syncSamples);

  const allLiveSeqs = Array.from(
    new Set(clientStats.flatMap((c) => c.seenSeqs.filter((s) => s > baselineSeq))),
  ).sort((a, b) => a - b);

  const firstArrivalBySeq = new Map<number, number>();
  for (const seq of allLiveSeqs) {
    let earliest = Infinity;
    for (const stat of clientStats) {
      const rec = stat.arrivalBySeq.get(seq);
      if (rec && rec.now < earliest) earliest = rec.now;
    }
    if (Number.isFinite(earliest)) firstArrivalBySeq.set(seq, earliest);
  }

  let missingCount = 0;
  let duplicateCount = 0;
  let gapCount = 0;
  const rawPersistDelaysMs: number[] = [];
  const rawSentDelaysMs: number[] = [];
  const spreadDelaysMs: number[] = [];

  for (const stat of clientStats) {
    duplicateCount += stat.duplicates;
    if (!stat.connected) {
      missingCount += allLiveSeqs.length;
      continue;
    }
    const clientLive = stat.seenSeqs.filter((s) => s > baselineSeq);
    for (const seq of allLiveSeqs) {
      const rec = stat.arrivalBySeq.get(seq);
      if (!rec) {
        missingCount += 1;
      } else {
        const correctedReceiptMs = rec.now + clockSync.estimatedOffsetMs;
        if (rec.createdAtMs !== null) {
          rawPersistDelaysMs.push(correctedReceiptMs - rec.createdAtMs);
        }
        if (rec.sentAtMs !== null) {
          rawSentDelaysMs.push(correctedReceiptMs - rec.sentAtMs);
        }
        const earliest = firstArrivalBySeq.get(seq);
        if (earliest !== undefined) spreadDelaysMs.push(rec.now - earliest);
      }
    }
    for (let i = 1; i < clientLive.length; i += 1) {
      if (clientLive[i] !== clientLive[i - 1] + 1) {
        gapCount += 1;
      }
    }
  }

  const sortedSpread = [...spreadDelaysMs].sort((a, b) => a - b);

  const report = {
    url: wsUrl,
    clientsRequested: args.clients,
    clientsConnected: connectedCount,
    baselineSeq,
    liveBallsObserved: allLiveSeqs.length,
    seqRange: allLiveSeqs.length > 0 ? [allLiveSeqs[0], allLiveSeqs[allLiveSeqs.length - 1]] : [],
    missingDeliveries: missingCount,
    duplicateDeliveries: duplicateCount,
    seqGaps: gapCount,
    clockSync,
    persistToReceiveMs: summarizeLatencySamples(rawPersistDelaysMs),
    sentToReceiveMs: summarizeLatencySamples(rawSentDelaysMs),
    fanoutSpreadMs: {
      p50: percentile(sortedSpread, 50),
      p95: percentile(sortedSpread, 95),
      max: sortedSpread[sortedSpread.length - 1] ?? 0,
    },
  };

  console.log('[loadtest] Report:', JSON.stringify(report, null, 2));

  if (
    connectedCount < args.clients ||
    missingCount > 0 ||
    duplicateCount > 0 ||
    gapCount > 0 ||
    allLiveSeqs.length === 0
  ) {
    process.exit(1);
  }
}

const isDirectExecution =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectExecution) {
  main().catch((err) => {
    console.error('[loadtest] Fatal:', err);
    process.exit(1);
  });
}
