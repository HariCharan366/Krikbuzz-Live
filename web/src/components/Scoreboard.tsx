import {
  computeBallOverLabels,
  formatBallOutcomeToken,
  type BallRecord,
  type MatchScoreboard,
} from '../lib/scoring';
import type { WsConnectionState } from '../lib/wsClient';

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

  return (
    <section
      aria-label="Live scoreboard"
      className="rounded-xl border border-slate-800 bg-slate-900/95 p-4 shadow-lg"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-400">
        <span>
          Cycle #{scoreboard.cycle} · Innings {scoreboard.currentInnings}
        </span>
        <span
          className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 font-medium ${
            wsState === 'connected'
              ? 'bg-emerald-500/15 text-emerald-300'
              : wsState === 'error'
                ? 'bg-rose-500/20 text-rose-300'
                : 'bg-amber-500/20 text-amber-300'
          }`}
        >
          <span
            aria-hidden="true"
            className={`h-1.5 w-1.5 rounded-full ${
              wsState === 'connected'
                ? 'bg-emerald-400'
                : wsState === 'error'
                  ? 'bg-rose-400'
                  : 'animate-pulse bg-amber-400'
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
          className="mt-2 rounded-lg border border-amber-500/40 bg-amber-950/40 px-3 py-1.5 text-xs text-amber-200"
        >
          Reconnecting to live feed... missed balls will replay automatically without gaps.
        </div>
      )}

      {flashMoment && (
        <div
          role="status"
          className={`kb-moment-banner mt-2 rounded-lg border px-3 py-1.5 text-xs font-bold motion-safe:animate-pulse ${
            flashMoment.kind === 'wicket'
              ? 'border-rose-500/50 bg-rose-950/60 text-rose-200'
              : 'border-emerald-500/50 bg-emerald-950/60 text-emerald-200'
          }`}
        >
          {flashMoment.text}
        </div>
      )}

      <div aria-live="polite" className="mt-3 space-y-2">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <div className="min-w-0">
            <h2 className="truncate text-sm font-semibold text-slate-200">
              {activeInn.battingTeam}
            </h2>
            <p className="text-3xl font-extrabold tracking-tight text-white tabular-nums">
              {activeInn.runs}/{activeInn.wickets}{' '}
              <span className="text-lg font-semibold text-slate-300">({activeInn.overs})</span>
            </p>
          </div>

          <div className="text-right text-xs text-slate-300 tabular-nums">
            <p>
              CRR <strong className="text-white">{activeInn.runRate.toFixed(2)}</strong>
            </p>
            {scoreboard.innings2 && scoreboard.target !== null && (
              <p className="text-emerald-300">
                Target <strong>{scoreboard.target}</strong>
                {activeInn.requiredRunRate !== null && !scoreboard.matchComplete && (
                  <span> · RRR {activeInn.requiredRunRate.toFixed(2)}</span>
                )}
              </p>
            )}
          </div>
        </div>

        {scoreboard.currentInnings === 2 && (
          <p className="text-xs text-slate-400">
            {scoreboard.innings1.battingTeam}: {scoreboard.innings1.runs}/
            {scoreboard.innings1.wickets} ({scoreboard.innings1.overs})
            {!scoreboard.matchComplete &&
              activeInn.runsNeeded !== null &&
              activeInn.ballsRemaining !== null && (
                <span className="text-slate-200">
                  {' '}
                  · Need {activeInn.runsNeeded} off {activeInn.ballsRemaining} balls
                </span>
              )}
          </p>
        )}

        {scoreboard.matchComplete && scoreboard.resultText && (
          <p className="rounded-lg bg-emerald-500/15 px-3 py-1.5 text-xs font-semibold text-emerald-300">
            {scoreboard.resultText}
          </p>
        )}
      </div>

      <div className="mt-4 grid grid-cols-1 gap-2 border-t border-slate-800 pt-3 text-xs sm:grid-cols-2">
        <div className="space-y-1 rounded-lg bg-slate-950/70 p-2.5">
          <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
            Batters
          </p>
          {activeInn.striker ? (
            <>
              <div className="flex justify-between text-slate-100">
                <span className="truncate font-semibold">{activeInn.striker}*</span>
                <span className="tabular-nums">
                  {strikerStat?.runs ?? 0} ({strikerStat?.balls ?? 0})
                </span>
              </div>
              <div className="flex justify-between text-slate-300">
                <span className="truncate">{activeInn.nonStriker}</span>
                <span className="tabular-nums">
                  {nonStrikerStat?.runs ?? 0} ({nonStrikerStat?.balls ?? 0})
                </span>
              </div>
            </>
          ) : (
            <p className="text-slate-400">Waiting for first delivery...</p>
          )}
        </div>

        <div className="space-y-1 rounded-lg bg-slate-950/70 p-2.5">
          <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
            Bowler &amp; This Over{currentOver ? ` (Over ${currentOver.over})` : ''}
          </p>
          {activeInn.bowler ? (
            <>
              <div className="flex justify-between text-slate-100">
                <span className="truncate font-semibold">{activeInn.bowler}</span>
                <span className="tabular-nums">
                  {bowlerStat?.wickets ?? 0}-{bowlerStat?.runsConceded ?? 0} ({bowlerStat?.overs ?? '0.0'})
                </span>
              </div>
              <div className="flex flex-wrap gap-1 pt-0.5">
                {(currentOver?.outcomes ?? []).map((tok, idx) => (
                  <span
                    key={`${currentOver?.over}-${idx}`}
                    className={`rounded px-1.5 py-0.5 text-[11px] font-bold ${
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

      {recentBalls.length > 0 && (
        <div className="mt-3 flex flex-wrap items-center gap-1.5 border-t border-slate-800 pt-2.5 text-[11px]">
          <span className="font-semibold uppercase tracking-wider text-slate-400">Last 6:</span>
          {recentBalls.slice(-6).map((ball) => {
            const tok = formatBallOutcomeToken(ball);
            return (
              <span
                key={`last6-${ball.seq}`}
                title={`Inn ${ball.innings} · ${recentLabels[ball.seq]}`}
                className={`rounded-md px-1.5 py-0.5 font-bold tabular-nums ${
                  ball.isWicket
                    ? 'bg-rose-500/25 text-rose-200'
                    : ball.runsOffBat === 4 || ball.runsOffBat === 6
                      ? 'bg-emerald-500/25 text-emerald-200'
                      : 'bg-slate-800 text-slate-200'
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
