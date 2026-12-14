import { randomUUID } from 'node:crypto';
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import type { Logger } from '../lib/logger.js';
import { detectLanguage, mergeLanguages, type DetectedLanguage } from '../lib/text.js';
import { pcm16Rms, pcm16ToWav } from '../lib/wav.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ProviderRegistry } from '../services/stt/registry.js';
import { STTError, type STTSession } from '../services/stt/types.js';
import { ClientMessageSchema, type ClientMessage, type ServerMessage } from './protocol.js';

export const TRANSCRIBE_PATH = '/ws/transcribe';

export interface TranscribeWsOptions {
  registry: ProviderRegistry;
  logger: Logger;
  isOriginAllowed: (origin: string | undefined, host: string | undefined) => boolean;
  maxSessionSeconds: number;
  /** Development aid: save each session's received audio as WAV in this directory. */
  debugAudioDir?: string;
  /** Checks the upgrade request's session; when it resolves false the upgrade is refused with 401. */
  authenticate?: (req: IncomingMessage) => Promise<boolean>;
  /** Heartbeat interval for detecting dead sockets. */
  heartbeatMs?: number;
}

const MAX_FRAME_BYTES = 256 * 1024;

/** Attaches the `/ws/transcribe` endpoint to an HTTP server. Returns a disposer. */
export function attachTranscribeWs(server: Server, opts: TranscribeWsOptions): () => Promise<void> {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES });

  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const { pathname } = new URL(req.url ?? '/', 'http://localhost');
    if (pathname !== TRANSCRIBE_PATH) return; // leave other upgrade paths (e.g. Vite HMR) alone
    if (!opts.isOriginAllowed(req.headers.origin, req.headers.host)) {
      opts.logger.warn({ origin: req.headers.origin }, 'rejected websocket origin');
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    if (!opts.authenticate) {
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
      return;
    }
    opts.authenticate(req).then(
      (ok) => {
        if (socket.destroyed) return;
        if (!ok) {
          socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
          socket.destroy();
          return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
      },
      (err: Error) => {
        opts.logger.warn({ err: err.message }, 'websocket authentication failed');
        socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
        socket.destroy();
      },
    );
  };
  server.on('upgrade', onUpgrade);

  wss.on('connection', (ws: WebSocket & { isAlive?: boolean }) => {
    ws.isAlive = true;
    ws.on('pong', () => (ws.isAlive = true));
    handleConnection(ws, opts);
  });

  const heartbeat = setInterval(() => {
    for (const client of wss.clients as Set<WebSocket & { isAlive?: boolean }>) {
      if (client.isAlive === false) {
        client.terminate();
        continue;
      }
      client.isAlive = false;
      client.ping();
    }
  }, opts.heartbeatMs ?? 30_000);

  return () =>
    new Promise<void>((resolve) => {
      clearInterval(heartbeat);
      server.off('upgrade', onUpgrade);
      for (const client of wss.clients) client.close(1001, 'Server shutting down');
      wss.close(() => resolve());
    });
}

type State = 'idle' | 'starting' | 'active' | 'paused' | 'stopping' | 'closed';

