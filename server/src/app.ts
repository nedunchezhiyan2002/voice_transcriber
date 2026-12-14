import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import compression from 'compression';
import cors from 'cors';
import express, { type Express } from 'express';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import type { Queryable } from './db/pool.js';
import type { Logger } from './lib/logger.js';
import { requireAuth, type CookieSettings } from './middleware/auth.js';
import { errorHandler, notFoundHandler } from './middleware/error-handler.js';
import { authRouter } from './routes/auth.routes.js';
import { configRouter, healthRouter, ttsRouter } from './routes/system.routes.js';
import { transcriptionsRouter } from './routes/transcriptions.routes.js';
import type { AuthService } from './services/auth.service.js';
import type { ProviderRegistry } from './services/stt/registry.js';
import type { TranscriptionService } from './services/transcription.service.js';
import type { TtsService } from './services/tts/tts.service.js';

export interface AppDeps {
  db: Queryable;
  transcriptions: TranscriptionService;
  auth: AuthService;
  /** Session cookie attributes: Secure in production; SameSite=None only for a frontend on another site. */
  cookies: CookieSettings;
  registry: ProviderRegistry;
  tts: TtsService;
  logger: Logger;
  isOriginAllowed: (origin: string | undefined) => boolean;
  /** Built React app to serve (single-container deployment). */
  clientDistDir?: string;
  trustProxy?: boolean;
}

export function createApp(deps: AppDeps): Express {
  const app = express();
  app.disable('x-powered-by');
  if (deps.trustProxy) app.set('trust proxy', 1);

  app.use(
    helmet({
      contentSecurityPolicy: {
        useDefaults: true,
        directives: {
          // Allow the SPA to open its WebSocket and play TTS audio blobs.
          'connect-src': ["'self'", 'ws:', 'wss:'],
          'media-src': ["'self'", 'blob:'],
          'worker-src': ["'self'", 'blob:'],
          // TLS is terminated by the hosting platform; don't break plain-HTTP self-hosting.
          'upgrade-insecure-requests': null,
        },
      },
      crossOriginEmbedderPolicy: false,
    }),
  );
  app.use(
    cors({
      origin: (origin, cb) => cb(null, deps.isOriginAllowed(origin)),
      methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
      credentials: true, // the session cookie, for a frontend hosted on another origin
      exposedHeaders: ['Location'],
      maxAge: 600,
    }),
  );
  app.use(compression());
  app.use(express.json({ limit: '1mb' }));
  app.use(
    pinoHttp({
      logger: deps.logger,
      autoLogging: { ignore: (req) => req.url === '/api/health' || !req.url?.startsWith('/api') },
      serializers: {
        req: (req: { id: unknown; method: string; url: string }) => ({ id: req.id, method: req.method, url: req.url }),
        res: (res: { statusCode: number }) => ({ statusCode: res.statusCode }),
      },
      customLogLevel: (_req, res, err) => (err || res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info'),
    }),
  );

  app.use('/api/health', healthRouter(deps.db, deps.registry));
  app.use('/api/config', configRouter(deps.registry, deps.tts));
  app.use('/api/auth', authRouter(deps.auth, deps.cookies));
  const signedIn = requireAuth(deps.auth);
  app.use('/api/tts', signedIn, ttsRouter(deps.tts));
  app.use('/api/transcriptions', signedIn, transcriptionsRouter(deps.transcriptions));
  app.use('/api', notFoundHandler);

  const dist = deps.clientDistDir ? resolve(deps.clientDistDir) : undefined;
  if (dist && existsSync(join(dist, 'index.html'))) {
    deps.logger.info({ dist }, 'serving built client');
    app.use(express.static(dist, { index: false, maxAge: '1h', setHeaders: immutableAssets }));
    // SPA fallback for client-side routes.
    app.get('/{*splat}', (_req, res) => res.sendFile(join(dist, 'index.html')));
  }

  app.use(notFoundHandler);
  app.use(errorHandler(deps.logger));
  return app;
}

function immutableAssets(res: express.Response, path: string) {
  if (/[\\/]assets[\\/]/.test(path)) res.setHeader('cache-control', 'public, max-age=31536000, immutable');
}
