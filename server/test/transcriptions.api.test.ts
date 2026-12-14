import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Express } from 'express';
import pg from 'pg';
import { createTestApp, signedInAgent } from './helpers.js';

let app: Express;
let agent: Awaited<ReturnType<typeof signedInAgent>>;

beforeEach(async () => {
  ({ app } = await createTestApp());
  agent = await signedInAgent(app);
});

async function create(body: Record<string, unknown>) {
  const res = await agent.post('/api/transcriptions').send(body);
  expect(res.status).toBe(201);
  return res.body;
}

describe('POST /api/transcriptions', () => {
  it('creates a transcription with derived fields', async () => {
    const res = await agent
      .post('/api/transcriptions')
      .send({ content: '  Hello world, this is a test.  ', provider: 'gemini', duration_seconds: 12.345 });

    expect(res.status).toBe(201);
    expect(res.headers.location).toBe(`/api/transcriptions/${res.body.id}`);
    expect(res.body).toMatchObject({
      title: 'Hello world, this is a test.',
      content: 'Hello world, this is a test.',
      language_detected: 'en',
      provider: 'gemini',
      duration_seconds: 12.35,
      word_count: 6,
    });
    expect(res.body.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(new Date(res.body.created_at).toString()).not.toBe('Invalid Date');
  });

  it('detects Hindi and Hinglish content', async () => {
    const hi = await create({ content: 'नमस्ते आप कैसे हैं' });
    expect(hi.language_detected).toBe('hi');
    expect(hi.word_count).toBe(4);

    const mixed = await create({ content: 'मैं office जा रहा हूँ, meeting है' });
    expect(mixed.language_detected).toBe('hi-en');

    const romanized = await create({ content: 'Yaar kal ki meeting bahut long thi, but overall acha tha' });
    expect(romanized.language_detected).toBe('hi-en');
  });

  it('respects an explicit title and language', async () => {
    const body = await create({ title: 'Standup', content: 'hello', language_detected: 'hi-en', provider: 'browser' });
    expect(body).toMatchObject({ title: 'Standup', language_detected: 'hi-en', provider: 'browser' });
  });

  it.each([
    [{}, 'content'],
    [{ content: '   ' }, 'content'],
    [{ content: 'x', provider: 'openai' }, 'provider'],
    [{ content: 'x', duration_seconds: -1 }, 'duration_seconds'],
    [{ content: 'x', title: '' }, 'title'],
    [{ content: 'x', title: 'a'.repeat(201) }, 'title'],
    [{ content: 'x', language_detected: 'fr' }, 'language_detected'],
    [{ content: 'x', unexpected: true }, ''],
  ])('rejects invalid body %j', async (body, field) => {
    const res = await agent.post('/api/transcriptions').send(body);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('validation_error');
    expect(res.body.error.details.some((d: { path: string }) => d.path === field)).toBe(true);
  });

  it('rejects malformed JSON', async () => {
    const res = await agent.post('/api/transcriptions').set('content-type', 'application/json').send('{"content":');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('invalid_json');
  });
});

describe('GET /api/transcriptions', () => {
  beforeEach(async () => {
    await create({ title: 'Grocery list', content: 'Buy milk and eggs' });
    await create({ title: 'Hindi note', content: 'कल बाज़ार जाना है' });
    await create({ title: 'Mixed', content: 'मुझे कल meeting attend करनी है' });
    await create({ title: '100% done_ok', content: 'Literal wildcard characters' });
  });

  it('lists newest first with pagination metadata', async () => {
    const res = await agent.get('/api/transcriptions?page=1&pageSize=3');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ page: 1, pageSize: 3, total: 4, totalPages: 2 });
    expect(res.body.items).toHaveLength(3);
    expect(res.body.items[0].title).toBe('100% done_ok');

    const page2 = await agent.get('/api/transcriptions?page=2&pageSize=3');
    expect(page2.body.items).toHaveLength(1);
    expect(page2.body.items[0].title).toBe('Grocery list');
  });

  it('searches title and content case-insensitively', async () => {
    const byContent = await agent.get('/api/transcriptions').query({ q: 'MILK' });
    expect(byContent.body.items.map((t: { title: string }) => t.title)).toEqual(['Grocery list']);

    const byTitle = await agent.get('/api/transcriptions').query({ q: 'hindi' });
    expect(byTitle.body.total).toBe(1);

    const devanagari = await agent.get('/api/transcriptions').query({ q: 'बाज़ार' });
    expect(devanagari.body.total).toBe(1);
  });

  it('treats LIKE wildcards in the query literally', async () => {
    const pct = await agent.get('/api/transcriptions').query({ q: '%' });
    expect(pct.body.items.map((t: { title: string }) => t.title)).toEqual(['100% done_ok']);
    const underscore = await agent.get('/api/transcriptions').query({ q: '_' });
    expect(underscore.body.total).toBe(1);
  });

  it('filters by language and combines with search', async () => {
    const hi = await agent.get('/api/transcriptions').query({ language: 'hi' });
    expect(hi.body.items.map((t: { title: string }) => t.title)).toEqual(['Hindi note']);

    const mixed = await agent.get('/api/transcriptions').query({ language: 'hi-en', q: 'meeting' });
    expect(mixed.body.total).toBe(1);

    const none = await agent.get('/api/transcriptions').query({ language: 'hi', q: 'milk' });
    expect(none.body).toMatchObject({ total: 0, items: [], totalPages: 1 });
  });

  it.each(['page=0', 'pageSize=101', 'language=de', 'page=abc'])('rejects invalid query %s', async (qs) => {
    const res = await agent.get(`/api/transcriptions?${qs}`);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('validation_error');
  });
});

