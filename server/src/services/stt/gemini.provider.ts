import { GoogleGenAI, Modality, type LiveConnectConfig, type LiveServerMessage, type Session } from '@google/genai';
import type { Logger } from '../../lib/logger.js';
import { normalizeLanguageCode, type DetectedLanguage } from '../../lib/text.js';
import { pcm16Rms } from '../../lib/wav.js';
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

/*
 * Why one Live connection per utterance:
 * Gemini Live is a conversation API. Its input transcription is emitted per user turn, and with
 * its own voice-activity detection a turn only ends after a clear pause. On continuous audio
 * (a video or song playing, background noise) the turn never ends, and while the model is
 * generating its reply the following turns are not transcribed: an 86 s recording produced two
 * fragments. We therefore segment the audio ourselves (manual activityStart/activityEnd) and send
 * each segment over its own short-lived connection, with the next connection opened in advance.
 * Measured on the same recording: 11 of 13 segments transcribed, ~1 s after each segment ended.
 */

/** A segment is closed at the first quiet moment after this much audio… */
const SEGMENT_MIN_MS = 3000;
/** …or forcibly at this length when the audio never goes quiet. */
const SEGMENT_MAX_MS = 9000;
/** Quiet audio needed after SEGMENT_MIN_MS to close a segment. */
const QUIET_CUT_MS = 200;
/** Audio kept from before a segment starts, so the first syllable is not clipped. */
const PRE_ROLL_MS = 400;
/** Absolute RMS floors for "sound" and "quiet" (0..1 scale); scaled up in noisy rooms. */
const VOICE_RMS_MIN = 0.005;
const QUIET_RMS_MIN = 0.012;
/** After a segment ends: once text has arrived, wait this long for further fragments. */
const RESULT_SETTLE_MS = 1200;
/** After the model starts its turn, the segment's transcription is complete; small grace period. */
const RESULT_TURN_GRACE_MS = 300;
/** Give up on a segment's transcription after this long. */
const RESULT_MAX_MS = 6000;
/** Phrases in a row that get no reply at all before the user is warned that Gemini is not responding. */
const SILENT_REPLIES_BEFORE_WARNING = 3;
/** finish() hard cap; must stay below the client's 8 s stop timeout. */
const FLUSH_MAX_MS = 6500;
const CONNECT_TIMEOUT_MS = 15_000;
/** Audio buffered per segment while its connection is still opening: 10 s. */
const MAX_BUFFERED_MS = 10_000;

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

/** One Live API WebSocket, resolved once the server acknowledged setup. */
interface LiveConn {
  live: Session;
  dead: boolean;
  onMessage?: (msg: LiveServerMessage) => void;
}

interface Segment {
  id: number;
  conn?: LiveConn;
  /** Audio received before the connection was ready. */
  buffered: Buffer[];
  bufferedMs: number;
  audioMs: number;
  quietMs: number;
  text: string;
  language?: DetectedLanguage;
  endedAt?: number;
  lastTextAt?: number;
  turnAt?: number;
  done: boolean;
}

class GeminiLiveSession implements STTSession {
  private closing = false;
  private closed = false;
  /** Pre-opened connection for the next segment. */
  private spare?: Promise<LiveConn | undefined>;
  private readonly openConns = new Set<LiveConn>();
  private active?: Segment;
  /** Segments whose transcript has not been emitted yet, in order. */
  private readonly queue: Segment[] = [];
  private nextId = 0;
  private preRoll: Buffer[] = [];
  private preRollMs = 0;
  private noiseFloor = 0.003;
  private ticker?: NodeJS.Timeout;
  private lastPartial = '';
  private connectFailuresInARow = 0;
  /** Consecutive phrases that timed out without any reply (no text, no model turn). */
  private silentRepliesInARow = 0;
  private warnedNoResponse = false;
  private readonly mimeType: string;
  private readonly bytesPerMs: number;
  /** What happened during the session, logged on close for troubleshooting. */
  private readonly stats = {
    segments: 0,
    segmentsWithText: 0,
    segmentsTimedOut: 0,
    connections: 0,
    connectFailures: 0,
    maxOpenConnections: 0,
    modelTurnChunks: 0,
    bytesSent: 0,
    bytesSkippedSilent: 0,
    bytesDropped: 0,
  };

