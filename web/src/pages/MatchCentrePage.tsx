import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AskPanel } from '../components/AskPanel';
import { BallFeed } from '../components/BallFeed';
import { ChatPanel } from '../components/ChatPanel';
import { InningsSummaryCard } from '../components/InningsSummaryCard';
import { LeaderboardPanel } from '../components/LeaderboardPanel';
import { MatchInsightsPanel } from '../components/MatchInsightsPanel';
import { PredictionPanel } from '../components/PredictionPanel';
import { Scoreboard, type LiveFlashMoment } from '../components/Scoreboard';
import { ScorecardPanel } from '../components/ScorecardPanel';
import {
  IconBell,
  IconBolt,
  IconBroadcast,
  IconChart,
  IconChat,
  IconHome,
  IconSparkles,
  IconTrophy,
} from '../components/SportBrand';
import {
  api,
  ApiError,
  type AuthUser,
  type ChatMessageRecord,
  type FanOfTheOver,
  type InningsSummary,
  type LeaderboardEntry,
  type MatchDetailResponse,
  type PredictionRecord,
  type ReactionCounts,
  type ReactionKey,
} from '../lib/api';
import {
  applyIncomingBallToCycleState,
  createReconnectCatchUpTracker,
  type CatchUpSummary,
} from '../lib/catchUp';
import {
  computeBallOverLabels,
  computeMatchInsights,
  deriveMatchScoreboard,
  type BallRecord,
} from '../lib/scoring';
import { createMatchWsClient, type WsConnectionState } from '../lib/wsClient';

export type MatchTab =
  | 'overview'
  | 'scorecard'
  | 'commentary'
  | 'predictions'
  | 'leaderboard'
  | 'chat'
  | 'ask';

interface MatchCentrePageProps {
  matchId: string;
  user: AuthUser | null;
  activeTab: MatchTab;
  onTabChange: (tab: MatchTab) => void;
  onRequireLogin: () => void;
}

