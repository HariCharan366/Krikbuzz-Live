import { formatBallOutcomeToken, type BallRecord } from '../lib/scoring';

interface BallFeedProps {
  balls: BallRecord[];
}

export function BallFeed({ balls }: BallFeedProps) {
  const ordered = [...balls].sort((a, b) => b.seq - a.seq);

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
                    Inn {ball.innings} · Over {ball.over}.{ball.deliveryInOver}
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
              </div>
            </div>
          </li>
        );
      })}
    </ul>
  );
}
