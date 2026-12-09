import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type CreateInput } from '../lib/api';
import type { DetectedLanguage, Paginated, Transcription } from '../lib/types';

const PAGE_SIZE = 8;

export function useDebounced<T>(value: T, ms = 300): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const id = window.setTimeout(() => setV(value), ms);
    return () => window.clearTimeout(id);
  }, [value, ms]);
  return v;
}

/** History list state: search, language filter, pagination and CRUD mutations. */
export function useTranscriptions() {
  const [query, setQuery] = useState('');
  const [language, setLanguage] = useState<DetectedLanguage | ''>('');
  const [page, setPage] = useState(1);
  const [data, setData] = useState<Paginated<Transcription> | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const debouncedQuery = useDebounced(query.trim());
  const requestId = useRef(0);

  const load = useCallback(async () => {
    const id = ++requestId.current;
    setLoading(true);
    try {
      const res = await api.list({ q: debouncedQuery, language, page, pageSize: PAGE_SIZE });
      if (id !== requestId.current) return;
      // Deleting the last item on a page: step back a page.
      if (res.items.length === 0 && page > 1) {
        setPage(page - 1);
        return;
      }
      setData(res);
      setError(null);
    } catch (err) {
      if (id === requestId.current) setError((err as Error).message);
    } finally {
      if (id === requestId.current) setLoading(false);
    }
  }, [debouncedQuery, language, page]);

  useEffect(() => {
    void load();
  }, [load]);

  // Reset to the first page when filters change.
  useEffect(() => setPage(1), [debouncedQuery, language]);

  const create = useCallback(
    async (input: CreateInput) => {
      const created = await api.create(input);
      if (page !== 1) setPage(1);
      else await load();
      return created;
    },
    [load, page],
  );

  const update = useCallback(async (id: string, patch: { title?: string; content?: string }) => {
    const updated = await api.update(id, patch);
    setData((d) => (d ? { ...d, items: d.items.map((t) => (t.id === id ? updated : t)) } : d));
    return updated;
  }, []);

  const remove = useCallback(
    async (id: string) => {
      await api.remove(id);
      await load();
    },
    [load],
  );

  return { query, setQuery, language, setLanguage, page, setPage, data, loading, error, reload: load, create, update, remove };
}
