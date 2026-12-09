import type { DetectedLanguage, LanguageHint } from '../types';

export type EngineStatus = 'connecting' | 'listening' | 'paused' | 'reconnecting';

export interface EngineEvents {
  onStatus(status: EngineStatus): void;
  onPartial(text: string): void;
  onFinal(text: string, language?: DetectedLanguage): void;
  /** Non-fatal problem: show a warning, keep recording. */
  onWarning(message: string): void;
  /** Fatal problem: the engine stopped. `code` lets the UI offer a fallback. */
  onFatal(message: string, code?: string): void;
}

/** A source of live transcripts. Audio capture for visualisation is handled separately. */
export interface TranscriptionEngine {
  start(language: LanguageHint): Promise<void>;
  /** Called for each 16 kHz PCM chunk from the microphone (ignored by engines that capture audio themselves). */
  pushAudio(pcm: ArrayBuffer): void;
  pause(): void;
  resume(): void;
  /** Flush and finish. Resolves with the language summary reported by the engine, if any. */
  stop(): Promise<{ language?: DetectedLanguage }>;
  /** Abort without waiting. */
  dispose(): void;
}
