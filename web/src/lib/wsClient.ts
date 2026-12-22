import type { InningsSummary, ReactionCounts } from './api';
import type { BallRecord } from './scoring';

export type WsConnectionState = 'connecting' | 'connected' | 'reconnecting' | 'error';

export type WsServerMessage =
  | { type: 'connected'; matchId: string; since: number | null; serverTime: string }
  | ({ type: 'ball' } & BallRecord)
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
  let closed = false;
  let ws: WebSocket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  function connect() {
    if (closed) return;
    options.onStateChange(attempt === 0 ? 'connecting' : 'reconnecting');

    const url = buildWsUrl(window.location.origin, options.matchId, lastSeq);
    ws = new WebSocket(url);

    ws.onopen = () => {
      attempt = 0;
      options.onStateChange('connected');
    };

    ws.onmessage = (event) => {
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

    ws.onerror = () => {
      options.onStateChange('error');
    };

    ws.onclose = () => {
      if (closed) return;
      options.onStateChange('reconnecting');
      const baseDelay = Math.min(15_000, 500 * 2 ** attempt);
      const jitter = Math.floor(Math.random() * 400);
      attempt += 1;
      reconnectTimer = setTimeout(connect, baseDelay + jitter);
    };
  }

  connect();

  return {
    setLastSeq: (seq: number) => {
      if (seq > lastSeq) lastSeq = seq;
    },
    getLastSeq: () => lastSeq,
    close: () => {
      closed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      ws?.close();
    },
  };
}
