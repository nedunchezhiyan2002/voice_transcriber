import { wsUrl } from '../api';
import type { DetectedLanguage, LanguageHint } from '../types';
import type { EngineEvents, SessionStats, TranscriptionEngine } from './types';

type ServerMessage =
  | { type: 'ready'; sessionId: string; provider: string }
  | { type: 'status'; status: 'connecting' | 'ready' | 'reconnecting' | 'paused' | 'listening' }
  | { type: 'partial'; segmentId: number; text: string }
  | { type: 'final'; segmentId: number; text: string; language: DetectedLanguage }
  | { type: 'error'; code: string; message: string; fatal: boolean }
  | { type: 'stopped'; durationSeconds: number; language: DetectedLanguage; stats?: SessionStats }
  | { type: 'pong'; t: number };

const MAX_RECONNECTS = 5;
/** Audio kept while reconnecting: 15 s at 16 kHz × 2 bytes. */
const MAX_BUFFER_BYTES = 16000 * 2 * 15;
const STOP_TIMEOUT_MS = 8000;

/**
 * Streams microphone PCM to `/ws/transcribe` (Gemini Live or Whisper on the server)
 * with automatic reconnection and buffering of audio captured while offline.
 */
export class ServerStreamEngine implements TranscriptionEngine {
  private ws?: WebSocket;
  private language: LanguageHint = 'auto';
  private ready = false;
  private paused = false;
  private stopping = false;
  private disposed = false;
  private reconnects = 0;
  private buffer: ArrayBuffer[] = [];
  private bufferBytes = 0;
  private partial = '';
  private languages: DetectedLanguage[] = [];
  private stats?: SessionStats;
  private stopResolver?: () => void;
  private pingTimer?: number;

  constructor(
    private readonly provider: 'gemini' | 'whisper',
    private readonly events: EngineEvents,
  ) {}

  start(language: LanguageHint): Promise<void> {
    this.language = language;
    return this.connect(true);
  }

  private connect(initial: boolean): Promise<void> {
    this.events.onStatus(initial ? 'connecting' : 'reconnecting');
    this.ready = false;
    return new Promise((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(wsUrl('/ws/transcribe'));
      ws.binaryType = 'arraybuffer';
      this.ws = ws;

      ws.onopen = () => {
        ws.send(JSON.stringify({ type: 'start', language: this.language, provider: this.provider, sampleRate: 16000 }));
      };

      ws.onmessage = (e) => {
        if (typeof e.data !== 'string') return;
        const msg = JSON.parse(e.data) as ServerMessage;
        switch (msg.type) {
          case 'ready':
            this.ready = true;
            this.reconnects = 0;
            this.flushBuffer();
            if (this.paused) ws.send(JSON.stringify({ type: 'pause' }));
            this.events.onStatus(this.paused ? 'paused' : 'listening');
            this.startPing();
            if (!settled) {
              settled = true;
              resolve();
            }
            break;
          case 'status':
            if (msg.status === 'reconnecting') this.events.onStatus('reconnecting');
            else if (msg.status === 'ready' && this.ready) this.events.onStatus(this.paused ? 'paused' : 'listening');
            break;
          case 'partial':
            this.partial = msg.text;
            this.events.onPartial(msg.text);
            break;
          case 'final':
            this.partial = '';
            this.languages.push(msg.language);
            this.events.onFinal(msg.text, msg.language);
            break;
          case 'error':
            if (msg.fatal) {
              if (!settled) {
                settled = true;
                reject(Object.assign(new Error(msg.message), { code: msg.code }));
              } else {
                this.events.onFatal(msg.message, msg.code);
              }
              this.stopping = true; // don't auto-reconnect after a fatal server error
            } else {
              this.events.onWarning(msg.message);
            }
            break;
          case 'stopped':
            this.stats = msg.stats;
            this.stopResolver?.();
            break;
        }
      };

      ws.onclose = (e) => {
        this.ready = false;
        this.stopPing();
        if (!settled) {
          settled = true;
          reject(Object.assign(new Error(e.reason || 'Could not connect to the transcription server'), { code: 'ws_closed' }));
          return;
        }
        this.stopResolver?.();
        if (!this.stopping && !this.disposed) void this.reconnect();
      };
    });
  }

  private async reconnect() {
    // Keep words from the interrupted utterance.
    if (this.partial) {
      this.events.onFinal(this.partial);
      this.partial = '';
    }
    while (this.reconnects < MAX_RECONNECTS && !this.stopping && !this.disposed) {
      this.reconnects++;
      const delay = Math.min(8000, 500 * 2 ** (this.reconnects - 1));
      this.events.onStatus('reconnecting');
      await new Promise((r) => setTimeout(r, delay));
      if (this.stopping || this.disposed) return;
      try {
        await this.connect(false);
        this.events.onWarning('Reconnected to the transcription server.');
        return;
      } catch (err) {
        if ((err as { code?: string }).code !== 'ws_closed') {
          this.events.onFatal((err as Error).message, (err as { code?: string }).code);
          return;
        }
      }
    }
    if (!this.stopping && !this.disposed) {
      this.events.onFatal('Lost connection to the transcription server.', 'ws_closed');
    }
  }

  private startPing() {
    this.stopPing();
    this.pingTimer = window.setInterval(() => {
      if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ type: 'ping' }));
    }, 20_000);
  }

  private stopPing() {
    if (this.pingTimer) window.clearInterval(this.pingTimer);
    this.pingTimer = undefined;
  }

  private flushBuffer() {
    const chunks = this.buffer;
    this.buffer = [];
    this.bufferBytes = 0;
    for (const c of chunks) this.ws?.send(c);
  }

  pushAudio(pcm: ArrayBuffer) {
    if (this.paused || this.stopping || this.disposed) return;
    if (this.ready && this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(pcm);
      return;
    }
    this.buffer.push(pcm);
    this.bufferBytes += pcm.byteLength;
    while (this.bufferBytes > MAX_BUFFER_BYTES && this.buffer.length > 1) {
      this.bufferBytes -= this.buffer.shift()!.byteLength;
    }
  }

  pause() {
    this.paused = true;
    if (this.ready) this.ws?.send(JSON.stringify({ type: 'pause' }));
    this.events.onStatus('paused');
  }

  resume() {
    this.paused = false;
    if (this.ready) {
      this.ws?.send(JSON.stringify({ type: 'resume' }));
      this.events.onStatus('listening');
    }
  }

  async stop() {
    this.stopping = true;
    const ws = this.ws;
    if (ws && ws.readyState === WebSocket.OPEN) {
      await new Promise<void>((resolve) => {
        const timer = window.setTimeout(resolve, STOP_TIMEOUT_MS);
        this.stopResolver = () => {
          window.clearTimeout(timer);
          resolve();
        };
        ws.send(JSON.stringify({ type: 'stop' }));
      });
    }
    if (this.partial) {
      this.events.onFinal(this.partial);
      this.partial = '';
    }
    this.dispose();
    return { language: summarize(this.languages), stats: this.stats };
  }

  dispose() {
    this.disposed = true;
    this.stopPing();
    this.buffer = [];
    if (this.ws && this.ws.readyState <= WebSocket.OPEN) this.ws.close(1000);
  }
}

function summarize(langs: DetectedLanguage[]): DetectedLanguage | undefined {
  const set = new Set(langs.filter((l) => l !== 'unknown'));
  if (set.size === 0) return undefined;
  return set.size === 1 ? [...set][0] : 'hi-en';
}
