import { Router } from 'express';
import { z } from 'zod';
import type { Queryable } from '../db/pool.js';
import { pingDatabase } from '../db/pool.js';
import { parseOrThrow } from '../middleware/validate.js';
import type { ProviderRegistry } from '../services/stt/registry.js';
import type { TtsService } from '../services/tts/tts.service.js';

const startedAt = Date.now();

export function healthRouter(db: Queryable, registry: ProviderRegistry): Router {
  const router = Router();
  router.get('/', async (_req, res) => {
    const dbOk = await pingDatabase(db);
    res.status(dbOk ? 200 : 503).json({
      status: dbOk ? 'ok' : 'degraded',
      uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
      database: dbOk ? 'up' : 'down',
      providers: Object.fromEntries(registry.list().map((p) => [p.id, p.available ? 'available' : 'unavailable'])),
      timestamp: new Date().toISOString(),
    });
  });
  return router;
}

export function configRouter(registry: ProviderRegistry, tts: TtsService): Router {
  const router = Router();
  router.get('/', (_req, res) => {
    res.json({
      providers: registry.list(),
      defaultProvider: registry.defaultProvider(),
      languages: [
        { id: 'auto', label: 'Auto (Hindi + English)' },
        { id: 'en', label: 'English' },
        { id: 'hi', label: 'Hindi' },
      ],
      tts: { server: tts.enabled, browser: true },
      audio: { sampleRate: 16000, encoding: 'pcm_s16le', channels: 1 },
    });
  });
  return router;
}

const TtsBodySchema = z.strictObject({
  text: z.string().trim().min(1, 'Text is required').max(5000, 'Text must be at most 5000 characters'),
  voice: z.string().trim().max(64).optional(),
});

export function ttsRouter(tts: TtsService): Router {
  const router = Router();
  router.post('/', async (req, res) => {
    const { text, voice } = parseOrThrow(TtsBodySchema, req.body);
    const { audio, contentType } = await tts.synthesize(text, voice);
    res.setHeader('content-type', contentType);
    res.setHeader('cache-control', 'no-store');
    res.send(audio);
  });
  return router;
}
