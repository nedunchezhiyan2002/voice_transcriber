import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AlertTriangle, Loader2, Mic, Pause, PenLine, Play, Save, Square, Trash2, WifiOff, X } from 'lucide-react';
import { useTranscriber, type Phase } from '../hooks/useTranscriber';
import { useToast } from '../hooks/useToast';
import type { CreateInput } from '../lib/api';
import { formatClock } from '../lib/format';
import { isWebSpeechSupported } from '../lib/engines/web-speech';
import { LANGUAGE_LABELS, type AppConfig, type LanguageHint, type ProviderId } from '../lib/types';
import { Badge, Button, Card, inputClass } from './ui';
import { Waveform } from './Waveform';

interface Props {
  config: AppConfig | null;
  onSave: (input: CreateInput) => Promise<unknown>;
}

const PHASE_LABEL: Record<Phase, string> = {
  idle: 'Ready',
  starting: 'Starting…',
  connecting: 'Connecting…',
  listening: 'Listening',
  paused: 'Paused',
  reconnecting: 'Reconnecting…',
  stopping: 'Finalizing…',
  review: 'Review',
};

const FALLBACK_LANGUAGES: AppConfig['languages'] = [
  { id: 'auto', label: 'Auto (Hindi + English)' },
  { id: 'en', label: 'English' },
  { id: 'hi', label: 'Hindi' },
];

