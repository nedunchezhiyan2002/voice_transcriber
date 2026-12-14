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

interface FakeConn {
  params: { model: string; config?: Record<string, unknown> };
  sent: Array<Record<string, unknown>>;
  closed: boolean;
  emit: (m: Partial<LiveServerMessage>) => void;
}

/** Simulates the SDK's `ai.live.connect`; every connection is recorded so segments can be driven directly. */
function fakeGemini() {
  const conns: FakeConn[] = [];
  const client = {
    live: {
      connect: vi.fn(
        async (params: { model: string; config?: Record<string, unknown>; callbacks: { onmessage: (m: LiveServerMessage) => void } }) => {
          const conn: FakeConn = { params, sent: [], closed: false, emit: (m) => params.callbacks.onmessage(m as LiveServerMessage) };
          conns.push(conn);
          setTimeout(() => conn.emit({ setupComplete: {} }), 5);
          return {
            sendRealtimeInput: (p: Record<string, unknown>) => conn.sent.push(p),
            close: () => {
              conn.closed = true;
            },
          };
        },
      ),
    },
  } as unknown as LiveClient;
  return { client, conns };
}

const SR = 16000;
/** 100 ms of 16 kHz PCM: a loud tone ("speech") or digital silence. */
const loud = () => {
  const b = Buffer.alloc(SR / 5);
  for (let i = 0; i < SR / 10; i++) b.writeInt16LE(Math.round(Math.sin(i / 3) * 6000), i * 2);
  return b;
};
const silence = () => Buffer.alloc(SR / 5);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const audioOf = (c: FakeConn) => c.sent.filter((m) => 'audio' in m).length;
const kinds = (c: FakeConn) => c.sent.map((m) => Object.keys(m)[0]).filter((k, i, a) => k !== 'audio' || a[i - 1] !== 'audio');

function geminiWith(fake: ReturnType<typeof fakeGemini>) {
  return new GeminiLiveProvider(
    { apiKey: 'k', model: 'gemini-3.8-live', apiVersion: 'v1alpha', responseModality: 'AUDIO', createClient: () => fake.client },
    logger,
  );
}

