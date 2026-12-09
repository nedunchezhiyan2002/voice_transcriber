import type { z } from 'zod';
import { HttpError } from '../lib/http-error.js';

/** Parses `value` with a Zod schema, converting failures into a 400 with per-field details. */
export function parseOrThrow<S extends z.ZodType>(schema: S, value: unknown): z.infer<S> {
  const result = schema.safeParse(value);
  if (!result.success) {
    const details = result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
    throw new HttpError(400, 'validation_error', details[0]?.message ?? 'Invalid request', details);
  }
  return result.data;
}
