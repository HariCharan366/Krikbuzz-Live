import { useRef, useState, type FormEvent } from 'react';
import { api, ApiError, type AuthUser } from '../lib/api';

interface SpeechRecognitionLike {
  lang: string;
  interimResults: boolean;
  maxAlternatives: number;
  onresult: ((event: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onerror: (() => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return win.SpeechRecognition ?? win.webkitSpeechRecognition ?? null;
}

interface AskPanelProps {
  matchId: string;
  user: AuthUser | null;
  onRequireLogin: () => void;
}

const SUGGESTED_QUESTIONS = [
  'What is the current score?',
  'Who is the top scorer?',
  'Who is the best bowler?',
  'What is the run rate?',
];

export function AskPanel({ matchId, user, onRequireLogin }: AskPanelProps) {
  const [question, setQuestion] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [history, setHistory] = useState<Array<{ q: string; a: string }>>([]);
  const [listening, setListening] = useState(false);
  const [speakReplies, setSpeakReplies] = useState(false);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const speechSupported = getSpeechRecognitionCtor() !== null;
  const ttsSupported = typeof window !== 'undefined' && 'speechSynthesis' in window;

  function speakText(text: string) {
    if (!speakReplies || !ttsSupported) return;
    try {
      window.speechSynthesis.cancel();
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.rate = 1.02;
      window.speechSynthesis.speak(utterance);
    } catch {
      // Ignore browser TTS errors
    }
  }

  async function submitQuestion(text: string) {
    const trimmed = text.trim();
    if (!trimmed) return;

    setError(null);
    setLoading(true);
    try {
      const res = await api.askMatch(matchId, trimmed);
      setHistory((prev) => [{ q: trimmed, a: res.answer }, ...prev].slice(0, 10));
      setQuestion('');
      speakText(res.answer);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to answer right now');
    } finally {
      setLoading(false);
    }
  }

  function handleVoiceAsk() {
    if (listening) {
      recognitionRef.current?.stop();
      setListening(false);
      return;
    }
    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor) {
      setError('Voice input is not supported in this browser.');
      return;
    }
    setError(null);
    const recognition = new Ctor();
    recognition.lang = 'en-IN';
    recognition.interimResults = false;
    recognition.maxAlternatives = 1;
    recognition.onresult = (event) => {
      const transcript = event.results[0]?.[0]?.transcript?.trim() ?? '';
      if (transcript) {
        setQuestion(transcript);
        void submitQuestion(transcript);
      }
    };
    recognition.onerror = () => {
      setListening(false);
      setError('Could not capture voice input. Try typing or check mic permission.');
    };
    recognition.onend = () => {
      setListening(false);
    };
    recognitionRef.current = recognition;
    setListening(true);
    recognition.start();
  }

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    void submitQuestion(question);
  }

  return (
    <section
      aria-label="Ask the match AI"
      className="space-y-3 rounded-xl border border-slate-800 bg-slate-900/90 p-4"
    >
      <div>
        <h2 className="text-sm font-bold text-white">Ask the Match</h2>
        <p className="mt-0.5 text-xs text-slate-400">
          Answers are strictly computed from live match ball data — no invented stats.
        </p>
      </div>

      {!user ? (
        <div className="rounded-lg border border-slate-800 bg-slate-950 p-4 text-center text-xs text-slate-300">
          <p>Sign in to ask questions about live scores, batters, bowlers, or overs.</p>
          <button
            type="button"
            onClick={onRequireLogin}
            className="mt-2 rounded-lg bg-emerald-500 px-3 py-1.5 font-semibold text-slate-950 hover:bg-emerald-400"
          >
            Sign in to ask
          </button>
        </div>
      ) : (
        <>
          <div className="flex flex-wrap gap-1.5">
            {SUGGESTED_QUESTIONS.map((q) => (
              <button
                key={q}
                type="button"
                disabled={loading}
                onClick={() => void submitQuestion(q)}
                className="rounded-full border border-slate-700 bg-slate-950 px-2.5 py-1 text-[11px] text-slate-300 hover:border-emerald-400 hover:text-white disabled:opacity-50"
              >
                {q}
              </button>
            ))}
          </div>

          <form onSubmit={handleSubmit} className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label htmlFor="ask-input" className="block text-xs font-medium text-slate-300">
                Your question
              </label>
              {ttsSupported && (
                <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-slate-300">
                  <input
                    type="checkbox"
                    checked={speakReplies}
                    onChange={(e) => setSpeakReplies(e.target.checked)}
                    className="h-3.5 w-3.5 accent-emerald-500"
                  />
                  Speak answers
                </label>
              )}
            </div>
            <div className="flex gap-2">
              <input
                id="ask-input"
                type="text"
                maxLength={300}
                value={question}
                onChange={(e) => setQuestion(e.target.value)}
                placeholder="e.g. How did over 3 go?"
                className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-400"
              />
              {speechSupported && (
                <button
                  type="button"
                  disabled={loading}
                  aria-pressed={listening}
                  aria-label={listening ? 'Stop listening' : 'Ask by voice'}
                  onClick={handleVoiceAsk}
                  className={`shrink-0 rounded-lg border px-2.5 py-2 text-xs font-semibold transition ${
                    listening
                      ? 'border-rose-400 bg-rose-500/20 text-rose-200'
                      : 'border-slate-700 bg-slate-950 text-slate-200 hover:border-emerald-400'
                  } disabled:opacity-50`}
                >
                  {listening ? 'Listening...' : 'Voice'}
                </button>
              )}
              <button
                type="submit"
                disabled={loading || !question.trim()}
                className="shrink-0 rounded-lg bg-emerald-500 px-3.5 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-400 disabled:opacity-50"
              >
                {loading ? 'Asking...' : 'Ask'}
              </button>
            </div>
          </form>

          {error && (
            <p role="alert" className="rounded-lg border border-rose-500/40 bg-rose-950/50 px-3 py-2 text-xs text-rose-200">
              {error}
            </p>
          )}

          {history.length > 0 && (
            <ul className="space-y-2 border-t border-slate-800 pt-3">
              {history.map((item, idx) => (
                <li key={`${idx}-${item.q}`} className="rounded-lg bg-slate-950/80 p-3 text-xs">
                  <p className="font-semibold text-emerald-300">Q: {item.q}</p>
                  <p className="mt-1 text-slate-100">{item.a}</p>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}
