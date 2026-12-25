import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, ApiError, type AuthUser, type ChatMessageRecord } from '../lib/api';
import { IconChat } from './SportBrand';

interface ChatPanelProps {
  matchId: string;
  user: AuthUser | null;
  messages: ChatMessageRecord[];
  loading: boolean;
  error: string | null;
  onSent: (msg: ChatMessageRecord) => void;
  onRequireLogin: () => void;
}

const AVATAR_TONES = [
  'bg-emerald-500/20 text-emerald-200 border-emerald-500/40',
  'bg-sky-500/20 text-sky-200 border-sky-500/40',
  'bg-amber-500/20 text-amber-200 border-amber-500/40',
  'bg-rose-500/20 text-rose-200 border-rose-500/40',
];

function getAvatarTone(userId: number): string {
  return AVATAR_TONES[Math.abs(userId) % AVATAR_TONES.length];
}

function getInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  return name.slice(0, 2).toUpperCase() || 'FN';
}

function formatMessageTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export function ChatPanel({
  matchId,
  user,
  messages,
  loading,
  error,
  onSent,
  onRequireLogin,
}: ChatPanelProps) {
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [canRetry, setCanRetry] = useState(false);
  const [retrySecondsLeft, setRetrySecondsLeft] = useState(0);
  const inFlightRef = useRef(false);

  useEffect(() => {
    if (retrySecondsLeft <= 0) return;
    const timer = window.setInterval(() => {
      setRetrySecondsLeft((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [retrySecondsLeft]);

  useEffect(() => {
    setSendError(null);
    setCanRetry(false);
    setRetrySecondsLeft(0);
  }, [matchId]);

  async function submitMessage(rawText: string) {
    const trimmed = rawText.trim();
    if (!trimmed || inFlightRef.current) return;

    inFlightRef.current = true;
    setSendError(null);
    setCanRetry(false);
    setSending(true);
    try {
      const res = await api.sendChat(matchId, trimmed);
      setText('');
      setRetrySecondsLeft(0);
      onSent(res.message);
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.status === 503) {
          const waitSec = err.retryAfterSeconds ?? 5;
          setRetrySecondsLeft(waitSec);
          setCanRetry(true);
          setSendError(
            `Chat moderation service is temporarily unavailable. Your message is saved — retry in ${waitSec}s.`,
          );
        } else if (err.status === 429) {
          const waitSec = err.retryAfterSeconds ?? 5;
          setRetrySecondsLeft(waitSec);
          setCanRetry(true);
          setSendError(
            `Rate limit reached (max 5 messages per 10 seconds). Please wait ${waitSec}s before retrying.`,
          );
        } else {
          setSendError(err.message);
        }
      } else {
        setCanRetry(true);
        setSendError('Network error while sending message. Your text was kept so you can retry.');
      }
    } finally {
      inFlightRef.current = false;
      setSending(false);
    }
  }

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    void submitMessage(text);
  }

  return (
    <section
      aria-label="Match live chat"
      className="kb-glass space-y-3.5 rounded-2xl border border-slate-800 p-4 sm:p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="rounded-xl bg-sky-500/15 p-2 text-sky-300">
            <IconChat className="h-4 w-4" />
          </span>
          <div>
            <h2 className="text-sm font-bold text-white">Live Fan Chat</h2>
            <p className="text-[11px] text-slate-400">
              AI-moderated room · max 5 messages per 10s
            </p>
          </div>
        </div>
        <span className="rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-300">
          {messages.length} msgs
        </span>
      </div>

      {loading ? (
        <div className="h-40 animate-pulse rounded-xl bg-slate-800/60" />
      ) : error ? (
        <p role="alert" className="rounded-xl border border-rose-500/40 bg-rose-950/40 p-3.5 text-xs text-rose-200">
          {error}
        </p>
      ) : messages.length === 0 ? (
        <p className="rounded-xl bg-slate-950/70 p-6 text-center text-xs text-slate-400">
          No chat messages yet. Start the match conversation!
        </p>
      ) : (
        <ul
          aria-live="polite"
          className="kb-scroll max-h-80 space-y-2.5 overflow-y-auto rounded-xl border border-slate-800 bg-slate-950/65 p-3"
        >
          {messages.map((m) => {
            const isMine = user?.id === m.userId;
            return (
              <li
                key={m.id}
                className={`flex items-start gap-2.5 rounded-xl border px-3 py-2 text-xs ${
                  isMine
                    ? 'border-emerald-500/30 bg-emerald-950/20'
                    : 'border-slate-800/80 bg-slate-900/75'
                }`}
              >
                <span
                  aria-hidden="true"
                  className={`mt-0.5 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full border text-[10px] font-extrabold ${getAvatarTone(m.userId)}`}
                >
                  {getInitials(m.userName)}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate font-bold text-emerald-300">
                      {m.userName} {isMine && <span className="text-[10px] text-slate-400">(You)</span>}
                    </span>
                    <time
                      dateTime={m.createdAt}
                      className="shrink-0 text-[10px] text-slate-400 tabular-nums"
                    >
                      {formatMessageTime(m.createdAt)}
                    </time>
                  </div>
                  {/* Rendered strictly as React plain text node (XSS safe) */}
                  <p className="mt-0.5 break-words leading-relaxed text-slate-100">{m.text}</p>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {!user ? (
        <div className="rounded-xl border border-slate-800 bg-slate-950/80 p-4 text-center text-xs text-slate-300">
          <button
            type="button"
            onClick={onRequireLogin}
            className="rounded-xl bg-emerald-500 px-4 py-2 font-bold text-slate-950 transition hover:bg-emerald-400"
          >
            Sign in to join chat
          </button>
        </div>
      ) : (
        <form onSubmit={handleSubmit} className="space-y-2">
          <div>
            <label htmlFor="chat-input" className="sr-only">
              Chat message
            </label>
            <div className="flex gap-2">
              <input
                id="chat-input"
                type="text"
                maxLength={400}
                value={text}
                disabled={sending}
                onChange={(e) => {
                  setText(e.target.value);
                  if (sendError && !canRetry) setSendError(null);
                }}
                placeholder="Share a live match reaction..."
                className="min-w-0 flex-1 rounded-xl border border-slate-700 bg-slate-950 px-3.5 py-2.5 text-sm text-slate-100 placeholder:text-slate-400 disabled:opacity-60"
              />
              <button
                type="submit"
                disabled={sending || !text.trim() || retrySecondsLeft > 0}
                aria-busy={sending}
                className="shrink-0 rounded-xl bg-emerald-500 px-4 py-2.5 text-xs font-bold text-slate-950 transition hover:bg-emerald-400 disabled:opacity-50"
              >
                {sending
                  ? 'Moderating...'
                  : retrySecondsLeft > 0
                    ? `Wait ${retrySecondsLeft}s`
                    : 'Send'}
              </button>
            </div>
          </div>
          {sending && (
            <p className="text-[11px] text-sky-300" aria-live="polite">
              Checking message safety before posting...
            </p>
          )}
          {sendError && (
            <div
              role="alert"
              className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-rose-500/40 bg-rose-950/50 px-3.5 py-2 text-xs text-rose-200"
            >
              <span>{sendError}</span>
              {canRetry && text.trim() && (
                <button
                  type="button"
                  disabled={sending || retrySecondsLeft > 0}
                  onClick={() => void submitMessage(text)}
                  className="shrink-0 rounded-lg border border-rose-400/50 bg-rose-500/20 px-2.5 py-1 text-[11px] font-bold text-rose-100 transition hover:bg-rose-500/30 disabled:opacity-50"
                >
                  {retrySecondsLeft > 0 ? `Retry in ${retrySecondsLeft}s` : 'Retry'}
                </button>
              )}
            </div>
          )}
        </form>
      )}
    </section>
  );
}
