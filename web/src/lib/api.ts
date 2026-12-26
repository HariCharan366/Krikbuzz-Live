import type { BallRecord, MatchScoreboard, MatchSummary, PredictionBucket } from './scoring';

export interface AuthUser {
  id: number;
  email: string;
  name: string;
  role: 'fan' | 'admin';
}

export interface PredictionRecord {
  id: number;
  userId: number;
  matchId: string;
  cycle: number;
  innings: 1 | 2;
  over: number;
  bucket: PredictionBucket;
  points: number | null;
  settledAt: string | null;
  createdAt: string;
}

export interface LeaderboardEntry {
  rank: number;
  userId: number;
  name: string;
  totalPoints: number;
  predictionsCount: number;
  exactHits: number;
  accuracyPct: number;
  currentStreak: number;
}

export interface FanOfTheOver {
  userId: number;
  name: string;
  cycle: number;
  innings: 1 | 2;
  over: number;
  bucket: PredictionBucket;
  points: number;
}

export type ReactionKey = 'fire' | 'clap' | 'shock' | 'six';

export type ReactionCounts = Record<ReactionKey, number>;

export interface ChatMessageRecord {
  id: number;
  matchId: string;
  userId: number;
  userName: string;
  text: string;
  createdAt: string;
}

export interface InningsSummary {
  matchId: string;
  cycle: number;
  innings: 1 | 2;
  battingTeam: string;
  bowlingTeam: string;
  scoreLine: string;
  highlights: [string, string, string];
  facts: {
    runs: number;
    wickets: number;
    overs: string;
    runRateText: string;
  };
  source: 'llm' | 'template';
}

export interface AuthResponse {
  token: string;
  user: AuthUser;
}

export interface MatchDetailResponse {
  match: {
    id: string;
    title: string;
    teamA: string;
    teamB: string;
    status: 'live' | 'completed';
    currentCycle: number;
    currentScriptId: string;
    lastSeq: number;
  };
  scoreboard: MatchScoreboard;
  balls: BallRecord[];
}

const TOKEN_STORAGE_KEY = 'krikbuzz_token';

export function getStoredToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function setStoredToken(token: string | null): void {
  try {
    if (token) {
      localStorage.setItem(TOKEN_STORAGE_KEY, token);
    } else {
      localStorage.removeItem(TOKEN_STORAGE_KEY);
    }
  } catch {
    // Ignore storage errors in restricted contexts
  }
}

export class ApiError extends Error {
  readonly status: number;
  readonly retryAfterSeconds?: number;

  constructor(status: number, message: string, retryAfterSeconds?: number) {
    super(message);
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = getStoredToken();
  const headers = new Headers(init.headers);
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  if (token && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${token}`);
  }

  const res = await fetch(path, { ...init, headers });
  const data = (await res.json().catch(() => ({}))) as { error?: string } & T;
  if (!res.ok) {
    const rawRetry = res.headers.get('Retry-After');
    const parsedRetry = rawRetry ? Number(rawRetry) : NaN;
    const retryAfterSeconds =
      Number.isFinite(parsedRetry) && parsedRetry > 0 ? Math.ceil(parsedRetry) : undefined;
    throw new ApiError(res.status, data.error || `Request failed (${res.status})`, retryAfterSeconds);
  }
  return data;
}

export const api = {
  health: () => request<{ status: string }>('/api/health'),
  signup: (payload: { email: string; password: string; name: string }) =>
    request<AuthResponse>('/api/auth/signup', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  login: (payload: { email: string; password: string }) =>
    request<AuthResponse>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  me: () => request<{ user: AuthUser }>('/api/auth/me'),
  matches: () => request<{ matches: MatchSummary[] }>('/api/matches'),
  matchDetail: (matchId: string) => request<MatchDetailResponse>(`/api/matches/${encodeURIComponent(matchId)}`),
  ballsSince: (matchId: string, since: number) =>
    request<{
      balls: BallRecord[];
      replay_gap?: {
        requestedSince: number;
        expectedNextSeq: number;
        firstAvailableSeq: number | null;
        latestSeq: number;
        missingCount: number;
      } | null;
    }>(`/api/matches/${encodeURIComponent(matchId)}/balls?since=${since}`),
  simulate: (matchId: string, body: { action?: 'step' | 'next_cycle'; count?: number } = {}) =>
    request<{ balls: BallRecord[]; scoreboard: MatchScoreboard }>(
      `/api/matches/${encodeURIComponent(matchId)}/simulate`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    ),
  myPredictions: (matchId: string) =>
    request<{ cycle: number; predictions: PredictionRecord[] }>(
      `/api/matches/${encodeURIComponent(matchId)}/predictions`,
    ),
  placePrediction: (
    matchId: string,
    payload: { innings: 1 | 2; over: number; bucket: PredictionBucket },
  ) =>
    request<{ prediction: PredictionRecord }>(
      `/api/matches/${encodeURIComponent(matchId)}/predictions`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    ),
  leaderboard: (matchId: string) =>
    request<{ leaderboard: LeaderboardEntry[]; fanOfTheOver?: FanOfTheOver | null }>(
      `/api/matches/${encodeURIComponent(matchId)}/leaderboard`,
    ),
  reactions: (matchId: string) =>
    request<{ reactions: Record<string, ReactionCounts> }>(
      `/api/matches/${encodeURIComponent(matchId)}/reactions`,
    ),
  toggleReaction: (matchId: string, seq: number, emoji: ReactionKey) =>
    request<{ seq: number; counts: ReactionCounts; toggled: 'added' | 'removed' }>(
      `/api/matches/${encodeURIComponent(matchId)}/reactions`,
      {
        method: 'POST',
        body: JSON.stringify({ seq, emoji }),
      },
    ),
  chatHistory: (matchId: string) =>
    request<{ messages: ChatMessageRecord[] }>(
      `/api/matches/${encodeURIComponent(matchId)}/chat`,
    ),
  sendChat: (matchId: string, text: string) =>
    request<{ message: ChatMessageRecord }>(
      `/api/matches/${encodeURIComponent(matchId)}/chat`,
      {
        method: 'POST',
        body: JSON.stringify({ text }),
      },
    ),
  askMatch: (matchId: string, question: string, signal?: AbortSignal) =>
    request<{ answer: string }>(
      `/api/matches/${encodeURIComponent(matchId)}/ask`,
      {
        method: 'POST',
        body: JSON.stringify({ question }),
        signal,
      },
    ),
  matchSummary: (matchId: string) =>
    request<{ matchId: string; cycle: number; summaries: InningsSummary[] }>(
      `/api/matches/${encodeURIComponent(matchId)}/summary`,
    ),
};
