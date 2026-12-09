import { describe, expect, it, vi } from 'vitest';
import type { LiveServerMessage } from '@google/genai';
import { GeminiLiveProvider, type LiveClient } from '../src/services/stt/gemini.provider.js';
import { ProviderRegistry } from '../src/services/stt/registry.js';
import { transcriptionEndpoint, WhisperHttpProvider } from '../src/services/stt/whisper.provider.js';
import type { STTSessionEvents } from '../src/services/stt/types.js';
import { logger } from './helpers.js';

function recorder() {
  const log: Array<[string, ...unknown[]]> = [];
  const events: STTSessionEvents = {
    onPartial: (t) => log.push(['partial', t]),
    onFinal: (t, l) => log.push(['final', t, l]),
    onStatus: (s) => log.push(['status', s]),
    onError: (e) => log.push(['error', e.code, e.fatal]),
  };
  return { log, events };
}

/** Simulates the SDK's `ai.live.connect` so the session's message handling can be driven directly. */
function fakeGemini() {
  const sent: unknown[] = [];
  let callbacks: { onmessage: (m: LiveServerMessage) => void; onclose?: ((e: { code: number; reason: string }) => void) | null } | undefined;
  let connectParams: { model: string; config?: Record<string, unknown> } | undefined;
  const client = {
    live: {
      connect: vi.fn(async (params: { model: string; config?: Record<string, unknown>; callbacks: typeof callbacks }) => {
        callbacks = params.callbacks;
        connectParams = params;
        setTimeout(() => callbacks!.onmessage({ setupComplete: {} } as LiveServerMessage), 5);
        return { sendRealtimeInput: (p: unknown) => sent.push(p), close: vi.fn() };
      }),
    },
  } as unknown as LiveClient;
  return {
    client,
    sent,
    emit: (m: Partial<LiveServerMessage>) => callbacks!.onmessage(m as LiveServerMessage),
    params: () => connectParams!,
  };
}

