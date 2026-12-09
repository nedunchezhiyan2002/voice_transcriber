import { useState } from 'react';
import { Check, ChevronDown, ChevronUp, Clock, Copy, FileJson, FileText, Loader2, Pencil, Trash2, X } from 'lucide-react';
import { useToast } from '../hooks/useToast';
import { copyText, exportJson, exportTxt, formatDuration, formatRelative } from '../lib/format';
import { LANGUAGE_LABELS, PROVIDER_LABELS, type Transcription } from '../lib/types';
import { ReadAloudButton } from './ReadAloudButton';
import { Badge, Button, IconButton, inputClass } from './ui';

interface Props {
  item: Transcription;
  serverTts: boolean;
  onUpdate: (id: string, patch: { title?: string; content?: string }) => Promise<unknown>;
  onDelete: (item: Transcription) => void;
}

const LANG_TONE = { en: 'indigo', hi: 'amber', 'hi-en': 'emerald', unknown: 'slate' } as const;

export function TranscriptionCard({ item, serverTts, onUpdate, onDelete }: Props) {
  const toast = useToast();
  const [editing, setEditing] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [title, setTitle] = useState(item.title);
  const [content, setContent] = useState(item.content);
  const [saving, setSaving] = useState(false);
  const long = item.content.length > 280 || item.content.split('\n').length > 4;

  const beginEdit = () => {
    setTitle(item.title);
    setContent(item.content);
    setEditing(true);
  };

  const save = async () => {
    const patch: { title?: string; content?: string } = {};
    if (title.trim() !== item.title) patch.title = title.trim();
    if (content.trim() !== item.content) patch.content = content;
    if (!patch.title && !patch.content) {
      setEditing(false);
      return;
    }
    setSaving(true);
    try {
      await onUpdate(item.id, patch);
      setEditing(false);
      toast('Changes saved', 'success');
    } catch (err) {
      toast((err as Error).message, 'error');
    } finally {
      setSaving(false);
    }
  };

  const copy = async () => {
    toast((await copyText(item.content)) ? 'Copied to clipboard' : 'Copy failed', 'info');
  };

  return (
    <article className="group rounded-xl border border-slate-200 bg-white p-4 transition hover:border-slate-300 dark:border-slate-800 dark:bg-slate-900 dark:hover:border-slate-700">
      {editing ? (
        <div
          className="space-y-2"
          onKeyDown={(e) => {
            if (e.key === 'Escape') setEditing(false);
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void save();
          }}
        >
          <input className={`${inputClass} font-semibold`} value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} aria-label="Title" autoFocus />
          <textarea className={`${inputClass} min-h-36 text-[15px] leading-relaxed`} value={content} onChange={(e) => setContent(e.target.value)} aria-label="Transcript" />
          <div className="flex items-center gap-2">
            <Button variant="primary" size="sm" onClick={save} disabled={saving || !title.trim() || !content.trim()}>
              {saving ? <Loader2 className="size-3.5 animate-spin" /> : <Check className="size-3.5" />} Save
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setEditing(false)} disabled={saving}>
              <X className="size-3.5" /> Cancel
            </Button>
            <span className="ml-auto text-xs text-slate-400">Ctrl+Enter to save · Esc to cancel</span>
          </div>
        </div>
      ) : (
        <>
          <div className="flex items-start gap-2">
            <h3 className="min-w-0 flex-1 truncate font-semibold" title={item.title}>
              <button className="truncate text-left hover:text-indigo-600 dark:hover:text-indigo-400" onClick={beginEdit} title="Click to edit">
                {item.title}
              </button>
            </h3>
            <div className="-mr-1 -mt-1 flex shrink-0 items-center opacity-100 sm:opacity-60 sm:group-hover:opacity-100">
              <ReadAloudButton id={item.id} text={item.content} serverTts={serverTts} />
              <IconButton label="Copy to clipboard" onClick={copy}>
                <Copy className="size-4" />
              </IconButton>
              <IconButton label="Export .txt" onClick={() => exportTxt(item)}>
                <FileText className="size-4" />
              </IconButton>
              <IconButton label="Export .json" onClick={() => exportJson(item)}>
                <FileJson className="size-4" />
              </IconButton>
              <IconButton label="Edit" onClick={beginEdit}>
                <Pencil className="size-4" />
              </IconButton>
              <IconButton label="Delete" onClick={() => onDelete(item)} className="hover:!text-rose-600">
                <Trash2 className="size-4" />
              </IconButton>
            </div>
          </div>
          <p className={`mt-1.5 whitespace-pre-line text-sm leading-relaxed text-slate-700 dark:text-slate-300 ${!expanded && long ? 'line-clamp-4' : ''}`}>
            {item.content}
          </p>
          {long && (
            <button className="mt-1 inline-flex items-center gap-1 text-xs font-medium text-indigo-600 dark:text-indigo-400" onClick={() => setExpanded((v) => !v)}>
              {expanded ? <ChevronUp className="size-3" /> : <ChevronDown className="size-3" />}
              {expanded ? 'Show less' : 'Show more'}
            </button>
          )}
          <footer className="mt-3 flex flex-wrap items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400">
            <Badge tone={LANG_TONE[item.language_detected]}>{LANGUAGE_LABELS[item.language_detected]}</Badge>
            <Badge>{PROVIDER_LABELS[item.provider] ?? item.provider}</Badge>
            {item.duration_seconds > 0 && (
              <Badge>
                <Clock className="size-3" />
                {formatDuration(item.duration_seconds)}
              </Badge>
            )}
            <Badge>{item.word_count} words</Badge>
            <time className="ml-auto" dateTime={item.created_at} title={new Date(item.created_at).toLocaleString()}>
              {formatRelative(item.created_at)}
              {item.updated_at !== item.created_at && ' · edited'}
            </time>
          </footer>
        </>
      )}
    </article>
  );
}
