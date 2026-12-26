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

  it('detects replay gaps cleanly on /ws and GET /balls?since= and rejects untrusted WS Origins (403)', async () => {
    await simulator.stepMatch('demo', 4, 'step'); // seq 1..4
    const pool = getPool();
    // Simulate missing sequence #2..#3 to verify explicit gap detection rather than silent skip
    await pool.query(`DELETE FROM balls WHERE match_id = 'demo' AND seq IN (2, 3)`);

    const app = createApp(simulator);
    const httpRes = await new Promise<{ statusCode: number; body: { balls: Array<{ seq: number }>; replay_gap?: { requestedSince: number; expectedNextSeq: number; firstAvailableSeq: number | null; missingCount: number } | null } }>((resolve, reject) => {
      http
        .get(`http://127.0.0.1:${port}/api/matches/demo/balls?since=1`, (res) => {
          let raw = '';
          res.on('data', (c) => (raw += c));
          res.on('end', () => resolve({ statusCode: res.statusCode ?? 0, body: JSON.parse(raw) }));
        })
        .on('error', reject);
    });
    expect(httpRes.statusCode).toBe(200);
    expect(httpRes.body.balls.map((b) => b.seq)).toEqual([4]);
    expect(httpRes.body.replay_gap).toMatchObject({
      requestedSince: 1,
      expectedNextSeq: 2,
      firstAvailableSeq: 4,
      missingCount: 2,
    });

    const gapEvents: Array<{ type: string; expectedSeq?: number; earliestAvailableSeq?: number; seq?: number }> = [];
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo&since=1`);
    await new Promise<void>((resolve, reject) => {
      const dead = setTimeout(() => reject(new Error('WS gap detection timed out')), 4000);
      ws.on('message', (raw) => {
        const msg = JSON.parse(String(raw));
        gapEvents.push(msg);
        if (msg.type === 'ball' && msg.seq === 4) {
          clearTimeout(dead);
          resolve();
        }
      });
      ws.on('error', reject);
    });
    ws.close();

    expect(gapEvents.some((e) => e.type === 'replay_gap' && e.expectedSeq === 2 && e.earliestAvailableSeq === 4)).toBe(true);

    // Reject disallowed Origin header during WS upgrade (403)
    const blockedOriginErr = await new Promise<Error | null>((resolve) => {
      const badWs = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo`, {
        headers: { Origin: 'https://evil.example' },
      });
      badWs.on('unexpected-response', (_req, res) => {
        resolve(new Error(`HTTP ${res.statusCode}`));
      });
      badWs.on('error', (err) => resolve(err));
      badWs.on('open', () => {
        badWs.close();
        resolve(null);
      });
    });
    expect(blockedOriginErr).not.toBeNull();
    expect(blockedOriginErr?.message).toContain('403');
  });

  it('fans out high-frequency deliveries to 50 simultaneous WS clients under 1s and recovers across server restarts', async () => {
    // 1. 50 simultaneous clients under rapid multi-ball broadcast
    const clients = Array.from({ length: 50 }, () => ({
      seqs: [] as number[],
      receivedAt: [] as number[],
    }));

    const sockets = await Promise.all(
      clients.map(
        (c) =>
          new Promise<WebSocket>((resolve, reject) => {
            const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo`);
            const timer = setTimeout(() => reject(new Error('50-client handshake timeout')), 5000);
            ws.on('message', (raw) => {
              const msg = JSON.parse(String(raw)) as BallFrame;
              if (msg.type === 'connected') {
                clearTimeout(timer);
                resolve(ws);
              } else if (msg.type === 'ball') {
                c.seqs.push(msg.seq);
                c.receivedAt.push(Date.now());
              }
            });
            ws.on('error', (err) => {
              clearTimeout(timer);
              reject(err);
            });
          }),
      ),
    );

    const maxDeliverySpreadMs = await (async () => {
      let worstMs = 0;
      for (let expectedSeq = 1; expectedSeq <= 5; expectedSeq += 1) {
        let broadcastStarted = 0;
        const unsub = simulator.onBallPersisted(() => {
          broadcastStarted = Date.now();
        });
        await simulator.stepMatch('demo', 1, 'step');
        unsub();

        await new Promise<void>((resolve, reject) => {
          const deadline = setTimeout(
            () => reject(new Error(`Not all 50 WS clients received seq ${expectedSeq} within 1s`)),
            1_000,
          );
          const timer = setInterval(() => {
            if (clients.every((c) => c.seqs.includes(expectedSeq))) {
              clearInterval(timer);
              clearTimeout(deadline);
              resolve();
            }
          }, 10);
        });
        const elapsed = Date.now() - broadcastStarted;
        worstMs = Math.max(worstMs, elapsed);
      }
      return worstMs;
    })();

    expect(maxDeliverySpreadMs).toBeLessThan(1_000);
    for (const c of clients) {
      expect(c.seqs).toEqual([1, 2, 3, 4, 5]);
    }

    await Promise.all(
      sockets.map(
        (ws) =>
          new Promise<void>((resolve) => {
            if (ws.readyState === WebSocket.CLOSED) return resolve();
            ws.once('close', () => resolve());
            ws.close();
          }),
      ),
    );

    // 2. Server restart recovery: fresh MatchSimulator + fresh WebSocketHub resume cleanly at seq 6
    await simulator.stop();
    const restartedSim = new MatchSimulator({
      matchId: 'demo',
      tickIntervalMs: 60_000,
      lockRetryMs: 100,
    });
    const restartedServer = http.createServer(createApp(restartedSim));
    const restartedHub = attachWebSocketHub(restartedServer, { heartbeatIntervalMs: 60_000 });
    restartedSim.onBallPersisted((ball) => restartedHub.broadcastBall(ball));

    await new Promise<void>((resolve) => restartedServer.listen(0, '127.0.0.1', resolve));
    const restartedPort = (restartedServer.address() as { port: number }).port;
    await restartedSim.start();

    const recoveredClient = new WebSocket(
      `ws://127.0.0.1:${restartedPort}/ws?matchId=demo&since=4`,
    );
    const recoveredSeqs: number[] = [];
    await new Promise<void>((resolve, reject) => {
      const dead = setTimeout(() => reject(new Error('Restarted server replay timed out')), 5000);
      recoveredClient.on('message', (raw) => {
        const msg = JSON.parse(String(raw)) as BallFrame;
        if (msg.type === 'connected') {
          void restartedSim.stepMatch('demo', 1, 'step'); // delivers seq 6 live after replay 5
        } else if (msg.type === 'ball') {
          recoveredSeqs.push(msg.seq);
          if (msg.seq === 6) {
            clearTimeout(dead);
            resolve();
          }
        }
      });
      recoveredClient.on('error', reject);
    });

    recoveredClient.close();
    await restartedSim.stop();
    await restartedHub.close();
    await new Promise<void>((resolve) => restartedServer.close(() => resolve()));

    expect(recoveredSeqs).toEqual([5, 6]);
  });

  it('replays 10,000 balls via chunked drain without triggering the 128 KB live cap, while evicting slow live consumers', async () => {
    const pool = getPool();
    await pool.query(
      `INSERT INTO balls (
         match_id, seq, cycle, innings, over_num, delivery_in_over,
         runs_off_bat, extras_type, extras_runs, is_wicket, wicket_kind, dismissed_batter,
         striker, non_striker, bowler, script_id, ball_key, commentary
       )
       SELECT
         'demo',
         g,
         1 + ((g - 1) / 240),
         1,
         1 + (((g - 1) / 6) % 20),
         1 + ((g - 1) % 6),
         g % 4,
         'none',
         0,
         false,
         null,
         null,
         'R. Sharma',
         'S. Gill',
         'P. Cummins',
         'script-01',
         '1:' || (1 + (((g - 1) / 6) % 20)) || ':' || (1 + ((g - 1) % 6)) || ':' || g,
         'Crisp stroke through the covers for steady singles and boundaries.'
       FROM generate_series(1, 10000) AS g`,
    );
    await pool.query(
      `UPDATE matches SET last_seq = 10000, current_cycle = 42 WHERE id = 'demo'`,
    );

    const replaySeqs: number[] = [];
    let closedEarly = false;
    const wsReplay = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo&since=0`);

    await new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(
        () => reject(new Error(`10k replay timed out (received ${replaySeqs.length}/10000)`)),
        25_000,
      );
      wsReplay.on('message', (raw) => {
        const msg = JSON.parse(String(raw)) as BallFrame;
        if (msg.type === 'ball') {
          replaySeqs.push(msg.seq);
          if (msg.seq === 10_000) {
            clearTimeout(deadline);
            resolve();
          }
        }
      });
      wsReplay.on('close', () => {
        if (replaySeqs.length < 10_000) {
          closedEarly = true;
          clearTimeout(deadline);
          reject(new Error(`WS closed early during 10k replay after ${replaySeqs.length} balls`));
        }
      });
      wsReplay.on('error', (err) => {
        clearTimeout(deadline);
        reject(err);
      });
    });

    wsReplay.close();
    expect(closedEarly).toBe(false);
    expect(replaySeqs).toHaveLength(10_000);
    expect(replaySeqs[0]).toBe(1);
    expect(replaySeqs[replaySeqs.length - 1]).toBe(10_000);
    for (let i = 1; i < replaySeqs.length; i += 1) {
      expect(replaySeqs[i]).toBe(replaySeqs[i - 1] + 1);
    }

    // Slow-consumer 128 KB cap applies strictly to LIVE frames after replay finishes
    const liveServer = http.createServer(createApp(simulator));
    const liveHub = attachWebSocketHub(liveServer, {
      heartbeatIntervalMs: 60_000,
      maxBufferedBytes: 128 * 1024,
      replayChunkSize: 100,
    });
    await new Promise<void>((resolve) => liveServer.listen(0, '127.0.0.1', resolve));
    const livePort = (liveServer.address() as { port: number }).port;

    const slowWs = new WebSocket(`ws://127.0.0.1:${livePort}/ws?matchId=demo&since=9999`);
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('slowWs connect timeout')), 5000);
      slowWs.on('message', (raw) => {
        const msg = JSON.parse(String(raw)) as BallFrame;
        if (msg.type === 'ball' && msg.seq === 10_000) {
          clearTimeout(t);
          resolve();
        }
      });
      slowWs.on('error', reject);
    });

    // Wait a tick so replay is guaranteed finished & live mode is active, then pause reads and burst >128 KB synchronously
    await new Promise((r) => setTimeout(r, 50));
    const clientSock = (slowWs as unknown as { _socket?: { pause: () => void; resume: () => void } })._socket;
    clientSock?.pause();

    const closedPromise = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 5000);
      slowWs.once('close', () => {
        clearTimeout(timer);
        resolve(true);
      });
    });

    const bigPadding = 'x'.repeat(256 * 1024);
    for (let i = 0; i < 64 && liveHub.getClientCount('demo') > 0; i += 1) {
      liveHub.broadcastToMatch('demo', { type: 'chat', message: { id: i, text: bigPadding } });
    }

    // Server must have already dropped slow live consumer once live bufferedAmount exceeded 128 KB
    expect(liveHub.getClientCount('demo')).toBe(0);
    // Unpause client socket so TCP FIN/RST propagates and emits client 'close'
    clientSock?.resume();
    const evicted = await closedPromise;
    expect(evicted).toBe(true);

    await liveHub.close();
    await new Promise<void>((resolve) => liveServer.close(() => resolve()));
  }, 35_000);

  it('signals replay_gap cleanly on a 12-ball gap for both GET /balls?since=0 and /ws?since=0', async () => {
    await simulator.stepMatch('demo', 20, 'step'); // seq 1..20
    const pool = getPool();
    await pool.query(`DELETE FROM balls WHERE match_id = 'demo' AND seq <= 12`);

    const httpRes = await new Promise<{
      statusCode: number;
      body: {
        balls: Array<{ seq: number }>;
        replay_gap?: {
          requestedSince: number;
          expectedNextSeq: number;
          firstAvailableSeq: number | null;
          latestSeq: number;
          missingCount: number;
        };
      };
    }>((resolve, reject) => {
      http
        .get(`http://127.0.0.1:${port}/api/matches/demo/balls?since=0`, (res) => {
          let raw = '';
          res.on('data', (c) => (raw += c));
          res.on('end', () => resolve({ statusCode: res.statusCode ?? 0, body: JSON.parse(raw) }));
        })
        .on('error', reject);
    });

    expect(httpRes.statusCode).toBe(200);
    expect(httpRes.body.balls.map((b) => b.seq)).toEqual([13, 14, 15, 16, 17, 18, 19, 20]);
    expect(httpRes.body.replay_gap).toEqual({
      requestedSince: 0,
      expectedNextSeq: 1,
      firstAvailableSeq: 13,
      latestSeq: 20,
      missingCount: 12,
    });

    const frames: Array<{ type: string; seq?: number; expectedSeq?: number; earliestAvailableSeq?: number }> = [];
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo&since=0`);
    await new Promise<void>((resolve, reject) => {
      const dead = setTimeout(() => reject(new Error('12-ball gap WS timed out')), 5000);
      ws.on('message', (raw) => {
        const msg = JSON.parse(String(raw));
        frames.push(msg);
        if (msg.type === 'ball' && msg.seq === 20) {
          clearTimeout(dead);
          resolve();
        }
      });
      ws.on('error', reject);
    });
    ws.close();

    expect(
      frames.some(
        (f) => f.type === 'replay_gap' && f.expectedSeq === 1 && f.earliestAvailableSeq === 13,
      ),
    ).toBe(true);
    expect(frames.filter((f) => f.type === 'ball').map((f) => f.seq)).toEqual([
      13, 14, 15, 16, 17, 18, 19, 20,
    ]);
  });
});
