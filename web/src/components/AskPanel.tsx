import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, ApiError, type AuthUser } from '../lib/api';
import { IconMic, IconSparkles } from './SportBrand';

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
  'Who has taken the most wickets?',
  'What happened in the previous over?',
  'What is the current run rate?',
];

export function AskPanel({ matchId, user, onRequireLogin }: AskPanelProps) {
  const [question, setQuestion] = useState('');
  const [pendingQuestion, setPendingQuestion] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [history, setHistory] = useState<Array<{ q: string; a: string }>>([]);
  const [listening, setListening] = useState(false);
  const [speakReplies, setSpeakReplies] = useState(false);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const requestSeqRef = useRef(0);
  const speechSupported = getSpeechRecognitionCtor() !== null;
  const ttsSupported = typeof window !== 'undefined' && 'speechSynthesis' in window;

  useEffect(() => {
    return () => {
      abortControllerRef.current?.abort();
    };
  }, [matchId]);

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

    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;
    const reqSeq = ++requestSeqRef.current;

    setError(null);
    setPendingQuestion(trimmed);
    setLoading(true);
    try {
      const res = await api.askMatch(matchId, trimmed, controller.signal);
      if (reqSeq !== requestSeqRef.current || controller.signal.aborted) {
        return;
      }
      setHistory((prev) => [...prev, { q: trimmed, a: res.answer }].slice(-10));
      setQuestion('');
      speakText(res.answer);
    } catch (err) {
      if (
        (err instanceof DOMException && err.name === 'AbortError') ||
        controller.signal.aborted ||
        reqSeq !== requestSeqRef.current
      ) {
        return;
      }
      setError(err instanceof ApiError ? err.message : 'Unable to answer right now');
    } finally {
      if (reqSeq === requestSeqRef.current) {
        setLoading(false);
        setPendingQuestion(null);
      }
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
      className="kb-glass space-y-4 rounded-2xl border border-slate-800 p-4 sm:p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <span className="rounded-xl bg-emerald-500/15 p-2 text-emerald-300">
            <IconSparkles className="h-4 w-4" />
          </span>
          <div>
            <h2 className="text-sm font-bold text-white">Ask the Match AI Assistant</h2>
            <p className="text-[11px] text-slate-400">
              Grounded strictly in PostgreSQL live match data — zero invented stats.
            </p>
          </div>
        </div>

        {ttsSupported && user && (
          <label className="flex cursor-pointer items-center gap-1.5 rounded-lg border border-slate-700/80 bg-slate-950/70 px-2.5 py-1 text-[11px] text-slate-300">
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

      {!user ? (
        <div className="rounded-xl border border-slate-800 bg-slate-950/80 p-5 text-center text-xs text-slate-300">
          <p>Sign in to ask questions about live scores, batters, bowlers, run rates, or overs.</p>
          <button
            type="button"
            onClick={onRequireLogin}
            className="mt-3 rounded-xl bg-emerald-500 px-4 py-2 font-bold text-slate-950 transition hover:bg-emerald-400"
          >
            Sign in to ask AI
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
                className="rounded-full border border-slate-700/80 bg-slate-950/75 px-3 py-1.5 text-[11px] font-medium text-slate-200 transition hover:border-emerald-400 hover:text-white disabled:opacity-50"
              >
                {q}
              </button>
            ))}
          </div>

          {/* Conversation Chat Bubbles */}
          {(history.length > 0 || pendingQuestion) && (
            <div
              aria-live="polite"
              className="kb-scroll max-h-80 space-y-3 overflow-y-auto rounded-xl border border-slate-800 bg-slate-950/65 p-3.5"
            >
              {history.map((item, idx) => (
                <div key={`${idx}-${item.q}`} className="space-y-2 text-xs">
                  <div className="flex justify-end">
                    <div className="max-w-[85%] rounded-2xl rounded-br-sm border border-emerald-500/35 bg-emerald-500/15 px-3.5 py-2 text-slate-100">
                      {item.q}
                    </div>
                  </div>
                  <div className="flex items-start gap-2">
                    <span
                      aria-hidden="true"
                      className="mt-0.5 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-slate-800 text-emerald-300"
                    >
                      <IconSparkles className="h-3.5 w-3.5" />
                    </span>
                    <div className="max-w-[88%] rounded-2xl rounded-tl-sm border border-slate-800 bg-slate-900/90 px-3.5 py-2.5 leading-relaxed text-slate-100">
                      {item.a}
                    </div>
                  </div>
                </div>
              ))}

              {pendingQuestion && (
                <div className="space-y-2 text-xs">
                  <div className="flex justify-end">
                    <div className="max-w-[85%] rounded-2xl rounded-br-sm border border-emerald-500/35 bg-emerald-500/15 px-3.5 py-2 text-slate-100">
                      {pendingQuestion}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <span
                      aria-hidden="true"
                      className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-slate-800 text-emerald-300"
                    >
                      <IconSparkles className="h-3.5 w-3.5" />
                    </span>
                    <div
                      role="status"
                      className="inline-flex items-center gap-1.5 rounded-2xl rounded-tl-sm border border-slate-800 bg-slate-900/90 px-3.5 py-2 text-slate-300"
                    >
                      <span>Checking match facts</span>
                      <span className="inline-flex gap-1" aria-hidden="true">
                        <span className="h-1.5 w-1.5 rounded-full bg-emerald-400 motion-safe:animate-pulse" />
                        <span className="h-1.5 w-1.5 rounded-full bg-emerald-400 motion-safe:animate-pulse" />
                        <span className="h-1.5 w-1.5 rounded-full bg-emerald-400 motion-safe:animate-pulse" />
                      </span>
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}

          <form onSubmit={handleSubmit} className="space-y-2">
            <label htmlFor="ask-input" className="sr-only">
              Ask a question about the match
            </label>
            <div className="flex gap-2">
              <input
                id="ask-input"
                type="text"
                maxLength={300}
                value={question}
                onChange={(e) => setQuestion(e.target.value)}
                placeholder="Ask score, top scorer, previous over, wickets..."
                className="min-w-0 flex-1 rounded-xl border border-slate-700 bg-slate-950 px-3.5 py-2.5 text-sm text-slate-100 placeholder:text-slate-400"
              />
              {speechSupported && (
                <button
                  type="button"
                  disabled={loading}
                  aria-pressed={listening}
                  aria-label={listening ? 'Stop voice input' : 'Ask by voice'}
                  onClick={handleVoiceAsk}
                  className={`inline-flex shrink-0 items-center gap-1 rounded-xl border px-3 py-2.5 text-xs font-semibold transition ${
                    listening
                      ? 'border-rose-400 bg-rose-500/20 text-rose-200'
                      : 'border-slate-700 bg-slate-950 text-slate-200 hover:border-emerald-400'
                  } disabled:opacity-50`}
                >
                  <IconMic className="h-4 w-4" />
                  <span className="hidden sm:inline">{listening ? 'Listening...' : 'Voice'}</span>
                </button>
              )}
              <button
                type="submit"
                disabled={loading || !question.trim()}
                className="shrink-0 rounded-xl bg-emerald-500 px-4 py-2.5 text-xs font-bold text-slate-950 transition hover:bg-emerald-400 disabled:opacity-50"
              >
                {loading ? 'Asking...' : 'Ask'}
              </button>
            </div>
          </form>

          {error && (
            <p
              role="alert"
              className="rounded-xl border border-rose-500/40 bg-rose-950/50 px-3.5 py-2 text-xs text-rose-200"
            >
              {error}
            </p>
          )}
        </>
      )}
    </section>
  );
}