export function RecorderPanel({ config, onSave }: Props) {
  const t = useTranscriber();
  const toast = useToast();
  const [language, setLanguage] = useState<LanguageHint>('auto');
  const [provider, setProvider] = useState<ProviderId | null>(null);
  const [title, setTitle] = useState('');
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const transcriptRef = useRef<HTMLDivElement>(null);

  const providers = useMemo(
    () => (config?.providers ?? []).filter((p) => p.id !== 'browser' || isWebSpeechSupported()),
    [config],
  );
  const selected = provider ?? config?.defaultProvider ?? 'browser';
  const gemini = config?.providers.find((p) => p.id === 'gemini');
  const recording = ['starting', 'connecting', 'listening', 'paused', 'reconnecting', 'stopping'].includes(t.phase);
  const live = t.phase === 'listening' || t.phase === 'reconnecting';

  // Seed the editor when a recording finishes.
  useEffect(() => {
    if (t.phase === 'review' && t.result) {
      setDraft(t.result.content);
      setTitle('');
    }
  }, [t.phase, t.result]);

  // Keep the newest words in view.
  useEffect(() => {
    const el = transcriptRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [t.segments, t.partial]);

  const save = async () => {
    if (!t.result || !draft.trim()) return;
    setSaving(true);
    try {
      const edited = draft.trim() !== t.result.content;
      await onSave({
        title: title.trim() || undefined,
        content: draft,
        provider: t.result.durationSeconds > 0 ? t.result.provider : 'manual',
        duration_seconds: t.result.durationSeconds,
        // Let the server re-detect if the user edited the text.
        language_detected: edited ? undefined : t.result.language,
      });
      toast('Transcription saved', 'success');
      t.reset();
    } catch (err) {
      toast((err as Error).message, 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card className="flex flex-col overflow-hidden">
      <header className="flex items-center justify-between gap-3 border-b border-slate-100 px-5 py-4 dark:border-slate-800">
        <div>
          <h2 className="text-base font-semibold">Live recorder</h2>
          <p className="text-xs text-slate-500 dark:text-slate-400">English · हिंदी · Hinglish</p>
        </div>
        <StatusPill phase={t.phase} />
      </header>

      <div className="space-y-4 p-5">
        {gemini && !gemini.available && t.phase === 'idle' && (
          <Notice tone="amber" icon={<AlertTriangle className="size-4" />}>
            <strong>Gemini Live is not configured</strong> — {gemini.reason}. Recording will use{' '}
            {providers.find((p) => p.id === selected)?.label ?? 'the fallback provider'} instead.
          </Notice>
        )}
        {t.error && (
          <Notice tone="rose" icon={<WifiOff className="size-4" />} onDismiss={t.dismissError}>
            {t.error.message}
            {t.error.code?.startsWith('provider') && selected !== 'browser' && isWebSpeechSupported() && (
              <button className="ml-1 font-semibold underline" onClick={() => setProvider('browser')}>
                Switch to browser recognition
              </button>
            )}
          </Notice>
        )}
        {t.warning && (
          <Notice tone="slate" icon={<AlertTriangle className="size-4" />} onDismiss={t.dismissWarning}>
            {t.warning}
          </Notice>
        )}

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-slate-600 dark:text-slate-400">Language</span>
            <select className={inputClass} value={language} disabled={recording} onChange={(e) => setLanguage(e.target.value as LanguageHint)}>
              {(config?.languages ?? FALLBACK_LANGUAGES).map((l) => (
                <option key={l.id} value={l.id}>
                  {l.label}
                </option>
              ))}
            </select>
          </label>
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-slate-600 dark:text-slate-400">Engine</span>
            <select className={inputClass} value={selected} disabled={recording || !config} onChange={(e) => setProvider(e.target.value as ProviderId)}>
              {providers.map((p) => (
                <option key={p.id} value={p.id} disabled={!p.available}>
                  {p.label}
                  {p.available ? '' : ' (not configured)'}
                </option>
              ))}
            </select>
          </label>
        </div>

        <div className="rounded-xl bg-slate-50 p-4 dark:bg-slate-950/60">
          <div className="mb-2 flex items-center justify-between">
            <span className="font-mono text-2xl font-semibold tabular-nums" aria-label="Recording time">
              {formatClock(t.elapsedMs)}
            </span>
            {t.phase === 'paused' && <Badge tone="amber">Paused</Badge>}
          </div>
          <Waveform analyser={t.analyser} active={live} />
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {!recording && t.phase !== 'review' && (
            <>
              <Button variant="primary" onClick={() => t.start(selected, language)} disabled={!config}>
                <Mic className="size-4" /> Start recording
              </Button>
              <Button variant="ghost" onClick={t.startManual}>
                <PenLine className="size-4" /> Type manually
              </Button>
            </>
          )}
          {recording && (
            <>
              {t.phase === 'paused' ? (
                <Button onClick={t.resume}>
                  <Play className="size-4" /> Resume
                </Button>
              ) : (
                <Button onClick={t.pause} disabled={!live}>
                  <Pause className="size-4" /> Pause
                </Button>
              )}
              <Button variant="danger" onClick={() => void t.stop()} disabled={t.phase === 'stopping' || t.phase === 'starting'}>
                {t.phase === 'stopping' ? <Loader2 className="size-4 animate-spin" /> : <Square className="size-4 fill-current" />} Stop
              </Button>
            </>
          )}
        </div>

        {t.phase !== 'review' ? (
          <div
            ref={transcriptRef}
            aria-live="polite"
            className="h-56 overflow-y-auto rounded-xl border border-dashed border-slate-200 p-4 text-[15px] leading-relaxed dark:border-slate-800"
          >
            {t.segments.length === 0 && !t.partial ? (
              <p className="text-sm text-slate-400">
                {recording ? 'Start speaking — the transcript appears here in real time.' : 'Press “Start recording” and speak in English, Hindi or a mix of both.'}
              </p>
            ) : (
              <>
                {t.segments.map((s) => (
                  <p key={s.id} className="mb-1.5">
                    {s.text}
                    {s.language && s.language !== 'unknown' && (
                      <span className="ml-2 align-middle text-[10px] font-semibold uppercase tracking-wide text-slate-400">
                        {LANGUAGE_LABELS[s.language]}
                      </span>
                    )}
                  </p>
                ))}
                {t.partial && <p className="text-slate-400 italic dark:text-slate-500">{t.partial}</p>}
              </>
            )}
          </div>
        ) : (
          <div className="space-y-3">
            <input className={inputClass} placeholder="Title (optional — generated from the text)" value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} />
            <textarea
              className={`${inputClass} min-h-48 font-[inherit] text-[15px] leading-relaxed`}
              value={draft}
              placeholder="Type or paste a transcript…"
              onChange={(e) => setDraft(e.target.value)}
              autoFocus
            />
            <div className="flex flex-wrap gap-2">
              <Button variant="primary" onClick={save} disabled={saving || !draft.trim()}>
                {saving ? <Loader2 className="size-4 animate-spin" /> : <Save className="size-4" />} Save transcription
              </Button>
              <Button variant="ghost" onClick={t.reset} disabled={saving}>
                <Trash2 className="size-4" /> Discard
              </Button>
            </div>
          </div>
        )}
      </div>
    </Card>
  );
}

function StatusPill({ phase }: { phase: Phase }) {
  const live = phase === 'listening';
  const warn = phase === 'reconnecting' || phase === 'paused';
  return (
    <span className="inline-flex items-center gap-2 rounded-full bg-slate-100 px-3 py-1 text-xs font-medium dark:bg-slate-800">
      <span className={`relative inline-flex size-2 rounded-full ${live ? 'pulse-ring bg-rose-500 text-rose-500' : warn ? 'bg-amber-500' : 'bg-slate-400'}`} />
      {PHASE_LABEL[phase]}
    </span>
  );
}

function Notice({
  tone,
  icon,
  children,
  onDismiss,
}: {
  tone: 'amber' | 'rose' | 'slate';
  icon: ReactNode;
  children: ReactNode;
  onDismiss?: () => void;
}) {
  const tones = {
    amber: 'border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-900 dark:bg-amber-950/50 dark:text-amber-200',
    rose: 'border-rose-200 bg-rose-50 text-rose-900 dark:border-rose-900 dark:bg-rose-950/50 dark:text-rose-200',
    slate: 'border-slate-200 bg-slate-50 text-slate-700 dark:border-slate-700 dark:bg-slate-800/60 dark:text-slate-300',
  };
  return (
    <div role="alert" className={`flex items-start gap-2 rounded-lg border px-3 py-2.5 text-sm ${tones[tone]}`}>
      <span className="mt-0.5 shrink-0">{icon}</span>
      <div className="flex-1">{children}</div>
      {onDismiss && (
        <button onClick={onDismiss} aria-label="Dismiss" className="opacity-60 hover:opacity-100">
          <X className="size-4" />
        </button>
      )}
    </div>
  );
}
