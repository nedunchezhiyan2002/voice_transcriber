import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { loadEnv } from './config/env.js';
import { migratePool } from './db/migrate.js';
import { createPool } from './db/pool.js';
import { canPrettyPrint, createLogger } from './lib/logger.js';
import { createOriginPolicy } from './lib/origins.js';
import { PgTranscriptionRepository } from './repositories/transcription.repository.js';
import { PgUserRepository } from './repositories/user.repository.js';
import { AuthService } from './services/auth.service.js';
import { readCookie, SESSION_COOKIE } from './middleware/auth.js';
import { GeminiLiveProvider } from './services/stt/gemini.provider.js';
import { ProviderRegistry } from './services/stt/registry.js';
import { WhisperHttpProvider } from './services/stt/whisper.provider.js';
import { TranscriptionService } from './services/transcription.service.js';
import { TtsService } from './services/tts/tts.service.js';
import { attachTranscribeWs } from './ws/transcribe.handler.js';

const env = loadEnv();
const isProd = env.NODE_ENV === 'production';
const logger = createLogger(env.LOG_LEVEL, {
  pretty: !isProd && (await canPrettyPrint()),
  // In development, keep a JSON log file next to the repo for debugging sessions after the fact.
  file: env.LOG_FILE ?? (isProd ? undefined : join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'logs', 'dev.log')),
});

const pool = createPool(env);
pool.on('error', (err) => logger.error({ err }, 'idle postgres client error'));

/**
 * Applies migrations, retrying while PostgreSQL is unreachable so the server (and live
 * transcription) still starts when the database comes up later. A failing migration
 * script is a real bug, so that still stops the process.
 */
async function migrateWithRetry(attempt = 1): Promise<void> {
  try {
    const ran = await migratePool(pool);
    logger.info({ ran }, ran.length ? 'applied database migrations' : 'database schema up to date');
  } catch (err) {
    if ((err as Error).message?.startsWith('Migration ')) {
      logger.fatal({ err }, 'database migration script failed');
      process.exit(1);
    }
    const delay = Math.min(30_000, 2000 * attempt);
    logger.error(
      { attempt, retryInSeconds: delay / 1000, reason: describeDbError(err) },
      'database unavailable – is PostgreSQL running (docker compose up -d db) and DATABASE_URL correct? Retrying.',
    );
    setTimeout(() => void migrateWithRetry(attempt + 1), delay).unref();
  }
}

function describeDbError(err: unknown): string {
  const e = err as { code?: string; message?: string; errors?: Array<{ code?: string }> };
  return e.code ?? e.errors?.[0]?.code ?? e.message ?? String(err);
}

if (env.RUN_MIGRATIONS_ON_START) await migrateWithRetry();

const registry = new ProviderRegistry(
  [
    new GeminiLiveProvider(
      {
        apiKey: env.GEMINI_API_KEY,
        model: env.GEMINI_MODEL,
        apiVersion: env.GEMINI_API_VERSION,
        responseModality: env.GEMINI_RESPONSE_MODALITY,
      },
      logger.child({ provider: 'gemini' }),
    ),
    new WhisperHttpProvider({ url: env.WHISPER_URL, model: env.WHISPER_MODEL }, logger.child({ provider: 'whisper' })),
  ],
  env.STT_DEFAULT_PROVIDER,
);
for (const p of registry.list()) {
  if (!p.available) logger.warn({ provider: p.id }, `provider unavailable: ${p.reason}`);
}

// Default to the monorepo's client build so `npm run build && npm start` serves the full stack.
const here = dirname(fileURLToPath(import.meta.url));
const defaultDist = join(here, '..', '..', 'client', 'dist');
const clientDistDir = env.CLIENT_DIST_DIR ?? (existsSync(defaultDist) ? defaultDist : undefined);

const origins = createOriginPolicy(env.CORS_ORIGINS, isProd);
const auth = new AuthService(new PgUserRepository(pool), logger.child({ component: 'auth' }), { allowSignups: env.ALLOW_SIGNUPS });
const app = createApp({
  db: pool,
  transcriptions: new TranscriptionService(new PgTranscriptionRepository(pool)),
  auth,
  cookies: { secure: isProd, sameSite: env.SESSION_COOKIE_SAMESITE },
  registry,
  tts: new TtsService({ url: env.TTS_HTTP_URL, model: env.TTS_MODEL, voice: env.TTS_VOICE }),
  logger,
  isOriginAllowed: (o) => origins.isAllowed(o),
  clientDistDir,
  trustProxy: isProd,
});

const server = createServer(app);
const closeWs = attachTranscribeWs(server, {
  registry,
  logger: logger.child({ component: 'ws' }),
  // Browsers always send Origin on WS upgrades: allow same-host pages plus configured origins.
  isOriginAllowed: (origin, host) => origins.isAllowed(origin, host),
  maxSessionSeconds: env.MAX_SESSION_SECONDS,
  // Only signed-in users may stream audio (it spends the server's speech-to-text quota).
  authenticate: async (req) => !!(await auth.authenticate(readCookie(req, SESSION_COOKIE))),
  debugAudioDir: isProd ? undefined : join(here, '..', '..', 'logs', 'audio'),
});

server.listen(env.PORT, env.HOST, () => {
  logger.info(
    { port: env.PORT, defaultProvider: registry.defaultProvider(), servingClient: !!clientDistDir },
    `server listening on http://localhost:${env.PORT}`,
  );
});

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'shutting down');
  const force = setTimeout(() => process.exit(1), 10_000).unref();
  await closeWs();
  server.close();
  server.closeAllConnections();
  await pool.end();
  clearTimeout(force);
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('unhandledRejection', (err) => logger.error({ err }, 'unhandled promise rejection'));
