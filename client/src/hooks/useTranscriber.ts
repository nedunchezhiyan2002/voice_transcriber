import { useCallback, useEffect, useRef, useState } from 'react';
import { MicRecorder } from '../audio/mic-recorder';
import { ServerStreamEngine } from '../lib/engines/server-stream';
import type { EngineStatus, SessionStats, TranscriptionEngine } from '../lib/engines/types';
import { WebSpeechEngine } from '../lib/engines/web-speech';
import type { DetectedLanguage, LanguageHint, ProviderId, Segment } from '../lib/types';

export type Phase = 'idle' | 'starting' | EngineStatus | 'stopping' | 'review';

export interface FinishedRecording {
  content: string;
  provider: ProviderId;
  durationSeconds: number;
  language?: DetectedLanguage;
}

/**
 * Orchestrates microphone capture, the selected transcription engine and the
 * recording timer. Exposes everything the recorder UI needs.
 */
export function useTranscriber() {
  const [phase, setPhase] = useState<Phase>('idle');
  const [segments, setSegments] = useState<Segment[]>([]);
  const [partial, setPartial] = useState('');
  const [elapsedMs, setElapsedMs] = useState(0);
  const [error, setError] = useState<{ message: string; code?: string } | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const [result, setResult] = useState<FinishedRecording | null>(null);
  const [analyser, setAnalyser] = useState<AnalyserNode | undefined>();

  const engineRef = useRef<TranscriptionEngine | null>(null);
  const micRef = useRef<MicRecorder | null>(null);
  const providerRef = useRef<ProviderId>('browser');
  const segmentsRef = useRef<Segment[]>([]);
  const timer = useRef({ startedAt: 0, accumulated: 0, running: false });
  const segId = useRef(0);

  // Recording timer that excludes paused time.
  useEffect(() => {
    if (phase !== 'listening' && phase !== 'reconnecting') return;
    const id = window.setInterval(() => {
      const t = timer.current;
      setElapsedMs(t.accumulated + (t.running ? performance.now() - t.startedAt : 0));
    }, 250);
    return () => window.clearInterval(id);
  }, [phase]);

  const timerStart = () => {
    if (!timer.current.running) timer.current = { ...timer.current, startedAt: performance.now(), running: true };
  };
  const timerStop = () => {
    const t = timer.current;
    if (t.running) timer.current = { startedAt: 0, accumulated: t.accumulated + performance.now() - t.startedAt, running: false };
    setElapsedMs(timer.current.accumulated);
  };

  const teardown = useCallback(async () => {
    engineRef.current?.dispose();
    engineRef.current = null;
    await micRef.current?.stop();
    micRef.current = null;
    setAnalyser(undefined);
    timerStop();
  }, []);

  const start = useCallback(
    async (provider: ProviderId, language: LanguageHint) => {
      setError(null);
      setWarning(null);
      setSegments([]);
      segmentsRef.current = [];
      setPartial('');
      setResult(null);
      setElapsedMs(0);
      timer.current = { startedAt: 0, accumulated: 0, running: false };
      providerRef.current = provider;
      setPhase('starting');

      const events = {
        onStatus: (s: EngineStatus) => {
          setPhase((p) => (p === 'stopping' || p === 'review' || p === 'idle' ? p : s));
          if (s === 'listening') timerStart();
          else if (s === 'paused') timerStop();
        },
        onPartial: (text: string) => setPartial(text),
        onFinal: (text: string, lang?: DetectedLanguage) => {
          const seg = { id: `s${segId.current++}`, text, language: lang };
          segmentsRef.current = [...segmentsRef.current, seg];
          setSegments(segmentsRef.current);
          setPartial('');
        },
        onWarning: (m: string) => setWarning(m),
        onFatal: (message: string, code?: string) => {
          setError({ message, code });
          void finishInternal(true);
        },
      };

      const engine: TranscriptionEngine =
        provider === 'browser' ? new WebSpeechEngine(events) : new ServerStreamEngine(provider, events);
      engineRef.current = engine;
      const mic = new MicRecorder({ onChunk: (pcm) => engineRef.current?.pushAudio(pcm) });
      micRef.current = mic;

      try {
        await mic.start();
        setAnalyser(mic.analyser);
        await engine.start(language);
      } catch (err) {
        await teardown();
        setError({ message: (err as Error).message, code: (err as { code?: string }).code });
        setPhase('idle');
      }
    },
    [teardown],
  );

  const finishInternal = useCallback(
    async (afterError = false) => {
      const engine = engineRef.current;
      if (!engine) return;
      setPhase('stopping');
      timerStop();
      micRef.current?.pause();
      let language: DetectedLanguage | undefined;
      let stats: SessionStats | undefined;
      try {
        ({ language, stats } = afterError ? { language: undefined, stats: undefined } : await engine.stop());
      } catch {
        /* engine already gone */
      }
      await teardown();
      const content = segmentsRef.current.map((s) => s.text).join('\n').trim();
      if (content) {
        setResult({
          content,
          provider: providerRef.current,
          durationSeconds: Math.round(timer.current.accumulated / 10) / 100,
          language,
        });
        setPhase('review');
      } else {
        setPhase('idle');
        if (!afterError) setWarning(explainNoSpeech(stats));
      }
    },
    [teardown],
  );

  const pause = useCallback(() => {
    micRef.current?.pause();
    engineRef.current?.pause();
  }, []);

  const resume = useCallback(() => {
    micRef.current?.resume();
    engineRef.current?.resume();
  }, []);

  const stop = useCallback(() => finishInternal(false), [finishInternal]);

  /** Open the review editor without recording (manual entry). */
  const startManual = useCallback(() => {
    setError(null);
    setWarning(null);
    setSegments([]);
    setResult({ content: '', provider: 'browser', durationSeconds: 0 });
    setPhase('review');
  }, []);

  const reset = useCallback(() => {
    setResult(null);
    setSegments([]);
    segmentsRef.current = [];
    setPartial('');
    setElapsedMs(0);
    setPhase('idle');
  }, []);

  useEffect(() => () => void teardown(), [teardown]);

  return {
    phase,
    segments,
    partial,
    elapsedMs,
    error,
    warning,
    result,
    analyser,
    start,
    pause,
    resume,
    stop,
    reset,
    startManual,
    dismissWarning: () => setWarning(null),
    dismissError: () => setError(null),
  };
}

/** Turns server diagnostics into an actionable message when nothing was transcribed. */
export function explainNoSpeech(stats?: SessionStats): string {
  if (!stats) return 'No speech was recognised.';
  const level = `peak mic level ${(stats.peakLevel * 100).toFixed(1)}%`;
  if (stats.audioSeconds < 0.5) {
    return 'No speech was recognised: no audio reached the server. Check that the microphone is allowed for this site.';
  }
  if (stats.peakLevel < 0.01) {
    return `No speech was recognised: the microphone is silent (${stats.audioSeconds.toFixed(1)}s received, ${level}). Check the selected input device and that it isn't muted.`;
  }
  return `No speech was recognised: ${stats.audioSeconds.toFixed(1)}s of audio reached the server (${level}) but the speech service returned no text. Try speaking closer to the mic and pausing briefly before pressing Stop.`;
}
