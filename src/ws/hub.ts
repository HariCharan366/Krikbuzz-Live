import type http from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { getPool } from '../db/pool.js';
import { mapBallRow, type DbBallRow } from '../engine/simulator.js';
import type { BallRecord } from '../engine/types.js';
import { defaultMetrics } from '../lib/metrics.js';
import type { MatchBroadcastBus } from './pubsub.js';

const DEFAULT_HEARTBEAT_INTERVAL_MS = 25_000;
const DEFAULT_MAX_WS_BUFFERED_BYTES = 128 * 1024;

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
  const broadcastBus = options.broadcastBus;

  const wss = new WebSocketServer({ noServer: true });
  const rooms = new Map<string, Set<ClientEntry>>();
  let isClosed = false;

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
    if (typeof frame.seq === 'number' && frame.seq <= entry.lastSentSeq) {
      return;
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

    const matchId = (url.searchParams.get('matchId') || '').trim();
    if (!matchId) {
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
      if (!safeSend(entry, connectedPayload) || isClosed) return;

      const pool = getPool();
      const matchRes = await pool.query<{ id: string; current_cycle: number }>(
        'SELECT id, current_cycle FROM matches WHERE id = $1',
        [entry.matchId],
      );
      if (matchRes.rowCount === 0) {
        safeSend(entry, JSON.stringify({ type: 'error', error: 'Match not found' }));
        removeEntry(entry);
        entry.ws.close(1008, 'Match not found');
        return;
      }

      const currentCycle = Number(matchRes.rows[0].current_cycle);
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

      let maxReplayedSeq = since ?? 0;
      for (const row of ballsRes.rows) {
        const ball = mapBallRow(row);
        const sent = safeSend(
          entry,
          JSON.stringify({ type: 'ball', ...ball, sentAt: new Date().toISOString() }),
        );
        if (!sent) return;
        if (ball.seq > maxReplayedSeq) {
          maxReplayedSeq = ball.seq;
        }
        if (ball.commentary) {
          safeSend(
            entry,
            JSON.stringify({ type: 'commentary', seq: ball.seq, commentary: ball.commentary }),
          );
        }
      }

      // Synchronous buffer flush guarantees zero gaps and zero duplicates
      const queued = entry.buffer;
      entry.buffer = [];
      entry.lastSentSeq = maxReplayedSeq;
      entry.buffering = false;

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
