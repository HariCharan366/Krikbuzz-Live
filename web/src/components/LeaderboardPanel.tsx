import type { FanOfTheOver, LeaderboardEntry } from '../lib/api';
import { IconTrophy } from './SportBrand';

interface LeaderboardPanelProps {
  entries: LeaderboardEntry[];
  fanOfTheOver?: FanOfTheOver | null;
  loading: boolean;
  error: string | null;
  currentUserId?: number;
  onRefresh: () => void;
}

const PODIUM_STYLES = [
  'border-amber-400/50 bg-amber-950/30 text-amber-200',
  'border-slate-400/40 bg-slate-900/90 text-slate-200',
  'border-orange-500/40 bg-orange-950/20 text-orange-200',
];

export function LeaderboardPanel({
  entries,
  fanOfTheOver = null,
  loading,
  error,
  currentUserId,
  onRefresh,
}: LeaderboardPanelProps) {
  const top3 = entries.slice(0, 3);
  const myEntry = currentUserId ? entries.find((e) => e.userId === currentUserId) : undefined;

  return (
    <section
      aria-label="Prediction leaderboard"
      className="kb-glass space-y-4 rounded-2xl border border-slate-800 p-4 sm:p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="rounded-xl bg-amber-500/15 p-2 text-amber-300">
            <IconTrophy className="h-4 w-4" />
          </span>
          <div>
            <h2 className="text-sm font-bold text-white">Live Match Leaderboard</h2>
            <p className="text-[11px] text-slate-400">
              Ranked by points, exact hits, and prediction efficiency
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={onRefresh}
          className="rounded-xl border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs font-semibold text-slate-200 transition hover:border-emerald-400 hover:text-white"
        >
          Refresh
        </button>
      </div>

      {fanOfTheOver && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/40 bg-amber-950/30 px-3.5 py-2.5 text-xs">
          <div>
            <span className="font-extrabold uppercase tracking-wider text-amber-300">
              ★ Fan of the Over
            </span>
            <p className="mt-0.5 text-slate-100">
              <strong>{fanOfTheOver.name}</strong> · Inn {fanOfTheOver.innings} · Over{' '}
              {fanOfTheOver.over} ({fanOfTheOver.bucket})
            </p>
          </div>
          <span className="rounded-lg bg-amber-500/20 px-2.5 py-1 font-bold text-amber-200 tabular-nums">
            +{fanOfTheOver.points} pts
          </span>
        </div>
      )}

      {currentUserId && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-500/35 bg-emerald-950/30 px-3.5 py-2 text-xs">
          <span className="font-semibold text-emerald-200">
            {myEntry
              ? `Your Rank: #${myEntry.rank} · ${myEntry.accuracyPct}% accuracy`
              : 'Your Rank: No settled predictions yet — predict the next over!'}
          </span>
          {myEntry && (
            <span className="font-extrabold text-white tabular-nums">
              {myEntry.totalPoints} pts
            </span>
          )}
        </div>
      )}

      {loading ? (
        <div className="space-y-2">
          <div className="h-20 animate-pulse rounded-xl bg-slate-800/60" />
          <div className="h-28 animate-pulse rounded-xl bg-slate-800/60" />
        </div>
      ) : error ? (
        <p role="alert" className="rounded-xl border border-rose-500/40 bg-rose-950/50 px-3.5 py-2.5 text-xs text-rose-200">
          {error}
        </p>
      ) : entries.length === 0 ? (
        <p className="rounded-xl bg-slate-950/70 p-6 text-center text-xs text-slate-400">
          No scored predictions yet. Predict the next over to get on the board!
        </p>
      ) : (
        <>
          {/* Top 3 Highlighted Podium Cards */}
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
            {top3.map((entry, idx) => {
              const isMe = entry.userId === currentUserId;
              return (
                <div
                  key={`podium-${entry.userId}`}
                  className={`rounded-xl border p-3 text-xs transition ${PODIUM_STYLES[idx] ?? PODIUM_STYLES[2]} ${
                    isMe ? 'ring-2 ring-emerald-400/70' : ''
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <span className="font-extrabold uppercase tracking-wider">
                      Rank #{entry.rank}
                    </span>
                    <span className="font-black text-white tabular-nums">
                      {entry.totalPoints} pts
                    </span>
                  </div>
                  <p className="mt-1 truncate text-sm font-bold text-white">
                    {entry.name} {isMe && '(You)'}
                  </p>
                  <p className="mt-0.5 text-[11px] text-slate-300 tabular-nums">
                    {entry.accuracyPct}% acc ·{' '}
                    {entry.currentStreak > 0 ? `🔥 ${entry.currentStreak} streak` : '0 streak'}
                  </p>
                </div>
              );
            })}
          </div>

          <div className="overflow-x-auto rounded-xl border border-slate-800 bg-slate-950/55 px-3 py-1">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-800 text-slate-400">
                  <th className="py-2.5 pr-2 font-semibold">#</th>
                  <th className="py-2.5 pr-2 font-semibold">Fan</th>
                  <th className="py-2.5 pr-2 text-right font-semibold">Streak</th>
                  <th className="py-2.5 pr-2 text-right font-semibold">Acc</th>
                  <th className="py-2.5 text-right font-semibold">Pts</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {entries.map((entry) => {
                  const isMe = entry.userId === currentUserId;
                  return (
                    <tr
                      key={entry.userId}
                      className={`transition ${
                        isMe ? 'bg-emerald-500/15 text-emerald-200' : 'text-slate-200 hover:bg-slate-900/70'
                      }`}
                    >
                      <td className="py-2.5 pr-2 font-bold tabular-nums">{entry.rank}</td>
                      <td className="max-w-[140px] truncate py-2.5 pr-2 font-semibold">
                        {entry.name} {isMe && <span className="text-emerald-300">(You)</span>}
                      </td>
                      <td className="py-2.5 pr-2 text-right tabular-nums">
                        {entry.currentStreak > 0 ? `🔥 ${entry.currentStreak}` : '0'}
                      </td>
                      <td className="py-2.5 pr-2 text-right tabular-nums">{entry.accuracyPct}%</td>
                      <td className="py-2.5 text-right font-bold text-white tabular-nums">
                        {entry.totalPoints}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  );
}
