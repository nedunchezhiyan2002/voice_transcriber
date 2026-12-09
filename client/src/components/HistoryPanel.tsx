import { useState } from 'react';
import { ChevronLeft, ChevronRight, History, Loader2, RefreshCw, Search } from 'lucide-react';
import type { useTranscriptions } from '../hooks/useTranscriptions';
import { useToast } from '../hooks/useToast';
import { LANGUAGE_LABELS, type DetectedLanguage, type Transcription } from '../lib/types';
import { ConfirmDialog } from './ConfirmDialog';
import { TranscriptionCard } from './TranscriptionCard';
import { Button, Card, IconButton, inputClass } from './ui';

interface Props {
  history: ReturnType<typeof useTranscriptions>;
  serverTts: boolean;
}

export function HistoryPanel({ history, serverTts }: Props) {
  const toast = useToast();
  const [pendingDelete, setPendingDelete] = useState<Transcription | null>(null);
  const [deleting, setDeleting] = useState(false);
  const { data, loading, error, query, setQuery, language, setLanguage, page, setPage } = history;

  const confirmDelete = async () => {
    if (!pendingDelete) return;
    setDeleting(true);
    try {
      await history.remove(pendingDelete.id);
      toast('Transcription deleted', 'success');
      setPendingDelete(null);
    } catch (err) {
      toast((err as Error).message, 'error');
    } finally {
      setDeleting(false);
    }
  };

  const filtered = !!query.trim() || !!language;

  return (
    <Card className="flex min-h-[32rem] flex-col">
      <header className="flex flex-wrap items-center gap-3 border-b border-slate-100 px-5 py-4 dark:border-slate-800">
        <div className="mr-auto">
          <h2 className="text-base font-semibold">History</h2>
          <p className="text-xs text-slate-500 dark:text-slate-400">{data ? `${data.total} saved transcription${data.total === 1 ? '' : 's'}` : 'Loading…'}</p>
        </div>
        <IconButton label="Refresh" onClick={() => void history.reload()} disabled={loading}>
          <RefreshCw className={`size-4 ${loading ? 'animate-spin' : ''}`} />
        </IconButton>
      </header>

      <div className="flex flex-col gap-2 px-5 pt-4 sm:flex-row">
        <label className="relative flex-1">
          <span className="sr-only">Search transcriptions</span>
          <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-slate-400" />
          <input type="search" className={`${inputClass} pl-9`} placeholder="Search titles and text…" value={query} onChange={(e) => setQuery(e.target.value)} />
        </label>
        <label className="sm:w-44">
          <span className="sr-only">Filter by language</span>
          <select className={inputClass} value={language} onChange={(e) => setLanguage(e.target.value as DetectedLanguage | '')}>
            <option value="">All languages</option>
            {(['en', 'hi', 'hi-en', 'unknown'] as const).map((l) => (
              <option key={l} value={l}>
                {LANGUAGE_LABELS[l]}
              </option>
            ))}
          </select>
        </label>
      </div>

      <div className="flex-1 space-y-3 p-5">
        {error && (
          <div role="alert" className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2.5 text-sm text-rose-800 dark:border-rose-900 dark:bg-rose-950/50 dark:text-rose-200">
            {error}{' '}
            <button className="font-semibold underline" onClick={() => void history.reload()}>
              Retry
            </button>
          </div>
        )}
        {!data && loading && (
          <div className="flex justify-center py-16 text-slate-400">
            <Loader2 className="size-6 animate-spin" />
          </div>
        )}
        {data && data.items.length === 0 && (
          <div className="flex flex-col items-center justify-center py-16 text-center text-slate-500 dark:text-slate-400">
            <History className="mb-3 size-10 text-slate-300 dark:text-slate-700" />
            <p className="font-medium">{filtered ? 'No transcriptions match your filters' : 'No transcriptions yet'}</p>
            <p className="mt-1 text-sm">{filtered ? 'Try a different search term or language.' : 'Record something and save it to see it here.'}</p>
          </div>
        )}
        <div className={`space-y-3 transition-opacity ${loading && data ? 'opacity-60' : ''}`}>
          {data?.items.map((item) => (
            <TranscriptionCard key={`${item.id}:${item.updated_at}`} item={item} serverTts={serverTts} onUpdate={history.update} onDelete={setPendingDelete} />
          ))}
        </div>
      </div>

      {data && data.totalPages > 1 && (
        <footer className="flex items-center justify-between border-t border-slate-100 px-5 py-3 text-sm dark:border-slate-800">
          <Button size="sm" onClick={() => setPage(page - 1)} disabled={page <= 1 || loading}>
            <ChevronLeft className="size-4" /> Previous
          </Button>
          <span className="text-slate-500 dark:text-slate-400">
            Page {data.page} of {data.totalPages}
          </span>
          <Button size="sm" onClick={() => setPage(page + 1)} disabled={page >= data.totalPages || loading}>
            Next <ChevronRight className="size-4" />
          </Button>
        </footer>
      )}

      <ConfirmDialog
        open={!!pendingDelete}
        title="Delete transcription?"
        message={pendingDelete ? `“${pendingDelete.title}” will be permanently deleted. This cannot be undone.` : ''}
        busy={deleting}
        onConfirm={confirmDelete}
        onCancel={() => setPendingDelete(null)}
      />
    </Card>
  );
}
