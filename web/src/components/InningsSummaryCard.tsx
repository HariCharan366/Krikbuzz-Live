import type { InningsSummary } from '../lib/api';

interface InningsSummaryCardProps {
  summaries: InningsSummary[];
}

export function InningsSummaryCard({ summaries }: InningsSummaryCardProps) {
  if (summaries.length === 0) return null;

  return (
    <section
      aria-label="Innings summaries"
      className="kb-glass space-y-3 rounded-2xl border border-emerald-500/35 p-4 sm:p-5"
    >
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-bold text-emerald-300">Innings Summary</h2>
        <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-300">
          Code-verified highlights
        </span>
      </div>

      <div className="space-y-3">
        {summaries.map((item) => (
          <article
            key={`${item.cycle}-${item.innings}`}
            className="space-y-2 rounded-lg border border-slate-800 bg-slate-950/80 p-3 text-xs"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="font-semibold text-white">
                Innings {item.innings}: {item.battingTeam}
              </p>
              <span className="text-[11px] text-slate-400">
                {item.facts.runs}/{item.facts.wickets} ({item.facts.overs})
              </span>
            </div>

            <ul className="list-disc space-y-1 pl-4 text-slate-200">
              {item.highlights.map((bullet, idx) => (
                <li key={`${item.innings}-${idx}`}>{bullet}</li>
              ))}
            </ul>
          </article>
        ))}
      </div>
    </section>
  );
}
