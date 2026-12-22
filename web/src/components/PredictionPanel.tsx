import { useState } from 'react';
import { api, ApiError, type AuthUser, type PredictionRecord } from '../lib/api';
import type { OpenPredictionWindow, PredictionBucket } from '../lib/scoring';

interface PredictionPanelProps {
  matchId: string;
  user: AuthUser | null;
  openPrediction: OpenPredictionWindow;
  predictions: PredictionRecord[];
  loading: boolean;
  onPredicted: () => void;
  onRequireLogin: () => void;
}

const BUCKETS: Array<{ value: PredictionBucket; label: string; hint: string }> = [
  { value: '0-5', label: '0–5 runs', hint: 'Tight over' },
  { value: '6-10', label: '6–10 runs', hint: 'Balanced' },
  { value: '11+', label: '11+ runs', hint: 'Big over' },
];

export function PredictionPanel({
  matchId,
  user,
  openPrediction,
  predictions,
  loading,
  onPredicted,
  onRequireLogin,
}: PredictionPanelProps) {
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  const existingForOpen = predictions.find(
    (p) => p.innings === openPrediction.innings && p.over === openPrediction.over,
  );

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
    <section
      aria-label="Over predictions"
      className="space-y-4 rounded-xl border border-slate-800 bg-slate-900/90 p-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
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
        <span className="rounded-md bg-slate-800 px-2 py-1 text-[11px] font-medium text-slate-300">
          10 pts exact · 3 pts adjacent
        </span>
      </div>

      {openPrediction.isOpen && (
        <p className="rounded-lg border border-slate-800 bg-slate-950/70 px-3 py-2 text-xs text-slate-400">
          Locks automatically the moment the <strong>1st delivery of Over {openPrediction.over}</strong>{' '}
          is bowled.
        </p>
      )}

      {!user ? (
        <div className="rounded-lg border border-slate-800 bg-slate-950 p-4 text-center text-xs text-slate-300">
          <p>Sign in to place over predictions and climb the live leaderboard.</p>
          <button
            type="button"
            onClick={onRequireLogin}
            className="mt-2 rounded-lg bg-emerald-500 px-3 py-1.5 font-semibold text-slate-950 hover:bg-emerald-400"
          >
            Sign in to predict
          </button>
        </div>
      ) : loading ? (
        <div className="h-16 animate-pulse rounded-lg bg-slate-800/60" />
      ) : existingForOpen ? (
        <div className="rounded-lg border border-emerald-500/40 bg-emerald-950/30 px-3 py-2.5 text-xs text-emerald-200">
          Your prediction for Innings {existingForOpen.innings}, Over {existingForOpen.over}:{' '}
          <strong className="text-white">{existingForOpen.bucket} runs</strong>
          {existingForOpen.points !== null
            ? ` · Settled: +${existingForOpen.points} pts`
            : ' · Waiting for over to finish'}
        </div>
      ) : (
        <div className="grid grid-cols-3 gap-2">
          {BUCKETS.map((b) => (
            <button
              key={b.value}
              type="button"
              disabled={!openPrediction.isOpen || submitting}
              onClick={() => void submitBucket(b.value)}
              className="flex flex-col items-center rounded-xl border border-slate-700 bg-slate-950 px-2 py-3 text-center transition hover:border-emerald-400 hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <span className="text-sm font-bold text-white">{b.label}</span>
              <span className="mt-0.5 text-[11px] text-slate-400">{b.hint}</span>
            </button>
          ))}
        </div>
      )}

      {error && (
        <p role="alert" className="rounded-lg border border-rose-500/40 bg-rose-950/50 px-3 py-2 text-xs text-rose-200">
          {error}
        </p>
      )}
      {success && (
        <p role="status" className="rounded-lg border border-emerald-500/40 bg-emerald-950/40 px-3 py-2 text-xs text-emerald-200">
          {success}
        </p>
      )}

      {user && (
        <div className="border-t border-slate-800 pt-3">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
            Your Predictions This Cycle
          </h3>
          {predictions.length === 0 ? (
            <p className="mt-2 text-xs text-slate-500">No predictions placed yet this cycle.</p>
          ) : (
            <ul className="mt-2 space-y-1.5">
              {predictions.map((p) => (
                <li
                  key={p.id}
                  className="flex items-center justify-between rounded-lg bg-slate-950/70 px-3 py-2 text-xs"
                >
                  <span className="text-slate-200">
                    Inn {p.innings} · Over {p.over} → <strong>{p.bucket}</strong>
                  </span>
                  <span
                    className={`font-semibold tabular-nums ${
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
  );
}
