import http from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { createApp } from '../src/app.js';
import { runMigrations } from '../src/db/migrate.js';
import { closePool, getPool } from '../src/db/pool.js';
import { seedDatabase } from '../src/db/seed.js';
import { MatchSimulator } from '../src/engine/simulator.js';
import { attachWebSocketHub } from '../src/ws/hub.js';
import { buildWsUrl } from '../web/src/lib/wsClient.js';
import {
  applyIncomingBallToCycleState,
  createReconnectCatchUpTracker,
} from '../web/src/lib/catchUp.js';
import type { BallRecord } from '../src/engine/types.js';

interface BallFrame {
  type: string;
  seq: number;
  cycle: number;
  sentAt?: string;
}

describe('Phase 3 WebSocket replay, buffer dedupe, and reconnect tests', () => {
  const simulator = new MatchSimulator({
    matchId: 'demo',
    tickIntervalMs: 60_000,
    lockRetryMs: 500,
  });

  let server: http.Server;
  let port: number;
  let hub: ReturnType<typeof attachWebSocketHub>;

  beforeAll(async () => {
    await runMigrations();

    const app = createApp(simulator);
    server = http.createServer(app);
    hub = attachWebSocketHub(server, { heartbeatIntervalMs: 60_000 });
    simulator.onBallPersisted((ball) => {
      hub.broadcastBall(ball);
    });

    await new Promise<void>((resolve) => server.listen(0, resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP port');
    port = addr.port;
  });

  beforeEach(async () => {
    await simulator.stop();
    const pool = getPool();
    await pool.query(
      'TRUNCATE TABLE predictions, leaderboard_scores, chat_messages, balls, matches, users RESTART IDENTITY CASCADE',
    );
    await seedDatabase();
  });

  afterAll(async () => {
    await simulator.stop();
    await hub.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await closePool();
  });

  it('client buildWsUrl never requests since=0 on initial connect and includes since when > 0', () => {
    expect(buildWsUrl('https://krikbuzz-live-yaj1.onrender.com', 'demo', 0)).toBe(
      'wss://krikbuzz-live-yaj1.onrender.com/ws?matchId=demo',
    );
    expect(buildWsUrl('https://krikbuzz-live-yaj1.onrender.com', 'demo', 42)).toBe(
      'wss://krikbuzz-live-yaj1.onrender.com/ws?matchId=demo&since=42',
    );
  });

  it('replays missed balls on reconnect with since, with zero gaps and zero duplicates', async () => {
    // Bowl initial 3 balls
    await simulator.stepMatch('demo', 3, 'step');

    // Client 1 connects without since -> receives current cycle [1, 2, 3], then live [4]
    const seen1: number[] = [];
    const ws1 = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo`);

    await new Promise<void>((resolve, reject) => {
      ws1.on('message', (raw) => {
        const msg = JSON.parse(String(raw)) as BallFrame;
        if (msg.type === 'ball') {
          seen1.push(msg.seq);
          if (seen1.length === 3) resolve();
        }
      });
      ws1.on('error', reject);
    });
    expect(seen1).toEqual([1, 2, 3]);

    // Simulate live ball 4 while ws1 is connected
    await simulator.stepMatch('demo', 1, 'step');
    await new Promise<void>((resolve) => {
      const check = () => {
        if (seen1.includes(4)) resolve();
        else setTimeout(check, 20);
      };
      check();
    });
    expect(seen1).toEqual([1, 2, 3, 4]);

    // Disconnect client, bowl 5 balls while offline, then reconnect with ?since=4
    ws1.close();
    await new Promise((r) => setTimeout(r, 100));
    await simulator.stepMatch('demo', 5, 'step'); // seq 5..9

    const seen2: number[] = [];
    const ws2 = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo&since=4`);
    await new Promise<void>((resolve, reject) => {
      ws2.on('message', (raw) => {
        const msg = JSON.parse(String(raw)) as BallFrame;
        if (msg.type === 'ball') {
          seen2.push(msg.seq);
          if (seen2.length === 5) resolve();
        }
      });
      ws2.on('error', reject);
    });

    // Also bowl seq 10 live while ws2 is open
    await simulator.stepMatch('demo', 1, 'step');
    await new Promise<void>((resolve) => {
      const check = () => {
        if (seen2.includes(10)) resolve();
        else setTimeout(check, 20);
      };
      check();
    });
    ws2.close();

    expect(seen2).toEqual([5, 6, 7, 8, 9, 10]);
  });

  it('omitting since replays current cycle only, and concurrent live balls during replay never duplicate or gap', async () => {
    await simulator.stepMatch('demo', 2, 'step'); // cycle 1: seq 1, 2
    await simulator.stepMatch('demo', 2, 'next_cycle'); // cycle 2: seq 3, 4

    const currentCycleOnly: number[] = [];
    const wsCurrent = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo`);
    await new Promise<void>((resolve, reject) => {
      wsCurrent.on('message', (raw) => {
        const msg = JSON.parse(String(raw)) as BallFrame;
        if (msg.type === 'ball') {
          currentCycleOnly.push(msg.seq);
          if (currentCycleOnly.length === 2) resolve();
        }
      });
      wsCurrent.on('error', reject);
    });
    wsCurrent.close();
    expect(currentCycleOnly).toEqual([3, 4]);

    // Connect with ?since=1 AND simultaneously trigger simulator steps during DB replay
    const replayedAndLive: number[] = [];
    const wsRace = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo&since=1`);
    const simPromise = simulator.stepMatch('demo', 3, 'step'); // seq 5, 6, 7

    await Promise.all([
      simPromise,
      new Promise<void>((resolve, reject) => {
        wsRace.on('message', (raw) => {
          const msg = JSON.parse(String(raw)) as BallFrame;
          if (msg.type === 'ball') {
            replayedAndLive.push(msg.seq);
            if (replayedAndLive.length === 6) resolve();
          }
        });
        wsRace.on('error', reject);
      }),
    ]);
    wsRace.close();

    expect(replayedAndLive).toEqual([2, 3, 4, 5, 6, 7]);
  });

  it('terminates unresponsive clients when heartbeat pong is missed', async () => {
    const server2 = http.createServer();
    const hub2 = attachWebSocketHub(server2, { heartbeatIntervalMs: 60 });
    await new Promise<void>((resolve) => server2.listen(0, resolve));
    const addr = server2.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected port');

    try {
      const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws?matchId=demo`);
      await new Promise<void>((resolve, reject) => {
        ws.on('open', () => {
          // Disable automatic pong replies to simulate a half-open dead socket
          ws.pong = () => {};
          resolve();
        });
        ws.on('error', reject);
      });

      const closed = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), 2000);
        ws.on('close', () => {
          clearTimeout(timer);
          resolve(true);
        });
      });
      expect(closed).toBe(true);
      expect(hub2.getClientCount('demo')).toBe(0);
    } finally {
      await hub2.close();
      await new Promise<void>((resolve) => server2.close(() => resolve()));
    }
  });

  it('disconnects 20 clients mid-match, reconnects concurrently during live ball arrival, with zero gaps or duplicates', async () => {
    await simulator.stepMatch('demo', 2, 'step'); // seq 1, 2

    const clientsCount = 20;
    const seenByClient = Array.from({ length: clientsCount }, () => [] as number[]);

    // Phase A: 20 clients receive seq 1..2, then disconnect
    await Promise.all(
      seenByClient.map(
        (seen) =>
          new Promise<void>((resolve, reject) => {
            const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo`);
            ws.on('message', (raw) => {
              const msg = JSON.parse(String(raw)) as BallFrame;
              if (msg.type === 'ball') {
                seen.push(msg.seq);
                if (msg.seq === 2) {
                  ws.close();
                  resolve();
                }
              }
            });
            ws.on('error', reject);
          }),
      ),
    );

    // Missed while disconnected: seq 3, 4
    await simulator.stepMatch('demo', 2, 'step');

    // Phase B: Reconnect all 20 concurrently with ?since=2 WHILE seq 5, 6 arrive mid-replay
    const reconnectPromises = seenByClient.map(
      (seen) =>
        new Promise<void>((resolve, reject) => {
          const lastSeq = seen[seen.length - 1];
          const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo&since=${lastSeq}`);
          const timer = setTimeout(() => reject(new Error('Client reconnect timed out')), 8000);
          ws.on('message', (raw) => {
            const msg = JSON.parse(String(raw)) as BallFrame;
            if (msg.type === 'ball') {
              expect(typeof msg.sentAt).toBe('string');
              expect(Number.isFinite(Date.parse(msg.sentAt!))).toBe(true);
              seen.push(msg.seq);
              if (seen.length === 6) {
                clearTimeout(timer);
                ws.close();
                resolve();
              }
            }
          });
          ws.on('error', (err) => {
            clearTimeout(timer);
            reject(err);
          });
        }),
    );

    await new Promise((r) => setTimeout(r, 15));
    const stepPromise = simulator.stepMatch('demo', 2, 'step'); // seq 5, 6

    await Promise.all([stepPromise, ...reconnectPromises]);

    for (const seqs of seenByClient) {
      expect(seqs).toEqual([1, 2, 3, 4, 5, 6]);
    }
  });

  it('captures reconnect replay burst sent after connected frame and isolates balls by cycle', async () => {
    const commits: Array<{ count: number; runs: number; wickets: number; boundaries: number }> = [];
    const tracker = createReconnectCatchUpTracker(
      (summary) => commits.push(summary),
      { initialWindowMs: 60, burstDebounceMs: 30 },
    );

    const makeRec = (seq: number, cycle: number, runsOffBat: number, isWicket = false): BallRecord => ({
      seq,
      matchId: 'demo',
      cycle,
      innings: 1,
      over: 1,
      deliveryInOver: seq,
      runsOffBat,
      extrasType: 'none',
      extrasRuns: 0,
      isWicket,
      wicketKind: isWicket ? 'bowled' : null,
      dismissedBatter: isWicket ? 'R. Sharma' : null,
      striker: 'R. Sharma',
      nonStriker: 'I. Kishan',
      bowler: 'D. Chahar',
      scriptId: 'script-01',
      ballKey: `1:1:${seq}`,
      isLegalBall: true,
      totalRunsOnBall: runsOffBat,
      commentary: null,
      createdAt: new Date().toISOString(),
    });

    // Simulate disconnect at seq 16, reconnect `connected` frame arriving BEFORE replay burst
    tracker.markDisconnected(16);
    tracker.markConnected();
    tracker.recordBall(makeRec(16, 19, 1)); // <= baseline, ignored
    tracker.recordBall(makeRec(17, 19, 4)); // replayed boundary
    tracker.recordBall(makeRec(18, 19, 0, true)); // replayed wicket
    tracker.recordBall(makeRec(18, 19, 0, true)); // dup ignored
    tracker.recordBall(makeRec(19, 19, 6)); // replayed six

    await new Promise((r) => setTimeout(r, 80));
    expect(commits).toEqual([{ count: 3, runs: 10, wickets: 1, boundaries: 2 }]);

    // Cycle transition never mixes prior cycle balls or rolls backward
    const initial = [makeRec(17, 19, 4)];
    const staleIgnored = applyIncomingBallToCycleState(19, initial, makeRec(15, 18, 1));
    expect(staleIgnored.ignored).toBe(true);
    expect(staleIgnored.balls).toHaveLength(1);

    const rolled = applyIncomingBallToCycleState(19, initial, makeRec(20, 20, 6));
    expect(rolled.cycleReset).toBe(true);
    expect(rolled.nextCycle).toBe(20);
    expect(rolled.balls.map((b) => b.seq)).toEqual([20]);

    tracker.dispose();
  });
});
