import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Queryable } from './pool.js';

export const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'migrations');

export interface Migration {
  name: string;
  sql: string;
}

export async function loadMigrations(dir = MIGRATIONS_DIR): Promise<Migration[]> {
  const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
  return Promise.all(files.map(async (name) => ({ name, sql: await readFile(join(dir, name), 'utf8') })));
}

/**
 * Applies pending `.sql` migrations in lexical order, recording each in `schema_migrations`.
 * Each migration runs in its own transaction so a failure leaves the schema unchanged.
 */
export async function runMigrations(db: Queryable, migrations?: Migration[]): Promise<string[]> {
  const all = migrations ?? (await loadMigrations());
  await db.query(
    `CREATE TABLE IF NOT EXISTS schema_migrations (
       name VARCHAR(255) PRIMARY KEY,
       applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
     )`,
  );
  const { rows } = await db.query<{ name: string }>('SELECT name FROM schema_migrations');
  const applied = new Set(rows.map((r) => r.name));
  const ran: string[] = [];

  for (const m of all) {
    if (applied.has(m.name)) continue;
    await db.query('BEGIN');
    try {
      await db.query(m.sql);
      await db.query('INSERT INTO schema_migrations (name) VALUES ($1)', [m.name]);
      await db.query('COMMIT');
      ran.push(m.name);
    } catch (err) {
      await db.query('ROLLBACK');
      throw new Error(`Migration ${m.name} failed: ${(err as Error).message}`, { cause: err });
    }
  }
  return ran;
}

/** Runs migrations on a single checked-out connection so BEGIN/COMMIT apply to the same session. */
export async function migratePool(pool: { connect(): Promise<Queryable & { release(): void }> }): Promise<string[]> {
  const client = await pool.connect();
  try {
    return await runMigrations(client);
  } finally {
    client.release();
  }
}
