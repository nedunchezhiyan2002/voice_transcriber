import { Router } from 'express';
import { z } from 'zod';
import { rateLimit, readCookie, SESSION_COOKIE, sessionCookieOptions, type CookieSettings } from '../middleware/auth.js';
import { parseOrThrow } from '../middleware/validate.js';
import type { AuthResult, AuthService } from '../services/auth.service.js';

const email = z.string().trim().toLowerCase().max(254, 'Email is too long').pipe(z.email('Enter a valid email address'));

const RegisterSchema = z.strictObject({
  email,
  password: z.string().min(8, 'Password must be at least 8 characters').max(128, 'Password must be at most 128 characters'),
});
const LoginSchema = z.strictObject({ email, password: z.string().min(1, 'Password is required').max(128) });

export function authRouter(auth: AuthService, cookies: CookieSettings): Router {
  const router = Router();
  const limiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 20 });

  const signedIn = (res: import('express').Response, result: AuthResult, status = 200) => {
    res.cookie(SESSION_COOKIE, result.token, sessionCookieOptions(cookies, result.expiresAt));
    res.setHeader('cache-control', 'no-store');
    res.status(status).json({ user: result.user });
  };

  router.post('/register', limiter, async (req, res) => {
    const { email, password } = parseOrThrow(RegisterSchema, req.body);
    signedIn(res, await auth.register(email, password), 201);
  });

  router.post('/login', limiter, async (req, res) => {
    const { email, password } = parseOrThrow(LoginSchema, req.body);
    signedIn(res, await auth.login(email, password));
  });

  router.post('/logout', async (req, res) => {
    await auth.logout(readCookie(req, SESSION_COOKIE));
    res.clearCookie(SESSION_COOKIE, sessionCookieOptions(cookies));
    res.status(204).end();
  });

  router.get('/me', async (req, res) => {
    const user = await auth.authenticate(readCookie(req, SESSION_COOKIE));
    res.setHeader('cache-control', 'no-store');
    // 200 with null (not 401) so loading the page signed-out is not logged as an error.
    res.json({ user });
  });

  return router;
}
