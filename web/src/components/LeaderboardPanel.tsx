import type { FanOfTheOver, LeaderboardEntry } from '../lib/api';

interface LeaderboardPanelProps {
  entries: LeaderboardEntry[];
  fanOfTheOver?: FanOfTheOver | null;
  loading: boolean;
  error: string | null;
  currentUserId?: number;
  onRefresh: () => void;
}

export function LeaderboardPanel({
  entries,
  fanOfTheOver = null,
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

      {fanOfTheOver && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/40 bg-amber-950/30 px-3 py-2 text-xs">
          <div>
            <span className="font-bold uppercase tracking-wider text-amber-300">
              ★ Fan of the Over
            </span>
            <p className="mt-0.5 text-slate-100">
              <strong>{fanOfTheOver.name}</strong> · Inn {fanOfTheOver.innings} · Over{' '}
              {fanOfTheOver.over} ({fanOfTheOver.bucket})
            </p>
          </div>
          <span className="rounded-md bg-amber-500/20 px-2 py-0.5 font-bold text-amber-200 tabular-nums">
            +{fanOfTheOver.points} pts
          </span>
        </div>
      )}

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
                <th className="py-2 pr-2 text-right font-medium">Streak</th>
                <th className="py-2 pr-2 text-right font-medium">Acc</th>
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
                    <td className="max-w-[115px] truncate py-2 pr-2 font-medium">
                      {entry.name} {isMe && '(You)'}
                    </td>
                    <td className="py-2 pr-2 text-right tabular-nums">
                      {entry.currentStreak > 0 ? `🔥${entry.currentStreak}` : '0'}
                    </td>
                    <td className="py-2 pr-2 text-right tabular-nums">{entry.accuracyPct}%</td>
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
