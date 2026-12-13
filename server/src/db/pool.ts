import pg from 'pg';
import type { Env } from '../config/env.js';
import { createFallbackStream } from '../lib/dns-fallback.js';

/** Minimal query surface shared by `pg.Pool`, `pg.Client` and test adapters. */
export interface Queryable {
  query<R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, values?: unknown[]): Promise<pg.QueryResult<R>>;
}

// Return NUMERIC as a JS number (duration_seconds) instead of a string.
pg.types.setTypeParser(pg.types.builtins.NUMERIC, (v) => Number.parseFloat(v));

export function createPool(
  env: Pick<Env, 'DATABASE_URL' | 'DATABASE_SSL' | 'DATABASE_POOL_MAX'> & Partial<Pick<Env, 'DATABASE_DNS_FALLBACK'>>,
): pg.Pool {
  const dnsFallback = env.DATABASE_DNS_FALLBACK ?? [];
  return new pg.Pool({
    connectionString: env.DATABASE_URL,
    ...(dnsFallback.length > 0 ? { stream: createFallbackStream(dnsFallback) } : {}),
    max: env.DATABASE_POOL_MAX,
    ssl: env.DATABASE_SSL ? { rejectUnauthorized: false } : undefined,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  });
}

export async function pingDatabase(db: Queryable): Promise<boolean> {
  try {
    await db.query('SELECT 1');
    return true;
  } catch {
    return false;
  }
}
