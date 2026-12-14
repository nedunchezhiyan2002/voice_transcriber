import type { AppConfig, DetectedLanguage, Paginated, ProviderId, Transcription, User } from './types';

/** Fired when the server answers 401: the session expired or was signed out elsewhere. */
export const UNAUTHORIZED_EVENT = 'vaani:unauthorized';

/**
 * API base URL. Empty means same origin (Vite dev proxy or Express serving the build).
 * Set VITE_API_URL when the frontend is hosted separately (e.g. Vercel → Render).
 */
export const API_BASE = (import.meta.env.VITE_API_URL ?? '').replace(/\/+$/, '');

export function wsUrl(path: string): string {
  const explicit = import.meta.env.VITE_WS_URL as string | undefined;
  if (explicit) return `${explicit.replace(/\/+$/, '')}${path}`;
  const base = API_BASE ? new URL(API_BASE) : new URL(window.location.href);
  const protocol = base.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${base.host}${path}`;
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      ...init,
      // Send the session cookie, also when the API is on another origin (VITE_API_URL).
      credentials: 'include',
      headers: { ...(init.body ? { 'content-type': 'application/json' } : {}), ...init.headers },
    });
  } catch {
    throw new ApiError(0, 'network_error', 'Cannot reach the server. Check your connection.');
  }
  if (res.status === 204) return undefined as T;
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const err = body?.error;
    if (res.status === 401 && !path.startsWith('/api/auth/')) window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
    throw new ApiError(res.status, err?.code ?? 'http_error', err?.message ?? `Request failed (${res.status})`);
  }
  return body as T;
}

export interface ListParams {
  q?: string;
  language?: DetectedLanguage | '';
  page?: number;
  pageSize?: number;
}

export interface CreateInput {
  title?: string;
  content: string;
  provider: ProviderId | 'manual';
  duration_seconds?: number;
  language_detected?: DetectedLanguage;
}

export const api = {
  me: () => request<{ user: User | null }>('/api/auth/me'),
  login: (email: string, password: string) =>
    request<{ user: User }>('/api/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) }),
  register: (email: string, password: string) =>
    request<{ user: User }>('/api/auth/register', { method: 'POST', body: JSON.stringify({ email, password }) }),
  logout: () => request<void>('/api/auth/logout', { method: 'POST' }),
  config: () => request<AppConfig>('/api/config'),
  health: () => request<{ status: string; database: string }>('/api/health'),
  list(params: ListParams) {
    const qs = new URLSearchParams();
    if (params.q) qs.set('q', params.q);
    if (params.language) qs.set('language', params.language);
    qs.set('page', String(params.page ?? 1));
    qs.set('pageSize', String(params.pageSize ?? 10));
    return request<Paginated<Transcription>>(`/api/transcriptions?${qs}`);
  },
  get: (id: string) => request<Transcription>(`/api/transcriptions/${id}`),
  create: (input: CreateInput) => request<Transcription>('/api/transcriptions', { method: 'POST', body: JSON.stringify(input) }),
  update: (id: string, patch: { title?: string; content?: string }) =>
    request<Transcription>(`/api/transcriptions/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  remove: (id: string) => request<void>(`/api/transcriptions/${id}`, { method: 'DELETE' }),
  async tts(text: string): Promise<Blob> {
    const res = await fetch(`${API_BASE}/api/tts`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text }),
    });
    if (!res.ok) throw new ApiError(res.status, 'tts_failed', 'Speech synthesis failed');
    return res.blob();
  },
};
