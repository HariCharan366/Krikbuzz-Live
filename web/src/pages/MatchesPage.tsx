import { useEffect, useState } from 'react';
import { api, ApiError } from '../lib/api';
import type { MatchSummary } from '../lib/scoring';

interface MatchesPageProps {
  onOpenMatch: (matchId: string) => void;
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
      <div className="space-y-3" aria-busy="true" aria-label="Loading matches">
        <div className="h-28 animate-pulse rounded-xl border border-slate-800 bg-slate-900/70" />
      </div>
    );
  }

  if (error) {
    return (
      <div
        role="alert"
        className="space-y-3 rounded-xl border border-rose-500/40 bg-rose-950/40 p-4 text-sm text-rose-200"
      >
        <p>{error}</p>
        <button
          type="button"
          onClick={() => void loadMatches()}
          className="rounded-lg bg-slate-800 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-700"
        >
          Retry
        </button>
      </div>
    );
  }

  if (matches.length === 0) {
    return (
      <div className="rounded-xl border border-slate-800 bg-slate-900/80 p-6 text-center text-sm text-slate-400">
        No live matches scheduled right now.
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-semibold uppercase tracking-wider text-slate-400">
          Live Matches
        </h2>
        <button
          type="button"
          onClick={() => void loadMatches()}
          className="rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1 text-xs font-medium text-slate-300 hover:bg-slate-800"
        >
          Refresh
        </button>
      </div>

      {matches.map((m) => {
        const sb = m.scoreboard;
        return (
          <button
            key={m.id}
            type="button"
            onClick={() => onOpenMatch(m.id)}
            className="w-full rounded-xl border border-slate-800 bg-slate-900/90 p-4 text-left transition hover:border-emerald-500/50 hover:bg-slate-900"
          >
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="font-semibold text-emerald-400">● LIVE · Cycle #{m.currentCycle}</span>
              <span className="text-slate-400">seq #{m.lastSeq}</span>
            </div>
            <h3 className="mt-1 text-base font-bold text-white">{m.title}</h3>
            <div className="mt-2 space-y-1 text-sm text-slate-200 tabular-nums">
              <div className="flex justify-between">
                <span>{sb.innings1.battingTeam}</span>
                <span className="font-semibold">
                  {sb.innings1.runs}/{sb.innings1.wickets} ({sb.innings1.overs})
                </span>
              </div>
              {sb.innings2 && (
                <div className="flex justify-between">
                  <span>{sb.innings2.battingTeam}</span>
                  <span className="font-semibold">
                    {sb.innings2.runs}/{sb.innings2.wickets} ({sb.innings2.overs})
                  </span>
                </div>
              )}
            </div>
            <p className="mt-2 text-xs text-emerald-300">Open Live Match Centre →</p>
          </button>
        );
      })}
    </div>
  );
}
