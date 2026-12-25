import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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

type MatchTab = 'feed' | 'scorecard' | 'insights' | 'predict' | 'leaderboard' | 'chat' | 'ask';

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
                    if (gapRes.replayGap) {
                      setReplayGapNotice(
                        `Recovered from delivery gap (#${gapRes.replayGap.expectedNextSeq}–#${gapRes.replayGap.latestSeq}).`,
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
      <div className="space-y-3" aria-busy="true" aria-label="Loading match centre">
        <div className="h-44 animate-pulse rounded-xl border border-slate-800 bg-slate-900/70" />
        <div className="h-24 animate-pulse rounded-xl border border-slate-800 bg-slate-900/70" />
      </div>
    );
  }

  if (error || !scoreboard || !insights) {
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
            className="rounded-md bg-emerald-500/20 px-2 py-0.5 font-semibold text-emerald-200 hover:bg-emerald-500/30"
          >
            Dismiss
          </button>
        </div>
      )}

      {replayGapNotice && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/40 bg-amber-950/40 px-3.5 py-2 text-xs text-amber-200"
        >
          <span>{replayGapNotice}</span>
          <button
            type="button"
            onClick={() => setReplayGapNotice(null)}
            className="rounded-md bg-amber-500/20 px-2 py-0.5 font-semibold text-amber-200 hover:bg-amber-500/30"
          >
            Dismiss
          </button>
        </div>
      )}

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
          const order: MatchTab[] = [
            'feed',
            'scorecard',
            'insights',
            'predict',
            'leaderboard',
            'chat',
            'ask',
          ];
          const curIdx = order.indexOf(activeTab);
          if (e.key === 'ArrowRight') {
            e.preventDefault();
            setActiveTab(order[(curIdx + 1) % order.length]);
          } else if (e.key === 'ArrowLeft') {
            e.preventDefault();
            setActiveTab(order[(curIdx - 1 + order.length) % order.length]);
          }
        }}
        className="grid grid-cols-4 gap-1 rounded-xl border border-slate-800 bg-slate-900/90 p-1 text-[11px] sm:grid-cols-7 sm:text-xs"
      >
        {(
          [
            ['feed', `Feed (${cycleBalls.length})`],
            ['scorecard', 'Card'],
            ['insights', 'Insights'],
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
          className="space-y-2"
        >
          {reactionStatus && (
            <p role="alert" className="rounded-lg border border-amber-500/40 bg-amber-950/40 px-3 py-1.5 text-xs text-amber-200">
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

      {activeTab === 'scorecard' && (
        <div id="panel-scorecard" role="tabpanel" aria-labelledby="tab-scorecard">
          <ScorecardPanel scoreboard={scoreboard} />
        </div>
      )}

      {activeTab === 'insights' && (
        <div id="panel-insights" role="tabpanel" aria-labelledby="tab-insights">
          <MatchInsightsPanel
            scoreboard={scoreboard}
            insights={insights}
            summaries={summaries}
          />
        </div>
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
