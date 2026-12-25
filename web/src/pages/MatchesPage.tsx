import { useEffect, useState } from 'react';
import { IconBolt, IconBroadcast, IconChart, IconSparkles, IconTrophy, TeamCrest } from '../components/SportBrand';
import { api, ApiError } from '../lib/api';
import type { MatchSummary } from '../lib/scoring';
import type { MatchTab } from './MatchCentrePage';

interface MatchesPageProps {
  onOpenMatch: (matchId: string, initialTab?: MatchTab) => void;
}

export function MatchesPage({ onOpenMatch }: MatchesPageProps) {
  const [matches, setMatches] = useState<MatchSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  async function loadMatches() {
    setLoading(true);
    setError(null);
    try {
      const res = await api.matches();
      setMatches(res.matches);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to load matches');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadMatches();
  }, []);

  if (loading) {
    return (
      <div className="space-y-4" aria-busy="true" aria-label="Loading match dashboard">
        <div className="h-56 animate-pulse rounded-2xl border border-slate-800 bg-slate-900/70" />
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="h-24 animate-pulse rounded-2xl border border-slate-800 bg-slate-900/70" />
          <div className="h-24 animate-pulse rounded-2xl border border-slate-800 bg-slate-900/70" />
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div
        role="alert"
        className="space-y-3 rounded-2xl border border-rose-500/40 bg-rose-950/40 p-5 text-sm text-rose-200"
      >
        <p className="font-semibold">{error}</p>
        <button
          type="button"
          onClick={() => void loadMatches()}
          className="rounded-xl bg-slate-800 px-3.5 py-2 text-xs font-semibold text-white hover:bg-slate-700"
        >
          Retry
        </button>
      </div>
    );
  }

  if (matches.length === 0) {
    return (
      <div className="kb-glass rounded-2xl border border-slate-800 p-8 text-center text-sm text-slate-400">
        No live matches scheduled right now.
      </div>
    );
  }

  const featured = matches[0];
  const restMatches = matches.slice(1);
  const sb = featured.scoreboard;
  const activeInn =
    sb.currentInnings === 2 && sb.innings2 ? sb.innings2 : sb.innings1;
  const recentOvers = activeInn.oversList.slice(-2);
  const recentTokens = activeInn.oversList
    .flatMap((o) => o.outcomes.map((tok, idx) => ({ key: `${o.over}-${idx}`, tok, over: o.over })))
    .slice(-8);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-lg font-extrabold tracking-tight text-white sm:text-xl">
            Broadcast Home Dashboard
          </h1>
          <p className="text-xs text-slate-400">
            Featured live stream · instant scorecard, over predictions &amp; grounded AI insights
          </p>
        </div>
        <button
          type="button"
          onClick={() => void loadMatches()}
          className="rounded-xl border border-slate-700/80 bg-slate-900 px-3 py-1.5 text-xs font-semibold text-slate-200 transition hover:border-emerald-400 hover:text-white"
        >
          Refresh Feed
        </button>
      </div>

      {/* Featured Live Match Hero Card */}
      <article className="kb-hero-panel overflow-hidden rounded-2xl border border-emerald-500/35 p-4 shadow-xl sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 pb-3 text-xs">
          <div className="flex items-center gap-2">
            <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-500/15 px-2.5 py-1 font-bold uppercase tracking-wider text-emerald-300">
              <span aria-hidden="true" className="h-2 w-2 rounded-full bg-emerald-400 motion-safe:animate-pulse" />
              {featured.status === 'live' ? 'LIVE NOW' : 'COMPLETED'}
            </span>
            <span className="font-semibold text-slate-300">
              Cycle #{featured.currentCycle} · Innings {sb.currentInnings} of 2
            </span>
          </div>
          <span className="rounded-lg bg-slate-900/90 px-2.5 py-1 font-mono text-[11px] text-slate-400 tabular-nums">
            seq #{featured.lastSeq}
          </span>
        </div>

        <div className="mt-4 grid grid-cols-1 gap-5 lg:grid-cols-3 lg:items-center">
          {/* Teams & Large Scoreboard */}
          <div className="space-y-3 lg:col-span-2">
            <h2 className="text-sm font-semibold uppercase tracking-wider text-emerald-300">
              {featured.title}
            </h2>

            <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-slate-800/90 bg-slate-950/65 p-4">
              <div className="flex min-w-0 items-center gap-3">
                <TeamCrest teamName={activeInn.battingTeam} size="lg" />
                <div className="min-w-0">
                  <p className="truncate text-sm font-bold text-slate-200">
                    {activeInn.battingTeam}{' '}
                    <span className="text-xs font-medium text-emerald-300">● Batting</span>
                  </p>
                  <p className="text-3xl font-black tracking-tight text-white tabular-nums sm:text-4xl">
                    {activeInn.runs}/{activeInn.wickets}{' '}
                    <span className="text-lg font-semibold text-slate-300 sm:text-xl">
                      ({activeInn.overs} ov)
                    </span>
                  </p>
                </div>
              </div>

              <div className="space-y-1 text-left text-xs tabular-nums sm:text-right">
                <p className="text-slate-300">
                  Current Run Rate{' '}
                  <strong className="ml-1 text-base font-extrabold text-white">
                    {activeInn.runRate.toFixed(2)}
                  </strong>
                </p>
                {sb.innings2 && sb.target !== null && (
                  <p className="text-emerald-300">
                    Target <strong>{sb.target}</strong>
                    {activeInn.requiredRunRate !== null && !sb.matchComplete && (
                      <span> · RRR {activeInn.requiredRunRate.toFixed(2)}</span>
                    )}
                  </p>
                )}
                {sb.matchComplete && sb.resultText && (
                  <p className="font-bold text-emerald-300">{sb.resultText}</p>
                )}
              </div>
            </div>

            {/* Innings & Match Situation Bar */}
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <div className="flex items-center justify-between rounded-xl border border-slate-800/80 bg-slate-950/60 px-3.5 py-2.5 text-xs">
                <div className="flex min-w-0 items-center gap-2">
                  <TeamCrest teamName={sb.innings1.battingTeam} size="sm" />
                  <span className="truncate font-semibold text-slate-200">
                    1st Inn · {sb.innings1.battingTeam}
                  </span>
                </div>
                <span className="shrink-0 font-bold text-white tabular-nums">
                  {sb.innings1.runs}/{sb.innings1.wickets} ({sb.innings1.overs})
                </span>
              </div>

              <div className="flex items-center justify-between rounded-xl border border-slate-800/80 bg-slate-950/60 px-3.5 py-2.5 text-xs">
                <div className="flex min-w-0 items-center gap-2">
                  <TeamCrest
                    teamName={sb.innings2?.battingTeam ?? sb.innings1.bowlingTeam}
                    size="sm"
                  />
                  <span className="truncate font-semibold text-slate-200">
                    {sb.innings2
                      ? `2nd Inn · ${sb.innings2.battingTeam}`
                      : `Bowling · ${sb.innings1.bowlingTeam}`}
                  </span>
                </div>
                <span className="shrink-0 font-bold text-slate-200 tabular-nums">
                  {sb.innings2
                    ? `${sb.innings2.runs}/${sb.innings2.wickets} (${sb.innings2.overs})`
                    : 'Yet to bat'}
                </span>
              </div>
            </div>
          </div>

          {/* Recent Balls & Quick Access Actions */}
          <div className="space-y-3 rounded-xl border border-slate-800/90 bg-slate-950/70 p-4">
            <div className="flex items-center justify-between text-xs">
              <span className="font-bold uppercase tracking-wider text-slate-400">
                Recent Deliveries
              </span>
              {recentOvers.length > 0 && (
                <span className="text-[11px] text-slate-400">
                  Ov {recentOvers[recentOvers.length - 1].over}
                </span>
              )}
            </div>

            {recentTokens.length === 0 ? (
              <p className="text-xs text-slate-400">Opening deliveries starting shortly...</p>
            ) : (
              <div className="flex flex-wrap gap-1.5">
                {recentTokens.map((item) => (
                  <span
                    key={item.key}
                    className={`inline-flex min-w-7 items-center justify-center rounded-lg border px-2 py-1 text-xs font-bold tabular-nums ${
                      item.tok.startsWith('W') && !item.tok.includes('Wd')
                        ? 'border-rose-500/40 bg-rose-500/20 text-rose-200'
                        : item.tok === '4' || item.tok === '6'
                          ? 'border-emerald-500/40 bg-emerald-500/20 text-emerald-200'
                          : 'border-slate-700 bg-slate-800/90 text-slate-200'
                    }`}
                  >
                    {item.tok}
                  </span>
                ))}
              </div>
            )}

            <div className="space-y-2 border-t border-slate-800 pt-3">
              <button
                type="button"
                onClick={() => onOpenMatch(featured.id, 'overview')}
                className="flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-500 px-4 py-2.5 text-xs font-bold text-slate-950 transition hover:bg-emerald-400"
              >
                <IconBroadcast className="h-4 w-4" />
                <span>Enter Live Match Centre</span>
              </button>

              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => onOpenMatch(featured.id, 'predictions')}
                  className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-700 bg-slate-900 px-2.5 py-2 text-xs font-semibold text-slate-200 transition hover:border-emerald-400 hover:text-white"
                >
                  <IconBolt className="h-3.5 w-3.5 text-emerald-400" />
                  <span>Predict Ov {sb.openPrediction.over}</span>
                </button>
                <button
                  type="button"
                  onClick={() => onOpenMatch(featured.id, 'leaderboard')}
                  className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-700 bg-slate-900 px-2.5 py-2 text-xs font-semibold text-slate-200 transition hover:border-emerald-400 hover:text-white"
                >
                  <IconTrophy className="h-3.5 w-3.5 text-amber-400" />
                  <span>Leaderboard</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      </article>

      {/* Quick Feature Entry Cards */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <button
          type="button"
          onClick={() => onOpenMatch(featured.id, 'scorecard')}
          className="kb-glass flex items-center gap-3 rounded-2xl border border-slate-800 p-4 text-left transition hover:border-emerald-500/50"
        >
          <span className="rounded-xl bg-sky-500/15 p-2.5 text-sky-300">
            <IconChart className="h-5 w-5" />
          </span>
          <div>
            <p className="text-sm font-bold text-white">Analytics &amp; Scorecard</p>
            <p className="text-xs text-slate-400">Over charts, wagon wheel &amp; partnerships</p>
          </div>
        </button>

        <button
          type="button"
          onClick={() => onOpenMatch(featured.id, 'predictions')}
          className="kb-glass flex items-center gap-3 rounded-2xl border border-slate-800 p-4 text-left transition hover:border-emerald-500/50"
        >
          <span className="rounded-xl bg-emerald-500/15 p-2.5 text-emerald-300">
            <IconBolt className="h-5 w-5" />
          </span>
          <div>
            <p className="text-sm font-bold text-white">Over Predictions</p>
            <p className="text-xs text-slate-400">
              {sb.openPrediction.isOpen
                ? `Inn ${sb.openPrediction.innings} Over ${sb.openPrediction.over} open now`
                : 'Next cycle opening soon'}
            </p>
          </div>
        </button>

        <button
          type="button"
          onClick={() => onOpenMatch(featured.id, 'ask')}
          className="kb-glass flex items-center gap-3 rounded-2xl border border-slate-800 p-4 text-left transition hover:border-emerald-500/50"
        >
          <span className="rounded-xl bg-amber-500/15 p-2.5 text-amber-300">
            <IconSparkles className="h-5 w-5" />
          </span>
          <div>
            <p className="text-sm font-bold text-white">Ask AI Stats Desk</p>
            <p className="text-xs text-slate-400">Fact-checked live match answers</p>
          </div>
        </button>
      </div>

      {/* Additional Fixtures (if any) */}
      {restMatches.length > 0 && (
        <section className="space-y-3">
          <h2 className="text-xs font-bold uppercase tracking-wider text-slate-400">
            More Matches
          </h2>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {restMatches.map((m) => {
              const msb = m.scoreboard;
              return (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => onOpenMatch(m.id, 'overview')}
                  className="kb-glass w-full rounded-2xl border border-slate-800 p-4 text-left transition hover:border-emerald-500/50"
                >
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="font-semibold text-emerald-400">● {m.status.toUpperCase()} · Cycle #{m.currentCycle}</span>
                    <span className="text-slate-400">seq #{m.lastSeq}</span>
                  </div>
                  <h3 className="mt-1 text-base font-bold text-white">{m.title}</h3>
                  <div className="mt-2 space-y-1 text-sm text-slate-200 tabular-nums">
                    <div className="flex justify-between">
                      <span>{msb.innings1.battingTeam}</span>
                      <span className="font-semibold">
                        {msb.innings1.runs}/{msb.innings1.wickets} ({msb.innings1.overs})
                      </span>
                    </div>
                    {msb.innings2 && (
                      <div className="flex justify-between">
                        <span>{msb.innings2.battingTeam}</span>
                        <span className="font-semibold">
                          {msb.innings2.runs}/{msb.innings2.wickets} ({msb.innings2.overs})
                        </span>
                      </div>
                    )}
                  </div>
                </button>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
}
