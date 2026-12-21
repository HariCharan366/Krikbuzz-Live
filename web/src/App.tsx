import { useEffect, useState } from 'react';
import { api, ApiError, getStoredToken, setStoredToken, type AuthUser } from './lib/api';
import { LoginPage } from './pages/LoginPage';

type WsStatus = 'connecting' | 'connected' | 'reconnecting' | 'error';

export function App() {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [bootLoading, setBootLoading] = useState(true);
  const [healthStatus, setHealthStatus] = useState<'checking' | 'ok' | 'error'>('checking');
  const [wsStatus, setWsStatus] = useState<WsStatus>('connecting');
  const [wsServerTime, setWsServerTime] = useState<string | null>(null);
  const [adminStatus, setAdminStatus] = useState<string | null>(null);

  useEffect(() => {
    let active = true;

    async function bootstrap() {
      try {
        const health = await api.health();
        if (active) setHealthStatus(health.status === 'ok' ? 'ok' : 'error');
      } catch {
        if (active) setHealthStatus('error');
      }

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

  useEffect(() => {
    let ws: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let closedByUser = false;
    let attempt = 0;

    function connect() {
      if (closedByUser) return;
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      // Never pass since=0 on initial connection
      const url = `${protocol}//${window.location.host}/ws?matchId=demo`;
      ws = new WebSocket(url);

      ws.onopen = () => {
        attempt = 0;
        setWsStatus('connected');
      };

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(String(event.data)) as { type?: string; serverTime?: string };
          if (msg.type === 'connected' && msg.serverTime) {
            setWsServerTime(msg.serverTime);
          }
        } catch {
          // Ignore malformed non-JSON messages
        }
      };

      ws.onerror = () => {
        setWsStatus('error');
      };

      ws.onclose = () => {
        if (closedByUser) return;
        setWsStatus('reconnecting');
        const delay = Math.min(10_000, 500 * 2 ** attempt) + Math.floor(Math.random() * 300);
        attempt += 1;
        reconnectTimer = setTimeout(connect, delay);
      };
    }

    connect();
    return () => {
      closedByUser = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      ws?.close();
    };
  }, []);

  async function verifyAdminAccess() {
    setAdminStatus('Checking...');
    try {
      await api.adminCheck();
      setAdminStatus('200 OK — admin access granted');
    } catch (err) {
      if (err instanceof ApiError) {
        setAdminStatus(`${err.status} — ${err.message}`);
      } else {
        setAdminStatus('Request failed');
      }
    }
  }

  function logout() {
    setStoredToken(null);
    setUser(null);
    setAdminStatus(null);
  }

  return (
    <div className="min-h-screen bg-slate-950 px-3 py-5 text-slate-100 sm:px-6">
      <div className="mx-auto flex w-full max-w-md flex-col gap-4">
        <header className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-800 bg-slate-900/90 px-4 py-3">
          <div>
            <h1 className="text-lg font-bold tracking-tight text-emerald-400">Krikbuzz Live</h1>
            <p className="text-xs text-slate-400">Phase 1 · Auth &amp; Live Host Proof</p>
          </div>
          <div className="flex flex-wrap gap-1.5 text-xs">
            <span
              className={`rounded-full px-2.5 py-0.5 font-medium ${
                healthStatus === 'ok'
                  ? 'bg-emerald-500/20 text-emerald-300'
                  : healthStatus === 'checking'
                    ? 'bg-slate-800 text-slate-300'
                    : 'bg-rose-500/20 text-rose-300'
              }`}
            >
              API: {healthStatus}
            </span>
            <span
              className={`rounded-full px-2.5 py-0.5 font-medium ${
                wsStatus === 'connected'
                  ? 'bg-emerald-500/20 text-emerald-300'
                  : wsStatus === 'error'
                    ? 'bg-rose-500/20 text-rose-300'
                    : 'bg-amber-500/20 text-amber-300'
              }`}
            >
              WS: {wsStatus}
            </span>
          </div>
        </header>

        {bootLoading ? (
          <div className="rounded-xl border border-slate-800 bg-slate-900 p-5 text-center text-sm text-slate-400">
            Loading session...
          </div>
        ) : user ? (
          <section className="space-y-4 rounded-xl border border-slate-800 bg-slate-900/90 p-5">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="truncate text-base font-semibold text-white">{user.name}</p>
                <p className="truncate text-xs text-slate-400">{user.email}</p>
              </div>
              <span className="shrink-0 rounded-md bg-slate-800 px-2 py-1 text-xs font-semibold uppercase tracking-wide text-emerald-300">
                {user.role}
              </span>
            </div>

            <div className="rounded-lg border border-slate-800 bg-slate-950 p-3 text-xs text-slate-300">
              <p>
                WebSocket handshake:{' '}
                <strong className="text-emerald-300">{wsStatus}</strong>
              </p>
              {wsServerTime && (
                <p className="mt-1 text-slate-400">Last connected: {wsServerTime}</p>
              )}
            </div>

            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => void verifyAdminAccess()}
                className="flex-1 rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 text-xs font-semibold text-slate-100 hover:bg-slate-700"
              >
                Test Admin RBAC
              </button>
              <button
                type="button"
                onClick={logout}
                className="rounded-lg border border-rose-500/40 bg-rose-950/50 px-3 py-2 text-xs font-semibold text-rose-200 hover:bg-rose-900/50"
              >
                Sign out
              </button>
            </div>

            {adminStatus && (
              <p className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-200">
                {adminStatus}
              </p>
            )}
          </section>
        ) : (
          <LoginPage onSuccess={setUser} />
        )}
      </div>
    </div>
  );
}
