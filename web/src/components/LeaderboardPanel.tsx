import type { LeaderboardEntry } from '../lib/api';

interface LeaderboardPanelProps {
  entries: LeaderboardEntry[];
  loading: boolean;
  error: string | null;
  currentUserId?: number;
  onRefresh: () => void;
}

export function LeaderboardPanel({
  entries,
  loading,
  error,
  currentUserId,
  onRefresh,
}: LeaderboardPanelProps) {
  return (
    <section
      aria-label="Prediction leaderboard"
      className="space-y-3 rounded-xl border border-slate-800 bg-slate-900/90 p-4"
    >
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-bold text-white">Live Leaderboard</h2>
        <button
          type="button"
          onClick={onRefresh}
          className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1 text-xs font-medium text-slate-300 hover:bg-slate-800"
        >
          Refresh
        </button>
      </div>

      {loading ? (
        <div className="h-24 animate-pulse rounded-lg bg-slate-800/60" />
      ) : error ? (
        <p role="alert" className="rounded-lg border border-rose-500/40 bg-rose-950/50 px-3 py-2 text-xs text-rose-200">
          {error}
        </p>
      ) : entries.length === 0 ? (
        <p className="rounded-lg bg-slate-950/70 p-4 text-center text-xs text-slate-400">
          No scored predictions yet. Predict the next over to get on the board!
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-slate-800 text-slate-400">
                <th className="py-2 pr-2 font-medium">#</th>
                <th className="py-2 pr-2 font-medium">Fan</th>
                <th className="py-2 pr-2 text-right font-medium">Exact</th>
                <th className="py-2 pr-2 text-right font-medium">Plays</th>
                <th className="py-2 text-right font-medium">Pts</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {entries.map((entry) => {
                const isMe = entry.userId === currentUserId;
                return (
                  <tr
                    key={entry.userId}
                    className={isMe ? 'bg-emerald-500/10 text-emerald-200' : 'text-slate-200'}
                  >
                    <td className="py-2 pr-2 font-bold tabular-nums">{entry.rank}</td>
                    <td className="max-w-[140px] truncate py-2 pr-2 font-medium">
                      {entry.name} {isMe && '(You)'}
                    </td>
                    <td className="py-2 pr-2 text-right tabular-nums">{entry.exactHits}</td>
                    <td className="py-2 pr-2 text-right tabular-nums">{entry.predictionsCount}</td>
                    <td className="py-2 text-right font-bold text-white tabular-nums">
                      {entry.totalPoints}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