describe('GET /api/transcriptions/:id', () => {
  it('returns a single transcription', async () => {
    const created = await create({ content: 'Fetch me' });
    const res = await agent.get(`/api/transcriptions/${created.id}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual(created);
  });

  it('returns 404 for unknown ids and 400 for malformed ids', async () => {
    const missing = await agent.get('/api/transcriptions/3f1c1a2e-1d6b-4c8a-9a51-6b3f1f2e9d10');
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe('not_found');

    const bad = await agent.get('/api/transcriptions/not-a-uuid');
    expect(bad.status).toBe(400);
  });
});

describe('PATCH /api/transcriptions/:id', () => {
  it('updates the title only', async () => {
    const created = await create({ content: 'Some words here' });
    const res = await agent.patch(`/api/transcriptions/${created.id}`).send({ title: '  Renamed  ' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ title: 'Renamed', content: 'Some words here', word_count: 3 });
    expect(new Date(res.body.updated_at).getTime()).toBeGreaterThanOrEqual(new Date(created.updated_at).getTime());
  });

  it('recomputes word count and language when content changes', async () => {
    const created = await create({ content: 'Plain English text' });
    const res = await agent
      .patch(`/api/transcriptions/${created.id}`)
      .send({ content: 'आज मौसम बहुत अच्छा है दोस्तों' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ language_detected: 'hi', word_count: 6 });

    const fetched = await agent.get(`/api/transcriptions/${created.id}`);
    expect(fetched.body.content).toBe('आज मौसम बहुत अच्छा है दोस्तों');
  });

  it.each([{}, { content: '' }, { title: '' }, { provider: 'gemini' }])('rejects invalid patch %j', async (body) => {
    const created = await create({ content: 'x' });
    const res = await agent.patch(`/api/transcriptions/${created.id}`).send(body);
    expect(res.status).toBe(400);
  });

  it('returns 404 for unknown ids', async () => {
    const res = await agent
      .patch('/api/transcriptions/3f1c1a2e-1d6b-4c8a-9a51-6b3f1f2e9d10')
      .send({ title: 'nope' });
    expect(res.status).toBe(404);
  });
});

describe('DELETE /api/transcriptions/:id', () => {
  it('deletes and then returns 404', async () => {
    const created = await create({ content: 'Delete me' });
    const del = await agent.delete(`/api/transcriptions/${created.id}`);
    expect(del.status).toBe(204);

    const again = await agent.delete(`/api/transcriptions/${created.id}`);
    expect(again.status).toBe(404);
    const get = await agent.get(`/api/transcriptions/${created.id}`);
    expect(get.status).toBe(404);
  });
});

describe('system endpoints', () => {
  it('GET /api/health reports database and providers', async () => {
    const res = await request(app).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'ok', database: 'up', providers: { browser: 'available' } });
  });

  it('GET /api/config falls back to the browser provider when no server provider is configured', async () => {
    const res = await request(app).get('/api/config');
    expect(res.status).toBe(200);
    expect(res.body.defaultProvider).toBe('browser');
    expect(res.body.tts).toEqual({ server: false, browser: true });
    expect(res.body.languages.map((l: { id: string }) => l.id)).toEqual(['auto', 'en', 'hi']);
  });

  it('POST /api/tts returns 503 when not configured and validates input', async () => {
    expect((await agent.post('/api/tts').send({ text: 'hi' })).status).toBe(503);
    expect((await agent.post('/api/tts').send({ text: '' })).status).toBe(400);
  });

  it('POST /api/tts proxies to an OpenAI-compatible speech server', async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    const fetchImpl: typeof fetch = async (url, init) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'audio/mpeg' } });
    };
    const { app: ttsApp } = await createTestApp({ tts: { url: 'http://kokoro:8880', fetchImpl } });
    const res = await (await signedInAgent(ttsApp)).post('/api/tts').send({ text: 'नमस्ते' }).buffer(true);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('audio/mpeg');
    expect(calls[0]).toEqual({
      url: 'http://kokoro:8880/v1/audio/speech',
      body: { model: 'kokoro', voice: 'af_heart', input: 'नमस्ते', response_format: 'mp3' },
    });
  });

  it('reports a clear 503 when PostgreSQL is unreachable', async () => {
    // Port 1 refuses connections immediately.
    const down = new pg.Pool({ connectionString: 'postgres://u:p@127.0.0.1:1/db', connectionTimeoutMillis: 2000 });
    const { app: offline } = await createTestApp({ db: down });
    const health = await request(offline).get('/api/health');
    expect(health.status).toBe(503);
    expect(health.body).toMatchObject({ status: 'degraded', database: 'down' });

    // a session cookie has to be checked against the database, which is down
    const list = await request(offline).get('/api/transcriptions').set('cookie', 'vaani_session=abc');
    expect(list.status).toBe(503);
    expect(list.body.error.code).toBe('database_unavailable');
    const create = await request(offline).post('/api/auth/login').send({ email: 'a@b.co', password: 'whatever1' });
    expect(create.status).toBe(503);
    await down.end();
  });

  it('returns JSON 404 for unknown API routes', async () => {
    const res = await request(app).get('/api/nope');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('not_found');
  });
});
