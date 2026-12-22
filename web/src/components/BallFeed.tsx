import type { ReactionCounts, ReactionKey } from '../lib/api';
import { computeBallOverLabels, formatBallOutcomeToken, type BallRecord } from '../lib/scoring';

interface BallFeedProps {
  balls: BallRecord[];
  reactions?: Record<string, ReactionCounts>;
  canReact?: boolean;
  onReact?: (seq: number, emoji: ReactionKey) => void;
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
}: BallFeedProps) {
  const ordered = [...balls].sort((a, b) => b.seq - a.seq);
  const ballLabels = computeBallOverLabels(ordered);

  if (ordered.length === 0) {
    return (
      <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-6 text-center text-sm text-slate-400">
        Waiting for the opening delivery of this match cycle...
      </div>
    );
  }

  return (
    <ul aria-label="Ball by ball feed" className="space-y-2">
      {ordered.map((ball) => {
        const token = formatBallOutcomeToken(ball);
        const badgeStyle = ball.isWicket
          ? 'bg-rose-500/25 text-rose-200 border-rose-500/40'
          : ball.runsOffBat === 4 || ball.runsOffBat === 6
            ? 'bg-emerald-500/25 text-emerald-200 border-emerald-500/40'
            : 'bg-slate-800 text-slate-200 border-slate-700';

        const ballReactions = reactions[String(ball.seq)];

        return (
          <li
            key={ball.seq}
            className="rounded-xl border border-slate-800 bg-slate-900/80 p-3 text-sm"
          >
            <div className="flex items-start gap-3">
              <span
                className={`inline-flex min-w-10 shrink-0 items-center justify-center rounded-lg border px-2 py-1 text-xs font-bold ${badgeStyle}`}
              >
                {token}
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center justify-between gap-1 text-xs text-slate-400">
                  <span className="font-semibold text-slate-200">
                    Inn {ball.innings} · {ballLabels[ball.seq]}
                  </span>
                  <span className="tabular-nums">seq #{ball.seq}</span>
                </div>
                <p className="mt-0.5 text-slate-200">
                  {ball.bowler} to {ball.striker}
                  {ball.isWicket ? ` — OUT (${ball.wicketKind ?? 'out'})` : ''}
                </p>
                {ball.commentary && (
                  <p className="mt-1 text-xs text-emerald-200/90">{ball.commentary}</p>
                )}

                {onReact && (
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {REACTION_BUTTONS.map((btn) => {
                      const count = ballReactions?.[btn.key] ?? 0;
                      return (
                        <button
                          key={btn.key}
                          type="button"
                          onClick={() => onReact(ball.seq, btn.key)}
                          aria-label={`${btn.label} reaction on ball seq ${ball.seq}${canReact ? '' : ' (sign in required)'}`}
                          className="inline-flex items-center gap-1 rounded-full border border-slate-700 bg-slate-950 px-2 py-0.5 text-[11px] text-slate-300 hover:border-emerald-400 hover:text-white"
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
  );
}
