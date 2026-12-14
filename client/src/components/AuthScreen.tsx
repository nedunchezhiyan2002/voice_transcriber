import { useState, type FormEvent } from 'react';
import { Loader2, LogIn, UserPlus } from 'lucide-react';
import { useAuth } from '../hooks/useAuth';
import { Button, Card, inputClass } from './ui';

type Mode = 'login' | 'register';

/** Sign-in / create-account form shown to signed-out visitors. */
export function AuthScreen() {
  const auth = useAuth();
  const [mode, setMode] = useState<Mode>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (mode === 'register' && password.length < 8) {
      setError('Password must be at least 8 characters.');
      return;
    }
    setBusy(true);
    try {
      if (mode === 'login') await auth.login(email, password);
      else await auth.register(email, password);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const switchMode = (m: Mode) => {
    setMode(m);
    setError(null);
  };

  return (
    <div className="mx-auto mt-6 max-w-md sm:mt-12">
      <Card className="p-6 sm:p-8">
        <h2 className="text-lg font-semibold tracking-tight">{mode === 'login' ? 'Sign in' : 'Create your account'}</h2>
        <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
          {mode === 'login'
            ? 'Sign in to record and see your saved transcriptions.'
            : 'Your transcriptions are private to your account.'}
        </p>

        {auth.error && (
          <p className="mt-4 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:bg-amber-950 dark:text-amber-300">
            Could not reach the server ({auth.error}).{' '}
            <button type="button" className="font-medium underline" onClick={auth.retry}>
              Try again
            </button>
          </p>
        )}

        <form className="mt-6 space-y-4" onSubmit={submit} noValidate>
          <label className="block">
            <span className="mb-1 block text-sm font-medium text-slate-700 dark:text-slate-300">Email</span>
            <input
              className={inputClass}
              type="email"
              autoComplete="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              disabled={busy}
            />
          </label>
          <label className="block">
            <span className="mb-1 block text-sm font-medium text-slate-700 dark:text-slate-300">Password</span>
            <input
              className={inputClass}
              type="password"
              autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
              required
              minLength={mode === 'register' ? 8 : undefined}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              disabled={busy}
            />
            {mode === 'register' && <span className="mt-1 block text-xs text-slate-500">At least 8 characters.</span>}
          </label>

          {error && (
            <p role="alert" className="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-700 dark:bg-rose-950 dark:text-rose-300">
              {error}
            </p>
          )}

          <Button type="submit" variant="primary" className="w-full" disabled={busy || !email || !password}>
            {busy ? <Loader2 className="size-4 animate-spin" /> : mode === 'login' ? <LogIn className="size-4" /> : <UserPlus className="size-4" />}
            {mode === 'login' ? 'Sign in' : 'Create account'}
          </Button>
        </form>

        <p className="mt-6 text-center text-sm text-slate-500 dark:text-slate-400">
          {mode === 'login' ? (
            <>
              New here?{' '}
              <button type="button" className="font-medium text-indigo-600 hover:underline dark:text-indigo-400" onClick={() => switchMode('register')}>
                Create an account
              </button>
            </>
          ) : (
            <>
              Already have an account?{' '}
              <button type="button" className="font-medium text-indigo-600 hover:underline dark:text-indigo-400" onClick={() => switchMode('login')}>
                Sign in
              </button>
            </>
          )}
        </p>
      </Card>
    </div>
  );
}
