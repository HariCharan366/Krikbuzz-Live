import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AskPanel } from '../components/AskPanel';
import { BallFeed } from '../components/BallFeed';
import { ChatPanel } from '../components/ChatPanel';
import { InningsSummaryCard } from '../components/InningsSummaryCard';
import { LeaderboardPanel } from '../components/LeaderboardPanel';
import { PredictionPanel } from '../components/PredictionPanel';
import { Scoreboard } from '../components/Scoreboard';
import {
  api,
  ApiError,
  type AuthUser,
  type ChatMessageRecord,
  type InningsSummary,
  type LeaderboardEntry,
  type MatchDetailResponse,
  type PredictionRecord,
} from '../lib/api';
import { deriveMatchScoreboard, type BallRecord } from '../lib/scoring';
import { createMatchWsClient, type WsConnectionState } from '../lib/wsClient';

type MatchTab = 'feed' | 'predict' | 'leaderboard' | 'chat' | 'ask';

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
  const [activeTab, setActiveTab] = useState<MatchTab>('feed');

  const [predictions, setPredictions] = useState<PredictionRecord[]>([]);
  const [predLoading, setPredLoading] = useState(false);

  const [leaderboard, setLeaderboard] = useState<LeaderboardEntry[]>([]);
  const [lbLoading, setLbLoading] = useState(true);
  const [lbError, setLbError] = useState<string | null>(null);

  const [chatMessages, setChatMessages] = useState<ChatMessageRecord[]>([]);
  const [chatLoading, setChatLoading] = useState(true);
  const [chatError, setChatError] = useState<string | null>(null);

  const [adminBusy, setAdminBusy] = useState(false);
  const [adminMessage, setAdminMessage] = useState<string | null>(null);
  const [summaries, setSummaries] = useState<InningsSummary[]>([]);
  const [wicketAlerts, setWicketAlerts] = useState(false);
  const [notifyStatus, setNotifyStatus] = useState<string | null>(null);

  const wsClientRef = useRef<ReturnType<typeof createMatchWsClient> | null>(null);
  const wicketAlertsRef = useRef(false);
  wicketAlertsRef.current = wicketAlerts;
  const wsReadyForAlertsRef = useRef(false);

  const loadLeaderboard = useCallback(async () => {
    setLbLoading(true);
    setLbError(null);
    try {
      const res = await api.leaderboard(matchId);
      setLeaderboard(res.leaderboard);
    } catch (err) {
      setLbError(err instanceof ApiError ? err.message : 'Unable to load leaderboard');
    } finally {
      setLbLoading(false);
    }
  }, [matchId]);

  const loadMyPredictions = useCallback(async () => {
    if (!user) {
      setPredictions([]);
      return;
    }
    setPredLoading(true);
    try {
      const res = await api.myPredictions(matchId);
      setPredictions(res.predictions);
    } catch {
      // Keep existing state on transient error
    } finally {
      setPredLoading(false);
    }
  }, [matchId, user]);

  const loadChat = useCallback(async () => {
    setChatLoading(true);
    setChatError(null);
    try {
      const res = await api.chatHistory(matchId);
      setChatMessages(res.messages);
    } catch (err) {
      setChatError(err instanceof ApiError ? err.message : 'Unable to load chat');
    } finally {
      setChatLoading(false);
    }
  }, [matchId]);

  const loadLeaderboardRef = useRef(loadLeaderboard);
  const loadMyPredictionsRef = useRef(loadMyPredictions);
  loadLeaderboardRef.current = loadLeaderboard;
  loadMyPredictionsRef.current = loadMyPredictions;

  useEffect(() => {
    void loadLeaderboard();
    void loadChat();
  }, [loadLeaderboard, loadChat]);

  useEffect(() => {
    void loadMyPredictions();
  }, [loadMyPredictions]);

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
        wsReadyForAlertsRef.current = false;

        if (detail.scoreboard.innings1.isComplete || detail.scoreboard.innings2?.isComplete) {
          void api
            .matchSummary(matchId)
            .then((res) => {
              if (!cancelled) setSummaries(res.summaries);
            })
            .catch(() => {});
        } else {
          setSummaries([]);
        }

        const maxLoadedSeq =
          detail.balls.length > 0 ? detail.balls[detail.balls.length - 1].seq : 0;

        wsClientRef.current?.close();
        wsClientRef.current = createMatchWsClient({
          matchId,
          initialLastSeq: maxLoadedSeq,
          onStateChange: (state) => {
            if (!cancelled) {
              setWsState(state);
              if (state !== 'connected') {
                wsReadyForAlertsRef.current = false;
              }
            }
          },
          onMessage: (msg) => {
            if (cancelled) return;
            if (msg.type === 'connected') {
              wsReadyForAlertsRef.current = true;
              return;
            }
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

              if (
                incoming.isWicket &&
                wsReadyForAlertsRef.current &&
                wicketAlertsRef.current &&
                typeof Notification !== 'undefined' &&
                Notification.permission === 'granted'
              ) {
                const who = incoming.dismissedBatter || incoming.striker;
                new Notification(`WICKET! ${who} out`, {
                  body: `Innings ${incoming.innings} · Over ${incoming.over}.${incoming.deliveryInOver} (${incoming.bowler})`,
                });
              }

              setCycle((prevCycle) => {
                if (incoming.cycle > prevCycle) {
                  setScriptId(incoming.scriptId);
                  setBalls([incoming]);
                  setSummaries([]);
                  void loadMyPredictionsRef.current();
                  return incoming.cycle;
                }
                setBalls((prevBalls) => {
                  if (prevBalls.some((b) => b.seq === incoming.seq)) return prevBalls;
                  return [...prevBalls, incoming].sort((a, b) => a.seq - b.seq);
                });
                return prevCycle;
              });
            } else if (msg.type === 'innings_summary') {
              setSummaries((prev) => {
                const filtered = prev.filter(
                  (s) =>
                    !(s.cycle === msg.summary.cycle && s.innings === msg.summary.innings),
                );
                return [...filtered, msg.summary].sort((a, b) => a.innings - b.innings);
              });
            } else if (msg.type === 'commentary') {
              setBalls((prev) =>
                prev.map((b) => (b.seq === msg.seq ? { ...b, commentary: msg.commentary } : b)),
              );
            } else if (msg.type === 'leaderboard') {
              void loadLeaderboardRef.current();
              void loadMyPredictionsRef.current();
            } else if (msg.type === 'chat') {
              setChatMessages((prev) => {
                if (prev.some((m) => m.id === msg.message.id)) return prev;
                return [...prev, msg.message].slice(-100);
              });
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
      void loadLeaderboard();
      void loadMyPredictions();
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
        className="space-y-3 rounded-xl border border-rose-500/40 bg-rose-950/40 p-4 text-sm text-rose-200"
      >
        <p>{error ?? 'Match data unavailable'}</p>
        <button
          type="button"
          onClick={() => window.location.reload()}
          className="rounded-lg bg-slate-800 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-700"
        >
          Retry
        </button>
      </div>
    );
  }

  async function toggleWicketAlerts() {
    setNotifyStatus(null);
    if (typeof Notification === 'undefined') {
      setNotifyStatus('Browser notifications are not supported on this device.');
      return;
    }
    if (wicketAlerts) {
      setWicketAlerts(false);
      return;
    }
    if (Notification.permission === 'granted') {
      setWicketAlerts(true);
      return;
    }
    if (Notification.permission === 'denied') {
      setNotifyStatus('Notification permission is blocked in browser settings.');
      return;
    }
    const perm = await Notification.requestPermission();
    if (perm === 'granted') {
      setWicketAlerts(true);
    } else {
      setNotifyStatus('Notification permission was not granted.');
    }
  }

  return (
    <div className="space-y-4">
      <Scoreboard scoreboard={scoreboard} wsState={wsState} />

      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-800 bg-slate-900/70 px-3.5 py-2 text-xs">
        <span className="text-slate-300">Live Wicket Browser Alerts</span>
        <button
          type="button"
          onClick={() => void toggleWicketAlerts()}
          aria-pressed={wicketAlerts}
          className={`rounded-lg px-2.5 py-1 font-semibold transition ${
            wicketAlerts
              ? 'bg-emerald-500 text-slate-950'
              : 'border border-slate-700 bg-slate-950 text-slate-200 hover:border-emerald-400'
          }`}
        >
          {wicketAlerts ? 'Alerts On' : 'Enable Alerts'}
        </button>
      </div>
      {notifyStatus && (
        <p role="status" className="text-xs text-amber-300">
          {notifyStatus}
        </p>
      )}

      {summaries.length > 0 && <InningsSummaryCard summaries={summaries} />}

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

      <div
        role="tablist"
        aria-label="Match centre panels"
        onKeyDown={(e) => {
          const order: MatchTab[] = ['feed', 'predict', 'leaderboard', 'chat', 'ask'];
          const curIdx = order.indexOf(activeTab);
          if (e.key === 'ArrowRight') {
            e.preventDefault();
            setActiveTab(order[(curIdx + 1) % order.length]);
          } else if (e.key === 'ArrowLeft') {
            e.preventDefault();
            setActiveTab(order[(curIdx - 1 + order.length) % order.length]);
          }
        }}
        className="grid grid-cols-5 gap-1 rounded-xl border border-slate-800 bg-slate-900/90 p-1 text-[11px] sm:text-xs"
      >
        {(
          [
            ['feed', `Feed (${balls.length})`],
            ['predict', `Ov ${scoreboard.openPrediction.over}`],
            ['leaderboard', 'Board'],
            ['chat', 'Chat'],
            ['ask', 'Ask'],
          ] as Array<[MatchTab, string]>
        ).map(([tabKey, label]) => (
          <button
            key={tabKey}
            id={`tab-${tabKey}`}
            type="button"
            role="tab"
            aria-selected={activeTab === tabKey}
            aria-controls={`panel-${tabKey}`}
            onClick={() => setActiveTab(tabKey)}
            className={`truncate rounded-lg px-1.5 py-2 font-semibold transition ${
              activeTab === tabKey
                ? 'bg-emerald-500 text-slate-950'
                : 'text-slate-300 hover:bg-slate-800'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {activeTab === 'feed' && (
        <section
          id="panel-feed"
          role="tabpanel"
          aria-labelledby="tab-feed"
          aria-label="Ball by ball commentary feed"
        >
          <BallFeed balls={balls} />
        </section>
      )}

      {activeTab === 'predict' && (
        <div id="panel-predict" role="tabpanel" aria-labelledby="tab-predict">
          <PredictionPanel
            matchId={matchId}
            user={user}
            openPrediction={scoreboard.openPrediction}
            predictions={predictions}
            loading={predLoading}
            onPredicted={() => void loadMyPredictions()}
            onRequireLogin={onRequireLogin}
          />
        </div>
      )}

      {activeTab === 'leaderboard' && (
        <div id="panel-leaderboard" role="tabpanel" aria-labelledby="tab-leaderboard">
          <LeaderboardPanel
            entries={leaderboard}
            loading={lbLoading}
            error={lbError}
            currentUserId={user?.id}
            onRefresh={() => void loadLeaderboard()}
          />
        </div>
      )}

      {activeTab === 'chat' && (
        <div id="panel-chat" role="tabpanel" aria-labelledby="tab-chat">
          <ChatPanel
            matchId={matchId}
            user={user}
            messages={chatMessages}
            loading={chatLoading}
            error={chatError}
            onSent={(msg) =>
              setChatMessages((prev) =>
                prev.some((m) => m.id === msg.id) ? prev : [...prev, msg],
              )
            }
            onRequireLogin={onRequireLogin}
          />
        </div>
      )}

      {activeTab === 'ask' && (
        <div id="panel-ask" role="tabpanel" aria-labelledby="tab-ask">
          <AskPanel matchId={matchId} user={user} onRequireLogin={onRequireLogin} />
        </div>
      )}
    </div>
  );
}
