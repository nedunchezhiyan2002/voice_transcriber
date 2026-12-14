import { useEffect, useState } from 'react';
import { AudioLines, Database, Loader2, LogOut, Server } from 'lucide-react';
import { AuthScreen } from './components/AuthScreen';
import { HistoryPanel } from './components/HistoryPanel';
import { RecorderPanel } from './components/RecorderPanel';
import { Button } from './components/ui';
import { useAuth } from './hooks/useAuth';
import { useTranscriptions } from './hooks/useTranscriptions';
import { api } from './lib/api';
import type { AppConfig } from './lib/types';

type Health = 'checking' | 'ok' | 'degraded' | 'offline';

export default function App() {
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [health, setHealth] = useState<Health>('checking');
  const auth = useAuth();

  useEffect(() => {
    let cancelled = false;
    const loadConfig = async () => {
      try {
        const c = await api.config();
        if (!cancelled) setConfig(c);
      } catch {
        // Server unreachable: allow the browser engine so the recorder still works.
        if (!cancelled) {
          setConfig({
            providers: [{ id: 'browser', label: 'Browser (Web Speech API)', available: true, runtime: 'browser' }],
            defaultProvider: 'browser',
            languages: [
              { id: 'auto', label: 'Auto (Hindi + English)' },
              { id: 'en', label: 'English' },
              { id: 'hi', label: 'Hindi' },
            ],
            tts: { server: false, browser: true },
          });
        }
      }
    };
    const checkHealth = async () => {
      try {
        const h = await api.health();
        if (!cancelled) setHealth(h.status === 'ok' ? 'ok' : 'degraded');
      } catch (err) {
        // 503 still returns a body, but fetch wrapper throws: treat as degraded.
        if (!cancelled) setHealth((err as { status?: number }).status === 503 ? 'degraded' : 'offline');
      }
    };
    void loadConfig();
    void checkHealth();
    const id = window.setInterval(checkHealth, 30_000);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, []);

  return (
    <div className="mx-auto max-w-7xl px-4 py-6 sm:px-6 lg:py-10">
      <header className="mb-6 flex flex-wrap items-center gap-3">
        <div className="flex size-10 items-center justify-center rounded-xl bg-indigo-600 text-white shadow-sm">
          <AudioLines className="size-5" />
        </div>
        <div className="mr-auto">
          <h1 className="text-xl font-semibold tracking-tight">Vaani</h1>
          <p className="text-sm text-slate-500 dark:text-slate-400">Real-time speech-to-text for English, Hindi &amp; Hinglish</p>
        </div>
        <HealthBadge health={health} />
        {auth.user && <UserMenu email={auth.user.email} onSignOut={auth.logout} />}
      </header>

      {auth.status === 'loading' ? (
        <div className="flex justify-center py-24 text-slate-400" aria-label="Loading">
          <Loader2 className="size-6 animate-spin" />
        </div>
      ) : auth.user ? (
        // Keyed by user so nothing from a previous account's session lingers after switching accounts.
        <Workspace key={auth.user.id} config={config} />
      ) : (
        <AuthScreen />
      )}
    </div>
  );
}

/** Recorder and history: only mounted for a signed-in user. */
function Workspace({ config }: { config: AppConfig | null }) {
  const history = useTranscriptions();
  return (
    <main className="grid grid-cols-1 items-start gap-6 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
      <div className="lg:sticky lg:top-6">
        <RecorderPanel config={config} onSave={history.create} />
      </div>
      <HistoryPanel history={history} serverTts={!!config?.tts.server} />
    </main>
  );
}

function UserMenu({ email, onSignOut }: { email: string; onSignOut: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  return (
    <div className="flex items-center gap-2">
      <span className="max-w-[14rem] truncate text-sm text-slate-600 dark:text-slate-300" title={email}>
        {email}
      </span>
      <Button
        size="sm"
        variant="ghost"
        disabled={busy}
        onClick={() => {
          setBusy(true);
          void onSignOut().finally(() => setBusy(false));
        }}
      >
        <LogOut className="size-3.5" />
        Sign out
      </Button>
    </div>
  );
}

function HealthBadge({ health }: { health: Health }) {
  const map = {
    checking: ['bg-slate-400', 'Checking server…', Server],
    ok: ['bg-emerald-500', 'Server & database online', Database],
    degraded: ['bg-amber-500', 'Database unavailable', Database],
    offline: ['bg-rose-500', 'Server offline', Server],
  } as const;
  const [dot, label, Icon] = map[health];
  return (
    <span className="inline-flex items-center gap-2 rounded-full border border-slate-200 bg-white px-3 py-1 text-xs font-medium text-slate-600 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-300">
      <Icon className="size-3.5" />
      <span className={`size-2 rounded-full ${dot}`} />
      {label}
    </span>
  );
}
