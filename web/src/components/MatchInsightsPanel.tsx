import type { InningsSummary } from '../lib/api';
import type { MatchScoreboard, MatchSituationInsights } from '../lib/scoring';
import { InningsSummaryCard } from './InningsSummaryCard';

interface MatchInsightsPanelProps {
  scoreboard: MatchScoreboard;
  insights: MatchSituationInsights;
  summaries: InningsSummary[];
}

export function MatchInsightsPanel({
  scoreboard,
  insights,
  summaries,
}: MatchInsightsPanelProps) {
  return (
    <section aria-label="Match insights and key moments" className="space-y-4">
      {/* Code-computed Win Probability + Match Situation */}
      <div className="kb-glass space-y-3 rounded-2xl border border-slate-800 p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-bold text-white">Win Probability &amp; Match Insights</h2>
          <span className="rounded-md bg-slate-800 px-2 py-0.5 text-[11px] font-medium text-slate-300">
            {insights.formulaVersion}
          </span>
        </div>

        <div className="space-y-1.5">
          <div className="flex justify-between text-xs font-semibold tabular-nums">
            <span className="text-emerald-300">
              {scoreboard.teamA}: {insights.teamAWinPct}%
            </span>
            <span className="text-sky-300">
              {scoreboard.teamB}: {insights.teamBWinPct}%
            </span>
          </div>
          <div
            className="flex h-3 overflow-hidden rounded-full bg-slate-800"
            role="img"
            aria-label={`${scoreboard.teamA} ${insights.teamAWinPct}% vs ${scoreboard.teamB} ${insights.teamBWinPct}%`}
          >
            <div
              className="bg-emerald-500 transition-all"
              style={{ width: `${insights.teamAWinPct}%` }}
            />
            <div
              className="bg-sky-500 transition-all"
              style={{ width: `${insights.teamBWinPct}%` }}
            />
          </div>
        </div>

        <div className="grid grid-cols-3 gap-2 text-center text-xs">
          <div className="rounded-lg bg-slate-950/80 p-2">
            <p className="text-[11px] text-slate-400">Run Rate</p>
            <p className="mt-0.5 font-bold text-white tabular-nums">{insights.runRate.toFixed(2)}</p>
          </div>
          <div className="rounded-lg bg-slate-950/80 p-2">
            <p className="text-[11px] text-slate-400">
              {insights.projectedScore !== null ? 'Projected' : 'Req Rate'}
            </p>
            <p className="mt-0.5 font-bold text-white tabular-nums">
              {insights.projectedScore !== null
                ? insights.projectedScore
                : insights.requiredRunRate !== null
                  ? insights.requiredRunRate.toFixed(2)
                  : '—'}
            </p>
          </div>
          <div className="rounded-lg bg-slate-950/80 p-2">
            <p className="text-[11px] text-slate-400">Last 3 Overs</p>
            <p className="mt-0.5 font-bold text-white tabular-nums">
              {insights.last3OversRuns}/{insights.last3OversWickets}
            </p>
          </div>
        </div>

        <p className="rounded-lg border border-slate-800 bg-slate-950/70 px-3 py-2 text-[11px] text-slate-400">
          <strong>Formula:</strong> {insights.formulaDescription}
        </p>
      </div>

      {/* Code-verified AI Innings Summary */}
      {summaries.length > 0 && <InningsSummaryCard summaries={summaries} />}

      {/* Grounded Key Moments Feed */}
      <div className="kb-glass space-y-2.5 rounded-2xl border border-slate-800 p-4 sm:p-5">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-bold text-white">Key Moments Feed</h3>
          <span className="text-[11px] text-slate-400">Extracted from stored deliveries</span>
        </div>

        {insights.keyMoments.length === 0 ? (
          <p className="rounded-lg bg-slate-950/70 p-4 text-center text-xs text-slate-400">
            Wickets, sixes, milestones, and big overs will highlight automatically here.
          </p>
        ) : (
          <ul className="space-y-2">
            {insights.keyMoments.map((m, idx) => {
              const badgeColor =
                m.kind === 'wicket'
                  ? 'bg-rose-500/20 text-rose-200 border-rose-500/40'
                  : m.kind === 'six'
                    ? 'bg-emerald-500/20 text-emerald-200 border-emerald-500/40'
                    : m.kind === 'result'
                      ? 'bg-amber-500/20 text-amber-200 border-amber-500/40'
                      : 'bg-sky-500/20 text-sky-200 border-sky-500/40';
              return (
                <li
                  key={`${m.seq}-${m.kind}-${idx}`}
                  className="rounded-lg border border-slate-800 bg-slate-950/70 p-2.5 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-1">
                    <span
                      className={`rounded border px-1.5 py-0.5 text-[10px] font-bold uppercase ${badgeColor}`}
                    >
                      {m.kind.replace('_', ' ')}
                    </span>
                    <span className="text-[11px] text-slate-400 tabular-nums">
                      Inn {m.innings} · {m.ballLabel ?? `Over ${m.over}`} (seq #{m.seq})
                    </span>
                  </div>
                  <p className="mt-1 font-semibold text-white">{m.title}</p>
                  <p className="mt-0.5 text-slate-300">{m.detail}</p>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}
