import { useEffect, useMemo, useRef, useState } from 'react';
import { BallFeed } from '../components/BallFeed';
import { Scoreboard } from '../components/Scoreboard';
import { api, ApiError, type AuthUser, type MatchDetailResponse } from '../lib/api';
import { deriveMatchScoreboard, type BallRecord } from '../lib/scoring';
import { createMatchWsClient, type WsConnectionState } from '../lib/wsClient';

interface MatchCentrePageProps {
  matchId: string;
  user: AuthUser | null;
  onRequireLogin: () => void;
}

export function MatchCentrePage({ matchId, user, onRequireLogin }: MatchCentrePageProps) {
  const [matchMeta, setMatchMeta] = useState<MatchDetailResponse['match'] | null>(null);
  const [cycle, setCycle] = useState<number>(1);
  const [scriptId, setScriptId] = useState<string>('script-01');
  const [balls, setBalls] = useState<BallRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [wsState, setWsState] = useState<WsConnectionState>('connecting');
  const [adminBusy, setAdminBusy] = useState(false);
  const [adminMessage, setAdminMessage] = useState<string | null>(null);

  const wsClientRef = useRef<ReturnType<typeof createMatchWsClient> | null>(null);

  useEffect(() => {
    let cancelled = false;

    async function init() {
      setLoading(true);
      setError(null);
      try {
        const detail = await api.matchDetail(matchId);
        if (cancelled) return;
        setMatchMeta(detail.match);
        setCycle(detail.match.currentCycle);
        setScriptId(detail.match.currentScriptId);
        setBalls(detail.balls);
        setLoading(false);

        const maxLoadedSeq =
          detail.balls.length > 0 ? detail.balls[detail.balls.length - 1].seq : 0;

        wsClientRef.current?.close();
        wsClientRef.current = createMatchWsClient({
          matchId,
          initialLastSeq: maxLoadedSeq,
          onStateChange: (state) => {
            if (!cancelled) setWsState(state);
          },
          onMessage: (msg) => {
            if (cancelled) return;
            if (msg.type === 'ball') {
              const incoming: BallRecord = {
                seq: msg.seq,
                matchId: msg.matchId,
                cycle: msg.cycle,
                innings: msg.innings,
                over: msg.over,
                deliveryInOver: msg.deliveryInOver,
                runsOffBat: msg.runsOffBat,
                extrasType: msg.extrasType,
                extrasRuns: msg.extrasRuns,
                isWicket: msg.isWicket,
                wicketKind: msg.wicketKind,
                dismissedBatter: msg.dismissedBatter,
                striker: msg.striker,
                nonStriker: msg.nonStriker,
                bowler: msg.bowler,
                scriptId: msg.scriptId,
                ballKey: msg.ballKey,
                isLegalBall: msg.isLegalBall,
                totalRunsOnBall: msg.totalRunsOnBall,
                commentary: msg.commentary,
                createdAt: msg.createdAt,
              };

              setCycle((prevCycle) => {
                if (incoming.cycle > prevCycle) {
                  setScriptId(incoming.scriptId);
                  setBalls([incoming]);
                  return incoming.cycle;
                }
                setBalls((prevBalls) => {
                  if (prevBalls.some((b) => b.seq === incoming.seq)) return prevBalls;
                  return [...prevBalls, incoming].sort((a, b) => a.seq - b.seq);
                });
                return prevCycle;
              });
            } else if (msg.type === 'commentary') {
              setBalls((prev) =>
                prev.map((b) => (b.seq === msg.seq ? { ...b, commentary: msg.commentary } : b)),
              );
            }
          },
        });
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof ApiError ? err.message : 'Unable to load match');
          setLoading(false);
        }
      }
    }

    void init();
    return () => {
      cancelled = true;
      wsClientRef.current?.close();
      wsClientRef.current = null;
    };
  }, [matchId]);

  const scoreboard = useMemo(() => {
    if (!matchMeta) return null;
    return deriveMatchScoreboard(
      {
        matchId: matchMeta.id,
        title: matchMeta.title,
        teamA: matchMeta.teamA,
        teamB: matchMeta.teamB,
        cycle,
        scriptId,
      },
      balls,
    );
  }, [matchMeta, cycle, scriptId, balls]);

  async function triggerSimulate(count: number) {
    setAdminBusy(true);
    setAdminMessage(null);
    try {
      const res = await api.simulate(matchId, { action: 'step', count });
      setAdminMessage(`Simulated ${res.balls.length} ball(s) (latest seq #${res.scoreboard.lastSeq})`);
    } catch (err) {
      setAdminMessage(err instanceof ApiError ? err.message : 'Simulate failed');
    } finally {
      setAdminBusy(false);
    }
  }

  if (loading) {
    return (
      <div className="space-y-3" aria-busy="true" aria-label="Loading match centre">
        <div className="h-44 animate-pulse rounded-xl border border-slate-800 bg-slate-900/70" />
        <div className="h-24 animate-pulse rounded-xl border border-slate-800 bg-slate-900/70" />
      </div>
    );
  }

  if (error || !scoreboard) {
    return (
      <div
        role="alert"
        className="rounded-xl border border-rose-500/40 bg-rose-950/40 p-4 text-sm text-rose-200"
      >
        {error ?? 'Match data unavailable'}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <Scoreboard scoreboard={scoreboard} wsState={wsState} />

      {!user && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-800 bg-slate-900/80 px-3.5 py-2.5 text-xs text-slate-300">
          <span>Sign in as a fan to predict overs, chat, and ask AI.</span>
          <button
            type="button"
            onClick={onRequireLogin}
            className="rounded-lg bg-emerald-500 px-3 py-1.5 font-semibold text-slate-950 hover:bg-emerald-400"
          >
            Sign in
          </button>
        </div>
      )}

      {user?.role === 'admin' && (
        <div className="rounded-xl border border-emerald-500/30 bg-emerald-950/20 p-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-semibold text-emerald-300">Admin Simulator Controls</span>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={adminBusy}
                onClick={() => void triggerSimulate(1)}
                className="rounded-lg bg-emerald-500 px-2.5 py-1 font-semibold text-slate-950 hover:bg-emerald-400 disabled:opacity-60"
              >
                +1 Ball
              </button>
              <button
                type="button"
                disabled={adminBusy}
                onClick={() => void triggerSimulate(6)}
                className="rounded-lg border border-emerald-500/50 bg-slate-900 px-2.5 py-1 font-semibold text-emerald-300 hover:bg-slate-800 disabled:opacity-60"
              >
                +6 Balls
              </button>
            </div>
          </div>
          {adminMessage && <p className="mt-1.5 text-slate-300">{adminMessage}</p>}
        </div>
      )}

      <section aria-label="Ball by ball commentary feed" className="space-y-2">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold uppercase tracking-wider text-slate-400">
            Ball Feed ({balls.length})
          </h2>
        </div>
        <BallFeed balls={balls} />
      </section>
    </div>
  );
}
