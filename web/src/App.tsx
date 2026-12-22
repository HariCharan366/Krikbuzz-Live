import { useEffect, useState } from 'react';
import { api, getStoredToken, setStoredToken, type AuthUser } from './lib/api';
import { LoginPage } from './pages/LoginPage';
import { MatchCentrePage } from './pages/MatchCentrePage';
import { MatchesPage } from './pages/MatchesPage';

type Screen = 'live' | 'matches' | 'auth';

export function App() {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [bootLoading, setBootLoading] = useState(true);
  const [screen, setScreen] = useState<Screen>('live');
  const [activeMatchId, setActiveMatchId] = useState('demo');
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    try {
      return localStorage.getItem('krikbuzz_theme') === 'light' ? 'light' : 'dark';
    } catch {
      return 'dark';
    }
  });
  const [isOnline, setIsOnline] = useState(() =>
    typeof navigator === 'undefined' ? true : navigator.onLine,
  );

  useEffect(() => {
    document.documentElement.classList.toggle('theme-light', theme === 'light');
    try {
      localStorage.setItem('krikbuzz_theme', theme);
    } catch {
      // Ignore restricted storage
    }
  }, [theme]);

  useEffect(() => {
    const onOnline = () => setIsOnline(true);
    const onOffline = () => setIsOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  useEffect(() => {
    let active = true;

    async function bootstrap() {
      if (getStoredToken()) {
        try {
          const me = await api.me();
          if (active) setUser(me.user);
        } catch {
          setStoredToken(null);
        }
      }
      if (active) setBootLoading(false);
    }

    void bootstrap();
    return () => {
      active = false;
    };
  }, []);

  function handleLogout() {
    setStoredToken(null);
    setUser(null);
  }

  return (
    <div className="kb-app-shell min-h-screen overflow-x-hidden bg-slate-950 px-3 py-4 text-slate-100 sm:px-6">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-50 focus:rounded-lg focus:bg-emerald-500 focus:px-3 focus:py-2 focus:text-xs focus:font-bold focus:text-slate-950"
      >
        Skip to match centre
      </a>
      <div className="mx-auto flex w-full max-w-2xl flex-col gap-4">
        <header className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-800 bg-slate-900/95 px-4 py-3">
          <div className="min-w-0">
            <h1 className="text-lg font-bold tracking-tight text-emerald-400">Krikbuzz Live</h1>
            <p className="truncate text-xs text-slate-400">
              {user ? `${user.name} (${user.role})` : 'Real-Time T20 Match Centre'}
            </p>
          </div>

          <nav aria-label="Main navigation" className="flex flex-wrap items-center gap-1.5 text-xs">
            <button
              type="button"
              onClick={() => setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'))}
              aria-pressed={theme === 'light'}
              aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`}
              className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 font-semibold text-slate-200 hover:border-emerald-400"
            >
              {theme === 'dark' ? 'Light' : 'Dark'}
            </button>
            <button
              type="button"
              onClick={() => setScreen('live')}
              className={`rounded-lg px-2.5 py-1.5 font-semibold transition ${
                screen === 'live'
                  ? 'bg-emerald-500 text-slate-950'
                  : 'bg-slate-800 text-slate-200 hover:bg-slate-700'
              }`}
            >
              Live
            </button>
            <button
              type="button"
              onClick={() => setScreen('matches')}
              className={`rounded-lg px-2.5 py-1.5 font-semibold transition ${
                screen === 'matches'
                  ? 'bg-emerald-500 text-slate-950'
                  : 'bg-slate-800 text-slate-200 hover:bg-slate-700'
              }`}
            >
              Matches
            </button>
            {user ? (
              <button
                type="button"
                onClick={handleLogout}
                className="rounded-lg border border-rose-500/40 bg-rose-950/40 px-2.5 py-1.5 font-semibold text-rose-200 hover:bg-rose-900/50"
              >
                Sign out
              </button>
            ) : (
              <button
                type="button"
                onClick={() => setScreen('auth')}
                className={`rounded-lg px-2.5 py-1.5 font-semibold transition ${
                  screen === 'auth'
                    ? 'bg-emerald-500 text-slate-950'
                    : 'bg-slate-800 text-slate-200 hover:bg-slate-700'
                }`}
              >
                Sign in
              </button>
            )}
          </nav>
        </header>

        <main id="main-content" tabIndex={-1} className="focus:outline-none">
          {!isOnline && (
            <div
              role="status"
              className="mb-3 rounded-xl border border-amber-500/40 bg-amber-950/50 px-3.5 py-2 text-xs text-amber-200"
            >
              Offline mode — live updates pause until connection returns; cached scorecards remain viewable.
            </div>
          )}
          {bootLoading ? (
            <div className="rounded-xl border border-slate-800 bg-slate-900 p-6 text-center text-sm text-slate-400">
              Loading session...
            </div>
          ) : screen === 'auth' ? (
            <LoginPage
              onSuccess={(loggedInUser) => {
                setUser(loggedInUser);
                setScreen('live');
              }}
            />
          ) : screen === 'matches' ? (
            <MatchesPage
              onOpenMatch={(id) => {
                setActiveMatchId(id);
                setScreen('live');
              }}
            />
          ) : (
            <MatchCentrePage
              matchId={activeMatchId}
              user={user}
              onRequireLogin={() => setScreen('auth')}
            />
          )}
        </main>
      </div>
    </div>
  );
}
