import { randomUUID } from 'node:crypto';
import { DataType, newDb } from 'pg-mem';
import request from 'supertest';
import type { Express } from 'express';
import { createApp } from '../src/app.js';
import { runMigrations } from '../src/db/migrate.js';
import type { Queryable } from '../src/db/pool.js';
import { createLogger } from '../src/lib/logger.js';
import { PgTranscriptionRepository } from '../src/repositories/transcription.repository.js';
import { PgUserRepository } from '../src/repositories/user.repository.js';
import { AuthService } from '../src/services/auth.service.js';
import { ProviderRegistry } from '../src/services/stt/registry.js';
import type { STTProvider } from '../src/services/stt/types.js';
import { TranscriptionService } from '../src/services/transcription.service.js';
import { TtsService, type TtsConfig } from '../src/services/tts/tts.service.js';

export const logger = createLogger('silent');

/**
 * In-process PostgreSQL emulation (pg-mem) running the real SQL migrations and the
 * real repository queries, so API tests exercise the production data layer without Docker.
 */
export async function createTestDb(): Promise<Queryable> {
  const mem = newDb({ autoCreateForeignKeyIndices: true });
  mem.public.registerFunction({ name: 'gen_random_uuid', returns: DataType.uuid, implementation: randomUUID, impure: true });
  // PostgreSQL built-in missing from pg-mem: 1-based index of substring, 0 if absent.
  mem.public.registerFunction({
    name: 'strpos',
    args: [DataType.text, DataType.text],
    returns: DataType.integer,
    implementation: (haystack: string, needle: string) => haystack.indexOf(needle) + 1,
  });
  const { Pool } = mem.adapters.createPg();
  const pool = new Pool() as Queryable;
  await runMigrations(pool);
  return pool;
}

export async function createTestApp(
  opts: { providers?: STTProvider[]; tts?: Partial<TtsConfig>; db?: Queryable; allowSignups?: boolean } = {},
) {
  const db = opts.db ?? (await createTestDb());
  const auth = new AuthService(new PgUserRepository(db), logger, { allowSignups: opts.allowSignups ?? true });
  const registry = new ProviderRegistry(opts.providers ?? [], 'gemini');
  const app = createApp({
    db,
    transcriptions: new TranscriptionService(new PgTranscriptionRepository(db)),
    auth,
    cookies: { secure: false, sameSite: 'lax' },
    registry,
    tts: new TtsService({ model: 'kokoro', voice: 'af_heart', ...opts.tts }),
    logger,
    isOriginAllowed: () => true,
  });
  return { app, db, registry, auth };
}

let userCounter = 0;

/** Registers a fresh account and returns a supertest agent that carries its session cookie. */
export async function signedInAgent(app: Express, email = `user${++userCounter}@example.com`, password = 'correct horse battery') {
  const agent = request.agent(app);
  const res = await agent.post('/api/auth/register').send({ email, password });
  if (res.status !== 201) throw new Error(`sign-up failed: ${res.status} ${JSON.stringify(res.body)}`);
  return agent;
}