export function MatchCentrePage({
  matchId,
  user,
  activeTab,
  onTabChange,
  onRequireLogin,
}: MatchCentrePageProps) {
  const [matchMeta, setMatchMeta] = useState<MatchDetailResponse['match'] | null>(null);
  const [cycle, setCycle] = useState<number>(1);
  const [scriptId, setScriptId] = useState<string>('script-01');
  const [balls, setBalls] = useState<BallRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [wsState, setWsState] = useState<WsConnectionState>('connecting');

  const [predictions, setPredictions] = useState<PredictionRecord[]>([]);
  const [predLoading, setPredLoading] = useState(false);

  const [leaderboard, setLeaderboard] = useState<LeaderboardEntry[]>([]);
  const [fanOfTheOver, setFanOfTheOver] = useState<FanOfTheOver | null>(null);
  const [lbLoading, setLbLoading] = useState(true);
  const [lbError, setLbError] = useState<string | null>(null);

  const [chatMessages, setChatMessages] = useState<ChatMessageRecord[]>([]);
  const [chatLoading, setChatLoading] = useState(true);
  const [chatError, setChatError] = useState<string | null>(null);

  const [adminBusy, setAdminBusy] = useState(false);
  const [adminMessage, setAdminMessage] = useState<string | null>(null);
  const [summaries, setSummaries] = useState<InningsSummary[]>([]);
  const [reactions, setReactions] = useState<Record<string, ReactionCounts>>({});
  const [reactionStatus, setReactionStatus] = useState<string | null>(null);
  const [flashMoment, setFlashMoment] = useState<LiveFlashMoment | null>(null);
  const [catchUp, setCatchUp] = useState<CatchUpSummary | null>(null);
  const [replayGapNotice, setReplayGapNotice] = useState<string | null>(null);
  const [wicketAlerts, setWicketAlerts] = useState(false);
  const [notifyStatus, setNotifyStatus] = useState<string | null>(null);

  const wsClientRef = useRef<ReturnType<typeof createMatchWsClient> | null>(null);
  const gapRecoveryInFlightRef = useRef(false);
  const wicketAlertsRef = useRef(false);
  wicketAlertsRef.current = wicketAlerts;
  const wsReadyForAlertsRef = useRef(false);
  const maxBallSeqRef = useRef(0);
  const cycleRef = useRef(1);
  const ballsRef = useRef<BallRecord[]>([]);
  ballsRef.current = balls;
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const loadLeaderboard = useCallback(async () => {
    setLbLoading(true);
    setLbError(null);
    try {
      const res = await api.leaderboard(matchId);
      setLeaderboard(res.leaderboard);
      setFanOfTheOver(res.fanOfTheOver ?? null);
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
    const catchUpTracker = createReconnectCatchUpTracker((summary) => {
      if (!cancelled) {
        setCatchUp(summary);
      }
    });

    async function init() {
      setLoading(true);
      setError(null);
      try {
        const detail = await api.matchDetail(matchId);
        if (cancelled) return;
        setMatchMeta(detail.match);
        cycleRef.current = detail.match.currentCycle;
        setCycle(detail.match.currentCycle);
        setScriptId(detail.match.currentScriptId);
        setBalls(detail.balls);
        setLoading(false);
        wsReadyForAlertsRef.current = false;

        void api
          .reactions(matchId)
          .then((res) => {
            if (!cancelled) setReactions(res.reactions);
          })
          .catch(() => {});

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
          detail.balls.length > 0
            ? detail.balls[detail.balls.length - 1].seq
            : detail.match.lastSeq;
        maxBallSeqRef.current = maxLoadedSeq;

        wsClientRef.current?.close();
        wsClientRef.current = createMatchWsClient({
          matchId,
          initialLastSeq: maxLoadedSeq,
          onStateChange: (state) => {
            if (!cancelled) {
              setWsState(state);
              if (state === 'reconnecting') {
                catchUpTracker.markDisconnected(maxBallSeqRef.current);
              }
              if (state !== 'connected') {
                wsReadyForAlertsRef.current = false;
              }
            }
          },
          onMessage: (msg) => {
            if (cancelled) return;
            if (msg.type === 'connected') {
              wsReadyForAlertsRef.current = true;
              catchUpTracker.markConnected();
              return;
            }
            if (msg.type === 'replay_gap') {
              setReplayGapNotice(
                `Notice: sequence gap detected after #${msg.requestedSince}; synced to live stream (#${msg.earliestAvailableSeq ?? msg.latestSeq}).`,
              );
              return;
            }
            if (msg.type === 'ball') {
              const prevKnownSeq = maxBallSeqRef.current;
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
                prevKnownSeq > 0 &&
                incoming.cycle === cycleRef.current &&
                incoming.seq > prevKnownSeq + 1 &&
                !gapRecoveryInFlightRef.current
              ) {
                gapRecoveryInFlightRef.current = true;
                void api
                  .ballsSince(matchId, prevKnownSeq)
                  .then((gapRes) => {
                    if (cancelled) return;
                    let curCycle = cycleRef.current;
                    let curList = ballsRef.current;
                    for (const missed of gapRes.balls) {
                      const step = applyIncomingBallToCycleState(curCycle, curList, missed);
                      if (!step.ignored) {
                        curCycle = step.nextCycle;
                        curList = step.balls;
                      }
                    }
                    cycleRef.current = curCycle;
                    ballsRef.current = curList;
                    setCycle(curCycle);
                    setBalls(curList);
                    if (gapRes.replay_gap) {
                      setReplayGapNotice(
                        `Recovered from delivery gap (#${gapRes.replay_gap.expectedNextSeq}–#${gapRes.replay_gap.latestSeq}).`,
                      );
                    }
                  })
                  .catch(() => {})
                  .finally(() => {
                    gapRecoveryInFlightRef.current = false;
                  });
              }

              if (incoming.seq > maxBallSeqRef.current) {
                maxBallSeqRef.current = incoming.seq;
              }
              catchUpTracker.recordBall(incoming);

              if (wsReadyForAlertsRef.current) {
                if (incoming.isWicket) {
                  if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
                  setFlashMoment({
                    seq: incoming.seq,
                    kind: 'wicket',
                    text: `WICKET! ${incoming.dismissedBatter || incoming.striker} dismissed by ${incoming.bowler}`,
                  });
                  flashTimerRef.current = setTimeout(() => setFlashMoment(null), 3500);
                } else if (incoming.runsOffBat === 6 || incoming.runsOffBat === 4) {
                  if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
                  setFlashMoment({
                    seq: incoming.seq,
                    kind: incoming.runsOffBat === 6 ? 'six' : 'four',
                    text: `${incoming.runsOffBat === 6 ? 'SIX!' : 'FOUR!'} ${incoming.striker} off ${incoming.bowler}`,
                  });
                  flashTimerRef.current = setTimeout(() => setFlashMoment(null), 3500);
                }
              }

              if (
                incoming.isWicket &&
                wsReadyForAlertsRef.current &&
                wicketAlertsRef.current &&
                typeof Notification !== 'undefined' &&
                Notification.permission === 'granted'
              ) {
                const who = incoming.dismissedBatter || incoming.striker;
                const nextTransition = applyIncomingBallToCycleState(
                  cycleRef.current,
                  ballsRef.current,
                  incoming,
                );
                const ballLabels = computeBallOverLabels(nextTransition.balls);
                const ballLabel = ballLabels[incoming.seq] ?? `Over ${incoming.over}`;
                new Notification(`WICKET! ${who} out`, {
                  body: `Innings ${incoming.innings} · ${ballLabel} (${incoming.bowler})`,
                });
              }

              const transition = applyIncomingBallToCycleState(
                cycleRef.current,
                ballsRef.current,
                incoming,
              );
              if (transition.ignored) {
                return;
              }
              if (transition.cycleReset) {
                cycleRef.current = transition.nextCycle;
                setCycle(transition.nextCycle);
                setScriptId(incoming.scriptId);
                setSummaries([]);
                setReactions({});
                void loadMyPredictionsRef.current();
              }
              ballsRef.current = transition.balls;
              setBalls(transition.balls);
            } else if (msg.type === 'reaction') {
              setReactions((prev) => ({ ...prev, [String(msg.seq)]: msg.counts }));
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
      catchUpTracker.dispose();
      wsClientRef.current?.close();
      wsClientRef.current = null;
    };
  }, [matchId]);

  const cycleBalls = useMemo(
    () => balls.filter((b) => b.cycle === cycle),
    [balls, cycle],
  );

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
      cycleBalls,
    );
  }, [matchMeta, cycle, scriptId, cycleBalls]);

  const insights = useMemo(() => {
    if (!scoreboard) return null;
    return computeMatchInsights(scoreboard, cycleBalls);
  }, [scoreboard, cycleBalls]);

  async function handleReact(seq: number, emoji: ReactionKey) {
    setReactionStatus(null);
    if (!user) {
      onRequireLogin();
      return;
    }
    try {
      const res = await api.toggleReaction(matchId, seq, emoji);
      setReactions((prev) => ({ ...prev, [String(res.seq)]: res.counts }));
    } catch (err) {
      setReactionStatus(err instanceof ApiError ? err.message : 'Unable to save reaction');
    }
  }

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
      <div className="space-y-4" aria-busy="true" aria-label="Loading match centre">
        <div className="h-52 animate-pulse rounded-2xl border border-slate-800 bg-slate-900/70" />
        <div className="h-12 animate-pulse rounded-xl border border-slate-800 bg-slate-900/70" />
        <div className="h-44 animate-pulse rounded-2xl border border-slate-800 bg-slate-900/70" />
      </div>
    );
  }

  if (error || !scoreboard || !insights) {
    return (
      <div
        role="alert"
        className="space-y-3 rounded-2xl border border-rose-500/40 bg-rose-950/40 p-5 text-sm text-rose-200"
      >
        <p className="font-semibold">{error ?? 'Match data unavailable'}</p>
        <button
          type="button"
          onClick={() => window.location.reload()}
          className="rounded-xl bg-slate-800 px-3.5 py-2 text-xs font-semibold text-white hover:bg-slate-700"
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

  const tabs: Array<{ key: MatchTab; label: string; icon: ReactNode }> = [
    { key: 'overview', label: 'Overview', icon: <IconHome className="h-3.5 w-3.5 shrink-0" /> },
    { key: 'scorecard', label: 'Scorecard', icon: <IconChart className="h-3.5 w-3.5 shrink-0" /> },
    {
      key: 'commentary',
      label: `Commentary (${cycleBalls.length})`,
      icon: <IconBroadcast className="h-3.5 w-3.5 shrink-0" />,
    },
    { key: 'predictions', label: 'Predictions', icon: <IconBolt className="h-3.5 w-3.5 shrink-0" /> },
    { key: 'leaderboard', label: 'Leaderboard', icon: <IconTrophy className="h-3.5 w-3.5 shrink-0" /> },
    { key: 'chat', label: 'Fan Chat', icon: <IconChat className="h-3.5 w-3.5 shrink-0" /> },
    { key: 'ask', label: 'Ask AI', icon: <IconSparkles className="h-3.5 w-3.5 shrink-0" /> },
  ];

  const activeInn =
    scoreboard.currentInnings === 2 && scoreboard.innings2
      ? scoreboard.innings2
      : scoreboard.innings1;
  const completedOversInInn = activeInn.oversList.filter((o) => o.isComplete).length;
  const activeOverObj = activeInn.oversList[activeInn.oversList.length - 1];
  const legalInCurrentOver = activeOverObj && !activeOverObj.isComplete ? activeOverObj.legalBalls : 0;

  return (
    <div className="space-y-4">
      <Scoreboard
        scoreboard={scoreboard}
        wsState={wsState}
        recentBalls={cycleBalls}
        flashMoment={flashMoment}
      />

      {catchUp && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-500/40 bg-emerald-950/40 px-3.5 py-2.5 text-xs text-emerald-200"
        >
          <span>
            <strong>Catch up:</strong> Replayed {catchUp.count} missed ball(s) (+{catchUp.runs}{' '}
            runs, {catchUp.boundaries} boundary/six, {catchUp.wickets} wicket(s)).
          </span>
          <button
            type="button"
            onClick={() => setCatchUp(null)}
            className="rounded-lg bg-emerald-500/20 px-2.5 py-1 font-semibold text-emerald-200 hover:bg-emerald-500/30"
          >
            Dismiss
          </button>
        </div>
      )}

      {replayGapNotice && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/40 bg-amber-950/40 px-3.5 py-2.5 text-xs text-amber-200"
        >
          <span>{replayGapNotice}</span>
          <button
            type="button"
            onClick={() => setReplayGapNotice(null)}
            className="rounded-lg bg-amber-500/20 px-2.5 py-1 font-semibold text-amber-200 hover:bg-amber-500/30"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Utility Action Strip: Alerts + Auth Prompt + Admin Controls */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void toggleWicketAlerts()}
            aria-pressed={wicketAlerts}
            className={`inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-semibold transition ${
              wicketAlerts
                ? 'bg-emerald-500 text-slate-950'
                : 'border border-slate-700/80 bg-slate-900/90 text-slate-200 hover:border-emerald-400'
            }`}
          >
            <IconBell className="h-3.5 w-3.5" />
            <span>{wicketAlerts ? 'Wicket Alerts On' : 'Enable Wicket Alerts'}</span>
          </button>

          {!user && (
            <button
              type="button"
              onClick={onRequireLogin}
              className="rounded-xl border border-emerald-500/40 bg-emerald-500/10 px-3 py-1.5 text-xs font-semibold text-emerald-300 transition hover:bg-emerald-500/20"
            >
              Sign in to predict, chat &amp; ask AI →
            </button>
          )}
        </div>

        {user?.role === 'admin' && (
          <div className="flex flex-wrap items-center gap-2 rounded-xl border border-emerald-500/30 bg-emerald-950/25 px-3 py-1.5 text-xs">
            <span className="font-bold text-emerald-300">Admin Feed:</span>
            <button
              type="button"
              disabled={adminBusy}
              onClick={() => void triggerSimulate(1)}
              className="rounded-lg bg-emerald-500 px-2.5 py-1 font-bold text-slate-950 hover:bg-emerald-400 disabled:opacity-60"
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
        )}
      </div>

      {notifyStatus && (
        <p role="status" className="text-xs text-amber-300">
          {notifyStatus}
        </p>
      )}
      {adminMessage && (
        <p role="status" className="text-xs text-emerald-300">
          {adminMessage}
        </p>
      )}

      {/* Match Centre Broadcast Navigation Tabs */}
      <div
        role="tablist"
        aria-label="Match centre sections"
        onKeyDown={(e) => {
          const curIdx = tabs.findIndex((t) => t.key === activeTab);
          if (e.key === 'ArrowRight') {
            e.preventDefault();
            onTabChange(tabs[(curIdx + 1) % tabs.length].key);
          } else if (e.key === 'ArrowLeft') {
            e.preventDefault();
            onTabChange(tabs[(curIdx - 1 + tabs.length) % tabs.length].key);
          }
        }}
        className="kb-glass kb-scroll flex gap-1.5 overflow-x-auto rounded-2xl border border-slate-800 p-1.5 text-xs"
      >
        {tabs.map((tab) => {
          const selected = activeTab === tab.key;
          return (
            <button
              key={tab.key}
              id={`tab-${tab.key}`}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls={`panel-${tab.key}`}
              onClick={() => onTabChange(tab.key)}
              className={`inline-flex shrink-0 items-center gap-1.5 rounded-xl px-3 py-2 font-semibold transition sm:flex-1 sm:justify-center ${
                selected
                  ? 'bg-emerald-500 text-slate-950 shadow-sm'
                  : 'text-slate-300 hover:bg-slate-800/80 hover:text-white'
              }`}
            >
              {tab.icon}
              <span>{tab.label}</span>
            </button>
          );
        })}
      </div>

      {/* Tab Panels */}
      {activeTab === 'overview' && (
        <div
          id="panel-overview"
          role="tabpanel"
          aria-labelledby="tab-overview"
          className="grid grid-cols-1 gap-4 lg:grid-cols-12"
        >
          <div className="space-y-4 lg:col-span-7">
            <MatchInsightsPanel
              scoreboard={scoreboard}
              insights={insights}
              summaries={summaries}
            />
          </div>

          <div className="space-y-4 lg:col-span-5">
            {/* Quick Access Predictions & Leaderboard Widgets */}
            <div className="kb-glass space-y-3 rounded-2xl border border-slate-800 p-4">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-bold text-white">Quick Fan Action</h3>
                <span className="text-[11px] font-medium text-emerald-300">
                  {scoreboard.openPrediction.isOpen
                    ? `Over ${scoreboard.openPrediction.over} Open`
                    : 'Cycle Ending'}
                </span>
              </div>

              <div className="grid grid-cols-2 gap-2.5 text-xs">
                <button
                  type="button"
                  onClick={() => onTabChange('predictions')}
                  className="flex flex-col items-start gap-1 rounded-xl border border-emerald-500/35 bg-emerald-500/10 p-3 text-left transition hover:bg-emerald-500/20"
                >
                  <IconBolt className="h-4 w-4 text-emerald-400" />
                  <span className="font-bold text-white">Predict Over {scoreboard.openPrediction.over}</span>
                  <span className="text-[11px] text-slate-300">
                    10 pts exact · 3 pts close
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => onTabChange('leaderboard')}
                  className="flex flex-col items-start gap-1 rounded-xl border border-slate-700/80 bg-slate-950/75 p-3 text-left transition hover:border-amber-400/50"
                >
                  <IconTrophy className="h-4 w-4 text-amber-400" />
                  <span className="font-bold text-white">Top Fans ({leaderboard.length})</span>
                  <span className="truncate text-[11px] text-slate-300">
                    {leaderboard[0] ? `#1 ${leaderboard[0].name} (${leaderboard[0].totalPoints}p)` : 'View rankings'}
                  </span>
                </button>
              </div>
            </div>

            {summaries.length > 0 && <InningsSummaryCard summaries={summaries} />}

            {/* Compact Latest Commentary Preview */}
            <div className="kb-glass space-y-3 rounded-2xl border border-slate-800 p-4">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-bold text-white">Latest Commentary</h3>
                <button
                  type="button"
                  onClick={() => onTabChange('commentary')}
                  className="text-xs font-semibold text-emerald-300 hover:underline"
                >
                  Full Timeline →
                </button>
              </div>
              <BallFeed
                balls={cycleBalls.slice(-3)}
                reactions={reactions}
                canReact={Boolean(user)}
                onReact={(seq, emoji) => void handleReact(seq, emoji)}
                compact
              />
            </div>
          </div>
        </div>
      )}

      {activeTab === 'scorecard' && (
        <div id="panel-scorecard" role="tabpanel" aria-labelledby="tab-scorecard">
          <ScorecardPanel scoreboard={scoreboard} />
        </div>
      )}

      {activeTab === 'commentary' && (
        <section
          id="panel-commentary"
          role="tabpanel"
          aria-labelledby="tab-commentary"
          aria-label="Ball by ball commentary feed"
          className="space-y-3"
        >
          {reactionStatus && (
            <p
              role="alert"
              className="rounded-xl border border-amber-500/40 bg-amber-950/40 px-3.5 py-2 text-xs text-amber-200"
            >
              {reactionStatus}
            </p>
          )}
          <BallFeed
            balls={cycleBalls}
            reactions={reactions}
            canReact={Boolean(user)}
            onReact={(seq, emoji) => void handleReact(seq, emoji)}
          />
        </section>
      )}

      {activeTab === 'predictions' && (
        <div id="panel-predictions" role="tabpanel" aria-labelledby="tab-predictions">
          <PredictionPanel
            matchId={matchId}
            user={user}
            openPrediction={scoreboard.openPrediction}
            legalBallsInActiveOver={legalInCurrentOver}
            completedOversCount={completedOversInInn}
            predictions={predictions}
            leaderboardTop={leaderboard.slice(0, 3)}
            loading={predLoading}
            onPredicted={() => void loadMyPredictions()}
            onOpenLeaderboard={() => onTabChange('leaderboard')}
            onRequireLogin={onRequireLogin}
          />
        </div>
      )}

      {activeTab === 'leaderboard' && (
        <div id="panel-leaderboard" role="tabpanel" aria-labelledby="tab-leaderboard">
          <LeaderboardPanel
            entries={leaderboard}
            fanOfTheOver={fanOfTheOver}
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
          <AskPanel
            key={`${matchId}-${cycle}`}
            matchId={matchId}
            user={user}
            onRequireLogin={onRequireLogin}
          />
        </div>
      )}
    </div>
  );
}
