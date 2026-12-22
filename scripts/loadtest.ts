import { WebSocket } from 'ws';

interface CliArgs {
  url: string;
  clients: number;
  durationSec: number;
  matchId: string;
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

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const wsUrl = toWsUrl(args.url, args.matchId);
  console.log(
    `[loadtest] Connecting ${args.clients} WebSocket clients to ${wsUrl} for ${args.durationSec}s...`,
  );

  interface ClientStats {
    connected: boolean;
    seenSeqs: number[];
    arrivalBySeq: Map<number, { now: number; persistMs: number | null }>;
    duplicates: number;
    errors: number;
  }

  const clientStats: ClientStats[] = [];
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
          let msg: { type?: string; seq?: number; createdAt?: string };
          try {
            msg = JSON.parse(String(raw)) as { type?: string; seq?: number; createdAt?: string };
          } catch {
            return;
          }

          if (msg.type !== 'ball' || typeof msg.seq !== 'number') return;

          if (stat.arrivalBySeq.has(msg.seq)) {
            stat.duplicates += 1;
            return;
          }
          stat.seenSeqs.push(msg.seq);
          const createdMs = msg.createdAt ? Date.parse(msg.createdAt) : Number.NaN;
          const persistMs = Number.isNaN(createdMs) ? null : Math.max(0, now - createdMs);
          stat.arrivalBySeq.set(msg.seq, { now, persistMs });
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
  // Allow initial DB replay to settle on all connected clients before taking baseline seq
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
  const persistDelaysMs: number[] = [];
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
        if (rec.persistMs !== null) persistDelaysMs.push(rec.persistMs);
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

  const sortedPersist = [...persistDelaysMs].sort((a, b) => a - b);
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
    persistToReceiveMs: {
      p50: percentile(sortedPersist, 50),
      p95: percentile(sortedPersist, 95),
      max: sortedPersist[sortedPersist.length - 1] ?? 0,
    },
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

main().catch((err) => {
  console.error('[loadtest] Fatal:', err);
  process.exit(1);
});
