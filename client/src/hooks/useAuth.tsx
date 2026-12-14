import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { api, UNAUTHORIZED_EVENT } from '../lib/api';
import type { User } from '../lib/types';

type Status = 'loading' | 'signedIn' | 'signedOut';

interface AuthState {
  status: Status;
  user: User | null;
  /** Set when the server could not be reached while checking the session. */
  error: string | null;
  login(email: string, password: string): Promise<void>;
  register(email: string, password: string): Promise<void>;
  logout(): Promise<void>;
  retry(): void;
}

const AuthContext = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [status, setStatus] = useState<Status>('loading');
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    api
      .me()
      .then(({ user }) => {
        if (cancelled) return;
        setUser(user);
        setStatus(user ? 'signedIn' : 'signedOut');
        setError(null);
      })
      .catch((err: Error) => {
        if (cancelled) return;
        setStatus('signedOut');
        setError(err.message);
      });
    return () => {
      cancelled = true;
    };
  }, [attempt]);

  // Any API call answered with 401 means the session is gone: show the sign-in screen.
  useEffect(() => {
    const onUnauthorized = () => {
      setUser(null);
      setStatus('signedOut');
    };
    window.addEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
    return () => window.removeEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
  }, []);

  const signedIn = (u: User) => {
    setUser(u);
    setStatus('signedIn');
    setError(null);
  };

  const login = useCallback(async (email: string, password: string) => signedIn((await api.login(email, password)).user), []);
  const register = useCallback(async (email: string, password: string) => signedIn((await api.register(email, password)).user), []);
  const logout = useCallback(async () => {
    try {
      await api.logout();
    } finally {
      setUser(null);
      setStatus('signedOut');
    }
  }, []);
  const retry = useCallback(() => {
    setStatus('loading');
    setAttempt((n) => n + 1);
  }, []);

  const value = useMemo(() => ({ status, user, error, login, register, logout, retry }), [status, user, error, login, register, logout, retry]);
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside <AuthProvider>');
  return ctx;
}
