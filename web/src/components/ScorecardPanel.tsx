import { useState } from 'react';
import type { InningsScoreboard, MatchScoreboard } from '../lib/scoring';

interface ScorecardPanelProps {
  scoreboard: MatchScoreboard;
}

export function ScorecardPanel({ scoreboard }: ScorecardPanelProps) {
  const [viewInnings, setViewInnings] = useState<1 | 2>(scoreboard.currentInnings);

  const inn: InningsScoreboard =
    viewInnings === 2 && scoreboard.innings2 ? scoreboard.innings2 : scoreboard.innings1;

  const batters = Object.values(inn.batters);
  const bowlers = Object.values(inn.bowlers);

  const maxOverRuns = Math.max(
    12,
    ...scoreboard.innings1.oversList.map((o) => o.runs),
    ...(scoreboard.innings2?.oversList.map((o) => o.runs) ?? [0]),
  );

  const maxSectorRuns = Math.max(1, ...inn.shotZones.sectors.map((s) => s.runs));

  return (
    <section aria-label="Full match scorecard and charts" className="space-y-4">
      <div className="kb-glass flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-slate-800 p-3.5 sm:px-4">
        <h2 className="text-sm font-bold text-white">Match Scorecard &amp; Charts</h2>
        <div className="flex gap-1.5" role="group" aria-label="Innings selector">
          <button
            type="button"
            onClick={() => setViewInnings(1)}
            aria-pressed={viewInnings === 1}
            className={`rounded-lg px-2.5 py-1 text-xs font-semibold ${
              viewInnings === 1 || !scoreboard.innings2
                ? 'bg-emerald-500 text-slate-950'
                : 'border border-slate-700 bg-slate-950 text-slate-300'
            }`}
          >
            1st Inn
          </button>
          {scoreboard.innings2 && (
            <button
              type="button"
              onClick={() => setViewInnings(2)}
              aria-pressed={viewInnings === 2}
              className={`rounded-lg px-2.5 py-1 text-xs font-semibold ${
                viewInnings === 2
                  ? 'bg-emerald-500 text-slate-950'
                  : 'border border-slate-700 bg-slate-950 text-slate-300'
              }`}
            >
              2nd Inn
            </button>
          )}
        </div>
      </div>

      {/* Over-by-over comparison SVG bar chart */}
      <div className="kb-glass rounded-2xl border border-slate-800 p-4 sm:p-5">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-xs font-bold uppercase tracking-wider text-slate-300">
            Over-by-Over Runs Chart
          </h3>
          <div className="flex items-center gap-3 text-[11px] text-slate-400">
            <span className="inline-flex items-center gap-1">
              <span className="inline-block h-2.5 w-2.5 rounded-sm bg-emerald-400" />
              {scoreboard.innings1.battingTeam}
            </span>
            {scoreboard.innings2 && (
              <span className="inline-flex items-center gap-1">
                <span className="inline-block h-2.5 w-2.5 rounded-sm bg-sky-400" />
                {scoreboard.innings2.battingTeam}
              </span>
            )}
            <span className="inline-flex items-center gap-1">
              <span className="inline-block h-2 w-2 rounded-full bg-rose-400" /> Wicket
            </span>
          </div>
        </div>

        {scoreboard.innings1.oversList.length === 0 ? (
          <p className="py-4 text-center text-xs text-slate-400">
            Over bars appear once deliveries begin.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <svg
              role="img"
              aria-label="Over by over runs bar chart"
              viewBox="0 0 600 150"
              className="h-36 min-w-[440px] w-full"
            >
              {[0.25, 0.5, 0.75, 1].map((frac) => {
                const y = 122 - frac * 100;
                return (
                  <line
                    key={frac}
                    x1="10"
                    x2="590"
                    y1={y}
                    y2={y}
                    stroke="#334155"
                    strokeDasharray="3 3"
                    strokeWidth="1"
                  />
                );
              })}
              {Array.from({ length: 20 }, (_, idx) => {
                const overNum = idx + 1;
                const o1 = scoreboard.innings1.oversList.find((o) => o.over === overNum);
                const o2 = scoreboard.innings2?.oversList.find((o) => o.over === overNum);
                const xBase = 14 + idx * 29;
                const h1 = o1 ? Math.max(3, (o1.runs / maxOverRuns) * 96) : 0;
                const h2 = o2 ? Math.max(3, (o2.runs / maxOverRuns) * 96) : 0;
                return (
                  <g key={overNum}>
                    {o1 && (
                      <>
                        <rect
                          x={xBase}
                          y={122 - h1}
                          width={scoreboard.innings2 ? 10 : 18}
                          height={h1}
                          rx="2"
                          fill="#34d399"
                        >
                          <title>{`Inn 1 · Over ${overNum}: ${o1.runs} runs, ${o1.wickets} wkt`}</title>
                        </rect>
                        {o1.wickets > 0 && (
                          <circle
                            cx={xBase + (scoreboard.innings2 ? 5 : 9)}
                            cy={Math.max(8, 115 - h1)}
                            r="3.2"
                            fill="#fb7185"
                          />
                        )}
                      </>
                    )}
                    {o2 && (
                      <>
                        <rect
                          x={xBase + 11}
                          y={122 - h2}
                          width={10}
                          height={h2}
                          rx="2"
                          fill="#38bdf8"
                        >
                          <title>{`Inn 2 · Over ${overNum}: ${o2.runs} runs, ${o2.wickets} wkt`}</title>
                        </rect>
                        {o2.wickets > 0 && (
                          <circle cx={xBase + 16} cy={Math.max(8, 115 - h2)} r="3.2" fill="#fb7185" />
                        )}
                      </>
                    )}
                    <text
                      x={xBase + 10}
                      y="140"
                      textAnchor="middle"
                      fontSize="9"
                      fill="#94a3b8"
                    >
                      {overNum}
                    </text>
                  </g>
                );
              })}
            </svg>
          </div>
        )}
      </div>

      {/* Wagon-wheel style scoring breakdown from stored deliveries */}
      <div className="kb-glass rounded-2xl border border-slate-800 p-4 sm:p-5">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-xs font-bold uppercase tracking-wider text-slate-300">
            Wagon-Wheel Zone &amp; Shot Breakdown ({inn.battingTeam})
          </h3>
          <span className="text-[11px] text-slate-400">
            0s: {inn.shotZones.dots} · 1-3s: {inn.shotZones.singlesAndDoubles} · 4s:{' '}
            {inn.shotZones.boundaries4} · 6s: {inn.shotZones.maximums6} · Ex:{' '}
            {inn.shotZones.extras}
          </span>
        </div>

        <div className="grid grid-cols-1 items-center gap-4 sm:grid-cols-2">
          <div className="flex justify-center">
            <svg
              role="img"
              aria-label="Wagon wheel style scoring sector chart"
              viewBox="0 0 180 180"
              className="h-44 w-44"
            >
              <circle cx="90" cy="90" r="76" fill="none" stroke="#334155" strokeWidth="1.5" />
              <circle
                cx="90"
                cy="90"
                r="42"
                fill="none"
                stroke="#334155"
                strokeDasharray="3 3"
                strokeWidth="1"
              />
              {inn.shotZones.sectors.map((sector, idx) => {
                const angleRad = ((idx * 60 - 90) * Math.PI) / 180;
                const radius = sector.runs > 0 ? 18 + (sector.runs / maxSectorRuns) * 56 : 12;
                const x2 = 90 + Math.cos(angleRad) * radius;
                const y2 = 90 + Math.sin(angleRad) * radius;
                const lx = 90 + Math.cos(angleRad) * 68;
                const ly = 90 + Math.sin(angleRad) * 68;
                return (
                  <g key={sector.label}>
                    <line
                      x1="90"
                      y1="90"
                      x2={x2}
                      y2={y2}
                      stroke={sector.runs > 0 ? '#10b981' : '#475569'}
                      strokeWidth={sector.runs > 0 ? '4' : '1.5'}
                      strokeLinecap="round"
                    />
                    <circle cx={x2} cy={y2} r="3.5" fill="#34d399" />
                    <text
                      x={lx}
                      y={ly}
                      textAnchor="middle"
                      fontSize="8"
                      fill="#94a3b8"
                    >
                      {sector.runs}
                    </text>
                  </g>
                );
              })}
              <rect x="87" y="80" width="6" height="20" rx="1" fill="#cbd5e1" />
            </svg>
          </div>

          <ul className="space-y-1.5 text-xs">
            {inn.shotZones.sectors.map((sector) => (
              <li key={sector.label} className="space-y-0.5">
                <div className="flex justify-between text-slate-200">
                  <span>{sector.label}</span>
                  <span className="tabular-nums text-slate-400">
                    {sector.runs} runs ({sector.balls} balls)
                  </span>
                </div>
                <div className="h-1.5 overflow-hidden rounded-full bg-slate-800">
                  <div
                    className="h-full rounded-full bg-emerald-500"
                    style={{ width: `${Math.round((sector.runs / maxSectorRuns) * 100)}%` }}
                  />
                </div>
              </li>
            ))}
          </ul>
        </div>
        <p className="mt-2 text-[11px] text-slate-400">
          Sector breakdown is computed deterministically from stored ball runs &amp; delivery index.
        </p>
      </div>

      {/* Full Batting Scorecard */}
      <div className="kb-glass rounded-2xl border border-slate-800 p-4 sm:p-5">
        <h3 className="mb-2 text-xs font-bold uppercase tracking-wider text-slate-300">
          Batting Scorecard — {inn.battingTeam}
        </h3>
        {batters.length === 0 ? (
          <p className="text-xs text-slate-400">No batting entries yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-800 text-slate-400">
                  <th className="py-1.5 pr-2 font-medium">Batter</th>
                  <th className="py-1.5 pr-2 text-right font-medium">R</th>
                  <th className="py-1.5 pr-2 text-right font-medium">B</th>
                  <th className="py-1.5 pr-2 text-right font-medium">4s</th>
                  <th className="py-1.5 pr-2 text-right font-medium">6s</th>
                  <th className="py-1.5 text-right font-medium">SR</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {batters.map((b) => (
                  <tr key={b.name}>
                    <td className="py-2 pr-2">
                      <p className="font-semibold text-white">
                        {b.name}
                        {!b.isOut ? '*' : ''}
                      </p>
                      <p className="text-[11px] text-slate-400">
                        {b.isOut ? b.dismissalText : 'not out'}
                      </p>
                    </td>
                    <td className="py-2 pr-2 text-right font-bold text-white tabular-nums">
                      {b.runs}
                    </td>
                    <td className="py-2 pr-2 text-right text-slate-300 tabular-nums">{b.balls}</td>
                    <td className="py-2 pr-2 text-right text-slate-300 tabular-nums">{b.fours}</td>
                    <td className="py-2 pr-2 text-right text-slate-300 tabular-nums">{b.sixes}</td>
                    <td className="py-2 text-right text-slate-300 tabular-nums">
                      {b.strikeRate.toFixed(1)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Full Bowling Scorecard */}
      <div className="kb-glass rounded-2xl border border-slate-800 p-4 sm:p-5">
        <h3 className="mb-2 text-xs font-bold uppercase tracking-wider text-slate-300">
          Bowling Scorecard — {inn.bowlingTeam}
        </h3>
        {bowlers.length === 0 ? (
          <p className="text-xs text-slate-400">No bowling entries yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-800 text-slate-400">
                  <th className="py-1.5 pr-2 font-medium">Bowler</th>
                  <th className="py-1.5 pr-2 text-right font-medium">O</th>
                  <th className="py-1.5 pr-2 text-right font-medium">R</th>
                  <th className="py-1.5 pr-2 text-right font-medium">W</th>
                  <th className="py-1.5 text-right font-medium">Econ</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {bowlers.map((bw) => (
                  <tr key={bw.name}>
                    <td className="py-2 pr-2 font-semibold text-white">{bw.name}</td>
                    <td className="py-2 pr-2 text-right text-slate-300 tabular-nums">{bw.overs}</td>
                    <td className="py-2 pr-2 text-right text-slate-300 tabular-nums">
                      {bw.runsConceded}
                    </td>
                    <td className="py-2 pr-2 text-right font-bold text-white tabular-nums">
                      {bw.wickets}
                    </td>
                    <td className="py-2 text-right text-slate-300 tabular-nums">
                      {bw.economy.toFixed(2)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Partnerships & Fall of Wickets */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <div className="kb-glass rounded-2xl border border-slate-800 p-4 sm:p-5">
          <h3 className="mb-2 text-xs font-bold uppercase tracking-wider text-slate-300">
            Partnerships
          </h3>
          {inn.partnerships.length === 0 ? (
            <p className="text-xs text-slate-400">No partnership data yet.</p>
          ) : (
            <ul className="space-y-2 text-xs">
              {inn.partnerships.map((p, idx) => (
                <li key={`${idx}-${p.batters.join('-')}`} className="rounded-lg bg-slate-950/70 p-2">
                  <div className="flex justify-between gap-2 font-medium text-slate-200">
                    <span className="truncate">
                      {p.batters[0]} &amp; {p.batters[1]}
                    </span>
                    <span className="shrink-0 font-bold text-emerald-300 tabular-nums">
                      {p.runs} ({p.balls}b)
                    </span>
                  </div>
                  <p className="mt-0.5 text-[11px] text-slate-400">
                    {p.brokenByWicket ? `Broken at wicket #${p.brokenByWicket}` : 'Active / Unbroken'}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="kb-glass rounded-2xl border border-slate-800 p-4 sm:p-5">
          <h3 className="mb-2 text-xs font-bold uppercase tracking-wider text-slate-300">
            Fall of Wickets
          </h3>
          {inn.fallOfWickets.length === 0 ? (
            <p className="text-xs text-slate-400">No wickets fallen in this innings.</p>
          ) : (
            <ul className="space-y-1.5 text-xs">
              {inn.fallOfWickets.map((f) => (
                <li
                  key={f.wicketNumber}
                  className="flex justify-between gap-2 rounded-lg bg-slate-950/70 px-2.5 py-1.5"
                >
                  <span className="text-slate-200">
                    <strong className="text-rose-300">
                      {f.wicketNumber}-{f.runs}
                    </strong>{' '}
                    {f.batter}
                  </span>
                  <span className="shrink-0 text-slate-400 tabular-nums">
                    ({f.overLabel ?? `Over ${f.over}`})
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </section>
  );
}
