import { GoogleGenAI, Modality, type LiveConnectConfig, type LiveServerMessage, type Session } from '@google/genai';
import type { Logger } from '../../lib/logger.js';
import { normalizeLanguageCode, type DetectedLanguage } from '../../lib/text.js';
import {
  STTError,
  type LanguageHint,
  type STTProvider,
  type STTSession,
  type STTSessionEvents,
  type STTSessionOptions,
} from './types.js';

export interface GeminiProviderConfig {
  apiKey?: string;
  model: string;
  apiVersion: string;
  responseModality: 'AUDIO' | 'TEXT';
  /** Overrides client construction (used by tests to simulate the Live API). */
  createClient?: () => LiveClient;
}

/** The subset of the SDK client this provider uses. */
export type LiveClient = Pick<GoogleGenAI, 'live'>;

/**
 * Order matters: measured against gemini-3.8-live, listing hi-IN first transliterates English
 * words into Devanagari ("Good morning" → "गुड मॉर्निंग"). With en-IN first, Hindi speech is still
 * written in Devanagari, English stays Latin, and Hinglish comes out as romanized Hinglish.
 */
const LANGUAGE_CODES: Record<LanguageHint, string[]> = {
  auto: ['en-IN', 'hi-IN'],
  en: ['en-IN', 'en-US'],
  hi: ['hi-IN'],
};

const SYSTEM_INSTRUCTION = [
  'You are a passive speech transcription endpoint.',
  'The user audio is transcribed by the input transcription system; you must not answer, translate, or comment.',
  'Speech may be English, Hindi, or code-switched Hinglish. Keep Hindi words in Devanagari and English words in Latin script.',
  'If you are required to produce any output, produce nothing.',
].join(' ');

/** Silence (no new transcription) after which an in-progress utterance is finalized. */
const UTTERANCE_IDLE_MS = 1800;
/**
 * Silence appended when the user stops or pauses. Gemini only emits input transcription once
 * its own VAD closes the utterance; without trailing silence, words spoken right before
 * Stop were sometimes never transcribed (measured with gemini-3.8-live).
 */
const TAIL_SILENCE_MS = 1000;
/** After Stop: once trailing transcription has arrived, wait this long for further fragments. */
const FLUSH_SETTLE_MS = 800;
/** After Stop: if nothing arrives at all, give up after this much inactivity. */
const FLUSH_IDLE_MS = 2500;
/** Hard cap; must stay below the client's 8 s stop timeout. */
const FLUSH_MAX_MS = 6500;
const MAX_RECONNECTS = 3;
/** Audio buffered while (re)connecting: 10 s of 16 kHz 16-bit mono. */
const MAX_PENDING_BYTES = 16000 * 2 * 10;

export class GeminiLiveProvider implements STTProvider {
  readonly id = 'gemini' as const;
  readonly label = 'Gemini Live';
  private client?: LiveClient;

  constructor(
    private readonly config: GeminiProviderConfig,
    private readonly logger: Logger,
  ) {}

  unavailableReason() {
    return this.config.apiKey ? undefined : 'GEMINI_API_KEY is not configured on the server';
  }

  private getClient(): LiveClient {
    if (!this.config.apiKey && !this.config.createClient) throw new STTError('provider_unavailable', this.unavailableReason()!);
    this.client ??= this.config.createClient?.() ?? new GoogleGenAI({ apiKey: this.config.apiKey, httpOptions: { apiVersion: this.config.apiVersion } });
    return this.client;
  }

  async startSession(options: STTSessionOptions, events: STTSessionEvents): Promise<STTSession> {
    const session = new GeminiLiveSession(this.getClient(), this.config, options, events, this.logger);
    await session.open();
    return session;
  }
}

class GeminiLiveSession implements STTSession {
  private live?: Session;
  private ready = false;
  private closing = false;
  private closed = false;
  private reconnects = 0;
  private resumeHandle?: string;
  private pending: Buffer[] = [];
  private pendingBytes = 0;

  /** Finalized transcription chunks of the current utterance. */
  private committed = '';
  /** Low-latency hypothesis for the not-yet-committed tail. */
  private interim = '';
  private language?: DetectedLanguage;
  private idleTimer?: NodeJS.Timeout;
  private lastActivity = Date.now();
  /** Set when finish() starts flushing; used to detect the trailing transcript. */
  private flushStarted = 0;
  /** What Gemini sent during the session, logged on close for troubleshooting. */
  private readonly stats = {
    messages: 0,
    voiceActivity: 0,
    inputTranscriptions: 0,
    interimTranscriptions: 0,
    modelTurnChunks: 0,
    turnCompletes: 0,
    bytesSent: 0,
    bytesDropped: 0,
    pendingBytesAtClose: 0,
  };
  private transcriptAfterFlush = false;
  private turnEndedAfterFlush = false;
  private readonly mimeType: string;

