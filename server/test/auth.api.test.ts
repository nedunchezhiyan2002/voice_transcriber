import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Express } from 'express';
import type { Queryable } from '../src/db/pool.js';
import { hashPassword, verifyPassword } from '../src/lib/password.js';
import { createTestApp, signedInAgent } from './helpers.js';

let app: Express;
let db: Queryable;

beforeEach(async () => {
  ({ app, db } = await createTestApp());
});

const cookieOf = (res: request.Response) => ([] as string[]).concat(res.headers['set-cookie'] ?? []).find((c) => c.startsWith('vaani_session='));

describe('passwords', () => {
  it('hashes with a random salt and verifies', async () => {
    const a = await hashPassword('s3cret-pass');
    const b = await hashPassword('s3cret-pass');
    expect(a).toMatch(/^scrypt\$16384\$8\$1\$/);
    expect(a).not.toBe(b);
    expect(await verifyPassword('s3cret-pass', a)).toBe(true);
    expect(await verifyPassword('wrong-pass', a)).toBe(false);
    expect(await verifyPassword('s3cret-pass', 'garbage')).toBe(false);
  });
});

describe('sign-up, sign-in and sign-out', () => {
  it('registers, sets an HttpOnly session cookie, and stores no plain password or token', async () => {
    const res = await request(app).post('/api/auth/register').send({ email: '  Asha@Example.COM ', password: 'long enough pw' });
    expect(res.status).toBe(201);
    expect(res.body.user).toMatchObject({ email: 'asha@example.com' });
    expect(res.body.user).not.toHaveProperty('password_hash');
    const cookie = cookieOf(res)!;
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Lax/i);
    expect(cookie).toMatch(/Path=\//);

    const token = decodeURIComponent(cookie.split(';')[0]!.split('=')[1]!);
    const users = await db.query<{ password_hash: string }>('SELECT password_hash FROM users');
    expect(users.rows[0]!.password_hash).not.toContain('long enough pw');
    const sessions = await db.query<{ token_hash: string }>('SELECT token_hash FROM sessions');
    expect(sessions.rows[0]!.token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(sessions.rows[0]!.token_hash).not.toBe(token);
  });

  it('reports the current user, and null when signed out', async () => {
    const agent = await signedInAgent(app, 'me@example.com');
    expect((await agent.get('/api/auth/me')).body).toMatchObject({ user: { email: 'me@example.com' } });
    expect((await request(app).get('/api/auth/me')).body).toEqual({ user: null });
  });

  it('signs in with the right password only', async () => {
    await signedInAgent(app, 'ravi@example.com', 'right password');
    const wrong = await request(app).post('/api/auth/login').send({ email: 'ravi@example.com', password: 'wrong password' });
    expect(wrong.status).toBe(401);
    expect(wrong.body.error.code).toBe('invalid_credentials');
    expect(cookieOf(wrong)).toBeUndefined();

    const unknown = await request(app).post('/api/auth/login').send({ email: 'nobody@example.com', password: 'right password' });
    expect(unknown.status).toBe(401);
    expect(unknown.body.error.message).toBe(wrong.body.error.message); // does not reveal which emails exist

    const ok = await request(app).post('/api/auth/login').send({ email: 'RAVI@example.com', password: 'right password' });
    expect(ok.status).toBe(200);
    expect(cookieOf(ok)).toBeDefined();
  });

  it('rejects duplicate emails and invalid input', async () => {
    await signedInAgent(app, 'dup@example.com');
    const dup = await request(app).post('/api/auth/register').send({ email: 'DUP@example.com', password: 'another password' });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('email_taken');

    for (const body of [{ email: 'not-an-email', password: 'long enough' }, { email: 'a@b.co', password: 'short' }, { email: 'a@b.co' }]) {
      const res = await request(app).post('/api/auth/register').send(body);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('validation_error');
    }
  });

  it('signs out by deleting the session', async () => {
    const agent = await signedInAgent(app);
    expect((await agent.get('/api/transcriptions')).status).toBe(200);
    const out = await agent.post('/api/auth/logout');
    expect(out.status).toBe(204);
    expect((await agent.get('/api/transcriptions')).status).toBe(401);
    expect((await db.query('SELECT * FROM sessions')).rows).toHaveLength(0);
  });

  it('ignores expired sessions', async () => {
    const agent = await signedInAgent(app);
    await db.query(`UPDATE sessions SET expires_at = '2000-01-01T00:00:00Z'`);
    expect((await agent.get('/api/transcriptions')).status).toBe(401);
  });

  it('can close sign-ups', async () => {
    const { app: closed } = await createTestApp({ allowSignups: false });
    const res = await request(closed).post('/api/auth/register').send({ email: 'x@example.com', password: 'long enough pw' });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('signups_disabled');
  });

  it('rate-limits repeated sign-in attempts', async () => {
    let last = 0;
    for (let i = 0; i < 21; i++) {
      last = (await request(app).post('/api/auth/login').send({ email: 'x@example.com', password: 'nope' })).status;
    }
    expect(last).toBe(429);
  });
});

describe('access control', () => {
  it('requires sign-in for transcriptions and text-to-speech', async () => {
    for (const res of [
      await request(app).get('/api/transcriptions'),
      await request(app).post('/api/transcriptions').send({ content: 'x' }),
      await request(app).post('/api/tts').send({ text: 'hi' }),
      await request(app).get('/api/transcriptions').set('cookie', 'vaani_session=forged-token'),
    ]) {
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('unauthorized');
    }
    // public endpoints stay public
    expect((await request(app).get('/api/health')).status).toBe(200);
    expect((await request(app).get('/api/config')).status).toBe(200);
  });

  it("keeps each user's transcriptions private", async () => {
    const asha = await signedInAgent(app, 'asha@example.com');
    const ravi = await signedInAgent(app, 'ravi@example.com');
    const mine = (await asha.post('/api/transcriptions').send({ content: 'Asha ka note' })).body;
    await ravi.post('/api/transcriptions').send({ content: 'Ravi ka note' });

    const ashaList = (await asha.get('/api/transcriptions')).body;
    expect(ashaList.items.map((t: { content: string }) => t.content)).toEqual(['Asha ka note']);
    expect(ashaList.total).toBe(1);

    // Another user's id behaves exactly like a missing one.
    expect((await ravi.get(`/api/transcriptions/${mine.id}`)).status).toBe(404);
    expect((await ravi.patch(`/api/transcriptions/${mine.id}`).send({ title: 'hacked' })).status).toBe(404);
    expect((await ravi.delete(`/api/transcriptions/${mine.id}`)).status).toBe(404);
    expect((await asha.get(`/api/transcriptions/${mine.id}`)).body.title).not.toBe('hacked');
  });

  it('gives transcriptions saved before accounts existed to the first account only', async () => {
    await db.query(`INSERT INTO transcriptions (title, content) VALUES ('Old', 'saved before sign-in existed')`);
    const first = await signedInAgent(app, 'first@example.com');
    const second = await signedInAgent(app, 'second@example.com');
    expect((await first.get('/api/transcriptions')).body.total).toBe(1);
    expect((await second.get('/api/transcriptions')).body.total).toBe(0);
  });
});