describe('GeminiLiveProvider', () => {
  it('is unavailable without an API key', () => {
    const p = new GeminiLiveProvider({ model: 'm', apiVersion: 'v1alpha', responseModality: 'AUDIO' }, logger);
    expect(p.unavailableReason()).toMatch(/GEMINI_API_KEY/);
    const registry = new ProviderRegistry([p], 'gemini');
    expect(registry.defaultProvider()).toBe('browser');
    expect(registry.list().find((x) => x.id === 'gemini')).toMatchObject({ available: false });
  });

  it('configures input transcription with language hints and streams base64 PCM', async () => {
    const fake = fakeGemini();
    const { events, log } = recorder();
    const p = new GeminiLiveProvider(
      { model: 'gemini-3.8-live', apiVersion: 'v1alpha', responseModality: 'AUDIO', createClient: () => fake.client },
      logger,
    );
    const session = await p.startSession({ language: 'auto', sampleRate: 16000 }, events);
    expect(fake.params().model).toBe('gemini-3.8-live');
    expect(fake.params().config).toMatchObject({
      inputAudioTranscription: { languageCodes: ['en-IN', 'hi-IN'] },
      responseModalities: ['AUDIO'],
    });
    expect(log).toEqual([['status', 'connecting'], ['status', 'ready']]);

    session.sendAudio(Buffer.from([1, 0, 2, 0]));
    expect(fake.sent).toEqual([{ audio: { data: Buffer.from([1, 0, 2, 0]).toString('base64'), mimeType: 'audio/pcm;rate=16000' } }]);
    session.close();
  });

  it('assembles interim and committed transcription into partials and finals', async () => {
    const fake = fakeGemini();
    const { events, log } = recorder();
    const p = new GeminiLiveProvider(
      { apiKey: 'k', model: 'm', apiVersion: 'v1alpha', responseModality: 'AUDIO', createClient: () => fake.client },
      logger,
    );
    const session = await p.startSession({ language: 'hi', sampleRate: 16000 }, events);
    log.length = 0;

    fake.emit({ serverContent: { interimInputTranscription: { text: 'मैं कल' } } });
    fake.emit({ serverContent: { inputTranscription: { text: 'मैं कल', languageCode: 'hi-IN' } } });
    fake.emit({ serverContent: { interimInputTranscription: { text: 'office' } } });
    fake.emit({ serverContent: { inputTranscription: { text: ' office जाऊँगा', finished: true } } });
    fake.emit({ serverContent: { inputTranscription: { text: 'Second' } } });
    fake.emit({ serverContent: { turnComplete: true } });

    expect(log).toEqual([
      ['partial', 'मैं कल'],
      ['partial', 'मैं कल'],
      ['partial', 'मैं कल office'],
      ['final', 'मैं कल office जाऊँगा', 'hi'],
      ['partial', 'Second'],
      ['final', 'Second', 'hi'],
    ]);

    // pause signals end of the audio stream so Gemini flushes its transcription
    session.pause();
    expect(fake.sent.at(-1)).toEqual({ audioStreamEnd: true });
    session.close();
  });

  it('finalizes trailing words on finish()', async () => {
    const fake = fakeGemini();
    const { events, log } = recorder();
    const p = new GeminiLiveProvider(
      { apiKey: 'k', model: 'm', apiVersion: 'v1alpha', responseModality: 'TEXT', createClient: () => fake.client },
      logger,
    );
    const session = await p.startSession({ language: 'en', sampleRate: 16000 }, events);
    fake.emit({ serverContent: { inputTranscription: { text: 'trailing words' } } });
    await session.finish();
    expect(log.at(-1)).toEqual(['final', 'trailing words', undefined]);
    expect(fake.sent).toContainEqual({ audioStreamEnd: true });
  });

  it('on stop, sends trailing silence then waits for the late transcription of the last phrase', async () => {
    const fake = fakeGemini();
    const { events, log } = recorder();
    const p = new GeminiLiveProvider(
      { apiKey: 'k', model: 'm', apiVersion: 'v1alpha', responseModality: 'AUDIO', createClient: () => fake.client },
      logger,
    );
    const session = await p.startSession({ language: 'auto', sampleRate: 16000 }, events);
    session.sendAudio(Buffer.alloc(3200, 1));
    fake.sent.length = 0;

    const started = Date.now();
    const finishing = session.finish();
    // 1 s of zeroed 16 kHz PCM (10 × 100 ms) precedes the end-of-stream signal.
    const silence = fake.sent.slice(0, -1) as Array<{ audio: { data: string } }>;
    expect(silence).toHaveLength(10);
    expect(silence.every((m) => Buffer.from(m.audio.data, 'base64').equals(Buffer.alloc(3200)))).toBe(true);
    expect(fake.sent.at(-1)).toEqual({ audioStreamEnd: true });

    // Gemini delivers the last phrase ~1.5 s after the stream ended (longer than the old 1.2 s window).
    setTimeout(() => fake.emit({ serverContent: { inputTranscription: { text: 'are you okay' } } }), 1500);
    await finishing;
    expect(log.filter((e) => e[0] === 'final')).toEqual([['final', 'are you okay', undefined]]);
    expect(Date.now() - started).toBeLessThan(6500);
  });

  it('finishes promptly once the turn completes after stop', async () => {
    const fake = fakeGemini();
    const p = new GeminiLiveProvider(
      { apiKey: 'k', model: 'm', apiVersion: 'v1alpha', responseModality: 'AUDIO', createClient: () => fake.client },
      logger,
    );
    const session = await p.startSession({ language: 'auto', sampleRate: 16000 }, recorder().events);
    const started = Date.now();
    const finishing = session.finish();
    setTimeout(() => fake.emit({ serverContent: { turnComplete: true } }), 200);
    await finishing;
    // 200 ms + 800 ms settle, well below the 2.5 s no-activity fallback.
    expect(Date.now() - started).toBeLessThan(1800);
  });

  it('rejects when the server closes before setup completes', async () => {
    const client = {
      live: {
        connect: async (params: { callbacks: { onclose: (e: { code: number; reason: string }) => void } }) => {
          setTimeout(() => params.callbacks.onclose({ code: 1008, reason: 'models/x is not found' }), 5);
          return { sendRealtimeInput: () => {}, close: () => {} };
        },
      },
    } as unknown as LiveClient;
    const p = new GeminiLiveProvider(
      { apiKey: 'k', model: 'x', apiVersion: 'v1alpha', responseModality: 'AUDIO', createClient: () => client },
      logger,
    );
    await expect(p.startSession({ language: 'auto', sampleRate: 16000 }, recorder().events)).rejects.toMatchObject({
      code: 'provider_rejected',
      message: 'models/x is not found',
    });
  });
});

