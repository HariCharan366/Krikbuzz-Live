import type http from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';

const HEARTBEAT_INTERVAL_MS = 25_000;
const MAX_WS_BUFFERED_BYTES = 256 * 1024;

interface TrackedSocket extends WebSocket {
  isAlive?: boolean;
  matchId?: string;
}

export interface WebSocketHub {
  wss: WebSocketServer;
  broadcastToMatch: (matchId: string, payload: unknown) => void;
  close: () => Promise<void>;
}

/**
 * Attaches the WebSocket server at /ws with ping/pong heartbeats
 * and slow-consumer backpressure protection.
 * Phase 3 expands this with DB replay & live buffer deduplication.
 */
export function attachWebSocketHub(server: http.Server): WebSocketHub {
  const wss = new WebSocketServer({ noServer: true });
  const rooms = new Map<string, Set<TrackedSocket>>();

  function addToRoom(matchId: string, ws: TrackedSocket): void {
    let set = rooms.get(matchId);
    if (!set) {
      set = new Set();
      rooms.set(matchId, set);
    }
    set.add(ws);
  }

  function removeFromRoom(ws: TrackedSocket): void {
    if (!ws.matchId) return;
    const set = rooms.get(ws.matchId);
    if (!set) return;
    set.delete(ws);
    if (set.size === 0) {
      rooms.delete(ws.matchId);
    }
  }

  function safeSend(ws: TrackedSocket, serialized: string): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (ws.bufferedAmount > MAX_WS_BUFFERED_BYTES) {
      removeFromRoom(ws);
      ws.terminate();
      return;
    }
    ws.send(serialized);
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

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req, matchId);
    });
  });

  wss.on('connection', (rawWs: WebSocket, _req: http.IncomingMessage, matchId: string) => {
    const ws = rawWs as TrackedSocket;
    ws.isAlive = true;
    ws.matchId = matchId;
    addToRoom(matchId, ws);

    ws.on('pong', () => {
      ws.isAlive = true;
    });

    ws.on('close', () => {
      removeFromRoom(ws);
    });

    ws.on('error', () => {
      removeFromRoom(ws);
    });

    safeSend(
      ws,
      JSON.stringify({
        type: 'connected',
        matchId,
        serverTime: new Date().toISOString(),
      }),
    );
  });

  const heartbeat = setInterval(() => {
    for (const client of wss.clients) {
      const ws = client as TrackedSocket;
      if (ws.isAlive === false) {
        removeFromRoom(ws);
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      if (ws.readyState === WebSocket.OPEN) {
        ws.ping();
      }
    }
  }, HEARTBEAT_INTERVAL_MS);

  return {
    wss,
    broadcastToMatch: (matchId: string, payload: unknown) => {
      const set = rooms.get(matchId);
      if (!set || set.size === 0) return;
      const serialized = JSON.stringify(payload);
      for (const client of set) {
        safeSend(client, serialized);
      }
    },
    close: async () => {
      clearInterval(heartbeat);
      for (const client of wss.clients) {
        client.terminate();
      }
      await new Promise<void>((resolve) => {
        wss.close(() => resolve());
      });
    },
  };
}
