import type { IncomingMessage } from 'node:http';
import type { CookieOptions, RequestHandler, Response } from 'express';
import { HttpError } from '../lib/http-error.js';
import type { User } from '../repositories/user.repository.js';
import type { AuthService } from '../services/auth.service.js';

export const SESSION_COOKIE = 'vaani_session';

export interface CookieSettings {
  secure: boolean;
  sameSite: 'lax' | 'none';
}

/** Reads one cookie from a raw request (works for HTTP requests and WebSocket upgrades). */
export function readCookie(req: Pick<IncomingMessage, 'headers'>, name: string): string | undefined {
  const header = req.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) {
      try {
        return decodeURIComponent(part.slice(eq + 1).trim());
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

export function sessionCookieOptions(settings: CookieSettings, expires?: Date): CookieOptions {
  return {
    httpOnly: true, // not readable from JavaScript
    secure: settings.secure || settings.sameSite === 'none',
    sameSite: settings.sameSite,
    path: '/',
    ...(expires ? { expires } : {}),
  };
}

/** The user set by `requireAuth`. */
export function currentUser(res: Response): User {
  const user = res.locals.user as User | undefined;
  if (!user) throw new HttpError(401, 'unauthorized', 'Please sign in');
  return user;
}

/** Rejects requests without a valid session cookie with 401. */
export function requireAuth(auth: AuthService): RequestHandler {
  return async (req, res, next) => {
    const user = await auth.authenticate(readCookie(req, SESSION_COOKIE));
    if (!user) {
      next(new HttpError(401, 'unauthorized', 'Please sign in'));
      return;
    }
    res.locals.user = user;
    next();
  };
}

/**
 * Small in-memory fixed-window limiter for the sign-in endpoints (per client IP).
 * Enough to slow password guessing on a single instance.
 */
export function rateLimit(opts: { windowMs: number; max: number }): RequestHandler {
  const hits = new Map<string, { count: number; resetAt: number }>();
  return (req, res, next) => {
    const now = Date.now();
    const key = req.ip ?? 'unknown';
    let entry = hits.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + opts.windowMs };
      hits.set(key, entry);
      if (hits.size > 10_000) for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
    }
    entry.count++;
    if (entry.count > opts.max) {
      res.setHeader('retry-after', String(Math.ceil((entry.resetAt - now) / 1000)));
      next(new HttpError(429, 'too_many_attempts', 'Too many attempts. Please wait a few minutes and try again.'));
      return;
    }
    next();
  };
}