  constructor(
    private readonly ai: LiveClient,
    private readonly config: GeminiProviderConfig,
    private readonly options: STTSessionOptions,
    private readonly events: STTSessionEvents,
    private readonly logger: Logger,
  ) {
    this.mimeType = `audio/pcm;rate=${options.sampleRate}`;
    this.bytesPerMs = (options.sampleRate * 2) / 1000;
  }

  private buildConfig(): LiveConnectConfig {
    return {
      responseModalities: [this.config.responseModality === 'TEXT' ? Modality.TEXT : Modality.AUDIO],
      systemInstruction: SYSTEM_INSTRUCTION,
      inputAudioTranscription: { languageCodes: LANGUAGE_CODES[this.options.language] },
      // We mark utterances ourselves (see the note above SEGMENT_MIN_MS).
      realtimeInputConfig: { automaticActivityDetection: { disabled: true } },
    };
  }

  /** Opens the first connection; rejects (e.g. bad key or model) before the session is used. */
  async open(): Promise<void> {
    this.events.onStatus('connecting');
    const first = await this.connect();
    this.spare = Promise.resolve(first);
    this.ticker = setInterval(() => this.tick(), 100);
    this.events.onStatus('ready');
  }

  private connect(): Promise<LiveConn> {
    return new Promise<LiveConn>((resolve, reject) => {
      let settled = false;
      let conn: LiveConn | undefined;
      let setupDone = false;
      const settle = (err?: STTError) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (err) {
          this.stats.connectFailures++;
          reject(err);
        } else resolve(conn!);
      };
      const timeout = setTimeout(() => settle(new STTError('provider_timeout', 'Timed out connecting to Gemini Live')), CONNECT_TIMEOUT_MS);
      const finishSetup = () => {
        if (!conn || !setupDone || settled) return;
        if (this.closed) {
          conn.live.close();
          settle(new STTError('provider_disconnected', 'session closed'));
          return;
        }
        this.openConns.add(conn);
        this.stats.connections++;
        this.stats.maxOpenConnections = Math.max(this.stats.maxOpenConnections, this.openConns.size);
        settle();
      };

      this.ai.live
        .connect({
          model: this.config.model,
          config: this.buildConfig(),
          callbacks: {
            onmessage: (msg: LiveServerMessage) => {
              if (msg.setupComplete) {
                setupDone = true;
                finishSetup();
              }
              if (msg.serverContent?.modelTurn) this.stats.modelTurnChunks++;
              conn?.onMessage?.(msg);
            },
            onerror: (e: { message?: string }) => this.logger.warn({ err: e.message }, 'gemini live socket error'),
            onclose: (e: { code?: number; reason?: string }) => {
              if (conn) {
                conn.dead = true;
                this.openConns.delete(conn);
              }
              if (!settled) settle(new STTError('provider_rejected', describeClose(e.code, e.reason)));
              else if (e.code && e.code !== 1000) this.logger.info({ code: e.code, reason: e.reason }, 'gemini live socket closed');
            },
          },
        })
        .then((live) => {
          conn = { live, dead: false };
          if (settled) live.close(); // timed out or rejected meanwhile
          else finishSetup();
        })
        .catch((err: unknown) => settle(new STTError('provider_connect_failed', `Could not connect to Gemini Live: ${(err as Error).message}`)));
    });
  }

  /** Opens the next spare connection in the background; failures resolve to undefined. */
  private prewarm() {
    if (this.closing) return;
    this.spare = this.connect().catch((err: STTError) => {
      this.logger.warn({ err: err.message }, 'could not pre-open gemini live connection');
      return undefined;
    });
  }

  /** A live connection for a new segment: the spare if still usable, else a fresh one. */
  private async takeConnection(): Promise<LiveConn> {
    const spare = await this.spare;
    this.prewarm();
    if (spare && !spare.dead) return spare;
    return this.connect();
  }

  // ---------------------------------------------------------------- audio in

  sendAudio(pcm: Buffer) {
    if (this.closed || this.closing || pcm.length === 0) return;
    const ms = pcm.length / this.bytesPerMs;
    const rms = pcm16Rms(pcm);
    const voiceRms = Math.max(VOICE_RMS_MIN, this.noiseFloor * 2.5);
    const quietRms = Math.max(QUIET_RMS_MIN, this.noiseFloor * 2);
    this.trackNoiseFloor(rms);

    if (!this.active) {
      if (rms < voiceRms) {
        // Silence between utterances is not sent; keep a little of it as pre-roll.
        this.preRoll.push(pcm);
        this.preRollMs += ms;
        while (this.preRollMs - this.preRoll[0]!.length / this.bytesPerMs >= PRE_ROLL_MS) {
          const dropped = this.preRoll.shift()!;
          this.preRollMs -= dropped.length / this.bytesPerMs;
          this.stats.bytesSkippedSilent += dropped.length;
        }
        return;
      }
      this.startSegment();
    }

    const seg = this.active!;
    this.pushAudio(seg, pcm, ms);
    seg.quietMs = rms < quietRms ? seg.quietMs + ms : 0;
    if ((seg.audioMs >= SEGMENT_MIN_MS && seg.quietMs >= QUIET_CUT_MS) || seg.audioMs >= SEGMENT_MAX_MS) this.endSegment();
  }

  private trackNoiseFloor(rms: number) {
    // Falls quickly to quiet levels, rises slowly, so speech does not count as noise.
    this.noiseFloor = rms < this.noiseFloor ? this.noiseFloor * 0.7 + rms * 0.3 : this.noiseFloor + (rms - this.noiseFloor) * 0.002;
  }

  private startSegment() {
    const seg: Segment = { id: this.nextId++, buffered: [], bufferedMs: 0, audioMs: 0, quietMs: 0, text: '', done: false };
    this.stats.segments++;
    this.active = seg;
    this.queue.push(seg);
    for (const chunk of this.preRoll) this.pushAudio(seg, chunk, chunk.length / this.bytesPerMs);
    this.preRoll = [];
    this.preRollMs = 0;

    this.takeConnection()
      .then((conn) => {
        this.connectFailuresInARow = 0;
        if (this.closed || seg.done) {
          conn.live.close();
          return;
        }
        seg.conn = conn;
        conn.onMessage = (msg) => this.onSegmentMessage(seg, msg);
        conn.live.sendRealtimeInput({ activityStart: {} });
        for (const chunk of seg.buffered) this.sendNow(seg, chunk);
        seg.buffered = [];
        seg.bufferedMs = 0;
        if (seg.endedAt) conn.live.sendRealtimeInput({ activityEnd: {} });
      })
      .catch((err: STTError) => {
        this.stats.bytesDropped += seg.buffered.reduce((n, b) => n + b.length, 0);
        seg.buffered = [];
        seg.done = true;
        this.flushQueue();
        this.connectFailuresInARow++;
        this.logger.warn({ err: err.message, segment: seg.id }, 'gemini live connection for segment failed');
        // One failed segment is a hiccup; repeated failures mean the service is unreachable.
        this.events.onError(new STTError('provider_disconnected', `Gemini Live: ${err.message}`, this.connectFailuresInARow >= 3));
      });
  }

  private pushAudio(seg: Segment, pcm: Buffer, ms: number) {
    seg.audioMs += ms;
    if (seg.conn) {
      this.sendNow(seg, pcm);
      return;
    }
    seg.buffered.push(pcm);
    seg.bufferedMs += ms;
    while (seg.bufferedMs > MAX_BUFFERED_MS && seg.buffered.length > 1) {
      const dropped = seg.buffered.shift()!;
      seg.bufferedMs -= dropped.length / this.bytesPerMs;
      this.stats.bytesDropped += dropped.length;
    }
  }

  private sendNow(seg: Segment, pcm: Buffer) {
    if (!seg.conn || seg.conn.dead) {
      this.stats.bytesDropped += pcm.length;
      return;
    }
    seg.conn.live.sendRealtimeInput({ audio: { data: pcm.toString('base64'), mimeType: this.mimeType } });
    this.stats.bytesSent += pcm.length;
  }

  /** Marks the end of the active segment; its transcript arrives shortly after. */
  private endSegment() {
    const seg = this.active;
    if (!seg) return;
    this.active = undefined;
    seg.endedAt = Date.now();
    if (seg.conn && !seg.conn.dead) seg.conn.live.sendRealtimeInput({ activityEnd: {} });
  }

  // ---------------------------------------------------------------- results

  private onSegmentMessage(seg: Segment, msg: LiveServerMessage) {
    const content = msg.serverContent;
    if (msg.goAway) this.logger.debug({ timeLeft: msg.goAway.timeLeft, segment: seg.id }, 'gemini live goAway');
    if (!content || seg.done) return;
    const input = content.inputTranscription;
    if (input?.text) {
      seg.text += input.text;
      seg.lastTextAt = Date.now();
      this.emitPartial();
    }
    const lang = normalizeLanguageCode(input?.languageCode);
    if (lang) seg.language = lang;
    // The model starting (or finishing) its turn means the user's turn was fully transcribed.
    if (seg.endedAt && !seg.turnAt && (input?.finished || content.modelTurn || content.turnComplete || content.generationComplete)) {
      seg.turnAt = Date.now();
    }
  }

  private tick() {
    const now = Date.now();
    let changed = false;
    for (const seg of this.queue) {
      if (seg.done || !seg.endedAt) continue;
      const settled = seg.lastTextAt !== undefined && now - seg.lastTextAt >= RESULT_SETTLE_MS;
      const turnDone = seg.turnAt !== undefined && now - seg.turnAt >= RESULT_TURN_GRACE_MS;
      const timedOut = now - seg.endedAt >= RESULT_MAX_MS;
      if (settled || turnDone || timedOut) {
        if (timedOut && !settled && !turnDone) this.stats.segmentsTimedOut++;
        this.trackReply(seg, timedOut && !seg.text.trim() && seg.turnAt === undefined);
        this.completeSegment(seg);
        changed = true;
      }
    }
    if (changed) this.flushQueue();
  }

  /**
   * Gemini sometimes accepts audio but answers nothing at all (seen when the Live service is degraded
   * or the key's Live quota is used up). Tell the user instead of showing an empty transcript.
   */
  private trackReply(seg: Segment, silent: boolean) {
    if (!silent) {
      this.silentRepliesInARow = 0;
      return;
    }
    this.silentRepliesInARow++;
    if (this.silentRepliesInARow >= SILENT_REPLIES_BEFORE_WARNING && !this.warnedNoResponse) {
      this.warnedNoResponse = true;
      this.logger.warn({ segment: seg.id, silentReplies: this.silentRepliesInARow }, 'gemini live is not returning transcriptions');
      this.events.onError(
        new STTError(
          'provider_no_response',
          'Gemini is not returning any text right now (the service may be busy or the API quota used up). Try again later, or switch Engine to "Browser".',
          false,
        ),
      );
    }
  }

  private completeSegment(seg: Segment) {
    seg.done = true;
    if (seg.text.trim()) this.stats.segmentsWithText++;
    if (seg.conn) {
      seg.conn.onMessage = undefined;
      seg.conn.live.close();
    }
  }

  /** Emits finished segments in order; later segments wait for earlier ones. */
  private flushQueue() {
    while (this.queue[0]?.done) {
      const seg = this.queue.shift()!;
      const text = seg.text.replace(/\s+/g, ' ').trim();
      if (text) {
        this.lastPartial = '';
        this.events.onFinal(text, seg.language);
      }
    }
    this.emitPartial();
  }

  private emitPartial() {
    const text = this.queue
      .map((s) => s.text)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (text && text !== this.lastPartial) {
      this.lastPartial = text;
      this.events.onPartial(text);
    }
  }

  // ---------------------------------------------------------------- lifecycle

  pause() {
    this.endSegment();
  }

  async finish() {
    if (this.closed) return;
    this.closing = true;
    this.endSegment();
    const started = Date.now();
    await new Promise<void>((resolve) => {
      const wait = setInterval(() => {
        if (this.queue.every((s) => s.done) || Date.now() - started >= FLUSH_MAX_MS) {
          clearInterval(wait);
          resolve();
        }
      }, 50);
    });
    for (const seg of this.queue) if (!seg.done) this.completeSegment(seg);
    this.flushQueue();
    this.close();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.closing = true;
    clearInterval(this.ticker);
    this.logger.info({ model: this.config.model, language: this.options.language, ...this.stats }, 'gemini live session summary');
    for (const conn of this.openConns) {
      try {
        conn.live.close();
      } catch {
        /* already closed */
      }
    }
    this.openConns.clear();
    void this.spare?.then((c) => c?.live.close());
  }
}

function describeClose(code?: number, reason?: string): string {
  if (reason) return reason;
  if (code === 1008) return 'Gemini rejected the session (policy violation – check API key, model name and API version)';
  if (code === 1011) return 'Gemini internal error';
  return `connection closed${code ? ` (code ${code})` : ''}`;
}