  constructor(
    private readonly ai: LiveClient,
    private readonly config: GeminiProviderConfig,
    private readonly options: STTSessionOptions,
    private readonly events: STTSessionEvents,
    private readonly logger: Logger,
  ) {
    this.mimeType = `audio/pcm;rate=${options.sampleRate}`;
  }

  private buildConfig(): LiveConnectConfig {
    return {
      responseModalities: [this.config.responseModality === 'TEXT' ? Modality.TEXT : Modality.AUDIO],
      systemInstruction: SYSTEM_INSTRUCTION,
      inputAudioTranscription: { languageCodes: LANGUAGE_CODES[this.options.language] },
      realtimeInputConfig: { automaticActivityDetection: { silenceDurationMs: 600, prefixPaddingMs: 120 } },
      // Sliding-window compression lifts the default audio session length limit.
      contextWindowCompression: { slidingWindow: {} },
      sessionResumption: this.resumeHandle ? { handle: this.resumeHandle } : {},
    };
  }

  /** Opens the Live WebSocket and resolves once the server acknowledged setup. */
  open(): Promise<void> {
    this.events.onStatus(this.reconnects > 0 ? 'reconnecting' : 'connecting');
    this.ready = false;

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const settle = (err?: STTError) => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else resolve();
      };
      const setupTimeout = setTimeout(
        () => settle(new STTError('provider_timeout', 'Timed out connecting to Gemini Live')),
        15_000,
      );

