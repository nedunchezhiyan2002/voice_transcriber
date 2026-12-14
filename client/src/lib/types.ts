export type DetectedLanguage = 'en' | 'hi' | 'hi-en' | 'unknown';
export type LanguageHint = 'auto' | 'en' | 'hi';
export type ProviderId = 'gemini' | 'whisper' | 'browser';

export interface Transcription {
  id: string;
  title: string;
  content: string;
  language_detected: DetectedLanguage;
  provider: ProviderId | 'manual';
  duration_seconds: number;
  word_count: number;
  created_at: string;
  updated_at: string;
}

export interface Paginated<T> {
  items: T[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
}

export interface ProviderInfo {
  id: ProviderId;
  label: string;
  available: boolean;
  reason?: string;
  runtime: 'server' | 'browser';
}

export interface AppConfig {
  providers: ProviderInfo[];
  defaultProvider: ProviderId;
  languages: Array<{ id: LanguageHint; label: string }>;
  tts: { server: boolean; browser: boolean };
}

export interface Segment {
  id: string;
  text: string;
  language?: DetectedLanguage;
}

export const LANGUAGE_LABELS: Record<DetectedLanguage, string> = {
  en: 'English',
  hi: 'Hindi',
  'hi-en': 'Hinglish',
  unknown: 'Unknown',
};

export const PROVIDER_LABELS: Record<Transcription['provider'], string> = {
  gemini: 'Gemini Live',
  whisper: 'Whisper',
  browser: 'Browser',
  manual: 'Manual',
};

export interface User {
  id: string;
  email: string;
  created_at: string;
}
