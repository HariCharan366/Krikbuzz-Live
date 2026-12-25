import { useEffect, useState } from 'react';
import {
  BrandLogo,
  IconBolt,
  IconBroadcast,
  IconChat,
  IconHome,
  IconSparkles,
  IconTrophy,
} from './components/SportBrand';
import { api, getStoredToken, setStoredToken, type AuthUser } from './lib/api';
import { LoginPage } from './pages/LoginPage';
import { MatchCentrePage, type MatchTab } from './pages/MatchCentrePage';
import { MatchesPage } from './pages/MatchesPage';

type Screen = 'live' | 'matches' | 'auth';

export function App() {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [bootLoading, setBootLoading] = useState(true);
  const [screen, setScreen] = useState<Screen>('live');
  const [activeMatchId, setActiveMatchId] = useState('demo');
  const [matchTab, setMatchTab] = useState<MatchTab>('overview');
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

  function openMatch(matchId: string, tab: MatchTab = 'overview') {
    setActiveMatchId(matchId);
    setMatchTab(tab);
    setScreen('live');
  }

  return (
    <div className="kb-app-shell min-h-screen overflow-x-hidden pb-20 text-slate-100 sm:pb-8">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-50 focus:rounded-lg focus:bg-emerald-500 focus:px-3 focus:py-2 focus:text-xs focus:font-bold focus:text-slate-950"
      >
        Skip to match centre
      </a>

      {/* Sticky Broadcast Navbar */}
      <header className="kb-glass sticky top-0 z-30 border-b border-slate-800/80">
        <div className="mx-auto flex w-full max-w-5xl flex-wrap items-center justify-between gap-2 px-3 py-2.5 sm:px-6">
          <button
            type="button"
            onClick={() => setScreen('matches')}
            className="flex min-w-0 items-center gap-2.5 rounded-xl text-left transition hover:opacity-90"
          >
            <BrandLogo className="h-8 w-8 shrink-0" />
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span className="truncate text-base font-extrabold tracking-tight text-white sm:text-lg">
                  Krikbuzz <span className="text-emerald-400">Live</span>
                </span>
                <span className="hidden items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-emerald-300 sm:inline-flex">
                  <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
                  T20 Broadcast
                </span>
              </div>
              <p className="truncate text-[11px] text-slate-400">
                {user ? `${user.name} · ${user.role.toUpperCase()}` : 'Real-Time AI Cricket Match Centre'}
              </p>
            </div>
          </button>

          <nav aria-label="Main navigation" className="flex flex-wrap items-center gap-1.5 text-xs">
            <button
              type="button"
              onClick={() => setScreen('matches')}
              className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 font-semibold transition ${
                screen === 'matches'
                  ? 'bg-emerald-500 text-slate-950'
                  : 'bg-slate-800/90 text-slate-200 hover:bg-slate-700'
              }`}
            >
              <IconHome className="h-3.5 w-3.5" />
              <span>Home</span>
            </button>
            <button
              type="button"
              onClick={() => setScreen('live')}
              className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 font-semibold transition ${
                screen === 'live'
                  ? 'bg-emerald-500 text-slate-950'
                  : 'bg-slate-800/90 text-slate-200 hover:bg-slate-700'
              }`}
            >
              <IconBroadcast className="h-3.5 w-3.5" />
              <span>Match Centre</span>
            </button>
            <button
              type="button"
              onClick={() => setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'))}
              aria-pressed={theme === 'light'}
              aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`}
              className="rounded-lg border border-slate-700/80 bg-slate-900 px-2.5 py-1.5 font-semibold text-slate-200 transition hover:border-emerald-400"
            >
              {theme === 'dark' ? 'Light' : 'Dark'}
            </button>
            {user ? (
              <button
                type="button"
                onClick={handleLogout}
                className="rounded-lg border border-rose-500/40 bg-rose-950/40 px-2.5 py-1.5 font-semibold text-rose-200 transition hover:bg-rose-900/50"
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
                    : 'bg-slate-800/90 text-slate-200 hover:bg-slate-700'
                }`}
              >
                Sign in
              </button>
            )}
          </nav>
        </div>
      </header>

      <div className="mx-auto mt-4 flex w-full max-w-5xl flex-col gap-4 px-3 sm:px-6">
        <main id="main-content" tabIndex={-1} className="focus:outline-none">
          {!isOnline && (
            <div
              role="status"
              className="mb-3 rounded-xl border border-amber-500/40 bg-amber-950/50 px-3.5 py-2.5 text-xs text-amber-200"
            >
              Offline mode — live updates pause until connection returns; cached scorecards remain viewable.
            </div>
          )}
          {bootLoading ? (
            <div className="kb-glass space-y-3 rounded-2xl border border-slate-800 p-6">
              <div className="h-6 w-40 animate-pulse rounded-lg bg-slate-800" />
              <div className="h-32 animate-pulse rounded-xl bg-slate-800/70" />
            </div>
          ) : screen === 'auth' ? (
            <div className="mx-auto max-w-md">
              <LoginPage
                onSuccess={(loggedInUser) => {
                  setUser(loggedInUser);
                  setScreen('live');
                }}
              />
            </div>
          ) : screen === 'matches' ? (
            <MatchesPage
              onOpenMatch={(id, tab) => openMatch(id, tab ?? 'overview')}
            />
          ) : (
            <MatchCentrePage
              matchId={activeMatchId}
              user={user}
              activeTab={matchTab}
              onTabChange={setMatchTab}
              onRequireLogin={() => setScreen('auth')}
            />
          )}
        </main>
      </div>

      {/* Mobile Bottom Navigation Bar */}
      <nav
        aria-label="Mobile quick navigation"
        className="kb-bottom-nav fixed inset-x-0 bottom-0 z-40 grid grid-cols-5 border-t border-slate-800 bg-[#070d1b]/95 px-1 py-1.5 backdrop-blur-md sm:hidden"
      >
        <button
          type="button"
          onClick={() => setScreen('matches')}
          className={`flex flex-col items-center gap-0.5 rounded-lg py-1 text-[10px] font-semibold transition ${
            screen === 'matches' ? 'text-emerald-400' : 'text-slate-400 hover:text-slate-200'
          }`}
        >
          <IconHome className="h-4 w-4" />
          <span>Home</span>
        </button>
        <button
          type="button"
          onClick={() => openMatch(activeMatchId, 'commentary')}
          className={`flex flex-col items-center gap-0.5 rounded-lg py-1 text-[10px] font-semibold transition ${
            screen === 'live' && (matchTab === 'overview' || matchTab === 'commentary')
              ? 'text-emerald-400'
              : 'text-slate-400 hover:text-slate-200'
          }`}
        >
          <IconBroadcast className="h-4 w-4" />
          <span>Live</span>
        </button>
        <button
          type="button"
          onClick={() => openMatch(activeMatchId, 'predictions')}
          className={`flex flex-col items-center gap-0.5 rounded-lg py-1 text-[10px] font-semibold transition ${
            screen === 'live' && matchTab === 'predictions'
              ? 'text-emerald-400'
              : 'text-slate-400 hover:text-slate-200'
          }`}
        >
          <IconBolt className="h-4 w-4" />
          <span>Predict</span>
        </button>
        <button
          type="button"
          onClick={() => openMatch(activeMatchId, 'leaderboard')}
          className={`flex flex-col items-center gap-0.5 rounded-lg py-1 text-[10px] font-semibold transition ${
            screen === 'live' && matchTab === 'leaderboard'
              ? 'text-emerald-400'
              : 'text-slate-400 hover:text-slate-200'
          }`}
        >
          <IconTrophy className="h-4 w-4" />
          <span>Board</span>
        </button>
        <button
          type="button"
          onClick={() => openMatch(activeMatchId, screen === 'live' && matchTab === 'chat' ? 'ask' : 'chat')}
          className={`flex flex-col items-center gap-0.5 rounded-lg py-1 text-[10px] font-semibold transition ${
            screen === 'live' && (matchTab === 'chat' || matchTab === 'ask')
              ? 'text-emerald-400'
              : 'text-slate-400 hover:text-slate-200'
          }`}
        >
          {screen === 'live' && matchTab === 'ask' ? (
            <IconSparkles className="h-4 w-4" />
          ) : (
            <IconChat className="h-4 w-4" />
          )}
          <span>{screen === 'live' && matchTab === 'ask' ? 'Ask AI' : 'Chat'}</span>
        </button>
      </nav>
    </div>
  );
}
