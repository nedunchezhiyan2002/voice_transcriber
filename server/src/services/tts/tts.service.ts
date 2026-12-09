import { HttpError } from '../../lib/http-error.js';

export interface TtsConfig {
  /** Base URL of an OpenAI-compatible `/v1/audio/speech` server (Kokoro-FastAPI, openedai-speech + Piper). */
  url?: string;
  model: string;
  voice: string;
  fetchImpl?: typeof fetch;
}

export interface SpeechResult {
  audio: Buffer;
  contentType: string;
}

export function speechEndpoint(base: string): string {
  const trimmed = base.replace(/\/+$/, '');
  if (trimmed.endsWith('/audio/speech')) return trimmed;
  if (trimmed.endsWith('/v1')) return `${trimmed}/audio/speech`;
  return `${trimmed}/v1/audio/speech`;
}

/** Optional self-hosted TTS proxy. When not configured the client uses the browser's speechSynthesis. */
export class TtsService {
  constructor(private readonly config: TtsConfig) {}

  get enabled(): boolean {
    return !!this.config.url;
  }

  async synthesize(text: string, voice?: string): Promise<SpeechResult> {
    if (!this.config.url) throw new HttpError(503, 'tts_unavailable', 'Server-side TTS is not configured (TTS_HTTP_URL)');
    const fetchImpl = this.config.fetchImpl ?? fetch;
    let res: Response;
    try {
      res = await fetchImpl(speechEndpoint(this.config.url), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: this.config.model,
          voice: voice ?? this.config.voice,
          input: text,
          response_format: 'mp3',
        }),
        signal: AbortSignal.timeout(60_000),
      });
    } catch (err) {
      throw new HttpError(502, 'tts_upstream_error', `TTS server unreachable: ${(err as Error).message}`);
    }
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new HttpError(502, 'tts_upstream_error', `TTS server returned ${res.status}: ${body.slice(0, 200)}`);
    }
    return {
      audio: Buffer.from(await res.arrayBuffer()),
      contentType: res.headers.get('content-type') ?? 'audio/mpeg',
    };
  }
}