      this.ai.live
        .connect({
          model: this.config.model,
          config: this.buildConfig(),
          callbacks: {
            onmessage: (msg: LiveServerMessage) => {
              if (msg.setupComplete) {
                clearTimeout(setupTimeout);
                this.ready = true;
                this.events.onStatus('ready');
                this.flushPending();
                settle();
              }
              this.handleMessage(msg);
            },
            onerror: (e: { message?: string }) => {
              this.logger.warn({ err: e.message }, 'gemini live socket error');
            },
            onclose: (e: { code?: number; reason?: string }) => {
              clearTimeout(setupTimeout);
              const wasReady = this.ready;
              this.ready = false;
              this.logger.info({ code: e.code, reason: e.reason }, 'gemini live socket closed');
              if (!settled) {
                settle(new STTError('provider_rejected', describeClose(e.code, e.reason)));
                return;
              }
              if (!this.closing && !this.closed && wasReady) void this.reconnect(describeClose(e.code, e.reason));
            },
          },
        })
        .then((live) => {
          this.live = live;
          if (settled && !this.ready) live.close(); // timed out / rejected meanwhile
        })
        .catch((err: unknown) => {
          clearTimeout(setupTimeout);
          settle(new STTError('provider_connect_failed', `Could not connect to Gemini Live: ${(err as Error).message}`));
        });
    });
  }

  private async reconnect(reason: string) {
    if (this.reconnects >= MAX_RECONNECTS) {
      this.events.onError(new STTError('provider_disconnected', `Gemini Live disconnected: ${reason}`));
      return;
    }
    this.reconnects++;
    this.finalizeUtterance();
    this.logger.info({ attempt: this.reconnects, resumable: !!this.resumeHandle }, 'reconnecting to gemini live');
    try {
      await new Promise((r) => setTimeout(r, 300 * this.reconnects));
      if (this.closing || this.closed) return;
      await this.open();
    } catch (err) {
      if (this.reconnects >= MAX_RECONNECTS) {
        this.events.onError(err instanceof STTError ? err : new STTError('provider_disconnected', String(err)));
      } else {
        void this.reconnect((err as Error).message);
      }
    }
  }

  private handleMessage(msg: LiveServerMessage) {
    this.stats.messages++;
    if (msg.voiceActivity || msg.voiceActivityDetectionSignal) this.stats.voiceActivity++;
    if (msg.serverContent?.inputTranscription?.text) this.stats.inputTranscriptions++;
    if (msg.serverContent?.interimInputTranscription?.text) this.stats.interimTranscriptions++;
    if (msg.serverContent?.modelTurn) this.stats.modelTurnChunks++;
    if (msg.serverContent?.turnComplete) this.stats.turnCompletes++;
    if (msg.serverContent?.inputTranscription?.text) {
      this.logger.debug({ text: msg.serverContent.inputTranscription.text }, 'gemini input transcription');
    }
    if (msg.sessionResumptionUpdate?.resumable && msg.sessionResumptionUpdate.newHandle) {
      this.resumeHandle = msg.sessionResumptionUpdate.newHandle;
    }
    if (msg.goAway) {
      this.logger.info({ timeLeft: msg.goAway.timeLeft }, 'gemini live goAway received; rotating connection');
      const old = this.live;
      this.ready = false;
      this.live = undefined;
      void this.open()
        .then(() => old?.close())
        .catch((err: Error) => this.events.onError(new STTError('provider_disconnected', err.message)));
      return;
    }

    const content = msg.serverContent;
    if (!content) return;

    if (content.interimInputTranscription?.text) {
      this.interim = content.interimInputTranscription.text;
      this.touch();
      this.emitPartial();
    }
    const input = content.inputTranscription;
    if (input) {
      if (input.text) {
        this.committed += input.text;
        this.interim = '';
        this.touch();
      }
      const lang = normalizeLanguageCode(input.languageCode);
      if (lang) this.language = lang;
      if (input.finished) this.finalizeUtterance();
      else if (input.text) this.emitPartial();
    }
    if (this.flushStarted && input?.text) this.transcriptAfterFlush = true;
    // The model's turn ending means the user's utterance was closed by server-side VAD.
    if (content.turnComplete || content.generationComplete) {
      if (this.flushStarted) {
        this.turnEndedAfterFlush = true;
        this.lastActivity = Date.now();
      }
      this.finalizeUtterance();
    }
  }

  private currentText(): string {
    const committed = this.committed.trim();
    const interim = this.interim.trim();
    if (!interim) return committed;
    if (!committed) return interim;
    // Some models send the interim hypothesis cumulatively for the whole utterance.
    if (interim.startsWith(committed)) return interim;
    return `${committed} ${interim}`;
  }

  private emitPartial() {
    const text = this.currentText();
    if (text) this.events.onPartial(text);
  }

  private touch() {
    this.lastActivity = Date.now();
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.finalizeUtterance(), UTTERANCE_IDLE_MS);
  }

  private finalizeUtterance() {
    clearTimeout(this.idleTimer);
    const text = this.currentText().replace(/\s+/g, ' ');
    this.committed = '';
    this.interim = '';
    if (text) this.events.onFinal(text, this.language);
  }

  private flushPending() {
    const chunks = this.pending;
    this.pending = [];
    this.pendingBytes = 0;
    for (const c of chunks) this.sendNow(c);
  }

  private sendNow(pcm: Buffer) {
    if (!this.live) {
      this.stats.bytesDropped += pcm.length;
      return;
    }
    this.live.sendRealtimeInput({ audio: { data: pcm.toString('base64'), mimeType: this.mimeType } });
    this.stats.bytesSent += pcm.length;
  }

  sendAudio(pcm: Buffer) {
    if (this.closed || this.closing) return;
    if (this.ready && this.live) {
      this.sendNow(pcm);
      return;
    }
    this.pending.push(pcm);
    this.pendingBytes += pcm.length;
    while (this.pendingBytes > MAX_PENDING_BYTES && this.pending.length > 1) {
      this.pendingBytes -= this.pending.shift()!.length;
    }
  }

  /** Closes the current utterance: trailing silence lets Gemini's VAD end it, then end the stream. */
  private endOfSpeech() {
    if (!this.ready || !this.live) return;
    // Anything still buffered from a reconnect goes first.
    this.flushPending();
    const chunkBytes = (this.options.sampleRate * 2) / 10; // 100 ms
    const chunks = Math.ceil(TAIL_SILENCE_MS / 100);
    for (let i = 0; i < chunks; i++) this.sendNow(Buffer.alloc(chunkBytes));
    this.live.sendRealtimeInput({ audioStreamEnd: true });
  }

  pause() {
    this.endOfSpeech();
  }

  async finish() {
    if (this.closed) return;
    this.closing = true;
    this.flushStarted = Date.now();
    this.endOfSpeech();
    const started = Date.now();
    this.lastActivity = Date.now();
    // Wait for the trailing transcription (or end of turn) to arrive so the last words are not lost.
    await new Promise<void>((resolve) => {
      const tick = setInterval(() => {
        const now = Date.now();
        const idle = now - this.lastActivity;
        const gotTail = this.transcriptAfterFlush || this.turnEndedAfterFlush;
        if ((gotTail && idle >= FLUSH_SETTLE_MS) || idle >= FLUSH_IDLE_MS || now - started >= FLUSH_MAX_MS) {
          clearInterval(tick);
          resolve();
        }
      }, 50);
    });
    this.finalizeUtterance();
    this.close();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.closing = true;
    clearTimeout(this.idleTimer);
    this.stats.pendingBytesAtClose = this.pendingBytes;
    this.logger.info({ model: this.config.model, language: this.options.language, ...this.stats }, 'gemini live session summary');
    this.pending = [];
    try {
      this.live?.close();
    } catch {
      /* already closed */
    }
  }
}

function describeClose(code?: number, reason?: string): string {
  if (reason) return reason;
  if (code === 1008) return 'Gemini rejected the session (policy violation – check API key, model name and API version)';
  if (code === 1011) return 'Gemini internal error';
  return `connection closed${code ? ` (code ${code})` : ''}`;
}
