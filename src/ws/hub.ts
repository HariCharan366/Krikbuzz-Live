import type http from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { getPool } from '../db/pool.js';
import { mapBallRow, type DbBallRow } from '../engine/simulator.js';
import type { BallRecord } from '../engine/types.js';
import { defaultMetrics } from '../lib/metrics.js';
import { isOriginAllowed } from '../middleware/origin.js';
import type { MatchBroadcastBus } from './pubsub.js';

const DEFAULT_HEARTBEAT_INTERVAL_MS = 25_000;
const DEFAULT_MAX_WS_BUFFERED_BYTES = 128 * 1024;
const DEFAULT_REPLAY_CHUNK_SIZE = 100;
const DEFAULT_REPLAY_HIGH_WATER_BYTES = 64 * 1024;
const DEFAULT_REPLAY_DRAIN_TARGET_BYTES = 32 * 1024;
const DEFAULT_MAX_WS_CLIENTS = 2_000;
const MATCH_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

interface TrackedSocket extends WebSocket {
  isAlive?: boolean;
}

interface BufferedFrame {
  seq?: number;
  serialized: string;
}

interface ClientEntry {
  ws: TrackedSocket;
  matchId: string;
  buffering: boolean;
  buffer: BufferedFrame[];
  lastSentSeq: number;
}

export interface WebSocketHubOptions {
  heartbeatIntervalMs?: number;
  maxBufferedBytes?: number;
  replayChunkSize?: number;
  maxClients?: number;
  broadcastBus?: MatchBroadcastBus;
}

export interface WebSocketHub {
  wss: WebSocketServer;
  broadcastBall: (ball: BallRecord) => void;
  broadcastToMatch: (matchId: string, payload: { type: string; seq?: number; [key: string]: unknown }) => void;
  getClientCount: (matchId?: string) => number;
  close: () => Promise<void>;
}

/**
 * Attaches the WebSocket server at /ws?matchId=<id>[&since=<seq>].
 *
 * Gap-free replay guarantee:
 *  1. Immediately registers the socket in buffering mode before querying Postgres.
 *  2. Replays all rows with seq > since (or current cycle when since is omitted).
 *  3. Atomically drains buffered live events, skipping any seq <= maxReplayedSeq.
 *  4. Drops slow sockets whose send buffer exceeds maxBufferedBytes and prunes dead
 *     sockets via ping/pong heartbeats.
 */
