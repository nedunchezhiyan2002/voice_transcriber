import type { ErrorRequestHandler, RequestHandler } from 'express';
import { HttpError } from '../lib/http-error.js';
import type { Logger } from '../lib/logger.js';

export const notFoundHandler: RequestHandler = (req, _res, next) => {
  next(new HttpError(404, 'not_found', `Route ${req.method} ${req.path} not found`));
};

const DB_CONNECTION_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', 'ECONNRESET', 'EAI_AGAIN', '57P01', '57P03', '08006', '08001']);

/** True for errors that mean PostgreSQL could not be reached (not a bad query). */
export function isDatabaseUnavailable(err: unknown): boolean {
  const e = err as { code?: string; errors?: Array<{ code?: string }>; message?: string };
  if (!e) return false;
  if (e.code && DB_CONNECTION_CODES.has(e.code)) return true;
  if (Array.isArray(e.errors) && e.errors.some((x) => x.code && DB_CONNECTION_CODES.has(x.code))) return true;
  return /timeout exceeded when trying to connect|Connection terminated/i.test(e.message ?? '');
}

export function errorHandler(logger: Logger): ErrorRequestHandler {
  return (err, req, res, _next) => {
    // Malformed JSON bodies from express.json()
    if (err?.type === 'entity.parse.failed') {
      res.status(400).json({ error: { code: 'invalid_json', message: 'Request body is not valid JSON' } });
      return;
    }
    if (err?.type === 'entity.too.large') {
      res.status(413).json({ error: { code: 'payload_too_large', message: 'Request body is too large' } });
      return;
    }
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: { code: err.code, message: err.message, details: err.details } });
      return;
    }
    if (isDatabaseUnavailable(err)) {
      logger.warn({ path: req.path, method: req.method }, 'request failed: database unavailable');
      res.status(503).json({
        error: { code: 'database_unavailable', message: 'The database is unavailable. Please try again shortly.' },
      });
      return;
    }
    logger.error({ err, path: req.path, method: req.method }, 'unhandled error');
    res.status(500).json({ error: { code: 'internal_error', message: 'Internal server error' } });
  };
}
