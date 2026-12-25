import type { InningsSummary, ReactionCounts } from './api';
import type { BallRecord } from './scoring';

export type WsConnectionState = 'connecting' | 'connected' | 'reconnecting' | 'error';

export type WsServerMessage =
  | { type: 'connected'; matchId: string; since: number | null; serverTime: string }
  | ({ type: 'ball'; sentAt?: string } & BallRecord)
  | {
      type: 'replay_gap';
      matchId: string;
      requestedSince: number;
      expectedSeq: number;
      earliestAvailableSeq: number | null;
      latestSeq: number;
    }
  | { type: 'commentary'; seq: number; commentary: string }
  | { type: 'chat'; message: { id: number; matchId: string; userId: number; userName: string; text: string; createdAt: string } }
  | { type: 'leaderboard'; matchId: string }
  | { type: 'innings_summary'; summary: InningsSummary }
  | { type: 'reaction'; matchId: string; seq: number; counts: ReactionCounts }
  | { type: 'error'; error: string };

export interface MatchWsClientOptions {
  matchId: string;
  initialLastSeq?: number;
  onStateChange: (state: WsConnectionState) => void;
  onMessage: (msg: WsServerMessage) => void;
}

export function buildWsUrl(baseOrigin: string, matchId: string, lastSeq: number): string {
  const url = new URL(baseOrigin);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = '/ws';
  url.searchParams.set('matchId', matchId);
  // Never send since=0; omit since until at least one ball seq > 0 has been seen
  if (lastSeq > 0) {
    url.searchParams.set('since', String(lastSeq));
  }
  return url.toString();
}

export function createMatchWsClient(options: MatchWsClientOptions) {
  let lastSeq = Math.max(0, options.initialLastSeq ?? 0);
  let attempt = 0;
  let hasConnectedOnce = false;
  let closed = false;
  let ws: WebSocket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  function clearReconnectTimer() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function closeSocketSilently(socket: WebSocket | null) {
    if (!socket) return;
    socket.onopen = null;
    socket.onmessage = null;
    socket.onerror = null;
    socket.onclose = null;
    try {
      socket.close();
    } catch {
      // Ignore already-closed sockets
    }
  }

  function connect() {
    if (closed) return;
    clearReconnectTimer();
    options.onStateChange(hasConnectedOnce || attempt > 0 ? 'reconnecting' : 'connecting');

    const url = buildWsUrl(window.location.origin, options.matchId, lastSeq);
    const socket = new WebSocket(url);
    ws = socket;

    socket.onopen = () => {
      if (closed || ws !== socket) return;
      attempt = 0;
      hasConnectedOnce = true;
      options.onStateChange('connected');
    };

    socket.onmessage = (event) => {
      if (closed || ws !== socket) return;
      try {
        const parsed = JSON.parse(String(event.data)) as WsServerMessage;
        if (parsed.type === 'ball' && typeof parsed.seq === 'number' && parsed.seq > lastSeq) {
          lastSeq = parsed.seq;
        }
        options.onMessage(parsed);
      } catch {
        // Ignore malformed messages
      }
    };

    socket.onerror = () => {
      if (closed || ws !== socket) return;
      options.onStateChange('error');
    };

    socket.onclose = () => {
      if (closed || ws !== socket) return;
      ws = null;
      options.onStateChange('reconnecting');
      const baseDelay = Math.min(15_000, 500 * 2 ** attempt);
      const jitter = Math.floor(Math.random() * 400);
      attempt += 1;
      reconnectTimer = setTimeout(connect, baseDelay + jitter);
    };
  }

  function handleOnline() {
    if (closed) return;
    if (ws && ws.readyState === WebSocket.OPEN) return;
    closeSocketSilently(ws);
    ws = null;
    attempt = 0;
    connect();
  }

  function handleOffline() {
    if (closed) return;
    clearReconnectTimer();
    closeSocketSilently(ws);
    ws = null;
    options.onStateChange('reconnecting');
  }

  if (typeof window !== 'undefined') {
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
  }

  connect();

  return {
    setLastSeq: (seq: number) => {
      if (seq > lastSeq) lastSeq = seq;
    },
    getLastSeq: () => lastSeq,
    close: () => {
      closed = true;
      clearReconnectTimer();
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', handleOnline);
        window.removeEventListener('offline', handleOffline);
      }
      closeSocketSilently(ws);
      ws = null;
    },
  };
}
