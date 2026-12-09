import type { LanguageHint } from '../types';
import type { EngineEvents, TranscriptionEngine } from './types';

// Minimal typings for the (still prefixed in Chrome) Web Speech API.
interface SpeechRecognitionResultLike {
  readonly isFinal: boolean;
  readonly 0: { transcript: string };
}
interface SpeechRecognitionEventLike extends Event {
  readonly resultIndex: number;
  readonly results: { readonly length: number; [i: number]: SpeechRecognitionResultLike };
}
interface SpeechRecognitionLike extends EventTarget {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  start(): void;
  stop(): void;
  abort(): void;
  onresult: ((e: SpeechRecognitionEventLike) => void) | null;
  onerror: ((e: Event & { error: string }) => void) | null;
  onend: (() => void) | null;
}
type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

function getCtor(): SpeechRecognitionCtor | undefined {
  const w = window as unknown as { SpeechRecognition?: SpeechRecognitionCtor; webkitSpeechRecognition?: SpeechRecognitionCtor };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition;
}

export const isWebSpeechSupported = () => !!getCtor();

/** Web Speech recognition locales: hi-IN also handles English words inside Hindi speech. */
const LOCALES: Record<LanguageHint, string> = { auto: 'hi-IN', en: 'en-IN', hi: 'hi-IN' };

/**
 * Browser-native fallback used when no server provider is configured.
 * Recognition auto-restarts because browsers end sessions after silences.
 */
export class WebSpeechEngine implements TranscriptionEngine {
  private rec?: SpeechRecognitionLike;
  private active = false;
  private paused = false;
  private partial = '';
  private stopResolver?: () => void;

  constructor(private readonly events: EngineEvents) {}

  async start(language: LanguageHint) {
    const Ctor = getCtor();
    if (!Ctor) throw Object.assign(new Error('Speech recognition is not supported in this browser (try Chrome or Edge).'), { code: 'unsupported' });
    const rec = new Ctor();
    rec.lang = LOCALES[language];
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;

    rec.onresult = (e) => {
      let interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i]!;
        const text = r[0].transcript.trim();
        if (!text) continue;
        if (r.isFinal) {
          this.events.onFinal(text);
          this.partial = '';
        } else {
          interim += `${text} `;
        }
      }
      this.partial = interim.trim();
      this.events.onPartial(this.partial);
    };
    rec.onerror = (e) => {
      if (e.error === 'no-speech' || e.error === 'aborted') return;
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
        this.active = false;
        this.events.onFatal('Speech recognition permission denied.', e.error);
      } else if (e.error === 'network') {
        this.events.onWarning('Browser speech service unreachable (it needs an internet connection in Chrome).');
      } else {
        this.events.onWarning(`Speech recognition error: ${e.error}`);
      }
    };
    rec.onend = () => {
      if (this.active && !this.paused) {
        try {
          rec.start();
        } catch {
          /* already started */
        }
        return;
      }
      this.stopResolver?.();
    };

    this.rec = rec;
    this.active = true;
    rec.start();
    this.events.onStatus('listening');
  }

  pushAudio() {
    /* the browser captures audio itself */
  }

  pause() {
    this.paused = true;
    this.rec?.stop();
    this.events.onStatus('paused');
  }

  resume() {
    this.paused = false;
    try {
      this.rec?.start();
    } catch {
      /* still running */
    }
    this.events.onStatus('listening');
  }

  async stop() {
    this.active = false;
    if (this.rec) {
      await new Promise<void>((resolve) => {
        const t = window.setTimeout(resolve, 2500);
        this.stopResolver = () => {
          window.clearTimeout(t);
          resolve();
        };
        this.rec!.stop();
      });
    }
    if (this.partial) this.events.onFinal(this.partial);
    this.partial = '';
    this.dispose();
    return {};
  }

  dispose() {
    this.active = false;
    this.rec?.abort();
    this.rec = undefined;
  }
}
