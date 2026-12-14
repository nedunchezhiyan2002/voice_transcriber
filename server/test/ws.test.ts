import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { ProviderRegistry } from '../src/services/stt/registry.js';
import {
  STTError,
  type STTProvider,
  type STTSession,
  type STTSessionEvents,
  type STTSessionOptions,
} from '../src/services/stt/types.js';
import { attachTranscribeWs, TRANSCRIBE_PATH } from '../src/ws/transcribe.handler.js';
import { logger } from './helpers.js';

/** Scripted provider: every 3200 bytes (100 ms) of audio produce a word; pause/finish finalize the utterance. */
class ScriptedProvider implements STTProvider {
  readonly id = 'gemini' as const;
  readonly label = 'Scripted';
  received = 0;
  lastOptions?: STTSessionOptions;
  closed = false;
  constructor(
    private readonly words: string[],
    private readonly failWith?: STTError,
  ) {}
  unavailableReason() {
    return undefined;
  }
  async startSession(options: STTSessionOptions, events: STTSessionEvents): Promise<STTSession> {
    if (this.failWith) throw this.failWith;
    this.lastOptions = options;
    events.onStatus('ready');
    let current: string[] = [];
    let i = 0;
    const finalize = () => {
      if (current.length) events.onFinal(current.join(' '));
      current = [];
    };
    return {
      sendAudio: (pcm) => {
        this.received += pcm.length;
        if (pcm.length >= 3200 && i < this.words.length) {
          current.push(this.words[i++]!);
          events.onPartial(current.join(' '));
        }
      },
      pause: finalize,
      finish: async () => finalize(),
      close: () => {
        this.closed = true;
      },
    };
  }
}

let server: Server | undefined;
let dispose: (() => Promise<void>) | undefined;

async function start(providers: STTProvider[], allowOrigin = true) {
  server = createServer();
  dispose = attachTranscribeWs(server, {
    registry: new ProviderRegistry(providers, 'gemini'),
    logger,
    isOriginAllowed: () => allowOrigin,
    maxSessionSeconds: 3600,
  });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  return `ws://127.0.0.1:${(server.address() as AddressInfo).port}${TRANSCRIBE_PATH}`;
}

afterEach(async () => {
  await dispose?.();
  await new Promise((r) => server?.close(r));
  server = undefined;
  dispose = undefined;
});

/** Connects and records every JSON message until the socket closes. */
function connect(url: string) {
  const ws = new WebSocket(url);
  const messages: Array<Record<string, unknown>> = [];
  const waiters: Array<{ pred: (m: Record<string, unknown>) => boolean; resolve: (m: Record<string, unknown>) => void }> = [];
  ws.on('message', (data) => {
    const msg = JSON.parse(data.toString());
    messages.push(msg);
    for (const w of [...waiters]) {
      if (w.pred(msg)) {
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve(msg);
      }
    }
  });
  const closed = new Promise<number>((r) => ws.on('close', (code) => r(code)));
  const opened = new Promise<void>((resolve, reject) => {
    ws.on('open', () => resolve());
    ws.on('error', reject);
  });
  const waitFor = (type: string) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const existing = messages.find((m) => m.type === type);
      if (existing) return resolve(existing);
      const t = setTimeout(() => reject(new Error(`timeout waiting for ${type}`)), 4000);
      waiters.push({ pred: (m) => m.type === type, resolve: (m) => (clearTimeout(t), resolve(m)) });
    });
  const json = (m: unknown) => ws.send(JSON.stringify(m));
  return { ws, messages, closed, opened, waitFor, json };
}

const chunk = () => Buffer.alloc(3200);

