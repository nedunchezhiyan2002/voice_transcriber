import type { DetectedLanguage } from '../../lib/text.js';

/** Language hint chosen in the UI. `auto` means "Hindi + English, possibly code-switched". */
export type LanguageHint = 'auto' | 'en' | 'hi';
export const LANGUAGE_HINTS = ['auto', 'en', 'hi'] as const;

/** Server-side streaming providers. `browser` (Web Speech API) runs entirely in the client. */
export type ServerProviderId = 'gemini' | 'whisper';
export type ProviderId = ServerProviderId | 'browser';

export type SessionStatus = 'connecting' | 'ready' | 'reconnecting';

export class STTError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    /** Fatal errors end the session; non-fatal ones are surfaced as warnings. */
    public readonly fatal = true,
  ) {
    super(message);
    this.name = 'STTError';
  }
}

export interface STTSessionEvents {
  /** Current hypothesis for the in-progress utterance (replaces the previous partial). */
  onPartial(text: string): void;
  /** A finalized utterance. After this the partial buffer is empty. */
  onFinal(text: string, language?: DetectedLanguage): void;
  onStatus(status: SessionStatus): void;
  onError(error: STTError): void;
}

export interface STTSessionOptions {
  language: LanguageHint;
  /** Sample rate of the incoming 16-bit mono PCM. */
  sampleRate: number;
}

export interface STTSession {
  /** Feed a chunk of 16-bit little-endian mono PCM. */
  sendAudio(pcm: Buffer): void;
  /** The user paused the microphone: flush what has been heard so far. */
  pause(): void;
  /** Flush remaining audio, deliver final transcripts, then release resources. */
  finish(): Promise<void>;
  /** Abort immediately without waiting for pending transcripts. */
  close(): void;
}

export interface STTProvider {
  readonly id: ServerProviderId;
  readonly label: string;
  /** Returns `undefined` if usable, otherwise a human readable reason. */
  unavailableReason(): string | undefined;
  startSession(options: STTSessionOptions, events: STTSessionEvents): Promise<STTSession>;
}

export interface ProviderInfo {
  id: ProviderId;
  label: string;
  available: boolean;
  reason?: string;
  /** Where the recognition runs. */
  runtime: 'server' | 'browser';
}
