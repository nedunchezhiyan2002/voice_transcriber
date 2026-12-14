import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { migratePool } from '../src/db/migrate.js';
import { createTestApp, signedInAgent } from './helpers.js';

/**
 * Runs against a real PostgreSQL when TEST_DATABASE_URL is set, e.g.
 *   docker compose up -d db
 *   TEST_DATABASE_URL=postgres://vaani:vaani@localhost:5432/vaani npm test
 * Uses an isolated schema that is dropped afterwards.
 */
const url = process.env.TEST_DATABASE_URL;
const schema = `test_${process.pid}_${Date.now()}`;

describe.skipIf(!url)('PostgreSQL integration', () => {
  let pool: pg.Pool;

  beforeAll(async () => {
    const admin = new pg.Pool({ connectionString: url });
    await admin.query(`CREATE SCHEMA ${schema}`);
    await admin.end();
    pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
    await migratePool(pool);
    // Idempotent: a second run applies nothing.
    expect(await migratePool(pool)).toEqual([]);
  });

  afterAll(async () => {
    await pool?.query(`DROP SCHEMA ${schema} CASCADE`);
    await pool?.end();
  });

  it('runs the full CRUD lifecycle', async () => {
    const { app } = await createTestApp({ db: pool });
    const user = await signedInAgent(app, 'pg-user@example.com');
    const other = await signedInAgent(app, 'pg-other@example.com');

    const created = await user
      .post('/api/transcriptions')
      .send({ content: 'मुझे कल 100% meeting attend करनी है', provider: 'gemini', duration_seconds: 4.5 });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ language_detected: 'hi-en', duration_seconds: 4.5, word_count: 7 });

    const search = await user.get('/api/transcriptions').query({ q: '100%' });
    expect(search.body.total).toBe(1);
    const noWildcard = await user.get('/api/transcriptions').query({ q: '1_0' });
    expect(noWildcard.body.total).toBe(0);
    const ci = await user.get('/api/transcriptions').query({ q: 'MEETING', language: 'hi-en' });
    expect(ci.body.total).toBe(1);

    const patched = await user.patch(`/api/transcriptions/${created.body.id}`).send({ title: 'Kal ki meeting' });
    expect(patched.status).toBe(200);
    expect(new Date(patched.body.updated_at).getTime()).toBeGreaterThan(new Date(created.body.updated_at).getTime());

    expect((await other.get(`/api/transcriptions/${created.body.id}`)).status).toBe(404);
    expect((await other.get('/api/transcriptions')).body.total).toBe(0);

    expect((await user.delete(`/api/transcriptions/${created.body.id}`)).status).toBe(204);
    expect((await user.get(`/api/transcriptions/${created.body.id}`)).status).toBe(404);
  });
});
