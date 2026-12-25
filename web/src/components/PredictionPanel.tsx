import { useState } from 'react';
import { api, ApiError, type AuthUser, type LeaderboardEntry, type PredictionRecord } from '../lib/api';
import type { OpenPredictionWindow, PredictionBucket } from '../lib/scoring';
import { IconBolt, IconTrophy } from './SportBrand';

interface PredictionPanelProps {
  matchId: string;
  user: AuthUser | null;
  openPrediction: OpenPredictionWindow;
  legalBallsInActiveOver?: number;
  completedOversCount?: number;
  predictions: PredictionRecord[];
  leaderboardTop?: LeaderboardEntry[];
  loading: boolean;
  onPredicted: () => void;
  onOpenLeaderboard?: () => void;
  onRequireLogin: () => void;
}

const BUCKETS: Array<{ value: PredictionBucket; label: string; hint: string; bar: string }> = [
  { value: '0-5', label: '0–5 runs', hint: 'Tight bowling spell', bar: 'w-1/3 bg-sky-400' },
  { value: '6-10', label: '6–10 runs', hint: 'Balanced over', bar: 'w-2/3 bg-emerald-400' },
  { value: '11+', label: '11+ runs', hint: 'Boundary surge', bar: 'w-full bg-amber-400' },
];

