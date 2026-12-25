import {
  computeBallOverLabels,
  formatBallOutcomeToken,
  type BallRecord,
  type MatchScoreboard,
} from '../lib/scoring';
import type { WsConnectionState } from '../lib/wsClient';
import { TeamCrest } from './SportBrand';

export interface LiveFlashMoment {
  seq: number;
  kind: 'four' | 'six' | 'wicket';
  text: string;
}

interface ScoreboardProps {
  scoreboard: MatchScoreboard;
  wsState: WsConnectionState;
  recentBalls?: BallRecord[];
  flashMoment?: LiveFlashMoment | null;
}

function getPhaseLabel(legalBalls: number, isComplete: boolean): string {
  if (isComplete) return 'Innings Complete';
  const currentOver = Math.floor(legalBalls / 6) + 1;
  if (currentOver <= 6) return 'Powerplay (Ov 1–6)';
  if (currentOver <= 15) return 'Middle Overs (Ov 7–15)';
  return 'Death Overs (Ov 16–20)';
}

export function Scoreboard({
  scoreboard,
  wsState,
  recentBalls = [],
  flashMoment = null,
}: ScoreboardProps) {
  const activeInn =
    scoreboard.currentInnings === 2 && scoreboard.innings2
      ? scoreboard.innings2
      : scoreboard.innings1;

  const strikerStat = activeInn.striker ? activeInn.batters[activeInn.striker] : undefined;
  const nonStrikerStat = activeInn.nonStriker
    ? activeInn.batters[activeInn.nonStriker]
    : undefined;
  const bowlerStat = activeInn.bowler ? activeInn.bowlers[activeInn.bowler] : undefined;
  const currentOver = activeInn.oversList[activeInn.oversList.length - 1];
  const recentLabels = computeBallOverLabels(recentBalls);
  const phaseLabel = getPhaseLabel(activeInn.legalBalls, activeInn.isComplete);

  return (
    <section
      aria-label="Live scoreboard"
      className="kb-hero-panel overflow-hidden rounded-2xl border border-slate-700/80 p-4 shadow-xl sm:p-5"
    >
      {/* Broadcast Top Strip */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 pb-3 text-xs">
        <div className="flex flex-wrap items-center gap-2 text-slate-300">
          <span className="rounded-md bg-slate-900/90 px-2 py-0.5 font-semibold text-slate-200">
            Cycle #{scoreboard.cycle} · Inn {scoreboard.currentInnings}/2
          </span>
          <span className="rounded-md border border-slate-700/70 bg-slate-900/60 px-2 py-0.5 text-[11px] font-medium text-slate-300">
            {phaseLabel}
          </span>
        </div>

        <span
          className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-bold tracking-wide ${
            wsState === 'connected'
              ? 'bg-emerald-500/15 text-emerald-300'
              : wsState === 'error'
                ? 'bg-rose-500/20 text-rose-300'
                : 'bg-amber-500/20 text-amber-300'
          }`}
        >
          <span
            aria-hidden="true"
            className={`h-2 w-2 rounded-full ${
              wsState === 'connected'
                ? 'bg-emerald-400 motion-safe:animate-pulse'
                : wsState === 'error'
                  ? 'bg-rose-400'
                  : 'motion-safe:animate-pulse bg-amber-400'
            }`}
          />
          {wsState === 'connected'
            ? 'LIVE'
            : wsState === 'reconnecting'
              ? 'Reconnecting...'
              : wsState === 'error'
                ? 'Connection error'
                : 'Connecting...'}
        </span>
      </div>

      {(wsState === 'reconnecting' || wsState === 'error') && (
        <div
          role="status"
          className="mt-3 rounded-xl border border-amber-500/40 bg-amber-950/40 px-3 py-2 text-xs text-amber-200"
        >
          Reconnecting to live feed... missed balls will replay automatically without gaps.
        </div>
      )}

      {flashMoment && (
        <div
          role="status"
          className={`kb-moment-banner mt-3 rounded-xl border px-3.5 py-2 text-xs font-extrabold tracking-wide motion-safe:animate-pulse ${
            flashMoment.kind === 'wicket'
              ? 'border-rose-500/50 bg-rose-950/60 text-rose-200'
              : 'border-emerald-500/50 bg-emerald-950/60 text-emerald-200'
          }`}
        >
          {flashMoment.text}
        </div>
      )}

      {/* Main Broadcast Score Line */}
      <div aria-live="polite" className="mt-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <TeamCrest teamName={activeInn.battingTeam} size="lg" />
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h2 className="truncate text-sm font-bold text-slate-100 sm:text-base">
                  {activeInn.battingTeam}
                </h2>
                <span className="text-[11px] font-semibold text-emerald-300">● BAT</span>
              </div>
              <p className="text-3xl font-black tracking-tight text-white tabular-nums sm:text-4xl">
                {activeInn.runs}/{activeInn.wickets}{' '}
                <span className="text-lg font-semibold text-slate-300 sm:text-xl">
                  ({activeInn.overs} ov)
                </span>
              </p>
            </div>
          </div>

          <div className="flex items-center gap-3 rounded-xl border border-slate-800/80 bg-slate-950/60 px-3.5 py-2 text-xs tabular-nums">
            <TeamCrest teamName={activeInn.bowlingTeam} size="sm" />
            <div>
              <p className="text-slate-300">
                CRR <strong className="ml-0.5 text-sm text-white">{activeInn.runRate.toFixed(2)}</strong>
              </p>
              {scoreboard.innings2 && scoreboard.target !== null ? (
                <p className="text-emerald-300">
                  Target <strong>{scoreboard.target}</strong>
                  {activeInn.requiredRunRate !== null && !scoreboard.matchComplete && (
                    <span> · RRR {activeInn.requiredRunRate.toFixed(2)}</span>
                  )}
                </p>
              ) : (
                <p className="text-[11px] text-slate-400">vs {activeInn.bowlingTeam}</p>
              )}
            </div>
          </div>
        </div>

        {/* Chase / 1st Innings Summary / Result Situation */}
        {scoreboard.currentInnings === 2 && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-800/80 bg-slate-950/55 px-3 py-2 text-xs">
            <span className="text-slate-400 tabular-nums">
              {scoreboard.innings1.battingTeam}:{' '}
              <strong className="text-slate-200">
                {scoreboard.innings1.runs}/{scoreboard.innings1.wickets} ({scoreboard.innings1.overs})
              </strong>
            </span>
            {!scoreboard.matchComplete &&
              activeInn.runsNeeded !== null &&
              activeInn.ballsRemaining !== null && (
                <span className="font-semibold text-emerald-300 tabular-nums">
                  Need {activeInn.runsNeeded} runs off {activeInn.ballsRemaining} balls
                </span>
              )}
          </div>
        )}

        {scoreboard.matchComplete && scoreboard.resultText && (
          <p className="rounded-xl border border-emerald-500/35 bg-emerald-500/15 px-3.5 py-2 text-xs font-bold text-emerald-300">
            {scoreboard.resultText}
          </p>
        )}
      </div>

      {/* Batters & Current Bowler Broadcast Cards */}
      <div className="mt-4 grid grid-cols-1 gap-3 border-t border-slate-800/80 pt-3.5 text-xs sm:grid-cols-2">
        <div className="space-y-1.5 rounded-xl border border-slate-800/80 bg-slate-950/65 p-3">
          <p className="text-[11px] font-bold uppercase tracking-wider text-slate-400">
            On Crease
          </p>
          {activeInn.striker ? (
            <>
              <div className="flex items-center justify-between gap-2 text-slate-100">
                <span className="flex min-w-0 items-center gap-1.5 font-bold">
                  <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-400" />
                  <span className="truncate">{activeInn.striker}*</span>
                </span>
                <span className="shrink-0 tabular-nums">
                  <strong className="text-white">{strikerStat?.runs ?? 0}</strong> ({strikerStat?.balls ?? 0})
                  <span className="ml-1.5 text-[11px] text-slate-400">
                    SR {(strikerStat?.strikeRate ?? 0).toFixed(0)}
                  </span>
                </span>
              </div>
              <div className="flex items-center justify-between gap-2 text-slate-300">
                <span className="truncate pl-3">{activeInn.nonStriker}</span>
                <span className="shrink-0 tabular-nums">
                  <strong>{nonStrikerStat?.runs ?? 0}</strong> ({nonStrikerStat?.balls ?? 0})
                  <span className="ml-1.5 text-[11px] text-slate-400">
                    SR {(nonStrikerStat?.strikeRate ?? 0).toFixed(0)}
                  </span>
                </span>
              </div>
            </>
          ) : (
            <p className="text-slate-400">Waiting for first delivery...</p>
          )}
        </div>

        <div className="space-y-1.5 rounded-xl border border-slate-800/80 bg-slate-950/65 p-3">
          <p className="text-[11px] font-bold uppercase tracking-wider text-slate-400">
            Current Bowler{currentOver ? ` · Over ${currentOver.over}` : ''}
          </p>
          {activeInn.bowler ? (
            <>
              <div className="flex items-center justify-between gap-2 text-slate-100">
                <span className="truncate font-bold">{activeInn.bowler}</span>
                <span className="shrink-0 tabular-nums">
                  <strong className="text-white">
                    {bowlerStat?.wickets ?? 0}-{bowlerStat?.runsConceded ?? 0}
                  </strong>{' '}
                  ({bowlerStat?.overs ?? '0.0'}) · Econ {(bowlerStat?.economy ?? 0).toFixed(1)}
                </span>
              </div>
              <div className="flex flex-wrap gap-1 pt-0.5">
                {(currentOver?.outcomes ?? []).map((tok, idx) => (
                  <span
                    key={`${currentOver?.over}-${idx}`}
                    className={`rounded-md px-1.5 py-0.5 text-[11px] font-bold tabular-nums ${
                      tok.startsWith('W') && !tok.includes('Wd')
                        ? 'bg-rose-500/25 text-rose-200'
                        : tok === '4' || tok === '6'
                          ? 'bg-emerald-500/25 text-emerald-200'
                          : 'bg-slate-800 text-slate-200'
                    }`}
                  >
                    {tok}
                  </span>
                ))}
              </div>
            </>
          ) : (
            <p className="text-slate-400">No balls bowled yet</p>
          )}
        </div>
      </div>

      {/* Last 6 Deliveries Strip */}
      {recentBalls.length > 0 && (
        <div className="mt-3 flex flex-wrap items-center gap-1.5 border-t border-slate-800/80 pt-3 text-[11px]">
          <span className="mr-1 font-bold uppercase tracking-wider text-slate-400">Recent:</span>
          {recentBalls.slice(-6).map((ball) => {
            const tok = formatBallOutcomeToken(ball);
            return (
              <span
                key={`last6-${ball.seq}`}
                title={`Inn ${ball.innings} · ${recentLabels[ball.seq]}`}
                className={`inline-flex min-w-6 items-center justify-center rounded-md border px-1.5 py-0.5 font-bold tabular-nums ${
                  ball.isWicket
                    ? 'border-rose-500/40 bg-rose-500/25 text-rose-200'
                    : ball.runsOffBat === 4 || ball.runsOffBat === 6
                      ? 'border-emerald-500/40 bg-emerald-500/25 text-emerald-200'
                      : 'border-slate-700 bg-slate-800 text-slate-200'
                }`}
              >
                {tok}
              </span>
            );
          })}
        </div>
      )}
    </section>
  );
}
