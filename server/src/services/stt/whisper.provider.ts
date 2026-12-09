import type { Logger } from '../../lib/logger.js';
import { normalizeLanguageCode } from '../../lib/text.js';
import { pcm16Rms, pcm16ToWav } from '../../lib/wav.js';
import {
  STTError,
  type STTProvider,
  type STTSession,
  type STTSessionEvents,
  type STTSessionOptions,
} from './types.js';

export interface WhisperProviderConfig {
  /** Base URL of an OpenAI-compatible server, e.g. http://localhost:8000 (faster-whisper-server / speaches). */
  url?: string;
  model: string;
  /** Injected for tests. */
  fetchImpl?: typeof fetch;
}

/** Energy-based segmentation parameters (milliseconds). */
const SILENCE_HANG_MS = 700;
const MIN_SPEECH_MS = 300;
const MAX_SEGMENT_MS = 20_000;
const PRE_ROLL_MS = 250;
const MIN_THRESHOLD = 0.012;

export function transcriptionEndpoint(base: string): string {
  const trimmed = base.replace(/\/+$/, '');
  if (trimmed.endsWith('/audio/transcriptions')) return trimmed;
  if (trimmed.endsWith('/v1')) return `${trimmed}/audio/transcriptions`;
  return `${trimmed}/v1/audio/transcriptions`;
}

/**
 * Self-hosted fallback. Whisper is not a streaming model, so audio is segmented on
 * pauses with a simple adaptive energy VAD and each utterance is transcribed as a WAV file.
 */
export class WhisperHttpProvider implements STTProvider {
  readonly id = 'whisper' as const;
  readonly label = 'Whisper (self-hosted)';

  constructor(
    private readonly config: WhisperProviderConfig,
    private readonly logger: Logger,
  ) {}

  unavailableReason() {
    return this.config.url ? undefined : 'WHISPER_URL is not configured on the server';
  }

  async startSession(options: STTSessionOptions, events: STTSessionEvents): Promise<STTSession> {
    if (!this.config.url) throw new STTError('provider_unavailable', this.unavailableReason()!);
    events.onStatus('ready');
    return new WhisperSession(
      transcriptionEndpoint(this.config.url),
      this.config.model,
      this.config.fetchImpl ?? fetch,
      options,
      events,
      this.logger,
    );
  }
}

export class WhisperSession implements STTSession {
  private segment: Buffer[] = [];
  private segmentMs = 0;
  private speechMs = 0;
  private silenceMs = 0;
  private inSpeech = false;
  private preRoll: Buffer[] = [];
  private preRollMs = 0;
  private noiseFloor = 0.005;
  private queue: Promise<void> = Promise.resolve();
  private closed = false;
  /** True while finish() drains queued requests; results are still delivered. */
  private flushing = false;
  private readonly bytesPerMs: number;

  constructor(
    private readonly endpoint: string,
    private readonly model: string,
    private readonly fetchImpl: typeof fetch,
    private readonly options: STTSessionOptions,
    private readonly events: STTSessionEvents,
    private readonly logger: Logger,
  ) {
    this.bytesPerMs = (options.sampleRate * 2) / 1000;
  }

  sendAudio(pcm: Buffer) {
    if (this.closed || pcm.length === 0) return;
    const ms = pcm.length / this.bytesPerMs;
    const rms = pcm16Rms(pcm);
    const threshold = Math.max(MIN_THRESHOLD, this.noiseFloor * 3);
    const speaking = rms > threshold;
    if (!speaking) this.noiseFloor = this.noiseFloor * 0.95 + rms * 0.05;

    if (!this.inSpeech) {
      if (speaking) {
        this.inSpeech = true;
        this.segment = [...this.preRoll, pcm];
        this.segmentMs = this.preRollMs + ms;
        this.speechMs = ms;
        this.silenceMs = 0;
        this.preRoll = [];
        this.preRollMs = 0;
      } else {
        this.preRoll.push(pcm);
        this.preRollMs += ms;
        while (this.preRollMs > PRE_ROLL_MS && this.preRoll.length > 1) {
          this.preRollMs -= this.preRoll.shift()!.length / this.bytesPerMs;
        }
      }
      return;
    }

    this.segment.push(pcm);
    this.segmentMs += ms;
    if (speaking) {
      this.speechMs += ms;
      this.silenceMs = 0;
    } else {
      this.silenceMs += ms;
    }
    if (this.silenceMs >= SILENCE_HANG_MS || this.segmentMs >= MAX_SEGMENT_MS) this.flushSegment();
  }

  private flushSegment() {
    const audio = Buffer.concat(this.segment);
    const enoughSpeech = this.speechMs >= MIN_SPEECH_MS;
    this.segment = [];
    this.segmentMs = 0;
    this.speechMs = 0;
    this.silenceMs = 0;
    this.inSpeech = false;
    if (!enoughSpeech || audio.length === 0) return;
    // Serialize requests so finals are emitted in spoken order.
    this.queue = this.queue.then(() => this.transcribe(audio));
  }

  private async transcribe(pcm: Buffer) {
    if (this.closed) return;
    this.events.onPartial('…');
    const form = new FormData();
    const wav = pcm16ToWav(pcm, this.options.sampleRate);
    form.append('file', new Blob([new Uint8Array(wav)], { type: 'audio/wav' }), 'segment.wav');
    form.append('model', this.model);
    form.append('response_format', 'verbose_json');
    if (this.options.language !== 'auto') form.append('language', this.options.language);
    if (this.options.language !== 'en') {
      // Biases Whisper towards Devanagari for Hindi while allowing English loanwords.
      form.append('prompt', 'नमस्ते, यह हिंदी और English mixed बातचीत है।');
    }

    try {
      const res = await this.fetchImpl(this.endpoint, { method: 'POST', body: form, signal: AbortSignal.timeout(60_000) });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new Error(`HTTP ${res.status} ${body.slice(0, 200)}`);
      }
      const data = (await res.json()) as { text?: string; language?: string };
      const text = (data.text ?? '').replace(/\s+/g, ' ').trim();
      if (this.closed && !this.flushing) return;
      if (text) this.events.onFinal(text, normalizeLanguageCode(data.language));
      else this.events.onPartial('');
    } catch (err) {
      this.logger.warn({ err: (err as Error).message }, 'whisper transcription failed');
      this.events.onPartial('');
      this.events.onError(new STTError('provider_request_failed', `Whisper request failed: ${(err as Error).message}`, false));
    }
  }

  pause() {
    if (this.inSpeech) this.flushSegment();
  }

  async finish() {
    if (this.closed) return;
    this.flushing = true;
    if (this.inSpeech) this.flushSegment();
    await this.queue;
    this.close();
  }

  close() {
    this.closed = true;
    this.segment = [];
    this.preRoll = [];
  }
}
