import { useState, type FormEvent } from 'react';
import { api, ApiError, type AuthUser, type ChatMessageRecord } from '../lib/api';

interface ChatPanelProps {
  matchId: string;
  user: AuthUser | null;
  messages: ChatMessageRecord[];
  loading: boolean;
  error: string | null;
  onSent: (msg: ChatMessageRecord) => void;
  onRequireLogin: () => void;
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

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    const trimmed = text.trim();
    if (!trimmed) return;

    setSendError(null);
    setSending(true);
    try {
      const res = await api.sendChat(matchId, trimmed);
      setText('');
      onSent(res.message);
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.status === 503) {
          setSendError('Chat moderation service is temporarily unavailable. Please retry in a few seconds.');
        } else if (err.status === 429) {
          setSendError('Rate limit reached (max 5 messages per 10 seconds). Please wait a moment.');
        } else {
          setSendError(err.message);
        }
      } else {
        setSendError('Failed to send message');
      }
    } finally {
      setSending(false);
    }
  }

  return (
    <section
      aria-label="Match live chat"
      className="space-y-3 rounded-xl border border-slate-800 bg-slate-900/90 p-4"
    >
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-bold text-white">Fan Chat</h2>
        <span className="text-[11px] text-slate-400">Moderated · max 5 msgs / 10s</span>
      </div>

      {loading ? (
        <div className="h-32 animate-pulse rounded-lg bg-slate-800/60" />
      ) : error ? (
        <p role="alert" className="rounded-lg border border-rose-500/40 bg-rose-950/40 p-3 text-xs text-rose-200">
          {error}
        </p>
      ) : messages.length === 0 ? (
        <p className="rounded-lg bg-slate-950/70 p-4 text-center text-xs text-slate-400">
          No chat messages yet. Start the match banter!
        </p>
      ) : (
        <ul
          aria-live="polite"
          className="max-h-72 space-y-2 overflow-y-auto rounded-lg border border-slate-800 bg-slate-950/60 p-3"
        >
          {messages.map((m) => (
            <li key={m.id} className="text-xs leading-relaxed">
              <span className="font-semibold text-emerald-300">{m.userName}: </span>
              {/* Rendered strictly as React plain text node (XSS safe) */}
              <span className="break-words text-slate-100">{m.text}</span>
            </li>
          ))}
        </ul>
      )}

      {!user ? (
        <div className="rounded-lg border border-slate-800 bg-slate-950 p-3 text-center text-xs text-slate-300">
          <button
            type="button"
            onClick={onRequireLogin}
            className="rounded-lg bg-emerald-500 px-3 py-1.5 font-semibold text-slate-950 hover:bg-emerald-400"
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
                onChange={(e) => setText(e.target.value)}
                placeholder="Say something about the match..."
                className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-400"
              />
              <button
                type="submit"
                disabled={sending || !text.trim()}
                className="shrink-0 rounded-lg bg-emerald-500 px-3.5 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-400 disabled:opacity-50"
              >
                {sending ? 'Sending...' : 'Send'}
              </button>
            </div>
          </div>
          {sendError && (
            <p
              role="alert"
              className="rounded-lg border border-rose-500/40 bg-rose-950/50 px-3 py-1.5 text-xs text-rose-200"
            >
              {sendError}
            </p>
          )}
        </form>
      )}
    </section>
  );
}
