import type { ReactionCounts, ReactionKey } from '../lib/api';
import { computeBallOverLabels, formatBallOutcomeToken, type BallRecord } from '../lib/scoring';
import { IconSparkles } from './SportBrand';

interface BallFeedProps {
  balls: BallRecord[];
  reactions?: Record<string, ReactionCounts>;
  canReact?: boolean;
  onReact?: (seq: number, emoji: ReactionKey) => void;
  compact?: boolean;
}

const REACTION_BUTTONS: Array<{ key: ReactionKey; symbol: string; label: string }> = [
  { key: 'fire', symbol: '🔥', label: 'Fire' },
  { key: 'clap', symbol: '👏', label: 'Applause' },
  { key: 'shock', symbol: '😱', label: 'Shocked' },
  { key: 'six', symbol: '🏏', label: 'Shot' },
];

export function BallFeed({
  balls,
  reactions = {},
  canReact = false,
  onReact,
  compact = false,
}: BallFeedProps) {
  const ordered = [...balls].sort((a, b) => b.seq - a.seq);
  const ballLabels = computeBallOverLabels(ordered);

  if (ordered.length === 0) {
    return (
      <div className="kb-glass rounded-2xl border border-slate-800 p-6 text-center text-sm text-slate-400">
        Waiting for the opening delivery of this match cycle...
      </div>
    );
  }

  return (
    <div
      className={
        compact
          ? 'space-y-2.5'
          : 'kb-glass kb-scroll max-h-[34rem] overflow-y-auto rounded-2xl border border-slate-800 p-3 sm:p-4'
      }
    >
      <ul
        aria-label="Ball by ball feed"
        className={compact ? 'space-y-2.5' : 'relative space-y-3 border-l-2 border-slate-800 pl-4'}
      >
        {ordered.map((ball) => {
          const token = formatBallOutcomeToken(ball);
          const isExtra = ball.extrasType !== 'none';
          const isSix = ball.runsOffBat === 6;
          const isFour = ball.runsOffBat === 4;

          const badgeStyle = ball.isWicket
            ? 'border-rose-500/50 bg-rose-500/25 text-rose-200'
            : isSix
              ? 'border-emerald-400/60 bg-emerald-500/30 text-emerald-100'
              : isFour
                ? 'border-emerald-500/45 bg-emerald-500/20 text-emerald-200'
                : isExtra
                  ? 'border-amber-500/45 bg-amber-500/15 text-amber-200'
                  : 'border-slate-700 bg-slate-800/90 text-slate-200';

          const cardBorder = ball.isWicket
            ? 'border-rose-500/35 bg-rose-950/15'
            : isSix || isFour
              ? 'border-emerald-500/30 bg-emerald-950/10'
              : 'border-slate-800/90 bg-slate-950/55';

          const ballReactions = reactions[String(ball.seq)];

          return (
            <li
              key={ball.seq}
              className={`relative rounded-xl border p-3 text-sm transition ${cardBorder}`}
            >
              {!compact && (
                <span
                  aria-hidden="true"
                  className={`absolute -left-[22px] top-4 h-2.5 w-2.5 rounded-full border-2 border-[#060b16] ${
                    ball.isWicket
                      ? 'bg-rose-400'
                      : isSix || isFour
                        ? 'bg-emerald-400'
                        : isExtra
                          ? 'bg-amber-400'
                          : 'bg-slate-500'
                  }`}
                />
              )}

              <div className="flex items-start gap-3">
                <span
                  className={`inline-flex min-w-10 shrink-0 items-center justify-center rounded-xl border px-2 py-1.5 text-xs font-extrabold tabular-nums ${badgeStyle}`}
                >
                  {token}
                </span>

                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center justify-between gap-1.5 text-xs">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="rounded-md bg-slate-900 px-2 py-0.5 font-bold text-slate-200 tabular-nums">
                        Inn {ball.innings} · {ballLabels[ball.seq]}
                      </span>
                      {ball.isWicket && (
                        <span className="rounded-md bg-rose-500/20 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-rose-300">
                          Wicket
                        </span>
                      )}
                      {isSix && (
                        <span className="rounded-md bg-emerald-500/20 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-emerald-300">
                          Maximum 6
                        </span>
                      )}
                      {isFour && !isSix && (
                        <span className="rounded-md bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-emerald-300">
                          Boundary 4
                        </span>
                      )}
                      {isExtra && !ball.isWicket && (
                        <span className="rounded-md bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-amber-300">
                          {ball.extrasType}
                        </span>
                      )}
                    </div>
                    <span className="font-mono text-[11px] text-slate-400 tabular-nums">
                      #{ball.seq}
                    </span>
                  </div>

                  <p className="mt-1.5 font-medium text-slate-100">
                    {ball.bowler} to {ball.striker}
                    {ball.isWicket ? ` — OUT (${ball.wicketKind ?? 'out'})` : ''}
                  </p>

                  {ball.commentary && (
                    <div className="mt-2 flex items-start gap-1.5 rounded-lg border border-slate-800/80 bg-slate-900/75 px-2.5 py-1.5 text-xs">
                      <IconSparkles className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-400" />
                      <p className="leading-relaxed text-emerald-200/95">{ball.commentary}</p>
                    </div>
                  )}

                  {onReact && (
                    <div className="mt-2.5 flex flex-wrap gap-1.5">
                      {REACTION_BUTTONS.map((btn) => {
                        const count = ballReactions?.[btn.key] ?? 0;
                        return (
                          <button
                            key={btn.key}
                            type="button"
                            onClick={() => onReact(ball.seq, btn.key)}
                            aria-label={`${btn.label} reaction on ball seq ${ball.seq}${canReact ? '' : ' (sign in required)'}`}
                            className="inline-flex items-center gap-1 rounded-full border border-slate-700/80 bg-slate-900 px-2.5 py-0.5 text-[11px] font-medium text-slate-300 transition hover:border-emerald-400 hover:text-white"
                          >
                            <span aria-hidden="true">{btn.symbol}</span>
                            {count > 0 && <span className="tabular-nums">{count}</span>}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