export function attachWebSocketHub(
  server: http.Server,
  options: WebSocketHubOptions = {},
): WebSocketHub {
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
  const maxBufferedBytes = options.maxBufferedBytes ?? DEFAULT_MAX_WS_BUFFERED_BYTES;
  const replayChunkSize = Math.max(1, options.replayChunkSize ?? DEFAULT_REPLAY_CHUNK_SIZE);
  const maxClients =
    options.maxClients ?? Number(process.env.MAX_WS_CLIENTS || DEFAULT_MAX_WS_CLIENTS);
  const broadcastBus = options.broadcastBus;

  const wss = new WebSocketServer({ noServer: true });
  const rooms = new Map<string, Set<ClientEntry>>();
  let isClosed = false;

  function totalClientCount(): number {
    let total = 0;
    for (const set of rooms.values()) total += set.size;
    return total;
  }

  function deliverBallLocally(ball: BallRecord): void {
    const set = rooms.get(ball.matchId);
    if (!set || set.size === 0) return;
    const serialized = JSON.stringify({
      type: 'ball',
      ...ball,
      sentAt: new Date().toISOString(),
    });
    for (const entry of set) {
      dispatchFrame(entry, { seq: ball.seq, serialized });
    }
  }

  function deliverEventLocally(
    matchId: string,
    payload: { type: string; seq?: number; [key: string]: unknown },
  ): void {
    const set = rooms.get(matchId);
    if (!set || set.size === 0) return;
    const serialized = JSON.stringify(payload);
    // Non-ball events (commentary, chat, leaderboard, innings_summary) do not gate ball seq
    const frame: BufferedFrame = { serialized };
    for (const entry of set) {
      dispatchFrame(entry, frame);
    }
  }

  const unsubscribeBus = broadcastBus
    ? broadcastBus.subscribe((envelope) => {
        if (isClosed) return;
        if (envelope.kind === 'ball') {
          deliverBallLocally(envelope.ball);
        } else {
          deliverEventLocally(envelope.matchId, envelope.payload);
        }
      })
    : null;

  function addEntry(entry: ClientEntry): void {
    let set = rooms.get(entry.matchId);
    if (!set) {
      set = new Set();
      rooms.set(entry.matchId, set);
    }
    set.add(entry);
  }

  function removeEntry(entry: ClientEntry): void {
    const set = rooms.get(entry.matchId);
    if (!set) return;
    set.delete(entry);
    if (set.size === 0) {
      rooms.delete(entry.matchId);
    }
  }

  function sendReplayFrame(entry: ClientEntry, serialized: string): boolean {
    const { ws } = entry;
    if (isClosed || ws.readyState !== WebSocket.OPEN) {
      removeEntry(entry);
      return false;
    }
    ws.send(serialized);
    return true;
  }

  async function waitForSocketDrain(
    entry: ClientEntry,
    drainTargetBytes: number = DEFAULT_REPLAY_DRAIN_TARGET_BYTES,
  ): Promise<boolean> {
    const { ws } = entry;
    if (isClosed || ws.readyState !== WebSocket.OPEN) {
      removeEntry(entry);
      return false;
    }

    // Yield between chunks so event loop processes heartbeats/other clients and flushes socket writes.
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (isClosed || ws.readyState !== WebSocket.OPEN) {
      removeEntry(entry);
      return false;
    }

    if (ws.bufferedAmount <= drainTargetBytes) {
      return true;
    }

    const rawSocket = (
      ws as unknown as {
        _socket?: {
          on?: (ev: string, fn: () => void) => void;
          off?: (ev: string, fn: () => void) => void;
          removeListener?: (ev: string, fn: () => void) => void;
        };
      }
    )._socket;

    return new Promise<boolean>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setInterval> | undefined;

      const cleanup = () => {
        if (timer) clearInterval(timer);
        ws.off('close', onCloseOrError);
        ws.off('error', onCloseOrError);
        if (rawSocket) {
          if (typeof rawSocket.off === 'function') rawSocket.off('drain', onDrain);
          else if (typeof rawSocket.removeListener === 'function') rawSocket.removeListener('drain', onDrain);
        }
      };

      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (!ok) removeEntry(entry);
        resolve(ok);
      };

      const onCloseOrError = () => finish(false);
      const onDrain = () => {
        if (isClosed || ws.readyState !== WebSocket.OPEN) {
          finish(false);
          return;
        }
        if (ws.bufferedAmount <= drainTargetBytes) {
          finish(true);
        }
      };

      ws.once('close', onCloseOrError);
      ws.once('error', onCloseOrError);
      if (rawSocket && typeof rawSocket.on === 'function') {
        rawSocket.on('drain', onDrain);
      }
      timer = setInterval(onDrain, 10);
    });
  }

  function safeSend(entry: ClientEntry, serialized: string): boolean {
    const { ws } = entry;
    if (ws.readyState !== WebSocket.OPEN) return false;
    if (ws.bufferedAmount > maxBufferedBytes) {
      removeEntry(entry);
      ws.terminate();
      return false;
    }
    ws.send(serialized);
    return true;
  }

  function dispatchFrame(entry: ClientEntry, frame: BufferedFrame): void {
    if (entry.buffering) {
      entry.buffer.push(frame);
      return;
    }
    if (typeof frame.seq === 'number') {
      if (frame.seq <= entry.lastSentSeq) {
        return;
      }
      // Detect non-contiguous live gap (e.g. dropped Redis Pub/Sub message during broker blip)
      if (entry.lastSentSeq > 0 && frame.seq > entry.lastSentSeq + 1) {
        if (broadcastBus?.mode === 'redis') {
          entry.buffering = true;
          entry.buffer.push(frame);
          void replayAndFlush(entry, entry.lastSentSeq);
          return;
        }
        safeSend(
          entry,
          JSON.stringify({
            type: 'replay_gap',
            matchId: entry.matchId,
            requestedSince: entry.lastSentSeq,
            expectedSeq: entry.lastSentSeq + 1,
            earliestAvailableSeq: frame.seq,
            latestSeq: frame.seq,
          }),
        );
      }
    }
    if (safeSend(entry, frame.serialized) && typeof frame.seq === 'number') {
      entry.lastSentSeq = frame.seq;
    }
  }

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    if (url.pathname !== '/ws') {
      socket.destroy();
      return;
    }

    if (!isOriginAllowed(req.headers.origin, req.headers.host)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }

    if (totalClientCount() >= maxClients) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\nRetry-After: 2\r\n\r\n');
      socket.destroy();
      return;
    }

    const matchId = (url.searchParams.get('matchId') || '').trim();
    if (!matchId || !MATCH_ID_RE.test(matchId)) {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }

    const rawSince = url.searchParams.get('since');
    let since: number | null = null;
    if (rawSince !== null && rawSince !== '') {
      const parsed = Number(rawSince);
      if (!Number.isInteger(parsed) || parsed < 0) {
        socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
        socket.destroy();
        return;
      }
      since = parsed;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req, matchId, since);
    });
  });

  wss.on(
    'connection',
    (rawWs: WebSocket, _req: http.IncomingMessage, matchId: string, since: number | null) => {
      const ws = rawWs as TrackedSocket;
      ws.isAlive = true;

      const entry: ClientEntry = {
        ws,
        matchId,
        buffering: true,
        buffer: [],
        lastSentSeq: since ?? 0,
      };
      addEntry(entry);

      ws.on('pong', () => {
        ws.isAlive = true;
      });

      ws.on('close', () => {
        removeEntry(entry);
      });

      ws.on('error', () => {
        removeEntry(entry);
      });

      void replayAndFlush(entry, since);
    },
  );

  async function replayAndFlush(entry: ClientEntry, since: number | null): Promise<void> {
    try {
      const connectedPayload = JSON.stringify({
        type: 'connected',
        matchId: entry.matchId,
        since,
        serverTime: new Date().toISOString(),
      });
      if (!sendReplayFrame(entry, connectedPayload) || isClosed) return;

      const pool = getPool();
      const matchRes = await pool.query<{ id: string; current_cycle: number; last_seq: number }>(
        'SELECT id, current_cycle, last_seq FROM matches WHERE id = $1',
        [entry.matchId],
      );
      if (matchRes.rowCount === 0) {
        sendReplayFrame(entry, JSON.stringify({ type: 'error', error: 'Match not found' }));
        removeEntry(entry);
        entry.ws.close(1008, 'Match not found');
        return;
      }

      const currentCycle = Number(matchRes.rows[0].current_cycle);
      const latestMatchSeq = Number(matchRes.rows[0].last_seq);
      const ballsRes =
        since !== null
          ? await pool.query<DbBallRow>(
              `SELECT seq, match_id, cycle, innings, over_num, delivery_in_over,
                      runs_off_bat, extras_type, extras_runs, is_wicket, wicket_kind,
                      dismissed_batter, striker, non_striker, bowler, script_id, ball_key,
                      commentary, created_at
               FROM balls
               WHERE match_id = $1 AND seq > $2
               ORDER BY seq ASC`,
              [entry.matchId, since],
            )
          : await pool.query<DbBallRow>(
              `SELECT seq, match_id, cycle, innings, over_num, delivery_in_over,
                      runs_off_bat, extras_type, extras_runs, is_wicket, wicket_kind,
                      dismissed_batter, striker, non_striker, bowler, script_id, ball_key,
                      commentary, created_at
               FROM balls
               WHERE match_id = $1 AND cycle = $2
               ORDER BY seq ASC`,
              [entry.matchId, currentCycle],
            );

      if (entry.ws.readyState !== WebSocket.OPEN) {
        removeEntry(entry);
        return;
      }

      if (since !== null) {
        if (ballsRes.rows.length === 0 && latestMatchSeq > since) {
          if (
            !sendReplayFrame(
              entry,
              JSON.stringify({
                type: 'replay_gap',
                matchId: entry.matchId,
                requestedSince: since,
                expectedSeq: since + 1,
                earliestAvailableSeq: null,
                latestSeq: latestMatchSeq,
              }),
            )
          ) {
            return;
          }
        } else if (ballsRes.rows.length > 0 && Number(ballsRes.rows[0].seq) > since + 1) {
          if (
            !sendReplayFrame(
              entry,
              JSON.stringify({
                type: 'replay_gap',
                matchId: entry.matchId,
                requestedSince: since,
                expectedSeq: since + 1,
                earliestAvailableSeq: Number(ballsRes.rows[0].seq),
                latestSeq: latestMatchSeq,
              }),
            )
          ) {
            return;
          }
        }
      }

      let maxReplayedSeq = since ?? 0;
      let prevSeq = since ?? 0;
      let chunkBallCount = 0;
      for (const row of ballsRes.rows) {
        const ball = mapBallRow(row);
        if (since !== null && prevSeq > 0 && ball.seq > prevSeq + 1 && ball.seq !== Number(ballsRes.rows[0].seq)) {
          if (
            !sendReplayFrame(
              entry,
              JSON.stringify({
                type: 'replay_gap',
                matchId: entry.matchId,
                requestedSince: prevSeq,
                expectedSeq: prevSeq + 1,
                earliestAvailableSeq: ball.seq,
                latestSeq: latestMatchSeq,
              }),
            )
          ) {
            return;
          }
        }
        prevSeq = ball.seq;
        const sent = sendReplayFrame(
          entry,
          JSON.stringify({ type: 'ball', ...ball, sentAt: new Date().toISOString() }),
        );
        if (!sent) return;
        if (ball.seq > maxReplayedSeq) {
          maxReplayedSeq = ball.seq;
        }
        if (ball.commentary) {
          const sentComm = sendReplayFrame(
            entry,
            JSON.stringify({ type: 'commentary', seq: ball.seq, commentary: ball.commentary }),
          );
          if (!sentComm) return;
        }

        chunkBallCount += 1;
        if (chunkBallCount >= replayChunkSize || entry.ws.bufferedAmount >= DEFAULT_REPLAY_HIGH_WATER_BYTES) {
          chunkBallCount = 0;
          const canContinue = await waitForSocketDrain(entry, DEFAULT_REPLAY_DRAIN_TARGET_BYTES);
          if (!canContinue) return;
        }
      }

      // Wait for final replay chunk to flush below live buffer cap before switching to live mode.
      const liveDrainTarget = Math.min(DEFAULT_REPLAY_DRAIN_TARGET_BYTES, Math.floor(maxBufferedBytes / 2));
      if (entry.ws.bufferedAmount > liveDrainTarget) {
        const readyForLive = await waitForSocketDrain(entry, liveDrainTarget);
        if (!readyForLive) return;
      }

      // Synchronous buffer flush guarantees zero gaps and zero duplicates
      const queued = entry.buffer;
      entry.buffer = [];
      entry.lastSentSeq = maxReplayedSeq;
      entry.buffering = false;

      queued.sort((a, b) => (a.seq ?? Number.MAX_SAFE_INTEGER) - (b.seq ?? Number.MAX_SAFE_INTEGER));
      for (const frame of queued) {
        if (typeof frame.seq === 'number' && frame.seq <= entry.lastSentSeq) {
          continue;
        }
        if (!safeSend(entry, frame.serialized)) return;
        if (typeof frame.seq === 'number') {
          entry.lastSentSeq = frame.seq;
        }
      }
    } catch (err) {
      if (!isClosed) {
        console.error('[ws] Replay failed:', err);
      }
      removeEntry(entry);
      if (entry.ws.readyState === WebSocket.OPEN) {
        entry.ws.close(1011, 'Replay failed');
      }
    }
  }

  const heartbeat = setInterval(() => {
    for (const set of rooms.values()) {
      for (const entry of set) {
        if (entry.ws.isAlive === false) {
          removeEntry(entry);
          entry.ws.terminate();
          continue;
        }
        entry.ws.isAlive = false;
        if (entry.ws.readyState === WebSocket.OPEN) {
          entry.ws.ping();
        }
      }
    }
  }, heartbeatIntervalMs);

  return {
    wss,
    broadcastBall: (ball: BallRecord) => {
      deliverBallLocally(ball);
      const createdMs = Date.parse(ball.createdAt);
      if (Number.isFinite(createdMs)) {
        defaultMetrics.recordBroadcastLatency(Date.now() - createdMs);
      }
      if (broadcastBus && broadcastBus.mode === 'redis') {
        void broadcastBus
          .publish({
            originId: broadcastBus.instanceId,
            kind: 'ball',
            matchId: ball.matchId,
            ball,
          })
          .catch((err) => {
            console.warn('[ws] Redis publish ball failed:', err);
          });
      }
    },
    broadcastToMatch: (matchId, payload) => {
      deliverEventLocally(matchId, payload);
      if (broadcastBus && broadcastBus.mode === 'redis') {
        void broadcastBus
          .publish({
            originId: broadcastBus.instanceId,
            kind: 'event',
            matchId,
            payload,
          })
          .catch((err) => {
            console.warn('[ws] Redis publish event failed:', err);
          });
      }
    },
    getClientCount: (matchId?: string) => {
      if (matchId) return rooms.get(matchId)?.size ?? 0;
      let total = 0;
      for (const set of rooms.values()) total += set.size;
      return total;
    },
    close: async () => {
      isClosed = true;
      clearInterval(heartbeat);
      unsubscribeBus?.();
      for (const set of rooms.values()) {
        for (const entry of set) {
          entry.ws.terminate();
        }
      }
      rooms.clear();
      await new Promise<void>((resolve) => {
        wss.close(() => resolve());
      });
    },
  };
}