export function PredictionPanel({
  matchId,
  user,
  openPrediction,
  legalBallsInActiveOver = 0,
  completedOversCount = 0,
  predictions,
  leaderboardTop = [],
  loading,
  onPredicted,
  onOpenLeaderboard,
  onRequireLogin,
}: PredictionPanelProps) {
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  const existingForOpen = predictions.find(
    (p) => p.innings === openPrediction.innings && p.over === openPrediction.over,
  );

  const ballsUntilNextOverLocks =
    completedOversCount === 0 && legalBallsInActiveOver === 0
      ? 0
      : Math.max(1, 6 - (legalBallsInActiveOver % 6));

  async function submitBucket(bucket: PredictionBucket) {
    if (!openPrediction.isOpen) return;
    setError(null);
    setSuccess(null);
    setSubmitting(true);
    try {
      await api.placePrediction(matchId, {
        innings: openPrediction.innings,
        over: openPrediction.over,
        bucket,
      });
      setSuccess(
        `Locked in "${bucket}" for Innings ${openPrediction.innings}, Over ${openPrediction.over}.`,
      );
      onPredicted();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to submit prediction');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
      <section
        aria-label="Over predictions"
        className="kb-glass space-y-4 rounded-2xl border border-slate-800 p-4 sm:p-5 lg:col-span-8"
      >
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <span className="rounded-xl bg-emerald-500/15 p-2 text-emerald-300">
              <IconBolt className="h-4 w-4" />
            </span>
            <div>
              <h2 className="text-sm font-bold text-white">Predict Next Over Runs</h2>
              {openPrediction.isOpen ? (
                <p className="mt-0.5 text-xs text-emerald-300">
                  Open now: <strong>Innings {openPrediction.innings} · Over {openPrediction.over}</strong>
                </p>
              ) : (
                <p className="mt-0.5 text-xs text-amber-300">
                  Cycle finished — next over opens when the new match cycle starts.
                </p>
              )}
            </div>
          </div>
          <span className="rounded-lg border border-slate-700/80 bg-slate-950/70 px-2.5 py-1 text-[11px] font-semibold text-slate-300">
            10 pts exact · 3 pts adjacent
          </span>
        </div>

        {/* Over-start Lock Status Strip */}
        {openPrediction.isOpen && (
          <div className="space-y-1.5 rounded-xl border border-slate-800 bg-slate-950/70 px-3.5 py-2.5 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-slate-300">
                Locks automatically when{' '}
                <strong className="text-white">Over {openPrediction.over}&apos;s 1st delivery</strong>{' '}
                is bowled.
              </span>
              {ballsUntilNextOverLocks > 0 && (
                <span className="rounded-md bg-amber-500/15 px-2 py-0.5 text-[11px] font-bold text-amber-300 tabular-nums">
                  ~{ballsUntilNextOverLocks} ball{ballsUntilNextOverLocks === 1 ? '' : 's'} to lock
                </span>
              )}
            </div>
            <div className="h-1.5 overflow-hidden rounded-full bg-slate-800">
              <div
                className="h-full rounded-full bg-emerald-400 transition-all"
                style={{ width: `${Math.min(100, Math.round(((legalBallsInActiveOver % 6) / 6) * 100))}%` }}
              />
            </div>
          </div>
        )}

        {!user ? (
          <div className="rounded-xl border border-slate-800 bg-slate-950/80 p-5 text-center text-xs text-slate-300">
            <p>Sign in to place over predictions and climb the live leaderboard.</p>
            <button
              type="button"
              onClick={onRequireLogin}
              className="mt-3 rounded-xl bg-emerald-500 px-4 py-2 font-bold text-slate-950 transition hover:bg-emerald-400"
            >
              Sign in to predict
            </button>
          </div>
        ) : loading ? (
          <div className="h-24 animate-pulse rounded-xl bg-slate-800/60" />
        ) : existingForOpen ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-500/45 bg-emerald-950/35 px-4 py-3 text-xs text-emerald-200">
            <div>
              <p className="text-[11px] font-bold uppercase tracking-wider text-emerald-300">
                Prediction Submitted &amp; Locked
              </p>
              <p className="mt-0.5">
                Inn {existingForOpen.innings} · Over {existingForOpen.over} →{' '}
                <strong className="text-white">{existingForOpen.bucket} runs</strong>
              </p>
            </div>
            <span className="rounded-lg bg-emerald-500/20 px-2.5 py-1 font-bold text-emerald-200 tabular-nums">
              {existingForOpen.points !== null
                ? `+${existingForOpen.points} pts`
                : 'Awaiting over result'}
            </span>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
            {BUCKETS.map((b) => (
              <button
                key={b.value}
                type="button"
                disabled={!openPrediction.isOpen || submitting}
                onClick={() => void submitBucket(b.value)}
                className="flex flex-col items-start gap-2 rounded-xl border border-slate-700/80 bg-slate-950/80 p-3.5 text-left transition hover:border-emerald-400 hover:bg-slate-900 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <div className="flex w-full items-center justify-between">
                  <span className="text-base font-extrabold text-white">{b.label}</span>
                  <span className="rounded-md bg-slate-800 px-1.5 py-0.5 text-[10px] font-bold text-emerald-300">
                    PICK
                  </span>
                </div>
                <span className="text-xs text-slate-400">{b.hint}</span>
                <div className="h-1 w-full overflow-hidden rounded-full bg-slate-800">
                  <div className={`h-full rounded-full ${b.bar}`} />
                </div>
              </button>
            ))}
          </div>
        )}

        {error && (
          <p
            role="alert"
            className="rounded-xl border border-rose-500/40 bg-rose-950/50 px-3.5 py-2.5 text-xs text-rose-200"
          >
            {error}
          </p>
        )}
        {success && (
          <p
            role="status"
            className="rounded-xl border border-emerald-500/40 bg-emerald-950/40 px-3.5 py-2.5 text-xs text-emerald-200"
          >
            {success}
          </p>
        )}

        {user && (
          <div className="border-t border-slate-800 pt-3.5">
            <h3 className="text-xs font-bold uppercase tracking-wider text-slate-400">
              Your Predictions This Cycle ({predictions.length})
            </h3>
            {predictions.length === 0 ? (
              <p className="mt-2 text-xs text-slate-400">No predictions placed yet this cycle.</p>
            ) : (
              <ul className="mt-2.5 space-y-1.5">
                {predictions.map((p) => (
                  <li
                    key={p.id}
                    className="flex items-center justify-between rounded-xl border border-slate-800/80 bg-slate-950/75 px-3.5 py-2 text-xs"
                  >
                    <span className="text-slate-200">
                      Inn {p.innings} · Over {p.over} →{' '}
                      <strong className="text-white">{p.bucket}</strong>
                    </span>
                    <span
                      className={`font-bold tabular-nums ${
                        p.points === 10
                          ? 'text-emerald-300'
                          : p.points === 3
                            ? 'text-amber-300'
                            : p.points === 0
                              ? 'text-slate-400'
                              : 'text-sky-300'
                      }`}
                    >
                      {p.points !== null ? `+${p.points} pts` : 'Pending'}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </section>

      {/* Live Standings Snapshot Side Card */}
      <aside className="kb-glass space-y-3 rounded-2xl border border-slate-800 p-4 lg:col-span-4">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <IconTrophy className="h-4 w-4 text-amber-400" />
            <h3 className="text-sm font-bold text-white">Top Predictors</h3>
          </div>
          {onOpenLeaderboard && (
            <button
              type="button"
              onClick={onOpenLeaderboard}
              className="text-xs font-semibold text-emerald-300 hover:underline"
            >
              Full Board →
            </button>
          )}
        </div>

        {leaderboardTop.length === 0 ? (
          <p className="rounded-xl bg-slate-950/70 p-4 text-center text-xs text-slate-400">
            Leaderboard fills as overs complete.
          </p>
        ) : (
          <ul className="space-y-2 text-xs">
            {leaderboardTop.map((entry) => (
              <li
                key={entry.userId}
                className="flex items-center justify-between rounded-xl border border-slate-800/80 bg-slate-950/75 px-3 py-2"
              >
                <span className="truncate font-semibold text-slate-200">
                  #{entry.rank} {entry.name}
                </span>
                <span className="shrink-0 font-bold text-emerald-300 tabular-nums">
                  {entry.totalPoints} pts
                </span>
              </li>
            ))}
          </ul>
        )}
      </aside>
    </div>
  );
}