function handleConnection(ws: WebSocket, opts: TranscribeWsOptions) {
  const sessionId = randomUUID();
  const log = opts.logger.child({ sessionId });
  let state: State = 'idle';
  let session: STTSession | undefined;
  let sampleRate = 16000;
  let audioBytes = 0;
  let segmentId = 0;
  const languages: DetectedLanguage[] = [];
  // Diagnostics: microphone level of the audio actually received (RMS per frame, 0..1).
  let peakLevel = 0;
  let levelSum = 0;
  let frames = 0;
  let partials = 0;
  const recorded: Buffer[] = [];
  let recordedBytes = 0;
  const saveDebugAudio = () => {
    if (!opts.debugAudioDir || recordedBytes === 0) return;
    try {
      mkdirSync(opts.debugAudioDir, { recursive: true });
      const file = join(opts.debugAudioDir, `${sessionId}.wav`);
      writeFileSync(file, pcm16ToWav(Buffer.concat(recorded), sampleRate));
      log.info({ file }, 'saved session audio (development only)');
    } catch (err) {
      log.warn({ err: (err as Error).message }, 'could not save session audio');
    }
    recorded.length = 0;
    recordedBytes = 0;
  };
  const diagnostics = () => ({
    audioSeconds: durationSeconds(),
    peakLevel: Math.round(peakLevel * 1000) / 1000,
    avgLevel: frames ? Math.round((levelSum / frames) * 1000) / 1000 : 0,
    partials,
    segments: segmentId,
  });

  const send = (msg: ServerMessage) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
  };
  const sendError = (code: string, message: string, fatal: boolean) => send({ type: 'error', code, message, fatal });
  const durationSeconds = () => Math.round((audioBytes / (sampleRate * 2)) * 100) / 100;

  const stop = async (reason: string) => {
    if (state === 'stopping' || state === 'closed') return;
    const current = session;
    state = 'stopping';
    log.info({ reason, ...diagnostics() }, 'stopping transcription session');
    try {
      await current?.finish();
    } catch (err) {
      log.warn({ err }, 'error while finishing stt session');
    }
    session = undefined;
    const stats = diagnostics();
    log.info(stats, 'transcription session finished');
    saveDebugAudio();
    send({ type: 'stopped', durationSeconds: durationSeconds(), language: mergeLanguages(languages), stats });
    state = 'closed';
    if (ws.readyState === ws.OPEN) ws.close(1000, 'stopped');
  };

  const start = async (msg: Extract<ClientMessage, { type: 'start' }>) => {
    const providerId = msg.provider ?? opts.registry.defaultProvider();
    if (providerId === 'browser') {
      sendError('provider_unavailable', 'No server-side speech provider is configured. Use the browser fallback.', true);
      ws.close(1011, 'no provider');
      return;
    }
    const provider = opts.registry.get(providerId);
    const reason = provider ? provider.unavailableReason() : `Unknown provider "${providerId}"`;
    if (!provider || reason) {
      sendError('provider_unavailable', reason ?? 'Provider unavailable', true);
      ws.close(1011, 'provider unavailable');
      return;
    }

    state = 'starting';
    sampleRate = msg.sampleRate;
    log.info({ provider: providerId, language: msg.language, sampleRate }, 'starting transcription session');
    try {
      const s = await provider.startSession(
        { language: msg.language, sampleRate },
        {
          onPartial: (text) => {
            partials++;
            send({ type: 'partial', segmentId, text });
          },
          onFinal: (text, providerLang) => {
            log.debug({ segmentId, text }, 'final transcript');
            const detected = detectLanguage(text);
            const language = detected !== 'unknown' ? detected : (providerLang ?? 'unknown');
            languages.push(language);
            send({ type: 'final', segmentId, text, language });
            segmentId++;
          },
          onStatus: (status) => send({ type: 'status', status }),
          onError: (err) => {
            log.warn({ code: err.code, fatal: err.fatal }, err.message);
            sendError(err.code, err.message, err.fatal);
            if (err.fatal) void stop('provider error');
          },
        },
      );
      if (state !== 'starting') {
        // Client went away (or stopped) while we were connecting.
        s.close();
        return;
      }
      session = s;
      state = 'active';
      send({ type: 'ready', sessionId, provider: providerId, language: msg.language });
    } catch (err) {
      const e = err instanceof STTError ? err : new STTError('provider_connect_failed', (err as Error).message);
      log.error({ code: e.code }, e.message);
      sendError(e.code, e.message, true);
      state = 'closed';
      ws.close(1011, 'provider failed');
    }
  };

  ws.on('message', (data: RawData, isBinary: boolean) => {
    if (isBinary) {
      if (state !== 'active' || !session) return; // audio while paused/starting is dropped
      const buf = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
      if (buf.length % 2 !== 0) return; // not 16-bit PCM
      audioBytes += buf.length;
      const level = pcm16Rms(buf);
      peakLevel = Math.max(peakLevel, level);
      levelSum += level;
      frames++;
      if (opts.debugAudioDir && recordedBytes < sampleRate * 2 * 600) {
        recorded.push(buf);
        recordedBytes += buf.length;
      }
      session.sendAudio(buf);
      if (durationSeconds() >= opts.maxSessionSeconds) {
        sendError('session_limit', `Maximum session length of ${opts.maxSessionSeconds}s reached`, false);
        void stop('max duration');
      }
      return;
    }

    let parsed;
    try {
      parsed = ClientMessageSchema.safeParse(JSON.parse(data.toString()));
    } catch {
      sendError('bad_message', 'Control messages must be JSON', false);
      return;
    }
    if (!parsed.success) {
      sendError('bad_message', parsed.error.issues[0]?.message ?? 'Invalid message', false);
      return;
    }
    const msg = parsed.data;
    switch (msg.type) {
      case 'ping':
        send({ type: 'pong', t: Date.now() });
        break;
      case 'start':
        if (state !== 'idle') sendError('bad_state', 'Session already started', false);
        else void start(msg);
        break;
      case 'pause':
        if (state === 'active') {
          state = 'paused';
          session?.pause();
          send({ type: 'status', status: 'paused' });
        }
        break;
      case 'resume':
        if (state === 'paused') {
          state = 'active';
          send({ type: 'status', status: 'listening' });
        }
        break;
      case 'stop':
        if (state === 'idle') {
          send({ type: 'stopped', durationSeconds: 0, language: 'unknown' });
          ws.close(1000, 'stopped');
        } else {
          void stop('client stop');
        }
        break;
    }
  });

  ws.on('close', () => {
    if (state !== 'closed' && state !== 'stopping') log.info('client disconnected');
    if (state === 'starting') state = 'closed';
    session?.close();
    session = undefined;
    state = 'closed';
  });
  ws.on('error', (err) => log.warn({ err: err.message }, 'websocket error'));
}