describe('/ws/transcribe', () => {
  it('streams partial and final transcripts and reports duration on stop', async () => {
    const provider = new ScriptedProvider(['मैं', 'office', 'जा', 'रहा', 'हूँ']);
    const c = connect(await start([provider]));
    await c.opened;
    c.json({ type: 'start', language: 'auto', sampleRate: 16000 });
    const ready = await c.waitFor('ready');
    expect(ready).toMatchObject({ provider: 'gemini', language: 'auto' });
    expect(provider.lastOptions).toEqual({ language: 'auto', sampleRate: 16000 });

    for (let i = 0; i < 5; i++) c.ws.send(chunk());
    c.json({ type: 'stop' });
    const stopped = await c.waitFor('stopped');
    expect(await c.closed).toBe(1000);

    const partials = c.messages.filter((m) => m.type === 'partial').map((m) => m.text);
    expect(partials.at(-1)).toBe('मैं office जा रहा हूँ');
    const finals = c.messages.filter((m) => m.type === 'final');
    expect(finals).toEqual([{ type: 'final', segmentId: 0, text: 'मैं office जा रहा हूँ', language: 'hi-en' }]);
    expect(stopped).toMatchObject({ durationSeconds: 0.5, language: 'hi-en' });
    expect(provider.received).toBe(16000);
  });

  it('drops audio while paused and finalizes on pause', async () => {
    const provider = new ScriptedProvider(['hello', 'world', 'again']);
    const c = connect(await start([provider]));
    await c.opened;
    c.json({ type: 'start' });
    await c.waitFor('ready');
    c.ws.send(chunk());
    c.json({ type: 'pause' });
    await c.waitFor('final');
    c.ws.send(chunk()); // ignored
    c.json({ type: 'resume' });
    c.ws.send(chunk());
    c.json({ type: 'stop' });
    await c.closed;

    const finals = c.messages.filter((m) => m.type === 'final').map((m) => [m.segmentId, m.text, m.language]);
    expect(finals).toEqual([
      [0, 'hello', 'en'],
      [1, 'world', 'en'],
    ]);
    expect(c.messages.filter((m) => m.type === 'status').map((m) => m.status)).toEqual(['ready', 'paused', 'listening']);
    expect(provider.received).toBe(6400);
  });

  it('reports a fatal error when the provider cannot start', async () => {
    const c = connect(await start([new ScriptedProvider([], new STTError('provider_rejected', 'bad key'))]));
    await c.opened;
    c.json({ type: 'start' });
    const err = await c.waitFor('error');
    expect(err).toEqual({ type: 'error', code: 'provider_rejected', message: 'bad key', fatal: true });
    expect(await c.closed).toBe(1011);
  });

  it('tells the client to use the browser fallback when no server provider exists', async () => {
    const c = connect(await start([]));
    await c.opened;
    c.json({ type: 'start' });
    expect(await c.waitFor('error')).toMatchObject({ code: 'provider_unavailable', fatal: true });
  });

  it('rejects invalid control messages without closing', async () => {
    const c = connect(await start([new ScriptedProvider([])]));
    await c.opened;
    c.ws.send('not json');
    c.json({ type: 'start', language: 'fr' });
    c.json({ type: 'ping' });
    await c.waitFor('pong');
    const errors = c.messages.filter((m) => m.type === 'error');
    expect(errors).toHaveLength(2);
    expect(errors.every((e) => e.code === 'bad_message' && e.fatal === false)).toBe(true);
    c.ws.close();
  });

  it('closes the provider session when the client disconnects', async () => {
    const provider = new ScriptedProvider(['a']);
    const c = connect(await start([provider]));
    await c.opened;
    c.json({ type: 'start' });
    await c.waitFor('ready');
    c.ws.terminate();
    await c.closed;
    await new Promise((r) => setTimeout(r, 50));
    expect(provider.closed).toBe(true);
  });

  it('refuses the upgrade with 401 when the user is not signed in', async () => {
    server = createServer();
    const seen: Array<string | undefined> = [];
    dispose = attachTranscribeWs(server, {
      registry: new ProviderRegistry([new ScriptedProvider(['ok'])], 'gemini'),
      logger,
      isOriginAllowed: () => true,
      maxSessionSeconds: 3600,
      authenticate: async (req) => {
        seen.push(req.headers.cookie);
        return req.headers.cookie === 'vaani_session=good';
      },
    });
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
    const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}${TRANSCRIBE_PATH}`;

    const anon = new WebSocket(url);
    expect(await new Promise((r) => anon.on('unexpected-response', (_req, res) => r(res.statusCode)))).toBe(401);

    const signedIn = new WebSocket(url, { headers: { cookie: 'vaani_session=good' } });
    await new Promise((resolve, reject) => {
      signedIn.on('open', resolve);
      signedIn.on('error', reject);
    });
    signedIn.close();
    expect(seen).toEqual([undefined, 'vaani_session=good']);
  });

  it('rejects disallowed origins during the upgrade', async () => {
    const url = await start([new ScriptedProvider([])], false);
    const ws = new WebSocket(url, { headers: { origin: 'https://evil.test' } });
    const status = await new Promise<number | undefined>((r) => ws.on('unexpected-response', (_req, res) => r(res.statusCode)));
    expect(status).toBe(403);
  });
});