describe('WhisperHttpProvider', () => {
  const tone = (ms: number, amp = 8000) => {
    const samples = (16000 * ms) / 1000;
    const b = Buffer.alloc(samples * 2);
    for (let i = 0; i < samples; i++) b.writeInt16LE(Math.round(Math.sin((i / 16000) * 2 * Math.PI * 440) * amp), i * 2);
    return b;
  };
  const silence = (ms: number) => Buffer.alloc((16000 * ms) / 1000 * 2);

  it('builds endpoint URLs', () => {
    expect(transcriptionEndpoint('http://w:8000')).toBe('http://w:8000/v1/audio/transcriptions');
    expect(transcriptionEndpoint('http://w:8000/v1/')).toBe('http://w:8000/v1/audio/transcriptions');
    expect(transcriptionEndpoint('http://w/v1/audio/transcriptions')).toBe('http://w/v1/audio/transcriptions');
  });

  it('segments speech on silence and posts WAV utterances in order', async () => {
    const requests: Array<{ url: string; language: string | null; size: number }> = [];
    let n = 0;
    const fetchImpl: typeof fetch = async (url, init) => {
      const form = init!.body as FormData;
      const file = form.get('file') as Blob;
      requests.push({ url: String(url), language: form.get('language') as string | null, size: file.size });
      n++;
      await new Promise((r) => setTimeout(r, n === 1 ? 30 : 0)); // first request slower: order must hold
      return Response.json({ text: n === 1 ? ' नमस्ते दोस्तों ' : 'how are you', language: n === 1 ? 'hindi' : 'english' });
    };
    const provider = new WhisperHttpProvider({ url: 'http://whisper:8000', model: 'small', fetchImpl }, logger);
    const { events, log } = recorder();
    const session = await provider.startSession({ language: 'hi', sampleRate: 16000 }, events);

    for (const b of [silence(300), tone(600), silence(800), tone(500)]) {
      for (let i = 0; i < b.length; i += 3200) session.sendAudio(b.subarray(i, i + 3200));
    }
    await session.finish();

    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({ url: 'http://whisper:8000/v1/audio/transcriptions', language: 'hi' });
    expect(requests[0]!.size).toBeGreaterThan(44 + 600 * 32);
    expect(log.filter((e) => e[0] === 'final')).toEqual([
      ['final', 'नमस्ते दोस्तों', 'hi'],
      ['final', 'how are you', 'en'],
    ]);
  });

  it('ignores noise blips shorter than the minimum speech length', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const provider = new WhisperHttpProvider({ url: 'http://w', model: 'small', fetchImpl }, logger);
    const session = await provider.startSession({ language: 'auto', sampleRate: 16000 }, recorder().events);
    session.sendAudio(tone(100));
    session.sendAudio(silence(1000));
    await session.finish();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('surfaces upstream failures as non-fatal errors', async () => {
    const fetchImpl: typeof fetch = async () => new Response('boom', { status: 500 });
    const provider = new WhisperHttpProvider({ url: 'http://w', model: 'small', fetchImpl }, logger);
    const { events, log } = recorder();
    const session = await provider.startSession({ language: 'auto', sampleRate: 16000 }, events);
    session.sendAudio(tone(800));
    await session.finish();
    expect(log).toContainEqual(['error', 'provider_request_failed', false]);
  });
});