describe('GeminiLiveProvider', () => {
  it('is unavailable without an API key', () => {
    const p = new GeminiLiveProvider({ model: 'm', apiVersion: 'v1alpha', responseModality: 'AUDIO' }, logger);
    expect(p.unavailableReason()).toMatch(/GEMINI_API_KEY/);
    const registry = new ProviderRegistry([p], 'gemini');
    expect(registry.defaultProvider()).toBe('browser');
    expect(registry.list().find((x) => x.id === 'gemini')).toMatchObject({ available: false });
  });

  it('connects with manual activity detection and language hints, and does not send silence', async () => {
    const fake = fakeGemini();
    const { events, log } = recorder();
    const session = await geminiWith(fake).startSession({ language: 'auto', sampleRate: SR }, events);
    expect(log).toEqual([['status', 'connecting'], ['status', 'ready']]);
    expect(fake.conns).toHaveLength(1);
    expect(fake.conns[0]!.params.model).toBe('gemini-3.8-live');
    expect(fake.conns[0]!.params.config).toMatchObject({
      inputAudioTranscription: { languageCodes: ['en-IN', 'hi-IN'] },
      realtimeInputConfig: { automaticActivityDetection: { disabled: true } },
      responseModalities: ['AUDIO'],
    });

    for (let i = 0; i < 10; i++) session.sendAudio(silence());
    await sleep(20);
    expect(fake.conns[0]!.sent).toEqual([]);

    session.sendAudio(loud());
    await sleep(20);
    const first = fake.conns[0]!;
    expect(first.sent[0]).toEqual({ activityStart: {} });
    // up to 400 ms of pre-roll, then the voiced chunk, as base64 PCM with the sample rate
    expect(audioOf(first)).toBe(5);
    expect(first.sent.at(-1)).toEqual({ audio: { data: loud().toString('base64'), mimeType: 'audio/pcm;rate=16000' } });
    // the next segment's connection is opened in advance
    expect(fake.conns).toHaveLength(2);
    session.close();
  });

  it('cuts a segment at a pause, then emits its transcript with the detected language', async () => {
    const fake = fakeGemini();
    const { events, log } = recorder();
    const session = await geminiWith(fake).startSession({ language: 'hi', sampleRate: SR }, events);
    log.length = 0;
    for (let i = 0; i < 30; i++) session.sendAudio(loud()); // 3 s of speech
    await sleep(20);
    session.sendAudio(silence());
    session.sendAudio(silence()); // 200 ms pause closes the segment
    const seg = fake.conns[0]!;
    expect(seg.sent.at(-1)).toEqual({ activityEnd: {} });

    seg.emit({ serverContent: { inputTranscription: { text: 'मैं कल', languageCode: 'hi-IN' } } });
    seg.emit({ serverContent: { inputTranscription: { text: ' office जाऊँगा' } } });
    expect(log).toEqual([['partial', 'मैं कल'], ['partial', 'मैं कल office जाऊँगा']]);
    seg.emit({ serverContent: { modelTurn: { parts: [] } } }); // the model replying ⇒ transcript complete
    await sleep(500);
    expect(log.at(-1)).toEqual(['final', 'मैं कल office जाऊँगा', 'hi']);
    expect(seg.closed).toBe(true);
    session.close();
  });

  it('forces a cut on continuous audio and uses a fresh connection per segment, emitting in order', async () => {
    const fake = fakeGemini();
    const { events, log } = recorder();
    const session = await geminiWith(fake).startSession({ language: 'en', sampleRate: SR }, events);
    for (let i = 0; i < 90; i++) session.sendAudio(loud()); // 9 s without a pause
    await sleep(20);
    expect(kinds(fake.conns[0]!)).toEqual(['activityStart', 'audio', 'activityEnd']);
    for (let i = 0; i < 10; i++) session.sendAudio(loud());
    await sleep(20);
    expect(kinds(fake.conns[1]!)).toEqual(['activityStart', 'audio']);
    expect(audioOf(fake.conns[0]!) + audioOf(fake.conns[1]!)).toBe(100);

    // the second segment answers first, but finals keep the spoken order
    session.pause();
    fake.conns[1]!.emit({ serverContent: { inputTranscription: { text: 'second' }, turnComplete: true } });
    await sleep(450);
    expect(log.filter((e) => e[0] === 'final')).toEqual([]);
    fake.conns[0]!.emit({ serverContent: { inputTranscription: { text: 'first' }, turnComplete: true } });
    await sleep(450);
    expect(log.filter((e) => e[0] === 'final')).toEqual([
      ['final', 'first', undefined],
      ['final', 'second', undefined],
    ]);
    session.close();
  });

  it('on stop, ends the segment and waits for the late transcription of the last phrase', async () => {
    const fake = fakeGemini();
    const { events, log } = recorder();
    const session = await geminiWith(fake).startSession({ language: 'auto', sampleRate: SR }, events);
    for (let i = 0; i < 12; i++) session.sendAudio(loud());
    await sleep(20);
    const started = Date.now();
    const finishing = session.finish();
    expect(fake.conns[0]!.sent.at(-1)).toEqual({ activityEnd: {} });
    setTimeout(() => fake.conns[0]!.emit({ serverContent: { inputTranscription: { text: 'are you okay' } } }), 1500);
    await finishing;
    expect(log.filter((e) => e[0] === 'final')).toEqual([['final', 'are you okay', undefined]]);
    // 1.5 s + 1.2 s settle, well below the 6.5 s cap
    expect(Date.now() - started).toBeLessThan(3500);
    expect(fake.conns.every((c) => c.closed)).toBe(true);
  });

  it('finishes promptly once the model starts its turn after stop', async () => {
    const fake = fakeGemini();
    const session = await geminiWith(fake).startSession({ language: 'auto', sampleRate: SR }, recorder().events);
    session.sendAudio(loud());
    await sleep(20);
    const started = Date.now();
    const finishing = session.finish();
    setTimeout(() => fake.conns[0]!.emit({ serverContent: { inputTranscription: { text: 'hi' }, modelTurn: { parts: [] } } }), 200);
    await finishing;
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('warns (without stopping) when Gemini answers nothing for several phrases in a row', async () => {
    const fake = fakeGemini();
    const { events, log } = recorder();
    const session = await geminiWith(fake).startSession({ language: 'auto', sampleRate: SR }, events);
    for (let i = 0; i < 3; i++) {
      session.sendAudio(loud());
      session.pause(); // ends the phrase
      await sleep(20);
    }
    // one phrase that did get a reply would reset the count; these three get nothing
    await sleep(6400);
    const errors = log.filter((e) => e[0] === 'error');
    expect(errors).toEqual([['error', 'provider_no_response', false]]);
    session.close();
  }, 10_000);

  it('finishes immediately when nothing was said', async () => {
    const fake = fakeGemini();
    const { events, log } = recorder();
    const session = await geminiWith(fake).startSession({ language: 'auto', sampleRate: SR }, events);
    for (let i = 0; i < 20; i++) session.sendAudio(silence());
    const started = Date.now();
    await session.finish();
    expect(Date.now() - started).toBeLessThan(200);
    expect(log.filter((e) => e[0] === 'final')).toEqual([]);
    expect(fake.conns[0]!.sent).toEqual([]);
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
